import assert from 'node:assert/strict'
import test from 'node:test'
import { SpeechTurns } from '../desktop/speech-turns.mjs'
import {
  namedClicks,
  SpokenSteps,
  applyCorrection,
  splitSteps,
  allowsStepwise,
  describeStep,
} from '../desktop/spoken-steps.mjs'

const fastDeepseek = { earlyPlan: true, pace: 'fast', mode: 'vision', plannerSlot: 'deepseek' }
const dualCheck = { ...fastDeepseek, clickCheck: 'dual' }
const TWO = 'Click Lava then click Jungle'
const THREE = `${TWO} then click Inbox`
const STALE = /instruction changed|transcript changed/i
const clickAction = () => ({ name: 'click', x: 275, y: 640 })
const freshSignal = () => new AbortController().signal

// Builds SpokenSteps instances sharing one set of observable side effects.
function bench(t, config = fastDeepseek) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const seen = { started: [], stages: [], stopCount: 0, focus: 1, canLocate: false }
  const make = () =>
    new SpokenSteps({
      config,
      start: (text) => seen.started.push(text),
      stop: () => {
        seen.stopCount += 1
      },
      stage: (name) => seen.stages.push(name),
      focus: () => seen.focus,
      mayLocate: () => seen.canLocate,
    })
  return { flow: make(), make, seen, wait: (ms = 140) => t.mock.timers.tick(ms) }
}

test('stepwise speech is allowed for both native brains at fast pace, with the right exclusions', () => {
  for (const cfg of [fastDeepseek, dualCheck]) {
    assert.ok(allowsStepwise(cfg))
    const blockers = [
      { earlyPlan: false },
      { pace: 'normal' },
      { confirmGoal: true },
      { instructions: 'custom' },
    ]
    for (const blocker of blockers) assert.ok(!allowsStepwise({ ...cfg, ...blocker }))
  }
  assert.ok(allowsStepwise({ ...fastDeepseek, plannerSlot: 'primary' }))
  assert.ok(!allowsStepwise({ ...fastDeepseek, readText: true }))
  assert.ok(!allowsStepwise({ ...fastDeepseek, mode: 'live' }))
  assert.ok(!allowsStepwise({ ...fastDeepseek, mode: 'local' }))
})

test('splitSteps takes explicit clauses only and leaves a free-form tail whole', () => {
  const parts = splitSteps('Click Lava, then circle Jungle, then scroll down.')
  assert.deepStrictEqual(
    parts.map((p) => p.gesture),
    ['click', 'mark', 'scroll'],
  )
  assert.strictEqual(parts[2].dy, 460)
  assert.strictEqual(describeStep('Please scroll up!').dy, -460)
  const withTail = splitSteps('Click Lava, and then type The Summit')
  assert.deepStrictEqual(
    withTail.map((p) => p.gesture),
    ['click', 'other'],
  )
  assert.strictEqual(withTail[1].goal, 'type The Summit')
  assert.strictEqual(splitSteps(Array(8).fill('click Ocean').join(' then ')).length, 8)
  const refused = [
    null,
    'Click Lava',
    'Click Lava then',
    'Click Lava and click Jungle',
    'click "Lava then click Jungle"',
    'Click Lava then click Jungle only if it is safe',
    'Click Lava then cancel',
    'Click Reset then click Lava',
    'Type a note then click Lava',
    'Click Lava\nthen click Jungle',
    Array(9).fill('click Jungle').join(' then '),
  ]
  for (const text of refused) assert.strictEqual(splitSteps(text), null, String(text))
})

test('applyCorrection swaps only a final explicit gesture and flags unfinished repairs', () => {
  assert.deepStrictEqual(applyCorrection(`${TWO}, actually click Inbox instead.`), {
    text: 'Click Lava then click Inbox',
    revised: true,
  })
  assert.deepStrictEqual(applyCorrection('Click Lava, then click Jungle, actually click Beacon'), {
    text: 'Click Lava then click Beacon',
    revised: true,
  })
  for (const tail of [' actually', ' actually click', ' correction, mark Menu']) {
    assert.strictEqual(applyCorrection(TWO + tail).pending, true)
  }
  for (const text of [
    'Click Lava actually cancel',
    'Type a note actually click Jungle',
    'Click Lava actually click Jungle actually click Inbox',
  ]) {
    assert.deepStrictEqual(applyCorrection(text), { text })
  }
})

test('mayStart applies app, guide, shortcut and grounding limits before the endpoint', (t) => {
  const { flow, seen } = bench(t, { ...dualCheck, desktop: true, scanAhead: true })
  const ok = (said) => Boolean(flow.mayStart(describeStep(said)))
  assert.strictEqual(ok('click Inbox'), true)
  assert.strictEqual(ok('click Alpine'), false)
  seen.canLocate = true
  assert.strictEqual(ok('click Alpine'), true)
  Object.assign(flow.config, { scanAhead: false, readText: true })
  assert.strictEqual(ok('mark Inbox'), true)
  assert.strictEqual(ok('click Alpine'), false)
  assert.strictEqual(ok('scroll down'), true)
  flow.config.shortcuts = false
  assert.strictEqual(ok('scroll down'), false)
  flow.config.desktop = false
  assert.strictEqual(ok('click Inbox'), false)
  assert.strictEqual(ok('click Lava'), true)
  flow.config.marksOnly = true
  assert.strictEqual(ok('click Lava'), false)
  assert.strictEqual(ok('mark Lava'), true)
})

test('a growing last clause does not re-arm the prefix timer or submit twice', async (t) => {
  const { flow, seen, wait } = bench(t)
  flow.update('Click Lava then click')
  wait(100)
  flow.update(TWO)
  wait(39)
  assert.strictEqual(seen.started.length, 0)
  wait(1)
  await flow.wait(freshSignal())
  assert.strictEqual(flow.ready, 1)
  const [one] = flow.releaseStep(flow.units[0], [clickAction()], { selected: 'ocean' })
  flow.stepDone(one, { selected: 'lava' })
  const nextUp = flow.wait(freshSignal())
  assert.strictEqual(seen.stages.at(-1), 'following')
  flow.update(`${TWO} then c`)
  wait(250)
  assert.strictEqual(flow.ready, 1)
  flow.update(`${TWO} then click Beacon`)
  wait()
  await nextUp
  const [two] = flow.releaseStep(flow.units[1], [clickAction()], { selected: 'lava' })
  flow.stepDone(two, { selected: 'jungle' })
  flow.finish(`${TWO} then click Beacon`)
  await flow.wait(freshSignal())
  const [three] = flow.releaseStep(flow.units[2], [clickAction()], { beaconOn: false })
  assert.throws(() => flow.stepDone(three, { beaconOn: false }), /Could not confirm a change/)
  flow.stepDone(three, { beaconOn: true })
  flow.stepDone(three, { beaconOn: true })
  assert.strictEqual(flow.index, 3)
  assert.deepStrictEqual(
    flow.completed.map((u) => u.target),
    ['lava', 'jungle', 'beacon'],
  )
  assert.deepStrictEqual(seen.started, ['Click Lava'])
})

for (const cfg of [fastDeepseek, dualCheck]) {
  test(`${cfg.clickCheck ?? 'single'} check: a spoken prefix never counts as a single-click task`, async (t) => {
    const { flow, seen, make, wait } = bench(t, { ...cfg, desktop: true, scanAhead: true })
    seen.canLocate = true
    flow.update(THREE)
    wait()
    await flow.wait(freshSignal())
    const [done] = flow.releaseStep(flow.units[0], [clickAction()])
    flow.stepDone(done)
    assert.strictEqual(flow.isSingleStep, false)
    flow.finish(THREE)
    assert.strictEqual(flow.isSingleStep, false)
    assert.strictEqual(flow.units[flow.index].label, 'Jungle')
    const solo = make()
    solo.finish('Click Lava')
    assert.strictEqual(solo.isSingleStep, true)
    solo.cancel()
    assert.strictEqual(solo.isSingleStep, false)
  })
}

test('changing the first target restarts the stability window', (t) => {
  const { flow, seen, wait } = bench(t)
  flow.update(TWO)
  wait(125)
  flow.update('Click Beacon then click Jungle')
  wait(139)
  assert.strictEqual(seen.started.length, 0)
  wait(1)
  assert.deepStrictEqual(seen.started, ['Click Beacon'])
})

test('a half-spoken revision during planning blocks the old desktop proposal', async (t) => {
  const { flow, wait, seen } = bench(t, { ...fastDeepseek, desktop: true })
  flow.update(TWO)
  wait()
  await flow.wait(freshSignal())
  const earlier = flow.units[0]
  flow.update('Click Menu then c')
  assert.throws(() => flow.releaseStep(earlier, [clickAction()]), STALE)
  flow.finish('Click Menu then click Jungle')
  assert.strictEqual(seen.stopCount, 1)
})

test('a revised second step cannot reuse a timer that was queued behind an acknowledged prefix', async (t) => {
  const { flow, wait } = bench(t, { ...fastDeepseek, desktop: true })
  flow.update(TWO)
  wait()
  await flow.wait(freshSignal())
  const [first] = flow.releaseStep(flow.units[0], [clickAction()])
  flow.stepDone(first)
  flow.update(THREE)
  const outdated = flow.units[1]
  wait(20)
  flow.update('Click Lava then click Search then c')
  wait(150)
  assert.strictEqual(flow.ready, 1)
  assert.throws(() => flow.releaseStep(outdated, [clickAction()]), STALE)
  flow.update('Click Lava then click Search then click Inbox')
  wait()
  await flow.wait(freshSignal())
  assert.strictEqual(flow.units[flow.index].label, 'Search')
})

test('a self-correction holds back the suffix and keeps the finished prefix once', async (t) => {
  const { flow, wait, seen } = bench(t)
  flow.update(TWO)
  wait()
  await flow.wait(freshSignal())
  const [first] = flow.releaseStep(flow.units[0], [clickAction()], { selected: 'ocean' })
  flow.stepDone(first, { selected: 'lava' })
  const upcoming = flow.wait(freshSignal())
  flow.update(`${TWO} actually`)
  wait(200)
  assert.strictEqual(seen.stages.at(-1), 'revising')
  assert.strictEqual(flow.ready, 1)
  flow.finish(`${TWO} actually click Beacon`)
  await upcoming
  assert.strictEqual(flow.closingText, 'Click Lava then click Beacon')
  assert.strictEqual(flow.units[flow.index].target, 'beacon')
  assert.strictEqual(seen.started.length, 1)
  assert.strictEqual(seen.stopCount, 0)
})

const retractions = [", I didn't mean to do either", ' but only when I say go', ' actually, no', ' actually']
for (const tail of retractions) {
  test(`unapproved actions are revoked mid-sentence by:${tail}`, async (t) => {
    const { make, wait } = bench(t)
    const flow = make()
    flow.update(TWO)
    wait()
    await flow.wait(freshSignal())
    flow.releaseStep(flow.units[0], [clickAction()])
    flow.update(TWO + tail)
    assert.strictEqual(flow.closed, true)
  })
}

test('an early endpoint cannot move an unstarted scroll onto another window', async (t) => {
  const { flow, seen, wait } = bench(t, { ...fastDeepseek, desktop: true })
  const said = 'Scroll down then click Inbox'
  flow.update(said)
  wait(50)
  seen.focus += 1
  flow.finish(said)
  assert.ok(flow.closed)
  assert.strictEqual(seen.stopCount, 1)
  await assert.rejects(flow.wait(freshSignal()), STALE)
})

const clipped = [
  ['ton then click Inbox', false],
  [' only when I say go', true],
]
for (const [tail, isCondition] of clipped) {
  test(`a clipped "but" then "${tail.trim()}" ${isCondition ? 'is a real condition' : 'is just the word button'}`, async (t) => {
    const { make, wait } = bench(t)
    const flow = make()
    flow.update(TWO)
    wait()
    await flow.wait(freshSignal())
    const [step] = flow.releaseStep(flow.units[0], [clickAction()])
    flow.stepDone(step)
    flow.update(`${TWO} but`)
    wait(400)
    assert.strictEqual(flow.ready, 1)
    assert.strictEqual(flow.closed, false)
    flow.update(`${TWO} but${tail}`)
    wait()
    assert.strictEqual(flow.closed, isCondition)
    assert.strictEqual(flow.ready, isCondition ? 1 : 2)
  })
}

test('an unfinished correction at the endpoint ends the flow without a fallback submit', (t) => {
  const { flow, wait, seen } = bench(t)
  flow.update(TWO)
  flow.finish(`${TWO} actually`)
  wait()
  assert.strictEqual(flow.closed, true)
  assert.strictEqual(seen.stopCount, 1)
  assert.strictEqual(seen.started.length, 0)
})

test('a one-step desktop run admits one matching click and still asks for review', async (t) => {
  const { flow, wait } = bench(t, { ...fastDeepseek, desktop: true })
  flow.update(TWO)
  const step = flow.units[0]
  assert.throws(() => flow.releaseStep(step, [clickAction()]), STALE)
  wait()
  await flow.wait(freshSignal())
  const unusable = [
    [],
    [{ name: 'type', text: 'q' }],
    [clickAction(), clickAction()],
    [clickAction(), { name: 'done' }, { name: 'done' }],
  ]
  for (const batch of unusable) {
    assert.throws(() => flow.releaseStep(step, batch), /Could not (?:confirm|verify)|uncertain|unverified/)
  }
  const released = flow.releaseStep(step, [clickAction(), { name: 'done' }])
  assert.strictEqual(released.length, 1)
  assert.match(released[0].review, /Lava/)
  assert.throws(() => flow.releaseStep(step, [clickAction()]), STALE)
  assert.throws(() => flow.stepDone({ name: 'mark' }), /Could not confirm a change/)
  assert.strictEqual(flow.index, 0)
})

test('a window change voids pending starts and keeps a ready prefix from planning', async (t) => {
  const { flow, make, seen, wait } = bench(t, { ...fastDeepseek, desktop: true })
  flow.update(TWO)
  seen.focus += 1
  wait()
  assert.strictEqual(flow.closed, true)
  assert.strictEqual(seen.started.length, 0)
  const second = make()
  second.update(TWO)
  wait()
  seen.focus += 1
  await assert.rejects(second.wait(freshSignal()), STALE)
})

test('cancel and abort free a waiting controller without producing an action', async (t) => {
  const { flow, make, wait, seen } = bench(t)
  flow.update(TWO)
  const pending = flow.wait(freshSignal())
  flow.cancel()
  await assert.rejects(pending, STALE)
  wait()
  assert.strictEqual(seen.started.length, 0)
  const other = make()
  const stopper = new AbortController()
  const abortable = other.wait(stopper.signal)
  stopper.abort()
  await assert.rejects(abortable, { name: 'AbortError' })
  other.cancel()
  await assert.rejects(other.wait(freshSignal()), STALE)
})

test('whether the endpoint or the timer fires first, exactly one submission results', (t) => {
  const { make, wait, seen } = bench(t)
  const submitted = []
  const turns = new SpeechTurns({
    createSteps: make,
    prepare: () => ({ partial() {}, cancel() {}, lockDraft() {} }),
    preview: { cancel() {} },
    takeover() {},
    transcript() {},
    timing() {},
    stop() {},
    submit: (text) => submitted.push(text),
  })
  const a = turns.begin()
  turns.partial(TWO, a)
  wait(139)
  turns.finish(a, TWO)
  turns.finish(a, TWO)
  wait()
  assert.deepStrictEqual(submitted, [TWO])
  assert.strictEqual(seen.started.length, 0)

  const older = turns.begin()
  turns.partial(TWO, older)
  const newer = turns.begin()
  turns.partial(TWO, newer)
  wait()
  turns.finish(older, TWO)
  turns.finish(newer, TWO)
  turns.finish(newer, TWO)
  turns.reset()
  assert.deepStrictEqual(submitted, [TWO])
  assert.deepStrictEqual(seen.started, ['Click Lava'])
  assert.strictEqual(older.flow.closed, true)
  assert.strictEqual(newer.flow.closed, true)
})

const readAheadChanges = ['none', 'label', 'image', 'focus', 'withdraw']
for (const change of readAheadChanges) {
  test(`one read-ahead after a connector; consuming it with ${change === 'none' ? 'the same step' : `a ${change} change`}`, async (t) => {
    const { make, seen, wait } = bench(t, { ...dualCheck, desktop: true, stepwise: true })
    const flow = make()
    const prepared = []
    flow.prepare = (unit, sig) => {
      prepared.push({ unit, sig })
      return { hash: 'one' }
    }
    for (const said of ['Click Reports', 'Click Reports then', 'Click Reports then cli']) flow.update(said)
    wait()
    assert.strictEqual(prepared.length, 1)
    assert.strictEqual(flow.started, false)
    if (change === 'withdraw') flow.update('Click Reports then stop')
    if (change === 'label') flow.update('Click Details then')
    if (change === 'focus') seen.focus += 1
    const taken = flow.takeStep(prepared[0].unit, change === 'image' ? 'two' : 'one')
    assert.strictEqual(Boolean(taken), change === 'none', change)
    assert.strictEqual(prepared[0].sig.aborted, change !== 'none')
    assert.ok(!flow.takeStep(prepared[0].unit, 'one'))
    flow.cancel()
    assert.ok(prepared[0].sig.aborted)
    assert.strictEqual(seen.started.length, 0)
  })
}

for (const mode of ['single', 'dual']) {
  test(`${mode} check: an unfamiliar label can begin before the endpoint, but only after a following verb`, async (t) => {
    const { make, wait } = bench(t, { ...fastDeepseek, stepwise: true, desktop: true })
    const flow = make()
    flow.config.clickCheck = mode
    flow.update('Click Archive box then')
    wait()
    assert.ok(!flow.started)
    flow.update('Click Archive box then click')
    wait()
    assert.ok(flow.started && !flow.ended)
    await flow.wait(freshSignal())
    const [proposal] = flow.releaseStep(flow.units[0], [clickAction()])
    assert.match(proposal.review, /Archive box/)
    flow.update('Click Archive box then stop')
    assert.ok(flow.closed)
  })
}

for (const tail of ['ton', ' only after I say go']) {
  test(`a partial word while approving holds dispatch until resolved (${tail.trim()})`, async (t) => {
    const { make, wait } = bench(t, { ...dualCheck, desktop: true, stepwise: true })
    const flow = make()
    flow.update(TWO)
    wait()
    await flow.wait(freshSignal())
    flow.releaseStep(flow.units[0], [clickAction()])
    flow.update(`${TWO} but`)
    assert.strictEqual(flow.hold, true)
    const released = flow.wait(freshSignal(), true)
    flow.update(`${TWO} but${tail}`)
    if (tail === 'ton') await released
    else await assert.rejects(released, STALE)
  })
}

test('dropping a stale visual proposal retires only the pending clause', async (t) => {
  const { flow } = bench(t, { ...dualCheck, desktop: true })
  flow.finish(TWO)
  flow.releaseStep(flow.units[0], [clickAction()])
  flow.stepDone(clickAction())
  const second = flow.units[1]
  flow.releaseStep(second, [clickAction()])
  const running = (flow.inProgress = new AbortController())
  flow.dropProposal()
  assert.ok(running.signal.aborted)
  assert.strictEqual(flow.index, 1)
  assert.deepStrictEqual(flow.completed, [flow.units[0]])
  assert.ok(!flow.closed)
  await flow.wait(freshSignal())
  const relocated = { ...clickAction(), x: 810 }
  assert.strictEqual(flow.releaseStep(second, [relocated])[0].x, 810)
  flow.stepDone(relocated)
  assert.deepStrictEqual(flow.completed, flow.units)
})

test('namedClicks: literal navigation only for complete, low-risk explicit click clauses', () => {
  const config = { ...dualCheck, desktop: true, usesJudge: true }
  const request = 'Click Reports then click Details'
  const parse = (goal, extra) => namedClicks({ goal, config, history: [], ...extra })
  assert.deepStrictEqual(
    parse(request).map((u) => u.label),
    ['Reports', 'Details'],
  )
  assert.strictEqual(parse('click Lava')[0].label, 'Lava')
  const goals = [
    'Click Pay',
    'Click Reset',
    'Click Password',
    'Click Agree',
    'Click Discard',
    'Click Empty trash',
    'Click Reports if visible',
    'Click Reports then type a memo',
    'Click Reports then scroll down',
    'Click Reports actually click Inbox',
    { firstRequest: request, revisions: ['Open Settings'] },
  ]
  for (const goal of goals) assert.strictEqual(parse(goal), undefined)
  const contexts = [
    { voice: true },
    { flow: {} },
    { history: [{ name: 'type' }] },
    ...[
      { marksOnly: true },
      { shortcuts: false },
      { usesJudge: false },
      { plannerSlot: 'chat' },
      { instructions: 'custom' },
    ].map((patch) => ({ config: { ...config, ...patch } })),
  ]
  for (const extra of contexts) assert.strictEqual(parse(request, extra), undefined)
})

test('a location still in flight waits for the end-of-speech verdict and dies with its clause', async (t) => {
  const { flow, wait } = bench(t, { ...dualCheck, desktop: true, usesJudge: true })
  flow.update(TWO)
  wait()
  await flow.wait(freshSignal())
  const first = flow.units[0]
  flow.freeze()
  flow.hold = true
  const issuing = flow.issueSoon(first, [clickAction()], freshSignal())
  assert.ok(!flow.issued)
  flow.finish(TWO)
  assert.strictEqual((await issuing)[0].name, 'click')
  flow.stepDone(clickAction())
  await assert.rejects(flow.issueSoon(first, [clickAction()], freshSignal()), STALE)
})

test('a repaired label ending in the clipped word "but" waits for "button", keeping the delivered prefix', async (t) => {
  const { flow, wait, seen } = bench(t, { ...dualCheck, desktop: true, usesJudge: true, stepwise: true })
  const opening = 'Click on the active button, then click on the all button'
  flow.update(opening)
  wait()
  await flow.wait(freshSignal())
  flow.releaseStep(flow.units[0], [clickAction()])
  flow.stepDone(clickAction())
  const following = flow.wait(freshSignal())
  const repaired = `${opening} actually click on the completed`
  const stages = [
    `${opening} actually`,
    repaired,
    `${repaired} but`,
    `${repaired} button`,
    `${repaired} button inste`,
    `${repaired} button instead`,
  ]
  for (const said of stages) {
    flow.update(said)
    wait()
    assert.ok(!flow.closed)
    assert.ok(flow.ready <= 1)
  }
  flow.finish(`${repaired} button instead`)
  await following
  assert.strictEqual(seen.stopCount, 0)
  assert.deepStrictEqual(
    flow.completed.map((u) => u.label),
    ['active'],
  )
  assert.strictEqual(flow.units[flow.index].label, 'completed')
})

const lateCorrections = [
  [`${TWO} actually click Beacon`, true],
  [TWO, false],
  [`${TWO} actually`, false],
  ['Click Sky then click Beacon', false],
]
for (const [finalText, applies] of lateCorrections) {
  test(`slow first proposal vs final wording "${finalText.slice(TWO.length) || 'same'}"`, async (t) => {
    const { make, wait } = bench(t, { ...dualCheck, desktop: true, usesJudge: true, stepwise: true })
    const flow = make()
    flow.update(TWO)
    wait()
    await flow.wait(freshSignal())
    flow.releaseStep(flow.units[0], [clickAction()])
    flow.update(`${TWO} actually`)
    assert.ok(flow.hold)
    const waiting = flow.wait(freshSignal(), true)
    flow.update(`${TWO} actually click Beacon but`)
    assert.ok(!flow.closed)
    flow.update(`${TWO} actually click Beacon`)
    assert.ok(flow.hold)
    flow.finish(finalText)
    if (applies) {
      await waiting
      assert.strictEqual(flow.units[1].target, 'beacon')
      assert.strictEqual(flow.issued.target, 'lava')
    } else {
      await assert.rejects(waiting, /instruction changed/i)
    }
  })
}

test('an exception while reading focus closes the flow quietly instead of crashing a timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let broken = false
  let stops = 0
  const started = []
  const build = () =>
    new SpokenSteps({
      config: { ...fastDeepseek, stepwise: true, desktop: true },
      start: (text) => started.push(text),
      stop: () => {
        stops += 1
      },
      stage: () => {},
      focus() {
        if (broken) throw Error('window disappeared')
        return 1
      },
      mayLocate: () => false,
    })
  const viaTimer = build()
  viaTimer.update(TWO)
  broken = true
  t.mock.timers.tick(140)
  assert.strictEqual(viaTimer.closed, true)
  assert.strictEqual(started.length, 0)

  broken = false
  const viaEnd = build()
  viaEnd.update(TWO)
  broken = true
  viaEnd.finish(TWO)
  assert.strictEqual(viaEnd.closed, true)
  assert.strictEqual(stops, 1)
})

test('a missing window id never lets a prefix start, even if the next read is also empty', (t) => {
  const { seen, wait, make } = bench(t)
  for (const token of [null, false, undefined, '   ', Infinity]) {
    seen.focus = token
    const flow = make()
    flow.update(TWO)
    wait()
    assert.ok(flow.closed)
  }
  assert.strictEqual(seen.started.length, 0)
})

test('losing a window whose id is 0 cancels a lookup and blocks the planned click', async (t) => {
  const { seen, wait, make } = bench(t, { ...fastDeepseek, desktop: true, stepwise: true })
  seen.focus = 0
  const flow = make()
  let lookupSignal
  flow.prepare = (_unit, sig) => {
    lookupSignal = sig
    return { hash: 'frame' }
  }
  flow.update(TWO)
  wait()
  await flow.wait(freshSignal())
  const first = flow.units[0]
  flow.focus = () => {
    throw Error('window disappeared')
  }
  assert.strictEqual(flow.takeStep(first, 'frame'), undefined)
  assert.ok(lookupSignal.aborted)
  await assert.rejects(flow.issueSoon(first, [clickAction()], freshSignal()), STALE)
  assert.ok(!flow.issued)
})
