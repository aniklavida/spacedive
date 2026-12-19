import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopControl } from '../desktop/desktop-control.mjs'
import { readAction, approvalReason, describeAction } from '../core/actions.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const names = (rows) => rows.map((r) => r[0])
const FAST = { marksOnly: false, pace: 'fast' }
const idle = () => new AbortController().signal

const screenOf = () => ({
  getPrimaryDisplay: () => ({ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }),
})
const smallPanel = { getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }), isFocused: () => false }

// Builds a DesktopControl around a scripted driver. `world` is the mutable state the
// driver reports; `world.log` collects everything the control asks the driver to do.
function build(t, { driver: extra = {}, callbacks = {} } = {}) {
  let control
  const world = {
    pointer: { x: 200, y: 200, esc: false, typing: false, buttons: 0 },
    front: 14,
    panel: { x: 400, y: 10, width: 200, height: 80 },
    panelFocused: false,
    log: [],
    escCount: 0,
    takeovers: [],
    activations: [],
    closeCount: 0,
  }
  const driver = {
    sample: () => ({ ...world.pointer }),
    foreground: () => world.front,
    activate: (id) => world.activations.push(id),
    move: ({ x, y }) => {
      world.pointer = { ...world.pointer, x, y }
      world.log.push(['move', x, y])
    },
    button: (which, down, at, n) => world.log.push(['button', which, down, at.x, at.y, n]),
    wheel: (dy) => world.log.push(['wheel', dy]),
    key: (k) => world.log.push(['key', k]),
    type: async (text) => world.log.push(['type', text]),
    close: () => void world.closeCount++,
    ...(typeof extra === 'function' ? extra(world, () => control) : extra),
  }
  const panel = {
    getBounds: () => world.panel,
    isFocused: () => world.panelFocused,
    blur: () => {
      world.panelFocused = false
    },
  }
  const events = {
    overlay: (a) => world.log.push(['overlay', a]),
    escape: () => void world.escCount++,
    user: (info) => world.takeovers.push(info),
    fault: (m) => world.log.push(['fault', m]),
    ...callbacks,
  }
  control = new DesktopControl({ screen: screenOf() }, panel, events, () => driver)
  t.after(() => control.close())
  return { world, control, driver }
}

test('a driver whose first sample fails is closed before the constructor throws', () => {
  let closes = 0
  assert.throws(
    () =>
      new DesktopControl({ screen: screenOf() }, smallPanel, { fault() {} }, () => ({
        sample() {
          throw new Error('sample boom')
        },
        close: () => void closes++,
      })),
    /sample boom/,
  )
  assert.equal(closes, 1)
})

test('closing still closes the driver when releasing a held button throws', async () => {
  let closes = 0
  let thrown
  let control
  const stop = new AbortController()
  const spot = { x: 0, y: 0 }
  const driver = {
    sample: () => ({ ...spot, esc: false, typing: false, buttons: 0 }),
    foreground: () => 1,
    button(_which, down) {
      if (!down) throw new Error('release boom')
      // the button is down now: close the control while it is still held
      try {
        control.close()
      } catch (err) {
        thrown = err
      }
      stop.abort(new Error('done'))
    },
    move: (p) => void Object.assign(spot, { x: p.x, y: p.y }),
    close: () => void closes++,
  }
  control = new DesktopControl({ screen: screenOf() }, smallPanel, { fault() {} }, () => driver)
  await control.carryOut({ name: 'click', x: 100, y: 100 }, FAST, stop.signal).catch(() => {})
  assert.match(String(thrown?.message), /release boom/)
  assert.equal(closes, 1)
})

test('clicks under the control bar, in marks-only mode and keys with the bar focused', async (t) => {
  const { world, control } = build(t)
  await assert.rejects(control.carryOut({ name: 'click', x: 480, y: 40 }, FAST, idle()), /overlaps/)
  await assert.rejects(
    control.carryOut({ name: 'click', x: 750, y: 250 }, { marksOnly: true, pace: 'fast' }, idle()),
    /Marks only/,
  )
  await control.carryOut({ name: 'mark', x: 750, y: 250 }, { marksOnly: true, pace: 'fast' }, idle())
  assert.equal(world.log[0][0], 'overlay')

  world.panelFocused = true
  await control.carryOut({ name: 'key', key: 'tab' }, FAST, idle())
  assert.deepEqual(world.activations, [14])
  assert.deepEqual(world.log.at(-1), ['key', 'tab'])
})

test('a physical button press between the two clicks of a double click stops it', async (t) => {
  const { world, control, driver } = build(t)
  let releases = 0
  const inner = driver.button
  control.driver.button = (...args) => {
    inner(...args)
    if (!args[1] && ++releases === 1) world.pointer.buttons = 1
  }
  await assert.rejects(
    control.carryOut({ name: 'doubleClick', x: 350, y: 280 }, FAST, idle()),
    /Release the mouse/,
  )
  const presses = world.log.filter((r) => r[0] === 'button' && r[2] === true)
  assert.equal(presses.length, 1)
})

test('a moving hand postpones the click; moving during the step is a takeover', async (t) => {
  const { world, control } = build(t)
  world.pointer = { ...world.pointer, x: 260 }
  control.observe()
  assert.deepEqual(world.takeovers, [{ onPanel: false, focusSwitched: false, acting: false }])

  const click = control.carryOut({ name: 'click', x: 750, y: 250 }, { pace: 'fast' }, idle())
  for (let i = 0; i < 4; i++) {
    world.pointer = { ...world.pointer, x: 300 + i * 10 }
    await sleep(30)
    assert.equal(world.log.length, 0, 'nothing is sent while the hand moves')
  }
  await click
  assert.deepEqual(names(world.log), ['move', 'button', 'button'])
  assert.ok(world.takeovers.every((t) => !t.acting))
  assert.equal(control.acting, false)

  world.takeovers.length = 0
  const stop = new AbortController()
  const step = async () => {
    world.pointer = { ...world.pointer, x: 880 }
    control.observe()
    stop.abort(new Error('takeover'))
  }
  await assert.rejects(
    control.carryOut({ name: 'click', x: 720, y: 560 }, { pace: 'fast' }, stop.signal, undefined, step),
    /takeover/,
  )
  assert.equal(world.takeovers[0].acting, true)
})

test('a pointer report that arrives late still lets the click happen', async (t) => {
  const { world, control, driver } = build(t)
  driver.move = ({ x, y }) =>
    void setTimeout(() => {
      world.pointer = { ...world.pointer, x, y }
    }, 160)
  await control.carryOut({ name: 'click', x: 750, y: 250 }, { pace: 'fast' }, idle())
  assert.deepEqual(names(world.log), ['button', 'button'])
  assert.equal(world.takeovers.length, 0)
})

test('a pointer that never reaches the target means no click at all', async (t) => {
  const { world, control, driver } = build(t)
  driver.move = () => {}
  await assert.rejects(
    control.carryOut({ name: 'click', x: 810, y: 770 }, { pace: 'fast' }, idle()),
    /missed the target/,
  )
  assert.equal(world.log.length, 0)
})

test('typing with Enter follows the window that took focus from the bar', async (t) => {
  const { world, control } = build(t)
  const signal = idle()
  world.panelFocused = true
  setTimeout(() => {
    world.panelFocused = false
    world.front = 25
  }, 80)
  await control.carryOut({ name: 'click', x: 750, y: 250 }, { pace: 'fast' }, signal)
  await control.carryOut({ name: 'type', text: 'example.org/news', enter: true }, { pace: 'fast' }, signal)
  assert.deepEqual(world.activations, [])
  assert.equal(control.target, 25)
  assert.deepEqual(world.log.slice(-2), [
    ['type', 'example.org/news'],
    ['key', 'enter'],
  ])
})

test('openApp: launch, target switch, description and marks-only refusal', async (t) => {
  const launched = []
  const holder = {}
  const { world, control } = build(t, {
    callbacks: {
      openApp: async (name) => {
        launched.push(name)
        setTimeout(() => (holder.world.front = 33), 50)
      },
    },
  })
  holder.world = world
  const open = readAction({ name: 'openApp', app: 'Calendar' })
  await control.carryOut(open, { pace: 'fast' }, idle())
  assert.deepEqual(launched, ['Calendar'])
  assert.equal(control.target, 33)
  assert.equal(describeAction(open), 'Open Calendar')
  await assert.rejects(control.carryOut(open, { marksOnly: true }, idle()), /Marks only/)
})

test('openApp rejects anything that is not a plain app name', () => {
  for (const app of ['/bin/sh', '-n', 'https://a.b', '', undefined, '../x']) {
    assert.throws(() => readAction({ name: 'openApp', app }), undefined, String(app))
  }
})

test('openApp approval: free for the safe set, needed for Terminal or without skipReview', () => {
  const open = readAction({ name: 'openApp', app: 'Calendar' })
  const permissive = { desktop: true, skipReview: true }
  assert.equal(approvalReason(open, permissive), '')
  assert.notEqual(approvalReason({ name: 'openApp', app: 'Terminal' }, permissive), '')
  assert.notEqual(approvalReason(open, { desktop: true }), '')
})

// ---- own-pointer mode ----------------------------------------------------------------

function ownPointerDriver(world, getControl) {
  return {
    ready: () => true,
    async visit(work) {
      const home = { x: world.pointer.x, y: world.pointer.y }
      try {
        return await work()
      } finally {
        world.pointer = { ...world.pointer, ...home }
        world.log.push(['home', home.x, home.y])
      }
    },
    activate: (id) => {
      world.activations.push(id)
      world.front = id
    },
    type: async (text, _signal, _check, steady) => {
      for (const word of text.split(' ')) {
        await steady()
        world.log.push(['type', word, world.front])
        // the person switches to another window and types there
        world.front = 88
        world.pointer = { ...world.pointer, typing: true }
        getControl().observe()
        world.pointer = { ...world.pointer, typing: false }
      }
    },
  }
}

test('with its own pointer a click returns the hand where it was', async (t) => {
  const { world, control, driver } = build(t, { driver: ownPointerDriver })
  assert.equal(control.ownPointer, true)
  world.pointer = { ...world.pointer, x: 120, y: 540 }
  await control.carryOut({ name: 'click', x: 750, y: 250 }, { pace: 'fast' }, idle())
  assert.deepEqual(
    world.log.filter((r) => r[0] !== 'overlay'),
    [
      ['move', 749, 250],
      ['button', 'left', true, 749, 250, 1],
      ['button', 'left', false, 749, 250, 1],
      ['home', 120, 540],
    ],
  )
  assert.equal(world.log[0][1].name, 'pointer')
})

test('with its own pointer typing waits for the hand, ignores window changes and does not end the task', async (t) => {
  const { world, control, driver } = build(t, { driver: ownPointerDriver })
  const began = performance.now()
  await control.carryOut({ name: 'type', text: 'red blue', enter: true }, { pace: 'fast' }, idle())
  assert.deepEqual(world.log, [
    ['type', 'red', 14],
    ['type', 'blue', 14],
    ['key', 'enter'],
  ])
  assert.deepEqual(world.activations, [14, 14])
  assert.ok(performance.now() - began > 600, 'should wait for a pause in the typing')
  assert.ok(world.takeovers.every((x) => !x.acting && !x.focusSwitched))

  world.pointer = { ...world.pointer, esc: true }
  control.observe()
  assert.equal(world.escCount, 1)
  assert.equal(driver.ready(), true)
})

test('with its own pointer a click is retried while a moving hand holds the cursor', async (t) => {
  let refusals = 2
  const { world, control, driver } = build(t, { driver: { ready: () => true, visit: (work) => work() } })
  const realMove = driver.move
  driver.move = (...args) => (refusals-- > 0 ? undefined : realMove(...args))
  await control.carryOut({ name: 'click', x: 750, y: 250 }, { pace: 'fast' }, idle())
  const presses = () => world.log.filter((r) => r[0] === 'button').length
  assert.equal(presses(), 2)

  world.log.length = 0
  refusals = Infinity
  await assert.rejects(
    control.carryOut({ name: 'click', x: 810, y: 770 }, { pace: 'fast' }, idle()),
    /missed the target/,
  )
  assert.equal(presses(), 0)
})
