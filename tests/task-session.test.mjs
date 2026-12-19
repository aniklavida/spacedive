import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskSession } from '../core/task-session.mjs'
import { readAction, readReply, toScreenPoint, wantsApproval, pause, textTarget } from '../core/actions.mjs'
import { planOffline } from '../core/offline-plan.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const clickAt = { name: 'click', x: 30, y: 40 }
const doneOk = { name: 'done', text: 'OK' }
const turn = () => new Promise((resolve) => setImmediate(resolve))
const idle = () => new AbortController().signal

// A session with a scripted agent. `performed` collects executed actions and
// `phases` every published state.
function make(agent = {}, config = {}) {
  const performed = []
  const phases = []
  const session = new TaskSession({ carryOut: (a) => performed.push(a), ...agent }, (s) => phases.push(s))
  session.config = { ...session.config, ...config }
  return { session, performed, phases }
}
const reviewCount = (phases) => phases.filter((s) => s.phase === 'review').length

test('programmatic local commands need review and are dead after a takeover', async () => {
  let modelCalls = 0
  const { session, performed } = make(
    {
      plan: async () => {
        modelCalls += 1
        return [doneOk]
      },
    },
    { desktop: true, mode: 'vision', shortcuts: false },
  )
  const run = session.startLocalCommand('type "hello"')
  expectPhase(session, 'review')
  const reviewId = session.state.id
  session.handOver()
  session.continueTask()
  session.answerReview(reviewId, true)
  await run
  expectPhase(session, 'idle')
  assert.strictEqual(performed.length, 0)
  assert.strictEqual(modelCalls, 0)
  assert.strictEqual(session.memory.length, 0)
})

test('a programmatic command is validated whole up front and OCR clicks keep their approval', async () => {
  const { session, performed } = make(
    {
      locate: async ({ gesture, label }) => ({ ...clickAt, name: gesture, [textTarget]: label }),
    },
    { desktop: true, mode: 'vision', shortcuts: false },
  )
  assert.throws(() => session.startLocalCommand('scroll down then click "Save"'), /local OCR/)
  assert.throws(() => session.startLocalCommand(Array(9).fill('scroll down').join(' then ')), /8/)
  Object.assign(session.config, { readText: true, marksOnly: true })
  assert.throws(() => session.startLocalCommand('circle "Title" then click "Save"'), /Marks only/)
  assert.strictEqual(performed.length, 0)
  await session.startLocalCommand('circle "Title"')
  assert.strictEqual(performed[0].name, 'mark')
  session.config.marksOnly = false
  const run = session.startLocalCommand('click "Save"')
  await Promise.resolve()
  expectPhase(session, 'review')
  assert.strictEqual(performed.length, 1)
  session.answerReview(session.state.id, true)
  await run
  assert.strictEqual(performed[1][textTarget], 'Save')
  expectPhase(session, 'done')
})

test('the action protocol is closed: bounds, characters and tool names are enforced', () => {
  assert.deepStrictEqual(readAction({ ...clickAt, eval: 'bad' }), clickAt)
  const malformed = [
    { ...clickAt, x: -1 },
    { ...clickAt, y: Infinity },
    { ...clickAt, x: '123' },
    { name: 'key', key: 'primary+q' },
    { name: 'type', text: 'hello\nthere' },
    { name: 'exec' },
    { name: 'wait', ms: 99999 },
    {
      name: 'draw',
      points: [
        [0, 0],
        [9, 1001],
      ],
    },
  ]
  for (const bad of malformed) assert.throws(() => readAction(bad))
  assert.throws(() => readReply(JSON.stringify({ actions: [doneOk, clickAt] })))
  assert.throws(() => readReply(JSON.stringify({ actions: Array(9).fill(clickAt) })))
  assert.deepStrictEqual(readReply('```json\n{"actions":[{"name":"done","text":"OK"}]}\n```'), [doneOk])
  const offscreen = { x: -1500, y: 40, width: 1500, height: 920 }
  assert.deepStrictEqual(toScreenPoint({ x: 1000, y: 1000 }, offscreen), { x: -1, y: 959 })
})

test('planOffline understands basic commands, colors and practice anchors', () => {
  assert.deepStrictEqual(planOffline('click 30,40')[0], clickAt)
  assert.deepStrictEqual(planOffline('click 30,40 then type Ocean')[1], { name: 'type', text: 'Ocean' })
  assert.deepStrictEqual(planOffline('draw a green arrow 200,450 720,280')[0], {
    name: 'arrow',
    x: 200,
    y: 450,
    x2: 720,
    y2: 280,
    color: 'green',
  })
  for (const color of ['white', 'black']) {
    assert.deepStrictEqual(planOffline(`circle 500,500 ${color} Title`)[0].color, color)
  }
  const spots = {
    jungle: { x: 240, y: 880, width: 60, height: 32 },
    name: { x: 300, y: 350 },
  }
  assert.deepStrictEqual(planOffline('Use jungle', spots)[0], { name: 'click', x: 240, y: 880 })
  const rename = planOffline('change the name to 12,34', spots)
  assert.deepStrictEqual(
    rename.map((a) => a.name),
    ['click', 'key', 'type', 'done'],
  )
  assert.strictEqual(rename[2].text, '12,34')
  assert.throws(() => planOffline('unknown action green 200,450', spots))
  assert.throws(() => planOffline('press', {}))
})

test('arrow commands keep both ends and color; quoted text and whole-command checks hold', () => {
  const spots = { jungle: { x: 200, y: 800 }, name: { x: 300, y: 200 } }
  const arrows = [
    ['draw a white arrow from 10,20 to 30,40', 'white'],
    ['black arrow 10,20 30,40', 'black'],
  ]
  for (const [said, color] of arrows) {
    assert.deepStrictEqual(planOffline(said, spots)[0], {
      name: 'arrow',
      x: 10,
      y: 20,
      x2: 30,
      y2: 40,
      color,
    })
  }
  assert.strictEqual(
    planOffline('change the name to “arrow 10,20 30,40”', spots)[2].text,
    'arrow 10,20 30,40',
  )
  assert.strictEqual(planOffline('mark 500,500 Whiteboard')[0].color, 'clay')
  assert.strictEqual(planOffline('circle 500,500 blank area')[0].color, 'clay')
  const invalid = [
    'narrow 10,20 30,40 then click 500,500',
    'draw a green arrow 10,20 30,40 50,60',
    'draw red arrow 10,20 1010,40',
  ]
  for (const said of invalid) {
    assert.throws(() => planOffline(said))
    assert.throws(() => planOffline(said, spots))
  }
})

test('a replaced request keeps its inference result from acting, even if abort is ignored', async () => {
  const slow = Promise.withResolvers()
  const { session, performed } = make(
    { plan: ({ goal }) => (goal === 'slow' ? slow.promise : [doneOk]) },
    { mode: 'vision' },
  )
  const stale = session.startTask('slow')
  await session.startTask('fast')
  slow.resolve([clickAt, doneOk])
  await stale
  assert.strictEqual(session.state.text, 'OK')
  assert.strictEqual(performed.length, 0)
  assert.strictEqual(session.memory[0].goal, 'slow')
})

test('corrections, typed or spoken, extend the first request and replace earlier corrections', async () => {
  const calls = []
  const { session, performed } = make(
    {
      plan(task, signal) {
        const reply = Promise.withResolvers()
        calls.push({ task, signal, reply })
        return reply.promise
      },
    },
    { mode: 'vision', acceptsCorrections: true },
  )
  const original = 'Choose the morning slot, enter the title “Workshop” and prepare to save'
  const fix1 = 'the evening slot, same title, do not save yet'
  const fix2 = 'the afternoon slot'
  const first = session.startTask(original)
  const spoken = session.startTask(`revise: ${fix1}`, { voice: true })
  session.handOver()
  const typed = session.startTask(`revise: ${fix2}`)

  assert.strictEqual(calls[0].task.goal, original)
  assert.deepStrictEqual(calls[1].task.goal, { firstRequest: original, revisions: [fix1] })
  assert.strictEqual(calls[1].task.voice, true)
  const finalGoal = { firstRequest: original, revisions: [fix1, fix2] }
  assert.deepStrictEqual(calls[2].task.goal, finalGoal)
  assert.deepStrictEqual(calls[2].task.memory, [])
  assert.strictEqual(calls[2].task.rounds, 1)

  for (const { signal, reply } of calls.slice(0, 2)) {
    assert.ok(signal.aborted)
    reply.resolve([clickAt, doneOk])
  }
  await Promise.all([first, spoken])
  expectPhase(session, 'thinking')
  assert.strictEqual(session.state.text, fix2)
  calls[2].reply.resolve([doneOk])
  await typed
  assert.strictEqual(performed.length, 0)
  assert.deepStrictEqual(session.memory[0].goal, finalGoal)
  await session.startTask('Revise: save the result')
  assert.match(session.state.text, /original window/)
  assert.strictEqual(calls.length, 3)
})

test('a correction voids the earlier approval and asks again', async () => {
  const replacement = { name: 'click', x: 700, y: 800 }
  const saveClick = { ...clickAt, review: 'Save the booking' }
  const { session, performed } = make(
    {
      plan({ goal, rounds, observe }) {
        observe({ hash: String(rounds) })
        if (rounds > 1) return [doneOk]
        return [typeof goal === 'object' ? replacement : saveClick]
      },
    },
    { desktop: true, mode: 'vision', acceptsCorrections: true, autoApprove: false },
  )
  const first = session.startTask('Save the booking')
  await turn()
  expectPhase(session, 'review')
  const oldId = session.state.id
  const revised = session.startTask('Revise: select the evening slot and leave the draft unsaved.')
  await turn()
  expectPhase(session, 'review')
  assert.notStrictEqual(session.state.id, oldId)
  session.answerReview(oldId, true)
  await first
  assert.strictEqual(performed.length, 0)
  session.answerReview(session.state.id, true)
  await revised
  assert.deepStrictEqual(performed, [replacement])
  expectPhase(session, 'done')
})

test('a correction cannot carry its context to a different desktop window', async () => {
  const pending = Promise.withResolvers()
  let windowId = 'booking'
  const { session, performed } = make(
    { currentFocusId: () => windowId, plan: () => pending.promise },
    { desktop: true, mode: 'vision', acceptsCorrections: true },
  )
  const first = session.startTask('Select a seat')
  session.handOver()
  windowId = 'mail'
  await session.startTask('Revise the current task: choose the evening session')
  expectPhase(session, 'error')
  assert.match(session.state.text, /original window/)
  pending.resolve([clickAt])
  await first
  assert.strictEqual(performed.length, 0)
})

test('a quoted title that happens to mention "same title" is a brand-new instruction', async () => {
  const pending = Promise.withResolvers()
  const quoted = 'change it to 「Valley, same title, set off again」'
  const { session } = make(
    { plan: ({ goal }) => (goal === 'Configure the ship' ? pending.promise : [doneOk]) },
    { mode: 'vision', acceptsCorrections: true },
  )
  const first = session.startTask('Configure the ship')
  await session.startTask(quoted)
  pending.resolve([clickAt])
  await first
  assert.strictEqual(session.memory[1].goal, quoted)
})

test('an approval answers one action of one request only', async () => {
  const { session, performed } = make({}, { desktop: true })
  const older = session.startTask('click 30,40')
  const olderId = session.state.id
  expectPhase(session, 'review')
  const newer = session.startTask('type safe')
  session.answerReview(olderId, true)
  await older
  expectPhase(session, 'review')
  assert.strictEqual(performed.length, 0)
  session.answerReview(session.state.id, true)
  await newer
  assert.deepStrictEqual(performed, [{ name: 'type', text: 'safe' }])
  const quick = { desktop: true, skipReview: true }
  assert.strictEqual(wantsApproval({ ...clickAt, review: 'Confirm' }, quick), true)
  assert.strictEqual(wantsApproval({ name: 'key', key: 'enter' }, quick), true)
})

test('a takeover aborts what is running and the resumed task re-observes first', async () => {
  let plans = 0
  const { session, performed } = make(
    { plan: () => (++plans === 1 ? [{ name: 'wait', ms: 2000 }, clickAt] : [doneOk]) },
    { mode: 'vision' },
  )
  const run = session.startTask('new goal')
  await turn()
  expectPhase(session, 'running')
  session.handOver()
  await run
  expectPhase(session, 'paused')
  await session.continueTask()
  assert.strictEqual(performed.length, 0)
  assert.strictEqual(plans, 2)
  expectPhase(session, 'done')
})

test('guide mode rejects the whole plan if any step is not an annotation', async () => {
  const { session, performed } = make(
    { plan: () => [{ name: 'mark', x: 20, y: 20 }, clickAt, doneOk] },
    { mode: 'vision', marksOnly: true },
  )
  await session.startTask('mark')
  expectPhase(session, 'error')
  assert.strictEqual(performed.length, 0)
})

test('Escape: one press stops and voids the review; two within a second exit', async () => {
  let exited = 0
  const { session, performed } = make({ exit: () => exited++ }, { desktop: true })
  const run = session.startTask('click 30,40')
  const reviewId = session.state.id
  session.pressEscape(0)
  session.answerReview(reviewId, true)
  await run
  session.pressEscape(1001)
  assert.strictEqual(exited, 0)
  session.pressEscape(1600)
  assert.strictEqual(exited, 1)
  assert.strictEqual(performed.length, 0)
})

test('memory keeps four tasks, can be cleared, and holds no screens', async () => {
  const { session } = make()
  for (let i = 0; i < 7; i++) await session.startTask(`click 30,${i}`)
  assert.strictEqual(session.memory.length, 4)
  session.forgetHistory()
  assert.strictEqual(session.memory.length, 0)
})

test('stopping rejects a pending wait so the next click never fires', async () => {
  const { session, performed } = make()
  const run = session.startTask('wait 1000; click 30,40')
  session.stopTask()
  await run
  assert.strictEqual(performed.length, 0)
  const aborted = new AbortController()
  aborted.abort()
  assert.throws(() => pause(10, aborted.signal))
})

test('a model batch that edits a field twice is cut off before the repeat', async () => {
  const typeSample = { name: 'type', text: 'sample' }
  const { session, performed } = make({ plan: () => [clickAt, typeSample] }, { mode: 'vision' })
  await session.startTask('fill a field')
  expectPhase(session, 'error')
  assert.match(session.state.text, /Repeated action/)
  assert.deepStrictEqual(performed, [clickAt, typeSample])
})

const badOfflineCommands = [
  'scroll down if the menu is open',
  'click 500,500 if the menu is open',
  'click 500,500 or 300,300',
  'scroll down; click 200,400 now',
  'click 500,500 then cancel',
  'click -4,10',
]
for (const shortcuts of [true, false]) {
  for (const skipReview of [true, false]) {
    test(`offline fallback refuses conditional or malformed text (shortcuts=${shortcuts}, skipReview=${skipReview})`, async () => {
      const { session, performed, phases } = make(
        {},
        { desktop: true, readText: true, shortcuts, skipReview },
      )
      for (const said of badOfflineCommands) {
        await session.startTask(said)
        assert.ok(['idle', 'error'].includes(session.state.phase), said)
        assert.deepStrictEqual(performed, [], said)
        assert.strictEqual(reviewCount(phases), 0, said)
      }
    })
  }
}

test('a withdrawal drops older reviews, and quoted words are text rather than commands', async () => {
  const { session, performed } = make({}, { desktop: true })
  const older = session.startTask('click 100,100')
  const olderId = session.state.id
  await session.startTask('click 500,500, never mind, do not click')
  session.answerReview(olderId, true)
  await older
  expectPhase(session, 'idle')
  assert.strictEqual(performed.length, 0)
  const run = session.startTask('type "wait; then cancel if needed"')
  expectPhase(session, 'review')
  session.answerReview(session.state.id, true)
  await run
  assert.deepStrictEqual(performed.pop(), { name: 'type', text: 'wait; then cancel if needed' })
})

test('planOffline keeps practice-page suggestions and chained commands intact', () => {
  const spots = { jungle: { x: 10, y: 20 }, name: { x: 40, y: 50 } }
  assert.deepStrictEqual(planOffline('Use jungle', spots)[0], { name: 'click', ...spots.jungle })
  assert.strictEqual(planOffline('fly to jungle then name the ship The Summit', spots)[3].text, 'The Summit')
  assert.deepStrictEqual(planOffline('move 10,20; wait 200; drag 10,20 to 30,40').slice(0, -1), [
    { name: 'move', x: 10, y: 20 },
    { name: 'wait', ms: 200 },
    { name: 'drag', x: 10, y: 20, x2: 30, y2: 40 },
  ])
})

test('an explicit wait is the only delay before the next look', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let looks = 0
  const { session } = make(
    { plan: () => (++looks === 1 ? [{ name: 'wait', ms: 100 }] : [doneOk]) },
    { mode: 'vision' },
  )
  const run = session.startTask('observe again')
  await turn()
  t.mock.timers.tick(99)
  await turn()
  assert.strictEqual(looks, 1)
  t.mock.timers.tick(1)
  await turn()
  assert.strictEqual(looks, 2)
  await run
  expectPhase(session, 'done')
})

const approvalEndings = {
  move: { phase: 'error', sent: 0, recheck: 1 },
  takeover: { phase: 'paused', sent: 0, recheck: 1 },
  deny: { phase: 'idle', sent: 0, recheck: 0 },
  approve: { phase: 'done', sent: 1, recheck: 1 },
}
for (const [ending, want] of Object.entries(approvalEndings)) {
  test(`voice-continuous approval stays tied to fresh evidence until dispatch (${ending})`, async () => {
    const evidence = Object.freeze({ width: 64 })
    const gate = Promise.withResolvers()
    let rechecks = 0
    const { session, performed } = make(
      {
        currentFocusId: () => 2,
        async plan(task) {
          await task.observeChange(async () => String(task.rounds), String)
          if (task.history.length) return [doneOk]
          task.saveEvidence(evidence)
          return [clickAt]
        },
        async lookAgain(before, proposal) {
          rechecks += 1
          assert.strictEqual(before, evidence)
          assert.strictEqual(proposal.name, 'click')
          if (ending === 'move') throw Error('The target changed')
          await gate.promise
        },
      },
      { desktop: true, mode: 'vision', pace: 'fast', autoApprove: false, stepwise: true },
    )
    const run = session.startTask('Click Lava', { voice: true, flow: {} })
    await turn()
    expectPhase(session, 'review')
    const reviewId = session.state.id
    session.answerReview(reviewId, ending !== 'deny')
    await turn()
    assert.strictEqual(performed.length, 0)
    if (ending === 'takeover') session.handOver()
    gate.resolve()
    await run
    session.answerReview(reviewId, true)
    assert.strictEqual(rechecks, want.recheck)
    assert.strictEqual(performed.length, want.sent)
    expectPhase(session, want.phase)
  })
}

test('after an early prefix the finished sentence is what memory stores', async () => {
  const flow = { closingText: 'Click Lava then click Help' }
  const { session } = make(
    {
      async plan(task) {
        task.adoptGoal(flow.closingText)
        return [doneOk]
      },
    },
    { mode: 'vision', clickCheck: 'dual', stepwise: true },
  )
  await session.startTask('Click Lava', { voice: true, flow })
  assert.strictEqual(session.memory[0].goal, flow.closingText)
})

test('a takeover before the first dispatch lets resume review the same field edit again', async () => {
  const typeSample = { name: 'type', text: 'sample' }
  const { session, performed } = make(
    {
      plan({ observe, rounds, history }) {
        observe({ hash: String(rounds) })
        return history.length ? [doneOk] : [clickAt, typeSample]
      },
    },
    { mode: 'vision', desktop: true, autoApprove: false },
  )
  const first = session.startTask('fill a field')
  await turn()
  expectPhase(session, 'review')
  const oldId = session.state.id
  session.handOver()
  await first
  const resumed = session.continueTask()
  await turn()
  expectPhase(session, 'review')
  assert.notStrictEqual(session.state.id, oldId)
  assert.strictEqual(session.task.frame, '2')
  session.answerReview(oldId, true)
  await turn()
  assert.strictEqual(performed.length, 0)
  session.answerReview(session.state.id, true)
  await turn()
  assert.deepStrictEqual(performed, [clickAt])
  expectPhase(session, 'review')
  session.answerReview(session.state.id, true)
  await resumed
  expectPhase(session, 'done')
  assert.deepStrictEqual(performed, [clickAt, typeSample])
})

test('a takeover between two approvals still prevents replaying a half-done edit', async () => {
  const selectAll = { name: 'key', key: 'primary+a' }
  const { session, performed } = make(
    { plan: () => [selectAll, { name: 'type', text: 'sample' }] },
    { mode: 'vision', desktop: true },
  )
  const first = session.startTask('replace the field')
  await turn()
  session.answerReview(session.state.id, true)
  await turn()
  expectPhase(session, 'review')
  session.handOver()
  await first
  const resumed = session.continueTask()
  await turn()
  expectPhase(session, 'error')
  assert.match(session.state.text, /Repeated action/)
  await resumed
  assert.deepStrictEqual(performed, [selectAll])
})

const nearTwin = { ...clickAt, x: 34, y: 35 }
const farClick = { ...clickAt, x: 80 }
const repeatCases = [
  ['twice in one batch', [[clickAt, clickAt]], [clickAt]],
  ['across two batches', [[clickAt], [nearTwin, farClick]], [clickAt]],
  ['after another click', [[clickAt, farClick], [nearTwin]], [clickAt, farClick]],
  [
    'after a wait and two other clicks',
    [[clickAt, farClick, { ...clickAt, x: 130 }, { name: 'wait', ms: 50 }, nearTwin]],
    [clickAt, farClick, { ...clickAt, x: 130 }],
  ],
]
for (const [label, batches, expected] of repeatCases) {
  test(`a second nearby model click is blocked before review: ${label}`, async () => {
    const { session, performed, phases } = make(
      { plan: ({ rounds }) => batches[rounds - 1] ?? [doneOk] },
      { mode: 'vision', desktop: true, skipReview: true },
    )
    await session.startTask('Choose nearby seats')
    expectPhase(session, 'error')
    assert.match(session.state.text, /Repeated action/)
    assert.deepStrictEqual(performed, expected)
    assert.strictEqual(reviewCount(phases), 0)
  })
}

test('two reviewed OCR clicks at one spot stay distinct by label', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const start = { ...clickAt, review: 'OCR · Start', [textTarget]: 'Start' }
  const finish = { ...clickAt, review: 'OCR · Finish', [textTarget]: 'Finish' }
  const { session, performed, phases } = make(
    { plan: ({ rounds }) => [[start], [finish], [start]][rounds - 1] },
    { mode: 'vision', desktop: true, skipReview: true },
  )
  const run = session.startTask('Start then finish')
  await turn()
  assert.strictEqual(session.state.review, start.review)
  session.answerReview(session.state.id, true)
  await turn()
  t.mock.timers.tick(160)
  await turn()
  assert.strictEqual(session.state.review, finish.review)
  session.answerReview(session.state.id, true)
  await turn()
  t.mock.timers.tick(160)
  await run
  expectPhase(session, 'error')
  assert.deepStrictEqual(performed, [start, finish])
  assert.strictEqual(reviewCount(phases), 2)
})

test('deliberate local repeats and fresh model requests may click the same target again', async () => {
  const { session, performed } = make({
    plan({ rounds, observe }) {
      observe({ hash: String(rounds) })
      return rounds === 1 ? [clickAt] : [doneOk]
    },
  })
  await session.startTask('click 30,40 then click 30,40')
  expectPhase(session, 'done')
  session.config.mode = 'vision'
  for (const said of ['Turn the light on', 'Turn the light off']) {
    await session.startTask(said)
    expectPhase(session, 'done')
  }
  assert.deepStrictEqual(performed, [clickAt, clickAt, clickAt, clickAt])
})

test('an action plus "done" forces a new look; fast clicks settle for 80 ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lookLog = []
  const { session, performed } = make(
    {
      plan(task) {
        const frame = `frame/${task.rounds}`
        lookLog.push([task.unchanged('frame/1'), task.unchanged(frame)])
        task.observe({ hash: frame })
        return task.rounds === 1 ? [clickAt, { name: 'done', text: 'not yet' }] : [doneOk]
      },
    },
    { mode: 'vision', pace: 'fast' },
  )
  const run = session.startTask('apply change')
  await turn()
  t.mock.timers.tick(79)
  await turn()
  expectPhase(session, 'running')
  assert.deepStrictEqual(performed, [clickAt])
  t.mock.timers.tick(1)
  await run
  assert.deepStrictEqual(lookLog, [
    [false, false],
    [true, false],
  ])
  assert.strictEqual(session.state.text, doneOk.text)
  assert.strictEqual(session.memory[0].result, doneOk.text)
  assert.doesNotMatch(JSON.stringify([session.memory, session.state]), /frame\//)
})

for (const followup of [undefined, 'same']) {
  test(`success cannot be claimed without a changed screen (follow-up evidence: ${followup ?? 'none'})`, async () => {
    const { session, performed } = make(
      {
        plan({ rounds, observe }) {
          if (rounds === 1 || followup) observe({ hash: 'same' })
          if (rounds === 1) return [clickAt, { name: 'wait', ms: 50 }, doneOk]
          return rounds === 2 ? [{ name: 'wait', ms: 50 }] : [doneOk]
        },
      },
      { mode: 'vision' },
    )
    await session.startTask('apply change')
    expectPhase(session, 'error')
    assert.match(session.state.text, /Could not (?:confirm|verify)|No visible change/)
    assert.deepStrictEqual(performed, [clickAt])
    assert.strictEqual(session.memory.length, 0)
  })
}

test('claiming a desktop success without proof is an error; a question may simply be answered', async () => {
  const cases = [
    ['Please open settings', [{ name: 'done', text: 'Opened settings.' }], 'error'],
    ['Open settings?', [{ name: 'done', text: 'Done' }], 'done'],
  ]
  for (const [goal, plan, phase] of cases) {
    const { session } = make({ plan: () => plan }, { mode: 'vision', desktop: true })
    await session.startTask(goal)
    expectPhase(session, phase, goal)
  }
})

test('a takeover while input is going out cannot replay it on resume', async () => {
  const gate = Promise.withResolvers()
  let sent = 0
  const { session } = make(
    {
      plan: () => [clickAt, doneOk],
      carryOut: () => {
        sent += 1
        return gate.promise
      },
    },
    { mode: 'vision' },
  )
  const run = session.startTask('select')
  await turn()
  session.handOver()
  gate.resolve()
  await run
  await session.continueTask()
  expectPhase(session, 'idle')
  assert.strictEqual(sent, 1)
  assert.match(session.state.text, /interrupted/)
})

test('a takeover while re-observing cannot turn an outdated confirmation into a second click', async () => {
  const gate = Promise.withResolvers()
  const secondLook = Promise.withResolvers()
  const { session, performed } = make(
    {
      async plan({ rounds, observe }) {
        if (rounds === 2) {
          secondLook.resolve()
          await gate.promise
        }
        observe({ hash: String(rounds) })
        return rounds === 2 ? [doneOk] : [clickAt]
      },
    },
    { mode: 'vision' },
  )
  const run = session.startTask('select')
  await secondLook.promise
  session.handOver()
  const resumed = session.continueTask()
  gate.resolve()
  await Promise.all([run, resumed])
  expectPhase(session, 'error')
  assert.match(session.state.text, /Repeated action/)
  assert.deepStrictEqual(performed, [clickAt])
})

test('a planner that never gave a before-frame cannot claim its change worked', async () => {
  const { session, performed } = make(
    { plan: ({ rounds }) => (rounds === 1 ? [clickAt, doneOk] : [doneOk]) },
    { mode: 'vision' },
  )
  await session.startTask('pick a seat')
  expectPhase(session, 'error')
  assert.match(session.state.text, /Could not (?:confirm|verify)|No visible change/)
  assert.deepStrictEqual(performed, [clickAt])
})

const typedText = { name: 'type', text: 'Test field' }
const selectAllKey = { name: 'key', key: 'primary+a' }
const retypeCases = [
  ['after a wait', [typedText, { name: 'wait', ms: 50 }, typedText], [typedText]],
  ['after select-all', [selectAllKey, typedText], [selectAllKey, typedText]],
]
for (const [label, plan, expected] of retypeCases) {
  test(`typing the same text twice is blocked ${label}`, async () => {
    const { session, performed } = make({ plan: () => plan }, { mode: 'vision' })
    await session.startTask('replace field')
    expectPhase(session, 'error')
    assert.match(session.state.text, /Repeated action/)
    assert.deepStrictEqual(performed, expected)
  })
}

// A desktop session in dual-check mode whose visual answer is held back, so a
// test can deliver the human and visual decisions in any order.
function dualRig(targets = [clickAt]) {
  const visual = []
  const base = make(
    {
      async plan(task) {
        await task.observeChange(async () => String(task.rounds), String)
        const next = targets[task.history.length]
        if (!next) return [doneOk]
        task.setClickReviewer((proposal, signal) => {
          const gate = Promise.withResolvers()
          visual.push({ proposal, signal, ...gate })
          return gate.promise
        })
        return [next]
      },
    },
    // Fast clicks and auto-approve must not skip either decision here.
    {
      desktop: true,
      mode: 'vision',
      clickCheck: 'dual',
      shortcuts: false,
      skipReview: true,
      autoApprove: true,
    },
  )
  return { ...base, visual }
}

for (const humanFirst of [true, false]) {
  test(`dual check needs both answers, ${humanFirst ? 'person first' : 'visual first'}`, async () => {
    const { session, performed, visual } = dualRig()
    const run = session.startTask('Click Lava')
    await turn()
    expectPhase(session, 'review')
    assert.strictEqual(session.state.approveInMs, 0)
    assert.strictEqual(visual.length, 1)
    assert.deepStrictEqual(visual[0].proposal, clickAt)
    const { id } = session.state
    if (humanFirst) session.answerReview(id, true)
    else visual[0].resolve()
    await turn()
    assert.strictEqual(performed.length, 0)
    expectPhase(session, humanFirst ? 'thinking' : 'review')
    if (humanFirst) visual[0].resolve()
    else session.answerReview(id, true)
    await run
    expectPhase(session, 'done')
    assert.deepStrictEqual(performed, [clickAt])
  })
}

for (const approvedFirst of [false, true]) {
  test(`a failed visual check cancels the click (${approvedFirst ? 'after' : 'before'} approval)`, async () => {
    const { session, performed, visual } = dualRig()
    const run = session.startTask('Click Lava')
    await turn()
    const { id } = session.state
    if (approvedFirst) {
      session.answerReview(id, true)
      await turn()
    }
    const message = approvedFirst
      ? 'Visual check incomplete. Click cancelled.'
      : 'The two target locations disagree. Click cancelled.'
    visual[0].reject(Error(message))
    await run
    session.answerReview(id, true)
    await turn()
    expectPhase(session, 'error')
    assert.strictEqual(session.state.text, message)
    assert.strictEqual(session.approval, null)
    assert.strictEqual(performed.length, 0)
  })
}

test('declining aborts the visual check, and a late match cannot overrule that', async () => {
  const { session, performed, visual } = dualRig()
  const run = session.startTask('Click Lava')
  await turn()
  const { id } = session.state
  session.answerReview(id, false)
  assert.ok(visual[0].signal.aborted)
  visual[0].resolve()
  session.answerReview(id, true)
  await run
  expectPhase(session, 'idle')
  assert.strictEqual(performed.length, 0)
})

test('a takeover revokes an approved click; after resume both decisions are needed again', async () => {
  const { session, performed, visual } = dualRig()
  const first = session.startTask('Click Lava')
  await turn()
  const oldId = session.state.id
  session.answerReview(oldId, true)
  await turn()
  session.handOver()
  expectPhase(session, 'paused')
  assert.ok(visual[0].signal.aborted)
  const resumed = session.continueTask()
  await turn()
  const newId = session.state.id
  assert.notStrictEqual(newId, oldId)
  assert.strictEqual(visual.length, 2)
  visual[0].resolve()
  await first
  session.answerReview(oldId, true)
  visual[1].resolve()
  await turn()
  expectPhase(session, 'review')
  assert.strictEqual(performed.length, 0)
  session.answerReview(newId, true)
  await resumed
  assert.deepStrictEqual(performed, [clickAt])
})

test('approving the first click never pre-approves the second round', async () => {
  const second = { ...clickAt, x: 360 }
  const { session, performed, visual } = dualRig([clickAt, second])
  const run = session.startTask('Click Lava then click Help')
  await turn()
  const firstId = session.state.id
  session.answerReview(firstId, true)
  visual[0].resolve()
  await turn()
  const secondId = session.state.id
  assert.notStrictEqual(secondId, firstId)
  assert.deepStrictEqual(visual[1].proposal, second)
  visual[1].resolve()
  session.answerReview(firstId, true)
  await turn()
  expectPhase(session, 'review')
  assert.deepStrictEqual(performed, [clickAt])
  session.answerReview(secondId, true)
  await run
  assert.deepStrictEqual(performed, [clickAt, second])
})

for (const name of ['click', 'doubleClick', 'rightClick']) {
  test(`dual mode with no visual reviewer fails closed before asking about ${name}`, async () => {
    const { session, performed, phases } = make(
      { plan: () => [{ ...clickAt, name }] },
      { desktop: true, mode: 'vision', clickCheck: 'dual', shortcuts: false },
    )
    await session.startTask('Click Lava')
    expectPhase(session, 'error')
    assert.match(session.state.text, /Visual check incomplete/)
    assert.strictEqual(reviewCount(phases), 0)
    assert.strictEqual(performed.length, 0)
  })
}

test('predictable steps run from one look, and a stray window in front does not end the task', async () => {
  let frontWindow = 1
  let looks = 0
  const refocused = []
  const script = [
    { name: 'openApp', app: 'WhatsApp' },
    { name: 'key', key: 'primary+f' },
    { name: 'type', text: 'Rina' },
    { name: 'click', x: 100, y: 200, label: 'Rina' },
  ]
  const play = async (config) => {
    looks = 0
    frontWindow = 1
    const { session, performed } = make(
      {
        keepsGoing: () => true,
        focusedApp: () => 'net.whatsapp.WhatsApp',
        currentFocusId: () => frontWindow,
        regainFocus: async (id) => {
          refocused.push(id)
          frontWindow = id
        },
        carryOut(a) {
          performed.push(a)
          if (a.name === 'openApp') frontWindow = 2
          // the person clicks elsewhere right after the shortcut
          if (a.name === 'key') frontWindow = 9
        },
        async plan(task) {
          looks += 1
          await task.observeChange(
            async () => looks,
            (v) => v,
          )
          return looks === 1 ? structuredClone(script) : [{ name: 'done', text: 'Found' }]
        },
      },
      { desktop: true, mode: 'vision', shortcuts: false, pace: 'fast', ...config },
    )
    const run = session.startTask('Find Rina in WhatsApp')
    if (!config.skipReview) {
      await pause(5, idle())
      session.answerReview(session.state.id, true)
    }
    await run
    return { names: performed.map((a) => a.name), session }
  }
  const unattended = await play({ skipReview: true })
  assert.deepStrictEqual(unattended.names, ['openApp', 'key', 'type'])
  assert.strictEqual(unattended.session.state.text, 'Found')
  assert.strictEqual(looks, 2)
  assert.deepStrictEqual(refocused, [2])
  // When each step is approved, each also gets its own look.
  assert.deepStrictEqual((await play({ skipReview: false })).names, ['openApp'])
})

test('a repeated series is approved once, numbers its text and stops if its window vanishes', async () => {
  let windowId = 5
  let visible = true
  const steps = [
    { ...clickAt, label: 'Message' },
    { name: 'type', text: 'Test {n}', enter: true },
  ]
  const spot = { x: 10, y: 20 }
  const { session, performed, phases } = make(
    {
      keepsGoing: () => true,
      focusedApp: () => 'com.google.Chrome',
      currentFocusId: () => windowId,
      regainFocus: async (id) => (windowId = id),
      rememberPlace: async (p) => p,
      samePlace: (before, now) => visible && before.x === spot.x && now.y === spot.y,
    },
    { desktop: true, mode: 'vision', skipReview: true },
  )
  const badRepeats = [
    { times: 1, seconds: 30, keep: spot },
    { times: 13, seconds: 30, keep: spot },
    { times: 2, seconds: 1, keep: spot },
    { times: 2, seconds: 30 },
  ]
  for (const repeat of badRepeats) assert.throws(() => session.startActions(steps, 'Send', repeat))
  const series = session.startActions(steps, 'Send to Rina', { times: 2, seconds: 5, keep: spot })
  expectPhase(session, 'review')
  assert.strictEqual(session.state.text, 'Send to Rina')
  assert.match(session.state.review, /“Test 1” to “Test 2”, 2 times, one every 5 seconds/)
  assert.strictEqual(performed.length, 0)
  session.answerReview(session.state.id, true)
  await pause(50, idle())
  const labels = () => performed.map((a) => a.text ?? a.name)
  assert.deepStrictEqual(labels(), ['click', 'Test 1'])
  windowId = 9
  await series
  assert.deepStrictEqual(labels(), ['click', 'Test 1', 'click', 'Test 2'])
  assert.strictEqual(windowId, 5)
  assert.strictEqual(reviewCount(phases), 1)
  expectPhase(session, 'done')

  performed.length = 0
  visible = false
  const lost = session.startActions(steps, 'Send to Rina', { times: 2, seconds: 5, keep: spot })
  session.answerReview(session.state.id, true)
  await lost
  expectPhase(session, 'error')
  assert.strictEqual(performed.length, 0)
})

const chatYes = [
  ['com.google.Chrome', 'done', 1],
  ['com.apple.Terminal', 'review', 0],
]
for (const [app, phase, sent] of chatYes) {
  test(`a "yes" from chat runs prepared steps in ${app.split('.').pop()} (${phase})`, async () => {
    const { session, performed } = make(
      { currentFocusId: () => 1, focusedApp: () => app },
      { desktop: true, mode: 'vision', skipReview: true },
    )
    const steps = [{ name: 'type', text: 'hello', enter: true, review: 'Sends a message' }]
    const run = session.startActions(steps, 'Send a message', undefined, true)
    if (phase === 'done') await run
    else await pause(20, idle())
    expectPhase(session, phase)
    assert.strictEqual(performed.length, sent)
    session.stopTask()
    // Without the chat consent the same steps wait for a decision.
    void session.startActions(steps, 'Send a message')
    expectPhase(session, 'review')
    session.stopTask()
  })
}

const sendPhrases = [
  ['Send Rina a message', true, 'com.google.Chrome', false],
  ['Send Rina a message', false, 'com.google.Chrome', true],
  ['Open Facebook', true, 'com.google.Chrome', true],
  ['Send the command', true, 'com.apple.Terminal', true],
]
for (const [goal, enabled, app, asks] of sendPhrases) {
  test(`asking to send counts as approval only when enabled and requested: "${goal}", enabled=${enabled}, ${app.split('.').pop()}`, async () => {
    let looks = 0
    const { session, performed } = make(
      {
        currentFocusId: () => 1,
        focusedApp: () => app,
        requestApproves: () => enabled,
        plan: async () =>
          looks++ ? [doneOk] : [{ name: 'type', text: 'hello', enter: true, review: 'Sends a message' }],
      },
      { desktop: true, mode: 'vision', skipReview: true, shortcuts: false },
    )
    void session.startTask(goal)
    await pause(30, idle())
    assert.strictEqual(session.state.phase === 'review', asks)
    assert.strictEqual(performed.length, asks ? 0 : 1)
    session.stopTask()
  })
}

test('the practice-page flight commands work with no model at all', () => {
  const box = (x) => ({ x, y: 100, width: 60, height: 60 })
  const spots = {
    ocean: box(10),
    lava: box(20),
    jungle: box(30),
    name: box(40),
    beacon: box(50),
    reset: box(60),
  }
  const plan = (said) => planOffline(said, spots).slice(0, -1)
  const travel = {
    'Fly to Lava': 20,
    'go to the ocean': 10,
    'Drive to the jungle.': 30,
    'turn on the beacon': 50,
    'start over': 60,
  }
  for (const [said, x] of Object.entries(travel)) {
    assert.deepStrictEqual(plan(said), [{ name: 'click', x, y: 100 }], said)
  }
  const renames = {
    'Name the ship Comet': 'Comet',
    'call my ship “Lava Queen”': 'Lava Queen',
    'change the name to Beacon One': 'Beacon One',
  }
  for (const [said, wanted] of Object.entries(renames)) {
    const [focusClick, , typing] = plan(said)
    assert.strictEqual(focusClick.x, 40, said)
    assert.strictEqual(typing.text, wanted, said)
  }
  const [circle] = plan('Circle the beacon')
  assert.strictEqual(circle.name, 'mark')
  assert.strictEqual(circle.x, 50)
})
