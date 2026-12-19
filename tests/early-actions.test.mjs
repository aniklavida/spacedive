import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as letTick } from 'node:timers/promises'
import { defaultSettings, TaskSession } from '../core/task-session.mjs'
import { planWithDeepSeek } from '../desktop/deepseek.mjs'
import { planWithOutcomeCheck } from '../desktop/outcome-check.mjs'

const checkPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const pressItem = { name: 'click', x: 410, y: 585 }
const typePlum = { name: 'type', text: 'plum' }
const wrapUp = { name: 'done', text: 'Result confirmed' }
const WORK = 'Open the highlighted entry'
const timing = { timeout: 3000 }
const consent = (state, session) => {
  if (state.phase === 'review') queueMicrotask(() => session.answerReview(state.id, true))
}

// Test buildRig: a TaskSession whose model call is `planner(task, signal)`.
// It logs every phase and hook, every performed input and every plan request.
function buildRig(planner, { config, host, onState } = {}) {
  const r = { journal: [], inputsSent: [], plannerCalls: [], watchers: [] }
  const session = new TaskSession(
    {
      currentFocusId: () => 'A',
      async plan(task, signal) {
        const frame = `frame-${task.rounds}`
        await task.observeChange(
          () => frame,
          (f) => f,
        )
        task.followFrame(frame, true)
        task.setClickReviewer((a) => {
          r.journal.push(`look-${a.name}`)
        })
        r.plannerCalls.push({ signal, history: [...task.history] })
        return planner(task, signal)
      },
      watchPlanning(opts) {
        const monitor = {
          ...opts,
          stopped: false,
          stop() {
            this.stopped = true
          },
          check() {},
        }
        r.watchers.push(monitor)
        return monitor
      },
      judgeAction(a) {
        r.journal.push(`gate-${a.name}`)
        return a
      },
      recheckPlan: () => true,
      carryOut(a) {
        r.inputsSent.push(a)
        r.journal.push(`done-${a.name}`)
      },
      logAction() {},
      ...host,
    },
    (state) => {
      r.journal.push(state.phase)
      onState?.(state, session)
    },
  )
  session.config = {
    ...defaultSettings,
    desktop: true,
    mode: 'vision',
    pace: 'fast',
    clickCheck: 'dual',
    usesJudge: true,
    shortcuts: false,
    autoApprove: false,
    ...config,
  }
  r.session = session
  r.launch = () => session.startTask(WORK)
  return r
}

// A hand-fed server-sent-events reply, wired through the DeepSeek planner.
function streamedReply() {
  let controller
  let torndown = false
  const body = new ReadableStream({
    start(c) {
      controller = c
    },
    cancel() {
      torndown = true
    },
  })
  const emit = (line) => controller.enqueue(Buffer.from(`data: ${line}\n\n`))
  const chunk = (content, finish = null) =>
    emit(JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] }))
  return {
    planner: (task, signal) =>
      task.rounds > 1
        ? [wrapUp]
        : task.useEarlyActions(
            (onEarlyAction, childRun) =>
              planWithDeepSeek(
                { deepseekApiKey: 'fixture' },
                { ...task, onEarlyAction },
                'data:image/jpeg;base64,AAAA',
                childRun,
                async (_u, init) => {
                  assert.strictEqual(JSON.parse(init.body).stream, true)
                  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
                },
              ),
            signal,
          ),
    chunk,
    finish(rest) {
      chunk(rest, 'stop')
      emit('[DONE]')
    },
    hangUp: () => controller.close(),
    wasCancelled: () => torndown,
  }
}

test(
  'a streamed click is reviewed and risk-checked while still generating; edit actions launch out in order',
  timing,
  async () => {
    const feed = streamedReply()
    const r = buildRig(feed.planner, { onState: consent })
    const run = r.launch()
    feed.chunk(`{"actions":[${JSON.stringify(pressItem)}`)
    await letTick()
    for (const mark of ['look-click', 'gate-click', 'review']) assert.ok(r.journal.includes(mark), mark)
    assert.strictEqual(r.inputsSent.length, 0)
    feed.finish(`,${JSON.stringify(typePlum)}]}`)
    await run
    assert.deepStrictEqual(r.inputsSent, [pressItem, typePlum])
    assert.strictEqual(r.journal.filter((e) => e === 'look-click').length, 1)
    assert.strictEqual(r.plannerCalls.length, 2)
    checkPhase(r.session, 'done')
    assert.ok(r.watchers.every((m) => m.stopped))
  },
)

test(
  'guide shapes appear one by one as they stream, before later actions or the end marker',
  timing,
  async () => {
    const feed = streamedReply()
    const r = buildRig(feed.planner, { config: { marksOnly: true, usesJudge: false } })
    const run = r.launch()
    feed.chunk('{"actions":[{"name":"mark","x":100,"y":130}')
    await letTick()
    assert.deepStrictEqual(
      r.inputsSent.map((a) => a.name),
      ['mark'],
    )
    feed.chunk(',{"name":"arrow","x":101,"y":110,"x2":210,"y2":230}')
    await new Promise((resolve) => setTimeout(resolve, 115))
    assert.deepStrictEqual(
      r.inputsSent.map((a) => a.name),
      ['mark', 'arrow'],
    )
    feed.chunk(`,${JSON.stringify(wrapUp)}`)
    assert.notStrictEqual(r.session.state.phase, 'done')
    feed.finish(']}')
    await run
    checkPhase(r.session, 'done')
    assert.strictEqual(r.inputsSent.length, 2)
  },
)

test(
  'if the stream dies after approval, the click is never inputsSent and nothing is retried',
  timing,
  async () => {
    const feed = streamedReply()
    const r = buildRig(feed.planner)
    const run = r.launch()
    feed.chunk(`{"actions":[${JSON.stringify(pressItem)}`)
    await letTick()
    checkPhase(r.session, 'review')
    r.session.answerReview(r.session.state.id, true)
    feed.hangUp()
    await run
    checkPhase(r.session, 'error')
    assert.strictEqual(r.inputsSent.length, 0)
    assert.strictEqual(r.plannerCalls.length, 1)
  },
)

test(
  'a changed scene aborts a stuck request; the finished prefix stays and gets a new review',
  timing,
  async () => {
    const stuck = Promise.withResolvers()
    const moved = { ...pressItem, x: 890 }
    const r = buildRig(
      (task) => {
        if (task.rounds === 1) return [pressItem]
        if (task.rounds === 2) return stuck.promise
        return task.rounds === 3 ? [moved] : [wrapUp]
      },
      { onState: consent },
    )
    const run = r.launch()
    await letTick()
    assert.deepStrictEqual(r.inputsSent, [pressItem])
    r.watchers[1].markStale('body')
    await run
    assert.ok(r.plannerCalls[1].signal.aborted)
    assert.deepStrictEqual(r.plannerCalls[2].history, [pressItem])
    assert.deepStrictEqual(r.inputsSent, [pressItem, moved])
    stuck.resolve([typePlum])
    await letTick()
    assert.deepStrictEqual(r.inputsSent, [pressItem, moved])
    checkPhase(r.session, 'done')
  },
)

for (const why of ['focus', 'body']) {
  test(
    `watcher reports "${why}" during planning: ${why === 'focus' ? 'pause at once' : 'bounded retries then error'}`,
    timing,
    async () => {
      const r = buildRig(() => new Promise(() => {}), {
        host: {
          watchPlanning({ markStale }) {
            queueMicrotask(() => markStale(why))
            return { stop() {} }
          },
        },
      })
      await r.launch()
      assert.strictEqual(r.plannerCalls.length, why === 'focus' ? 1 : 3)
      checkPhase(r.session, why === 'focus' ? 'paused' : 'error')
      assert.strictEqual(r.inputsSent.length, 0)
      r.session.stopTask()
    },
  )
}

test(
  'once the goal is verified, the generator is torndown and an unclaimed candidate is ignored',
  timing,
  async () => {
    let childRun
    const r = buildRig(
      (task, signal) =>
        task.rounds === 1
          ? [pressItem]
          : planWithOutcomeCheck({
              verifier: { name: 'fixture', decide: async () => ({ choice: 'complete', probability: 1 }) },
              task,
              visibleState: {},
              signal,
              outcome: { step: Promise.resolve('applied') },
              plan: (check) =>
                task.useEarlyActions(
                  (_notify, child) => {
                    childRun = child
                    return new Promise(() => {})
                  },
                  check,
                  true,
                ),
            }),
      { onState: consent },
    )
    await r.launch()
    checkPhase(r.session, 'done')
    assert.ok(childRun.aborted)
    assert.deepStrictEqual(r.inputsSent, [pressItem])
  },
)

test(
  'stopping with a question open cancels the body, drops the approval, ignores a late yes',
  timing,
  async () => {
    const feed = streamedReply()
    const r = buildRig(feed.planner)
    const run = r.launch()
    feed.chunk(`{"actions":[${JSON.stringify(pressItem)}`)
    await letTick()
    const askedId = r.session.state.id
    assert.ok(askedId)
    r.session.stopTask()
    r.session.answerReview(askedId, true)
    await run
    assert.ok(feed.wasCancelled())
    assert.strictEqual(r.inputsSent.length, 0)
    checkPhase(r.session, 'idle')
  },
)

test(
  'a yes to an outdated question cannot release the replacement made for a new frame',
  timing,
  async () => {
    const feed = streamedReply()
    const replacement = { ...pressItem, x: 745 }
    const r = buildRig((task, signal) => (task.rounds === 2 ? [replacement] : feed.planner(task, signal)))
    const run = r.launch()
    feed.chunk(`{"actions":[${JSON.stringify(pressItem)}`)
    await letTick()
    const priorAsk = r.session.state.id
    assert.ok(priorAsk)
    r.watchers[0].markStale('body')
    await letTick()
    const newQuestion = r.session.state.id
    assert.notStrictEqual(priorAsk, newQuestion)
    assert.ok(feed.wasCancelled())
    r.session.answerReview(priorAsk, true)
    await letTick()
    assert.strictEqual(r.inputsSent.length, 0)
    r.session.answerReview(newQuestion, true)
    await run
    assert.deepStrictEqual(r.inputsSent, [replacement])
  },
)

test('a revised instruction retires the stream and its approved prefix mid-JSON', timing, async () => {
  const feed = streamedReply()
  const bottomItem = { ...pressItem, y: 870 }
  const r = buildRig(
    (task, signal) => {
      if (typeof task.goal === 'string') return feed.planner(task, signal)
      assert.deepStrictEqual(task.goal.revisions, ['Pick the lowest entry'])
      return task.history.length ? [wrapUp] : [bottomItem]
    },
    { config: { acceptsCorrections: true } },
  )
  const first = r.launch()
  feed.chunk(`{"actions":[${JSON.stringify(pressItem)}`)
  await letTick()
  r.session.answerReview(r.session.state.id, true)
  await letTick()
  const second = r.session.startTask('Revise: Pick the lowest entry')
  await letTick()
  assert.ok(feed.wasCancelled())
  assert.strictEqual(r.inputsSent.length, 0)
  r.session.answerReview(r.session.state.id, true)
  await Promise.all([first, second])
  assert.deepStrictEqual(r.inputsSent, [bottomItem])
})

test('a guarded action may not outrun a contradicting step, nor reuse its old review', timing, async () => {
  const gate = Promise.withResolvers()
  const replacement = { ...pressItem, x: 640 }
  let firstGeneration
  const r = buildRig(
    (task, signal) => {
      if (task.rounds === 1) return [pressItem]
      if (task.rounds > 2) return [wrapUp]
      return planWithOutcomeCheck({
        verifier: { name: 'fixture', decide: async () => ({ choice: 'incomplete', probability: 1 }) },
        task,
        visibleState: {},
        signal,
        outcome: { step: gate.promise, effect: 'item is visible' },
        plan: (check, feedback) =>
          task.useEarlyActions(
            (notify, child) => {
              if (feedback) return [replacement]
              firstGeneration = child
              notify(typePlum, 0)
              return new Promise(() => {})
            },
            check,
            true,
          ),
      })
    },
    { onState: consent },
  )
  const run = r.launch()
  await letTick()
  assert.deepStrictEqual(r.inputsSent, [pressItem])
  gate.resolve('not_applied')
  await run
  assert.ok(firstGeneration.aborted)
  assert.deepStrictEqual(r.inputsSent, [pressItem, replacement])
})

for (const position of [1, 4]) {
  test(
    `guide mode still rejects a click at index ${position} that follows a streamed wait`,
    timing,
    async () => {
      const r = buildRig(
        (task, signal) =>
          task.useEarlyActions(async (notify) => {
            const pause = { name: 'wait', ms: 75 }
            notify(pause, 0)
            await letTick()
            notify(pressItem, position)
            return [pause, pressItem]
          }, signal),
        { config: { marksOnly: true, usesJudge: false } },
      )
      await r.launch()
      checkPhase(r.session, 'error')
      assert.strictEqual(r.inputsSent.length, 0)
    },
  )
}

test(
  'a risk label added locally to a later candidate stays out of the model transcript',
  timing,
  async () => {
    const feed = streamedReply()
    const reviewShown = Promise.withResolvers()
    const r = buildRig(feed.planner, {
      host: {
        judgeAction(a) {
          a.review = 'Check the entry'
          return a
        },
      },
      onState(state, session) {
        if (state.phase !== 'review') return
        reviewShown.resolve()
        queueMicrotask(() => session.answerReview(state.id, true))
      },
    })
    const run = r.launch()
    feed.chunk(`{"actions":[{"name":"mark","x":70,"y":200},${JSON.stringify(pressItem)}`)
    await reviewShown.promise
    assert.deepStrictEqual(
      r.inputsSent.map((a) => a.name),
      ['mark'],
    )
    feed.finish(']}')
    await run
    checkPhase(r.session, 'done', r.session.state.text)
    assert.deepStrictEqual(r.inputsSent[1], { ...pressItem, review: 'Check the entry' })
  },
)

test('a click after a streamed wait waits for a fresh look instead of being sent', timing, async () => {
  const r = buildRig(
    (task, signal) =>
      task.rounds > 1
        ? [wrapUp]
        : task.useEarlyActions(async (notify) => {
            const pause = { name: 'wait', ms: 90 }
            notify(pause, 0)
            await letTick()
            notify(pressItem, 1)
            return [pause, pressItem]
          }, signal),
    { onState: consent },
  )
  await r.launch()
  checkPhase(r.session, 'done')
  assert.strictEqual(r.plannerCalls.length, 2)
  assert.deepStrictEqual(r.plannerCalls[1].history, [{ name: 'wait', ms: 90 }])
  assert.strictEqual(r.inputsSent.length, 0)
  assert.ok(!r.journal.includes('review'))
})

test('an obsolete post-click look cannot overwrite the saved before-image', timing, async () => {
  const beforeImages = []
  const r = buildRig(
    (task) => {
      beforeImages.push(task.earlierEvidence)
      task.saveEvidence(task.rounds === 1 ? 'before' : 'after')
      if (task.rounds === 1) return [pressItem]
      if (task.rounds === 2) {
        r.watchers.at(-1).markStale('body')
        return Promise.reject(new Error('obsolete'))
      }
      return [wrapUp]
    },
    { onState: consent },
  )
  await r.launch()
  checkPhase(r.session, 'done', r.session.state.text)
  assert.deepStrictEqual(beforeImages, [undefined, 'before', 'before'])
  assert.deepStrictEqual(r.inputsSent, [pressItem])
})

test(
  'the final pre-send check looks at the approved point with the marker already hidden',
  timing,
  async () => {
    let markerShown = false
    const samples = []
    const r = buildRig((task) => (task.rounds === 1 ? [pressItem] : [wrapUp]), {
      config: { readText: true, usesJudge: false, clickCheck: 'single' },
      host: {
        watchPlanning({ action, markStale }) {
          return {
            stop() {},
            check() {
              samples.push({ marker: markerShown, action: action()?.name })
              if (samples.length === 2 && !markerShown && action()?.name === 'click') markStale('target')
            },
          }
        },
        preview() {
          markerShown = true
        },
        removePreview() {
          markerShown = false
        },
      },
      onState: consent,
    })
    await r.launch()
    checkPhase(r.session, 'done')
    assert.deepStrictEqual(samples.slice(0, 2), [
      { marker: false, action: 'click' },
      { marker: false, action: 'click' },
    ])
    assert.strictEqual(r.inputsSent.length, 0)
  },
)

test('a voice hold placed during the last check forces fresh evidence before sending', timing, async () => {
  let rechecks = 0
  const r = buildRig((task) => (task.rounds === 1 ? [pressItem] : [wrapUp]), {
    host: {
      async recheckPlan() {
        rechecks += 1
        if (rechecks > 1) return false
        const release = r.session.holdForVoice()
        await letTick()
        release()
        return true
      },
    },
    onState: consent,
  })
  await r.launch()
  assert.strictEqual(rechecks, 2)
  checkPhase(r.session, 'done')
  assert.strictEqual(r.inputsSent.length, 0)
})

test('a short voice hold while the pointer travels cancels the pending mouse-down', timing, async () => {
  const r = buildRig(() => [pressItem], {
    host: {
      carryOut(a, _cfg, _sig, beforeMouseDown) {
        r.session.holdForVoice()()
        beforeMouseDown()
        r.inputsSent.push(a)
      },
    },
    onState: consent,
  })
  await r.launch()
  checkPhase(r.session, 'error')
  assert.strictEqual(r.inputsSent.length, 0)
})

const voiceResumes = ['same', 'changed', 'new speech', 'screen changed', 'replaced hold']
for (const variant of voiceResumes) {
  test(`pointer resume after a voice hold — ${variant}`, timing, async () => {
    const clause = { key: 'click billing' }
    const flow = { issued: clause, index: 0, units: [clause] }
    let rechecks = 0
    const r = buildRig((task) => (task.history.length ? [wrapUp] : [pressItem]), {
      host: {
        recheckPlan() {
          rechecks += 1
          return rechecks === 1 || variant !== 'screen changed'
        },
        async carryOut(a, _cfg, _sig, requireSameWindow, beforeClick) {
          assert.strictEqual(typeof beforeClick, 'function')
          const release = r.session.holdForVoice(variant === 'new speech' ? {} : flow)
          const pending = beforeClick()
          if (variant === 'changed') flow.units = [{ key: 'click profile' }]
          if (variant === 'replaced hold') r.session.holdForVoice()()
          flow.ended = true
          release()
          await pending
          requireSameWindow()
          r.inputsSent.push(a)
        },
      },
      onState: consent,
    })
    await r.session.startTask(WORK, { voice: true, flow })
    const ok = variant === 'same'
    checkPhase(r.session, ok ? 'done' : 'error')
    assert.strictEqual(rechecks, ok || variant === 'screen changed' ? 2 : 1)
    assert.deepStrictEqual(r.inputsSent, ok ? [pressItem] : [])
  })
}

test(
  'the target sample runs alongside risk inference and may cancel before its verdict arrives',
  timing,
  async () => {
    let riskStarted = false
    const r = buildRig((task) => (task.rounds === 1 ? [pressItem] : [wrapUp]), {
      host: {
        watchPlanning({ markStale, action }) {
          return {
            stop() {},
            check() {
              if (action()?.name !== 'click') return
              assert.ok(riskStarted)
              markStale('target')
            },
          }
        },
        judgeAction() {
          riskStarted = true
          return new Promise(() => {})
        },
      },
    })
    await r.launch()
    checkPhase(r.session, 'done')
    assert.ok(!r.journal.includes('review'))
    assert.strictEqual(r.inputsSent.length, 0)
  },
)
