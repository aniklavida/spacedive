import test from 'node:test'
import assert from 'node:assert/strict'
import { SpokenSteps } from '../desktop/spoken-steps.mjs'
import { TaskSession, defaultSettings } from '../core/task-session.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const clickAction = () => ({ name: 'click', x: 335, y: 180 })
const TWO = 'Click on Network then click on Storage'
const THREE = `${TWO} then click on System`

// Starts a SpokenSteps instance and releases its first unit, so the tests
// begin right after the first click.
async function afterFirstStep(t, nextPreparation) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const advance = (ms = 140) => t.mock.timers.tick(ms)
  const abortInput = new AbortController()
  const prepared = []
  const primed = []
  let focusId = 1
  const flow = new SpokenSteps({
    config: { desktop: true, stepwise: true, plannerSlot: 'deepseek' },
    start() {},
    stop() {},
    stage() {},
    focus: () => focusId,
    captureNow: (after) => primed.push(after),
    prepare(unit, signal, after) {
      prepared.push({ unit, signal, after })
      if (after != null && nextPreparation) return nextPreparation()
      return { hash: `frame${prepared.length}`, proposal: Promise.resolve({ actions: [clickAction()] }) }
    },
  })
  flow.update(TWO)
  advance()
  await flow.wait(abortInput.signal)
  assert.ok(flow.takeStep(flow.units[0], 'frame1'))
  flow.releaseStep(flow.units[0], [clickAction()])
  return {
    flow,
    prepared,
    primed,
    advance,
    abortInput,
    changeFocus: () => focusId++,
  }
}

test('four-click run: look-ahead overlaps speech but waits for each click to be verified', async (t) => {
  const { flow, prepared, advance, abortInput, primed } = await afterFirstStep(t)
  const { signal } = abortInput

  flow.update(`${TWO} then`)
  assert.strictEqual(prepared.length, 1)
  flow.stepDone(clickAction())
  assert.strictEqual(prepared.length, 1)
  flow.noteFrame(50, signal)
  assert.strictEqual(prepared.length, 2)
  assert.strictEqual(prepared[1].after, 50)
  assert.strictEqual(prepared[1].unit.label, 'Storage')

  flow.update(`${TWO} then clo`)
  assert.throws(() => flow.releaseStep(prepared[1].unit, [clickAction()]))
  flow.update(THREE)
  advance(139)
  assert.strictEqual(flow.ready, 1)
  advance(1)
  await flow.wait(signal)

  const claimed = flow.takeStep(flow.units[1], 'frame2')
  assert.ok(claimed)
  assert.strictEqual(flow.takeStep(flow.units[1], 'frame2'), undefined)
  const [issued] = await flow.issueSoon(flow.units[1], (await claimed.proposal).actions, signal)
  assert.match(issued.review, /Storage/)
  flow.stepDone(issued)
  flow.noteFrame(100, signal)
  assert.deepStrictEqual(primed, [100])
  assert.strictEqual(prepared.length, 2)

  for (const partial of [' then', ' then c', ' then click Docs']) flow.update(THREE + partial)
  assert.strictEqual(prepared.length, 3)
  advance()
  await flow.wait(signal)
  assert.ok(flow.takeStep(flow.units[2], 'frame3'))
  flow.releaseStep(flow.units[2], [clickAction()])
  flow.stepDone(clickAction())
  flow.noteFrame(150, signal)
  assert.strictEqual(flow.ready, 3)
  flow.finish(`${THREE} then click Docs`)
  assert.strictEqual(flow.ready, 4)
  assert.strictEqual(prepared.length, 3)
  flow.cancel()
})

const invalidators = {
  focus: ({ changeFocus }) => changeFocus(),
  pixels: ({ flow, step }) => assert.strictEqual(flow.takeStep(step, 'other'), undefined),
  withdraw: ({ flow }) => flow.update(`${TWO} then stop`),
  revision: ({ flow }) => flow.update('Click on Appearance then click Docs then'),
  cancel: ({ flow }) => flow.cancel(),
  abort: ({ abortInput }) => abortInput.abort(),
  'late result': async ({ flow, lateGate }) => {
    flow.update(`${TWO} actually`)
    lateGate.resolve({ hash: 'frame2' })
    await lateGate.promise
  },
}
for (const [cause, invalidate] of Object.entries(invalidators)) {
  test(`look-ahead is dropped after: ${cause}`, async (t) => {
    const lateGate = Promise.withResolvers()
    const ctx = await afterFirstStep(t, cause === 'late result' ? () => lateGate.promise : null)
    const { flow, prepared, abortInput } = ctx
    flow.stepDone(clickAction())
    flow.noteFrame(50, abortInput.signal)
    flow.update(`${TWO} then`)
    const { unit, signal } = prepared[1]
    await invalidate({ ...ctx, step: unit, lateGate })
    assert.strictEqual(flow.takeStep(unit, 'frame2'), undefined)
    assert.ok(signal.aborted)
    assert.strictEqual(prepared.length, 2)
    flow.cancel()
  })
}

test('a final verdict that lands during an open proposal waits, then re-checks the unit', async (t) => {
  const { flow, abortInput, advance } = await afterFirstStep(t)
  const { signal } = abortInput
  flow.stepDone(clickAction())
  flow.noteFrame(1, signal)
  flow.update(THREE)
  advance()
  await flow.wait(signal)
  const unit = flow.units[1]
  assert.ok(flow.takeStep(unit, 'frame2'))
  flow.freeze()
  flow.hold = true
  const pending = flow.issueSoon(unit, [clickAction()], signal)
  assert.strictEqual(flow.issued, null)
  flow.finish(THREE)
  const [result] = await pending
  assert.match(result.review, /Storage/)
  flow.cancel()
})

for (const when of ['during check', 'during travel']) {
  test(`voice hold released ${when} invalidates the earlier preflight`, async () => {
    const counts = { rechecks: 0, sent: 0 }
    const session = new TaskSession(
      {
        currentFocusId: () => 1,
        plan(task) {
          task.observe({ hash: task.rounds })
          task.setClickReviewer(() => {})
          return task.history.length ? [{ name: 'done', text: 'ok' }] : [clickAction()]
        },
        judgeAction: (a) => a,
        recheckPlan() {
          counts.rechecks += 1
          if (when === 'during check' && counts.rechecks === 1) session.holdForVoice()()
          return true
        },
        carryOut(_action, _settings, _signal, check) {
          if (when === 'during travel') session.holdForVoice()()
          check()
          counts.sent += 1
        },
        logAction() {},
      },
      (state) => {
        if (state.phase === 'review') queueMicrotask(() => session.answerReview(state.id, true))
      },
    )
    session.config = {
      ...defaultSettings,
      desktop: true,
      clickCheck: 'dual',
      mode: 'vision',
      shortcuts: false,
      usesJudge: true,
    }
    await session.startTask('Find a tab')
    const early = when === 'during check'
    assert.strictEqual(counts.rechecks, early ? 2 : 1)
    assert.strictEqual(counts.sent, early ? 1 : 0)
    expectPhase(session, early ? 'done' : 'error')
  })
}

test('aborting before the post-click frame arrives stops any further look-ahead', async (t) => {
  const { flow, prepared, abortInput } = await afterFirstStep(t)
  flow.stepDone(clickAction())
  flow.noteFrame(50, abortInput.signal)
  abortInput.abort()
  flow.update(`${TWO} then`)
  assert.strictEqual(prepared.length, 1)
  flow.cancel()
})

test('a partial heard after the window changed retires a prepared clause at once', async (t) => {
  const { flow, prepared, abortInput, changeFocus } = await afterFirstStep(t)
  flow.stepDone(clickAction())
  flow.noteFrame(50, abortInput.signal)
  flow.update(`${TWO} then`)
  assert.strictEqual(prepared[1].signal.aborted, false)
  changeFocus()
  flow.update(THREE)
  assert.strictEqual(prepared[1].signal.aborted, true)
  assert.strictEqual(flow.lookup, null)
  flow.cancel()
})

test('a slow classification result is refused when focus has moved on', async (t) => {
  const { flow, abortInput, advance, changeFocus } = await afterFirstStep(t)
  flow.stepDone(clickAction())
  flow.noteFrame(50, abortInput.signal)
  flow.update(THREE)
  advance()
  await flow.wait(abortInput.signal)
  const unit = flow.units[1]
  assert.ok(flow.takeStep(unit, 'frame2'))
  flow.freeze()
  flow.hold = true
  const pending = flow.issueSoon(unit, [clickAction()], abortInput.signal)
  changeFocus()
  flow.finish(THREE)
  await assert.rejects(pending, /instruction changed/i)
  assert.strictEqual(flow.issued, null)
  flow.cancel()
})
