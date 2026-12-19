import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as nextTick } from 'node:timers/promises'
import { EarlyPlan, VoiceDetector, routeForSpeech } from '../desktop/early-plan.mjs'
import { SpeechTurns } from '../desktop/speech-turns.mjs'
import { TaskSession, defaultSettings } from '../core/task-session.mjs'
import { textTarget } from '../core/actions.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const saveLabel = { x: 345, y: 180, width: 96, height: 44, text: 'Save' }
const baseScene = { id: 'initial', labels: [saveLabel] }
const clickSave = { name: 'click', x: saveLabel.x, y: saveLabel.y }
const base = {
  ...defaultSettings,
  earlyPlan: true,
  mode: 'vision',
  plannerSlot: 'primary',
  desktop: true,
  skipReview: true,
  readText: true,
}
const { signal: neverAborted } = new AbortController()
const pixelsOnly = { ...base, plannerSlot: 'deepseek', readText: false }

// Builds an EarlyPlan with mocked timers and recorders for everything it calls out to.
function makeDraft(t, over = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const rec = { requests: [], previews: [], stages: [] }
  const draft = new EarlyPlan({
    settings: base,
    route: 'text',
    focus: () => 'window',
    read: async () => baseScene,
    preview: (a) => rec.previews.push(a),
    stage: (s) => rec.stages.push(s),
    timing: () => {},
    plan(goal, _scene, signal, meter) {
      rec.requests.push({ goal, signal })
      meter.request()({ prompt_tokens: 4, completion_tokens: 1 })
      return [{ ...clickSave }]
    },
    ...over,
  })
  rec.advance = async (ms = 100) => {
    t.mock.timers.tick(ms)
    await nextTick()
  }
  t.after(() => draft.cancel())
  rec.draft = draft
  return rec
}

test('a warmed, verified label may show progress early but never authorizes the click', async (t) => {
  const d = makeDraft(t, {
    settings: { ...base, plannerSlot: 'deepseek', readText: false, stepwise: true, scanAhead: true },
    route: 'vision',
    read: async (_sig, intent) => ({ id: 'scene', indexed: intent.label === 'Lava' }),
  })
  d.draft.partial('Click Lava')
  await d.advance()
  assert.strictEqual(d.stages.at(-1), 'located')
  d.draft.lockDraft('Click Lava')
  assert.strictEqual(await d.draft.match('Click Lava', { id: 'scene' }, neverAborted), null)
  assert.strictEqual(d.requests.length, 0)
  assert.strictEqual(d.previews.length, 0)
})

test('routeForSpeech: opt-in setting and a supported planner are both required', () => {
  const noImages = { withoutImages: true }
  assert.strictEqual(routeForSpeech(base, noImages), 'text')
  assert.strictEqual(routeForSpeech({ ...base, plannerSlot: 'alternate' }, noImages), 'text')
  assert.strictEqual(routeForSpeech({ ...base, plannerSlot: 'deepseek' }), 'vision')
  const refused = [
    defaultSettings,
    { ...base, earlyPlan: false },
    { ...base, confirmGoal: true },
    { ...base, mode: 'local' },
    { ...base, mode: 'live' },
    { ...base, plannerSlot: 'valen' },
  ]
  for (const s of refused) assert.strictEqual(routeForSpeech(s, noImages), null)
  assert.strictEqual(routeForSpeech(base, { withoutImages: false }), 'vision')
})

test('VoiceDetector fires after 50 ms of sound and rearms only after 200 ms of quiet', () => {
  const det = new VoiceDetector()
  const loud = (n = 160) => det.push(new Float32Array(n).fill(0.09))
  const quiet = (n) => det.push(new Float32Array(n))
  assert.strictEqual(quiet(0), false)
  assert.strictEqual(loud(799), false)
  quiet(160)
  assert.strictEqual(loud(640), false)
  assert.strictEqual(loud(), true)
  assert.strictEqual(loud(1600), false)
  quiet(3199)
  assert.strictEqual(loud(800), false)
  quiet(3200)
  assert.strictEqual(loud(800), true)
})

test('hold and first-partial latency are measured from the same first sound, once per utterance', (t) => {
  const reports = []
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const det = new VoiceDetector((name, since) => reports.push([name, clock - since]))
  const silent = new Float32Array(160)
  const packet = (level) => {
    if (det.push(level ? new Float32Array(160).fill(level) : silent)) det.held()
    clock += 10
  }
  // A packet with no transcript behind it must not skew the next reading.
  packet(0.03)
  for (let i = 0; i < 160; i++) packet(0)
  for (const lag of [640, 880]) {
    packet(0.012)
    for (let i = 0; i < 5; i++) packet(0.05)
    for (let ms = 60; ms < lag; ms += 10) packet(0)
    det.transcript(false)
    det.transcript(false)
    det.transcript(true)
  }
  assert.deepStrictEqual(reports, [
    ['voiceToHold', 50],
    ['voiceToFirstPartial', 640],
    ['voiceToHold', 50],
    ['voiceToFirstPartial', 880],
  ])
})

test('partials let inference start early, yet only the matching final command opens approval', async (t) => {
  const d = makeDraft(t)
  const executed = []
  let running
  const session = new TaskSession(
    {
      currentFocusId: () => 'window',
      async plan(task, sig) {
        assert.strictEqual(task.activity, d.draft.activity)
        await task.observeChange(
          () => task.rounds,
          (v) => v,
        )
        return task.rounds === 1
          ? d.draft.match(task.goal, baseScene, sig)
          : [{ name: 'done', text: 'Finished' }]
      },
      carryOut: (a) => executed.push(a.name),
    },
    () => {},
  )
  session.config = base
  const turns = new SpeechTurns({
    takeover() {},
    transcript() {},
    timing() {},
    preview: { cancel() {} },
    prepare: () => d.draft,
    submit(text) {
      running = session.startTask(text, { voice: true, hearingVoice: d.draft.activity })
    },
    stop: () => session.stopTask(),
  })
  const turn = turns.begin()
  turns.partial('Click', turn)
  turns.partial('Click Save', turn)
  await d.advance(99)
  assert.strictEqual(d.requests.length, 0)
  turns.partial('Click Save.', turn)
  await d.advance(1)
  assert.strictEqual(d.requests.length, 1)
  assert.strictEqual(d.previews[0].name, 'mark')
  assert.strictEqual(d.previews[0].preview, true)
  expectPhase(session, 'idle')
  assert.strictEqual(await d.draft.match('Click Save', baseScene, neverAborted), null)
  turns.finish(turn, 'Click Save!')
  turns.finish(turn, 'Click Save!')
  await nextTick()
  assert.strictEqual(d.previews.at(-1).name, 'removePreview')
  expectPhase(session, 'review')
  assert.strictEqual(session.state.approveInMs, 0)
  assert.strictEqual(executed.length, 0)
  session.answerReview(session.state.id, true)
  await running
  assert.deepStrictEqual(executed, ['click'])
  assert.strictEqual(session.state.report.requests.length, 1)
  assert.strictEqual(session.state.report.tokens.total, 5)
})

test('speech that continues cancels the live request even if a new safe phrase follows', async (t) => {
  const d = makeDraft(t)
  d.draft.partial('Click Save')
  await d.advance()
  d.draft.partial('Click Save only if')
  assert.ok(d.requests[0].signal.aborted)
  assert.strictEqual(d.previews.at(-1).name, 'removePreview')
  d.draft.partial('Circle Save')
  await d.advance()
  assert.strictEqual(d.requests.length, 1)
  d.draft.lockDraft('Circle Save')
  assert.strictEqual(await d.draft.match('Circle Save', baseScene, neverAborted), null)
})

test('a draft is unusable once the foreground changed, even if it changes back', async (t) => {
  let current = 'A'
  const d = makeDraft(t, { focus: () => current })
  d.draft.partial('Click Save')
  await d.advance()
  current = 'B'
  await d.advance(120)
  assert.ok(d.requests[0].signal.aborted)
  current = 'A'
  d.draft.lockDraft('Click Save')
  assert.strictEqual(await d.draft.match('Click Save', baseScene, neverAborted), null)
})

const mismatches = [
  ['final wording was revised', 'Click Save note', baseScene],
  ['the screen changed', 'Click Save', { ...baseScene, id: 'changed' }],
]
for (const [label, finalText, scene] of mismatches) {
  test(`speculation is dropped when ${label}`, async (t) => {
    const d = makeDraft(t)
    d.draft.partial('Click Save')
    await d.advance()
    d.draft.lockDraft(finalText)
    assert.strictEqual(await d.draft.match(finalText, scene, neverAborted), null)
    assert.ok(d.requests[0].signal.aborted)
  })
}

test('free-form text can be located locally but is never sent to the provider', async (t) => {
  const scene = { id: 'private', labels: [{ ...saveLabel, text: 'New folder' }] }
  const d = makeDraft(t, { read: () => scene })
  d.draft.partial('Click New folder')
  await d.advance()
  assert.strictEqual(d.previews[0].name, 'mark')
  assert.strictEqual(d.requests.length, 0)
  await d.advance(2100)
  assert.strictEqual(d.previews.at(-1).name, 'removePreview')
  d.draft.lockDraft('Click New folder')
  assert.strictEqual(await d.draft.match('Click New folder', scene, neverAborted), null)
})

test('aborting the task frees a match that is waiting on a transport that ignores abort', async (t) => {
  const d = makeDraft(t, { plan: () => new Promise(() => {}) })
  d.draft.partial('Click Save')
  await d.advance()
  d.draft.lockDraft('Click Save')
  const stop = new AbortController()
  const waiting = d.draft.match('Click Save', baseScene, stop.signal)
  stop.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
})

const badDrafts = [
  ['an offset position', [{ ...clickSave, x: 200 }]],
  ['the wrong gesture', [{ ...clickSave, name: 'mark' }]],
  ['an extra interaction', [clickSave, { name: 'type', text: 'Maybe' }]],
  ['a repeated click', [clickSave, clickSave]],
]
for (const [label, proposal] of badDrafts) {
  test(`model draft with ${label} is refused`, async (t) => {
    const d = makeDraft(t, { plan: () => proposal })
    d.draft.partial('Click Save')
    await d.advance()
    d.draft.lockDraft('Click Save')
    assert.strictEqual(await d.draft.match('Click Save', baseScene, neverAborted), null)
  })
}

test('nothing is dispatched after a cancel, lost desktop, unsupported speech or pending OCR', async (t) => {
  const ocr = Promise.withResolvers()
  let desktopUp = false
  const d = makeDraft(t, {
    focus() {
      if (!desktopUp) throw Error('display lost')
      return 'A'
    },
    read: () => ocr.promise,
  })
  d.draft.partial('Click Save')
  desktopUp = true
  d.draft.partial('Click Save then send it')
  await d.advance()
  d.draft.partial('Click Save')
  await d.advance()
  d.draft.cancel()
  ocr.resolve(baseScene)
  await nextTick()
  assert.strictEqual(d.requests.length, 0)
  assert.strictEqual(d.previews.length, 0)
})

test('a final that withdraws the command stops the task before any planning', async () => {
  let planned = 0
  const session = new TaskSession({ plan: () => void planned++ }, () => {})
  session.config = base
  await session.startTask('click Save, never mind', { voice: true })
  assert.strictEqual(planned, 0)
  expectPhase(session, 'idle')
})

test('"then ..." continuations abort early planning and never commit a prefix', async (t) => {
  const d = makeDraft(t)
  d.draft.partial('Click Save')
  await d.advance()
  d.draft.partial('Click Save, then')
  assert.ok(d.requests[0].signal.aborted)
  await d.advance()
  assert.strictEqual(d.previews.at(-1).name, 'mark')
  d.draft.partial('Click Save, then circle Help')
  await d.advance()
  assert.strictEqual(d.requests.length, 1)
  d.draft.partial('Click Save, then wait')
  assert.strictEqual(d.previews.at(-1).name, 'removePreview')
  d.draft.lockDraft('Click Save, then wait')
  assert.strictEqual(await d.draft.match('Click Save, then wait', baseScene, neverAborted), null)
})

test('local-speech pauses after an unfinished verb or connector keep a single turn', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = []
  const tally = { prepared: 0, stops: 0, unfinished: 0 }
  const turns = new SpeechTurns({
    takeover() {},
    transcript() {},
    timing() {},
    preview: { cancel() {} },
    prepare() {
      tally.prepared += 1
      return { partial() {}, cancel() {}, lockDraft() {} }
    },
    submit: (text) => sent.push(text),
    stop: () => (tally.stops += 1),
    incomplete: () => (tally.unfinished += 1),
  })
  const say = (text) => {
    turns.local(text, false)
    turns.local(text, true)
  }
  say('Click')
  t.mock.timers.tick(900)
  assert.strictEqual(sent.length, 0)
  say('Save then')
  t.mock.timers.tick(500)
  say('circle Help')
  assert.strictEqual(tally.prepared, 1)
  assert.deepStrictEqual(sent, ['Click Save then circle Help'])
  say('please click')
  say('Settings')
  assert.strictEqual(sent[1], 'please click Settings')
  for (const word of ['pause', 'cancel']) {
    say('Click')
    say(word)
  }
  assert.strictEqual(tally.stops, 2)
  assert.strictEqual(sent.length, 2)
  say('click Settings then')
  t.mock.timers.tick(1200)
  assert.strictEqual(tally.unfinished, 1)
  assert.strictEqual(sent.length, 2)
  say('Click')
  turns.reset()
  t.mock.timers.tick(1200)
  assert.strictEqual(tally.unfinished, 1)
})

test('pixel-only planning can pre-propose a click but still has to be reviewed', async (t) => {
  const image = { id: 'masked-image', frame: 'synthetic jpeg' }
  const goals = []
  const d = makeDraft(t, {
    route: 'vision',
    settings: pixelsOnly,
    read: () => image,
    plan(goal, scene) {
      goals.push(goal)
      assert.strictEqual(scene, image)
      assert.strictEqual(scene.labels, undefined)
      return [clickSave]
    },
  })
  d.draft.partial('Click Settings')
  await d.advance()
  assert.deepStrictEqual(goals, ['Click Settings'])
  assert.strictEqual(d.previews.length, 0)
  assert.strictEqual(await d.draft.match('Click Settings', image, neverAborted), null)
  d.draft.lockDraft('Click Settings')
  const [step] = await d.draft.match('Click Settings', image, neverAborted)
  assert.strictEqual(step.name, 'click')
  assert.match(step.review, /Settings/)
  assert.strictEqual(step[textTarget], undefined)
})

for (const [dy, passes] of [
  [4, true],
  [15, false],
  [60, false],
]) {
  test(`canvas click proposed ${dy}px off-center ${passes ? 'is kept' : 'is rejected'}`, async (t) => {
    const controls = { lava: saveLabel, selected: 'ocean' }
    const image = { id: 'masked-image', controls }
    const goals = []
    const d = makeDraft(t, {
      route: 'vision',
      settings: { ...pixelsOnly, pace: 'fast', desktop: false },
      read: () => image,
      plan(goal) {
        goals.push(goal)
        return [{ ...clickSave, y: saveLabel.y + dy }]
      },
    })
    d.draft.partial('Click Lava')
    await d.advance(24)
    assert.strictEqual(goals.length, 0)
    await d.advance(1)
    assert.deepStrictEqual(goals, ['Click Lava'])
    d.draft.lockDraft('Click Lava')
    assert.deepStrictEqual(
      await d.draft.match('Click Lava', image, neverAborted),
      passes ? [clickSave] : null,
    )
    assert.strictEqual(d.draft.confirm('Click Lava', controls), null)
    const afterToggle = { ...controls, selected: 'lava' }
    assert.strictEqual(Boolean(d.draft.confirm('Click Lava', afterToggle)), passes)
  })
}

test('a draft prepared on one screenshot cannot approve action on another frame', async (t) => {
  const d = makeDraft(t, {
    route: 'vision',
    settings: pixelsOnly,
    read: () => ({ id: 'initial', frame: 'synthetic jpeg' }),
  })
  d.draft.partial('click Settings')
  await d.advance()
  d.draft.lockDraft('click Settings')
  assert.strictEqual(await d.draft.match('click Settings', { id: 'changed' }, neverAborted), null)
  assert.ok(d.requests[0].signal.aborted)
})

test('a focus token of 0 is a valid window id', async (t) => {
  const d = makeDraft(t, { focus: () => 0 })
  d.draft.partial('Click Save')
  await d.advance()
  assert.strictEqual(d.requests.length, 1)
  assert.strictEqual(d.previews[0].name, 'mark')
})

test('malformed focus tokens block any speculative read', async (t) => {
  let token
  const d = makeDraft(t, { focus: () => token })
  const malformed = [false, null, undefined, '', '  ', NaN, Infinity, {}]
  for (const bad of malformed) {
    token = bad
    d.draft.partial('Click Save')
    await d.advance()
  }
  assert.strictEqual(d.stages.length, 0)
  assert.strictEqual(d.requests.length, 0)
})

test('if drawing the preview fails, discarding does not try to remove it', async (t) => {
  const drawn = []
  const d = makeDraft(t, {
    preview(a) {
      drawn.push(a.name)
      if (a.name === 'mark') throw Error('overlay unavailable')
    },
  })
  d.draft.partial('Click Save')
  await d.advance()
  assert.strictEqual(d.requests.length, 0)
  d.draft.cancel()
  assert.deepStrictEqual(drawn, ['mark'])
})
