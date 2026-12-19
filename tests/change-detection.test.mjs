import assert from 'node:assert/strict'
import test from 'node:test'
import { DesktopControl } from '../desktop/desktop-control.mjs'
import { textTarget } from '../core/actions.mjs'
import { TaskSession } from '../core/task-session.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const nextTurn = () => new Promise((resolve) => setImmediate(resolve))
const clickA = { name: 'click', x: 230, y: 75 }
const clickB = { name: 'click', x: 560, y: 310 }
const finished = { name: 'done', text: 'All set' }

// Builds a session whose "screen" is a scripted list of frames (or promises)
// and whose model answers with scripted action batches, one per round.
function rig(screens, rounds, overrides = {}) {
  const out = { performed: [], seenFrames: [], stages: [], grabs: 0 }
  const agent = {
    async plan(task) {
      const frame = await task.observeChange(
        () => screens[out.grabs++],
        (sample) => sample,
      )
      out.seenFrames.push(frame)
      return rounds[task.rounds - 1] ?? [finished]
    },
    carryOut: (a) => out.performed.push(a),
    timing: (name) => out.stages.push(name),
    ...overrides,
  }
  out.session = new TaskSession(agent, () => {})
  Object.assign(out.session.config, { mode: 'vision', shortcuts: false, autoApprove: false })
  return out
}

test('the first frame that differs ends the wait, so later plans never use old coordinates', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const screens = ['start', 'popup', 'final']
  const newTarget = { name: 'click', x: 90, y: 640 }
  const r = rig(screens, [
    [clickA, clickB],
    [newTarget, finished],
  ])
  await r.session.startTask('Open the dialog and apply changes')
  expectPhase(r.session, 'done')
  assert.deepStrictEqual(r.performed, [clickA, newTarget])
  assert.deepStrictEqual(r.seenFrames, screens)
  assert.deepStrictEqual(r.stages, ['screenFeedback', 'screenFeedback'])
  assert.doesNotMatch(JSON.stringify(r.session.memory), /start|final":\s*"final/)
})

test('re-sampling is local: identical frames are retried until one differs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const r = rig(['A', 'A', 'B'], [[clickA]])
  const run = r.session.startTask('Pick one')
  await nextTurn()
  assert.strictEqual(r.grabs, 2)
  assert.deepStrictEqual(r.seenFrames, ['A'])
  t.mock.timers.tick(50)
  await run
  assert.deepStrictEqual(r.seenFrames, ['A', 'B'])
  expectPhase(r.session, 'done')
})

test('a screen that never changes blocks even a differently-aimed follow-up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const r = rig(Array(4).fill('A'), [[clickA], [clickB]])
  const run = r.session.startTask('Pick two')
  await nextTurn()
  t.mock.timers.tick(50)
  await nextTurn()
  t.mock.timers.tick(150)
  await run
  assert.strictEqual(r.grabs, 4)
  assert.deepStrictEqual(r.seenFrames, ['A', 'A'])
  assert.deepStrictEqual(r.performed, [clickA])
  expectPhase(r.session, 'error')
  assert.match(r.session.state.text, /No visible change/)
})

test('an edit sequence is run whole and an explicit wait replaces the retry delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const edit = [clickA, { name: 'key', key: 'primary+a' }, { name: 'type', text: 'Fresh start' }]
  const r = rig(['A', 'A'], [[...edit, { name: 'wait', ms: 100 }, clickB]])
  const run = r.session.startTask('Edit a title and wait')
  await nextTurn()
  t.mock.timers.tick(99)
  await nextTurn()
  assert.deepStrictEqual(r.performed, edit)
  assert.strictEqual(r.grabs, 1)
  t.mock.timers.tick(1)
  await run
  assert.strictEqual(r.grabs, 2)
  assert.match(r.session.state.text, /No visible change/)
})

const interruptions = [
  ['stopTask', 'idle'],
  ['handOver', 'paused'],
]
for (const [method, endPhase] of interruptions) {
  test(`${method} while a frame is pending stops inference and input`, async () => {
    const lateFrame = Promise.withResolvers()
    const r = rig(['A', lateFrame.promise], [[clickA], [clickB]])
    const run = r.session.startTask('Pick two')
    await nextTurn()
    r.session[method]()
    lateFrame.resolve('B')
    await run
    assert.deepStrictEqual(r.seenFrames, ['A'])
    assert.deepStrictEqual(r.performed, [clickA])
    expectPhase(r.session, endPhase)
  })
}

for (const cause of ['focus', 'stopTask', 'handOver']) {
  test(`an answered approval is void after ${cause}`, async () => {
    let focusId = 1
    const r = rig(['A'], [[clickA]], { currentFocusId: () => focusId })
    r.session.config.desktop = true
    const run = r.session.startTask('Pick one')
    await nextTurn()
    expectPhase(r.session, 'review')
    r.session.answerReview(r.session.state.id, true)
    if (cause === 'focus') focusId += 1
    else r.session[cause]()
    await run
    assert.strictEqual(r.performed.length, 0)
    if (cause === 'focus') assert.match(r.session.state.text, /target window/)
  })
}

test('a click that brings up another window forces a new frame for that window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let focusId = 1
  const lateFrame = Promise.withResolvers()
  const r = rig(['A', lateFrame.promise, 'B', 'C'], [[clickA], [clickB]], { currentFocusId: () => focusId })
  Object.assign(r.session.config, { desktop: true, skipReview: true })
  const run = r.session.startTask('Open a window and choose a tab')
  await nextTurn()
  focusId += 1
  lateFrame.resolve('outdated')
  await nextTurn()
  t.mock.timers.tick(50)
  await run
  assert.deepStrictEqual(r.seenFrames, ['A', 'B', 'C'])
  assert.deepStrictEqual(r.performed, [clickA, clickB])
  expectPhase(r.session, 'done')
})

test('a hand-over fired from inside a preview leaves no approval open', async () => {
  const holder = {}
  const r = rig(['A'], [[clickA]], { preview: () => holder.session.handOver() })
  holder.session = r.session
  r.session.config.desktop = true
  await r.session.startTask('Choose one')
  expectPhase(r.session, 'paused')
  assert.strictEqual(r.session.approval, null)
  assert.strictEqual(r.performed.length, 0)
})

test('an unknown focus still gates approval; pure marks skip the focus check', async () => {
  let focusId = null
  const r = rig(['A'], [[clickA]], { currentFocusId: () => focusId })
  r.session.config.desktop = true
  const run = r.session.startTask('Pick one')
  await nextTurn()
  expectPhase(r.session, 'review')
  focusId = 2
  r.session.answerReview(r.session.state.id, true)
  await run
  assert.match(r.session.state.text, /target window/)
  assert.strictEqual(r.performed.length, 0)

  const guide = rig(['A'], [[{ ...clickA, name: 'mark' }, finished]], {
    currentFocusId: () => assert.fail('guide should not require desktop focus'),
  })
  Object.assign(guide.session.config, { desktop: true, marksOnly: true })
  await guide.session.startTask('Circle this')
  expectPhase(guide.session, 'done')
  assert.strictEqual(guide.performed[0].name, 'mark')
})

test('after a click moves focus into a text field, typing is replanned and re-approved', async () => {
  let focusId = 1
  const fresh = { name: 'type', text: 'renewed' }
  const r = rig(['pre', 'inside', 'post'], [[clickA, { name: 'type', text: 'outdated' }], [fresh]], {
    currentFocusId: () => focusId,
    carryOut(a) {
      r.performed.push(a)
      if (a.name === 'click') focusId = 2
    },
  })
  Object.assign(r.session.config, { desktop: true, skipReview: true })
  const run = r.session.startTask('Update a title in the second window')
  await nextTurn()
  expectPhase(r.session, 'review')
  assert.match(r.session.state.text, /renewed/)
  assert.deepStrictEqual(r.seenFrames, ['pre', 'inside'])
  assert.deepStrictEqual(r.performed, [clickA])
  r.session.answerReview(r.session.state.id, true)
  await run
  expectPhase(r.session, 'done')
  assert.deepStrictEqual(r.performed, [clickA, fresh])
})

const nativeCases = [
  ['pointer click', clickA],
  ['OCR-located click', { ...clickA, [textTarget]: 'Start' }],
  ['scroll', { ...clickA, name: 'scroll', dy: 10 }],
  ['typing', { name: 'type', text: 'heading' }],
]
for (const [label, action] of nativeCases) {
  test(`focus lost mid-motion blocks the native event: ${label}`, async () => {
    const display = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1200, height: 800 } }
    let focusId = 1
    let pointer = { x: 0, y: 0 }
    const nativeEvents = []
    const driver = {
      sample: () => ({ ...pointer }),
      foreground: () => focusId,
      close() {},
      move(p) {
        pointer = p
        if (!action[textTarget]) focusId = 2
      },
      button: () => nativeEvents.push('button'),
      wheel: () => nativeEvents.push('wheel'),
      type: () => nativeEvents.push('type'),
    }
    const control = new DesktopControl(
      { screen: { getPrimaryDisplay: () => display } },
      { isFocused: () => false, getBounds: () => ({ x: 1, y: 1, width: 10, height: 10 }) },
      {
        locate() {
          focusId = 2
          return action
        },
      },
      () => driver,
    )
    control.restore = async () => {
      focusId = 2
    }
    try {
      const r = rig(['A', 'B'], [[action]], {
        currentFocusId: driver.foreground,
        carryOut: control.carryOut.bind(control),
      })
      r.session.publish = (s) => {
        if (s.phase === 'review') r.session.answerReview(s.id, true)
      }
      Object.assign(r.session.config, { desktop: true, pace: 'fast' })
      await r.session.startTask('Update the window')
      assert.match(r.session.state.text, /target window/)
      assert.strictEqual(nativeEvents.length, 0)
    } finally {
      control.close()
    }
  })
}
