import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as nextTick } from 'node:timers/promises'
import { describeSpeech, SpeechTurns } from '../desktop/speech-turns.mjs'
import { VoiceDetector } from '../desktop/early-plan.mjs'
import { TaskSession, defaultSettings } from '../core/task-session.mjs'

const expectPhase = (live, phase, note) => assert.strictEqual(live.state.phase, phase, note)

// A SpeechTurns wired only to a trail, for tests that do not involve a task.
function recordedTurns() {
  const trail = []
  const gate = new SpeechTurns({
    preview: { partial: (t) => trail.push(t), cancel: () => trail.push('clear') },
    takeover: () => trail.push('takeover'),
    transcript: () => {},
    submit: (t) => trail.push(`submit ${t}`),
    stop: () => trail.push('stop'),
    timing: () => {},
  })
  return { trail, gate }
}

test('the newest command owns preview and commit; a late withdrawal of an old one is inert', () => {
  const { gate, trail } = recordedTurns()
  const superseded = gate.begin()
  gate.partial('click Menu', superseded)
  const latest = gate.begin()
  gate.partial('click Inbox', latest)
  gate.finish(superseded, 'no')
  gate.finish(latest, 'yes')
  gate.finish(latest, 'yes')
  gate.partial('stale', latest)
  gate.cancel(superseded)
  gate.cancel(latest)
  gate.cancel(latest)
  assert.deepStrictEqual(trail, [
    'takeover',
    'click Menu',
    'clear',
    'takeover',
    'click Inbox',
    'clear',
    'submit yes',
    'clear',
    'stop',
  ])
})

test('reset invalidates speech that is buffered and speech that was already committed', () => {
  const { gate, trail } = recordedTurns()
  const first = gate.begin()
  gate.reset()
  gate.finish(first, 'earlier words')
  const second = gate.begin()
  gate.finish(second, 'ok')
  gate.reset()
  gate.cancel(second)
  assert.deepStrictEqual(trail, ['takeover', 'clear', 'takeover', 'clear', 'submit ok', 'clear'])
})

test('the PCM worklet re-packs render quanta into 10 ms packets without losing samples', () => {
  const workletSource = readFileSync(new URL('../ui/pcm-worklet.js', import.meta.url), 'utf8')
  for (const rate of [16000, 24000]) {
    let node
    const packets = []
    runInNewContext(workletSource, {
      AudioWorkletProcessor: class {},
      sampleRate: rate,
      registerProcessor: (_name, Impl) => {
        node = new Impl()
      },
    })
    node.port = { postMessage: (p) => packets.push([...p]) }
    const pcm = Float32Array.from({ length: rate / 5 }, (_, i) => i)
    for (let at = 0; at < pcm.length; at += 128) node.process([[pcm.subarray(at, at + 128)]])
    assert.strictEqual(packets.length, 20)
    assert.ok(packets.every((p) => p.length === rate / 100))
    assert.deepStrictEqual(packets.flat(), [...pcm])
  }
})

// Opens a click approval on a real TaskSession and ties SpeechTurns to it.
// `classifier` is what the gate consult to judge speech while a review is open.
async function approvalRig(classifier) {
  const performed = []
  const live = new TaskSession(
    {
      plan(task) {
        task.observe({ hash: task.rounds })
        task.setClickReviewer(() => {})
        return task.history.length
          ? [{ name: 'done', text: 'Page opened' }]
          : [{ name: 'click', x: 515, y: 340 }]
      },
      judgeAction: (a) => a,
      recheckPlan: () => true,
      logAction() {},
      carryOut: (a) => performed.push(a.name),
    },
    () => {},
  )
  live.config = {
    ...defaultSettings,
    mode: 'vision',
    clickCheck: 'dual',
    desktop: true,
    usesJudge: true,
    shortcuts: false,
  }
  const gate = new SpeechTurns({
    preview: { cancel() {}, partial() {} },
    timing() {},
    transcript() {},
    classify: () => classifier,
    takeover: () => live.handOver(),
    holdVoice: (owner) => live.holdForVoice(owner),
    submit(_text, route) {
      if (route === 'pause') return live.handOver()
      if (route === 'stop') return live.stopTask()
      assert.strictEqual(route, 'unknown')
    },
  })
  const finished = live.startTask('Open a page')
  await nextTick()
  expectPhase(live, 'review')
  return { live, gate, performed, finished, allow: () => live.answerReview(live.state.id, true) }
}

// Signals a fresh burst of sound for the task currently in review.
function voiceOnset(gate, live) {
  const { task, controller } = live
  return gate.onset(() => live.task === task && live.controller === controller)
}

test('five 10 ms packets of sound held the approval before any transcript or classifier call', async () => {
  const classified = []
  const { live, gate, performed, finished, allow } = await approvalRig((s) => classified.push(s))
  const detector = new VoiceDetector()
  const chunk = new Float32Array(160).fill(0.05)
  for (let i = 0; i < 4; i++) assert.strictEqual(detector.push(chunk), false)
  assert.strictEqual(detector.push(chunk), true)
  assert.strictEqual(voiceOnset(gate, live), true)
  const held = live.heldForVoice
  assert.strictEqual(held.task, live.task)
  assert.strictEqual(held.owner, undefined)
  assert.strictEqual(gate.current, undefined)
  assert.strictEqual(voiceOnset(gate, live), false)
  allow()
  await nextTick()
  assert.strictEqual(performed.length, 0)
  gate.local('stop', false)
  assert.strictEqual(live.heldForVoice, held)
  await gate.local('stop', true)
  await finished
  expectPhase(live, 'idle')
  assert.strictEqual(live.heldForVoice, null)
  assert.strictEqual(performed.length, 0)
  assert.strictEqual(classified.length, 0)
})

test('speech judged as background lets the one reviewed click proceed exactly once', async () => {
  const ruling = Promise.withResolvers()
  const { live, gate, performed, finished, allow } = await approvalRig(() => ruling.promise)
  voiceOnset(gate, live)
  const held = live.heldForVoice
  allow()
  gate.local('Sam', false)
  gate.local('Sam, pass me some water', true)
  await nextTick()
  assert.strictEqual(live.heldForVoice, held)
  assert.strictEqual(performed.length, 0)
  ruling.resolve('background')
  await finished
  expectPhase(live, 'done')
  assert.strictEqual(live.heldForVoice, null)
  assert.deepStrictEqual(performed, ['click'])
})

const deadApprovalCauses = ['mute', 'audio', 'partial', 'pending', 'unknown', 'error']
for (const cause of deadApprovalCauses) {
  test(`an approval given during a voice held stays dead after: ${cause}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ruling = Promise.withResolvers()
    const { live, gate, performed, finished, allow } = await approvalRig(() => ruling.promise)
    voiceOnset(gate, live)
    allow()
    await nextTick()
    if (cause === 'mute') gate.reset()
    else if (cause === 'partial') gate.local('St', false)
    else if (cause !== 'audio') gate.local('Pawse', true)
    if (cause === 'unknown') ruling.resolve('unknown')
    if (cause === 'error') ruling.reject(Error('offline'))
    await nextTick()
    if (['audio', 'partial', 'pending'].includes(cause)) {
      t.mock.timers.tick(2999)
      assert.ok(live.heldForVoice)
      t.mock.timers.tick(1)
    }
    ruling.resolve('background')
    await finished
    expectPhase(live, 'paused', cause)
    assert.strictEqual(live.heldForVoice, null)
    assert.strictEqual(performed.length, 0)
  })
}

test('the timeout of a pre-transcript held cannot pause a latest task', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { live, gate, finished, performed } = await approvalRig(() => 'unknown')
  voiceOnset(gate, live)
  const second = live.startTask('Another tab')
  await finished
  await nextTick()
  expectPhase(live, 'review')
  t.mock.timers.tick(3000)
  expectPhase(live, 'review')
  assert.strictEqual(live.heldForVoice, null)
  t.mock.timers.reset()
  live.answerReview(live.state.id, true)
  await second
  assert.deepStrictEqual(performed, ['click'])
})

test('a final that is still pending neither shortens the next audio held nor frees an old approval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const earlyRuling = Promise.withResolvers()
  const { live, gate, performed, finished, allow } = await approvalRig(() => earlyRuling.promise)
  gate.local('Click Search', true)
  allow()
  t.mock.timers.tick(1900)
  assert.strictEqual(voiceOnset(gate, live), true)
  earlyRuling.resolve('background')
  await nextTick()
  t.mock.timers.tick(1200)
  assert.ok(live.heldForVoice)
  gate.local('stop', true)
  await finished
  expectPhase(live, 'idle')
  assert.strictEqual(live.heldForVoice, null)
  assert.strictEqual(performed.length, 0)
})

test('a transcript arriving after a stalled sound burst does not restart the paused command', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { live, gate, finished, performed } = await approvalRig(() => 'start')
  const handedIn = []
  gate.submit = (text) => handedIn.push(text)
  voiceOnset(gate, live)
  t.mock.timers.tick(3000)
  await finished
  gate.local('click', false)
  gate.local('click Submit', true)
  await nextTick()
  assert.strictEqual(handedIn.length, 0)
  assert.strictEqual(performed.length, 0)
  expectPhase(live, 'paused')
  gate.local('Click Search', true)
  await nextTick()
  assert.deepStrictEqual(handedIn, ['Click Search'])
})

test('a new sound burst stops an earlier in-flight "start" ruling from launching a stale task', async () => {
  const ruling = Promise.withResolvers()
  const seen = []
  const gate = new SpeechTurns({
    timing() {},
    transcript() {},
    preview: { cancel() {} },
    classify: () => () => ruling.promise,
    submit: (text, route) => seen.push(route ?? text),
  })
  assert.strictEqual(
    gate.onset(() => true),
    false,
  )
  const finishing = gate.finish(gate.begin(), 'Click Search')
  assert.strictEqual(
    gate.onset(() => true),
    true,
  )
  ruling.resolve('start')
  await nextTick()
  assert.strictEqual(seen.length, 0)
  await gate.local('stop', true)
  await finishing
  assert.deepStrictEqual(seen, ['stop'])
})

for (const [word, endPhase] of [
  ['Stop!', 'idle'],
  ['Pause', 'paused'],
]) {
  test(`"${word}" in a partial holds at once, with no remote classification`, async () => {
    const classified = []
    const { live, gate, performed, finished, allow } = await approvalRig((s) => classified.push(s))
    gate.local(word, false)
    const held = live.heldForVoice
    assert.strictEqual(held.task, live.task)
    allow()
    gate.local(word, false)
    await nextTick()
    assert.strictEqual(live.heldForVoice, held)
    assert.strictEqual(performed.length, 0)
    await gate.local(word, true)
    await finished
    allow()
    expectPhase(live, endPhase)
    assert.strictEqual(live.heldForVoice, null)
    assert.strictEqual(performed.length, 0)
    assert.strictEqual(classified.length, 0)
  })
}

test('a background ruling frees a held that began with a misleading prefix', async () => {
  const ruling = Promise.withResolvers()
  const { live, gate, performed, finished, allow } = await approvalRig(() => ruling.promise)
  gate.local('stop', false)
  allow()
  gate.local('stop by the office, Sam', true)
  await nextTick()
  assert.strictEqual(performed.length, 0)
  ruling.resolve('background')
  await finished
  expectPhase(live, 'done')
  assert.deepStrictEqual(performed, ['click'])
})

test('a running multi-step flow takes ordinary speech but freezes when a stop fragment appears', async () => {
  const { live, gate, performed, finished, allow } = await approvalRig(() => 'unknown')
  const turn = gate.begin()
  const updates = []
  turn.flow = {
    started: true,
    update: (text) => updates.push(text),
    freeze() {
      this.frozen = true
    },
    cancel() {
      this.closed = true
    },
  }
  gate.partial('Click Help then click Search', turn)
  assert.strictEqual(voiceOnset(gate, live), false)
  assert.deepStrictEqual(updates, ['Click Help then click Search'])
  assert.strictEqual(live.heldForVoice, undefined)
  gate.partial('Click Help then stop', turn)
  assert.ok(turn.flow.frozen && turn.flow.hold)
  assert.strictEqual(live.heldForVoice.task, live.task)
  allow()
  await nextTick()
  assert.strictEqual(performed.length, 0)
  await gate.finish(turn, 'stop')
  await finished
  expectPhase(live, 'idle')
  assert.strictEqual(performed.length, 0)
})

for (const cause of ['unknown', 'error', 'reset']) {
  test(`an unresolved interruption never frees an old approval (${cause})`, async () => {
    const { live, gate, performed, finished, allow } = await approvalRig(async () => {
      if (cause === 'error') throw Error('offline')
      return 'unknown'
    })
    gate.local('stop', false)
    allow()
    if (cause === 'reset') gate.reset()
    else gate.local('stop and listen to me', true)
    await finished
    expectPhase(live, 'paused')
    assert.strictEqual(performed.length, 0)
  })
}

test('a spoken stop overrides speculative planning and a half-finished ASR segment', async () => {
  const ruling = Promise.withResolvers()
  const seen = []
  let classifierSignal
  const gate = new SpeechTurns({
    preview: { cancel() {} },
    prepare: () => ({
      cancel() {},
      partial() {
        seen.push('partial')
      },
    }),
    timing() {},
    transcript() {},
    classify: () => (_t, _final, sig) => {
      classifierSignal = sig
      return ruling.promise
    },
    submit: (_t, route) => seen.push(route),
  })
  gate.local('Click Search', false)
  gate.local('Click Help then', true)
  gate.local('stop', false)
  assert.strictEqual(classifierSignal.aborted, true)
  gate.local('stop', true)
  ruling.resolve('start')
  await nextTick()
  assert.deepStrictEqual(seen, ['stop'])
})

test('describeSpeech separates a mic toggle from ambient listening and limits dialogue to the live task', () => {
  const base = { id: 'u1', text: 'do not save yet', final: false, captured: 100, decision: 220 }
  const liveTask = {
    goal: 'Edit the note',
    revisions: ['Change the title first', 'Make it blue'],
    history: [{ name: 'type', text: 'private' }],
  }
  const evidence = describeSpeech({ ...base, task: liveTask, sinceOpened: 560, phase: 'paused' })
  assert.strictEqual(evidence.speech.source, 'ambient')
  assert.strictEqual(evidence.speech.captured_ms, 100)
  assert.strictEqual(evidence.decision_ms, 220)
  assert.match(evidence.visible_context, /560 ms/)
  assert.deepStrictEqual(evidence.dialogue, [{ role: 'user', text: 'Make it blue' }])
  assert.strictEqual(evidence.task.state, 'paused')
  assert.match(evidence.task.summary, /Edit the note/)
  assert.doesNotMatch(JSON.stringify(evidence), /private|Change the title first/)

  const noDialogue = [
    undefined,
    { local: true, goal: 'private' },
    { external: true, goal: 'private' },
    { goal: 'Type private' },
    { goal: 'private'.repeat(50) },
  ]
  for (const task of noDialogue) {
    const packets = describeSpeech({ ...base, task, sinceOpened: Infinity })
    assert.strictEqual(packets.dialogue.length, 0)
    assert.strictEqual(packets.speech.source, 'ambient')
    assert.doesNotMatch(JSON.stringify(packets), /private|toggle-on|push_to_talk/)
  }
})

test('only the clause that is currently running may own its final voice hold', async () => {
  const ruling = Promise.withResolvers()
  const { gate, live, allow, finished, performed } = await approvalRig(() => ruling.promise)
  const turn = gate.begin()
  turn.flow = {
    started: true,
    freeze() {},
    finish() {
      this.ended = true
    },
  }
  const finishing = gate.finish(turn, 'Click on Appearance then click on Performance')
  assert.strictEqual(live.heldForVoice.owner, turn.flow)
  allow()
  await nextTick()
  assert.strictEqual(performed.length, 0)
  ruling.resolve('start')
  await finishing
  assert.strictEqual(turn.flow.ended, true)
  assert.strictEqual(live.heldForVoice, null)
  await finished
  assert.deepStrictEqual(performed, ['click'])
})

test('while busy, only "stop" or a sentence starting with the wake name is acted on', () => {
  const heard = []
  const gate = new SpeechTurns({
    preview: { partial() {}, cancel() {} },
    takeover: () => heard.push('takeover'),
    transcript() {},
    timing() {},
    submit: (text, route) => heard.push([text, route]),
    stop() {},
    busy: () => true,
  })
  gate.local('and today we look at', false)
  gate.local('and today we look at the new phone', true)
  assert.strictEqual(heard.length, 0)
  gate.local('stop', true)
  assert.deepStrictEqual(heard, [['stop', 'stop']])
  heard.length = 0
  gate.local('Spacedive open YouTube', false)
  assert.strictEqual(heard.length, 0)
  gate.local('Spacedive open YouTube', true)
  assert.deepStrictEqual(heard, ['takeover', ['open YouTube', undefined]])
})
