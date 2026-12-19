// A scripted stand-in for CoreGraphics/AppKit records every call; nothing here
// reads the real keyboard, moves the real cursor or touches a window.
import test from 'node:test'
import assert from 'node:assert/strict'
import { openMacInput } from '../desktop/input-macos.mjs'
import { allowedKeys } from '../core/actions.mjs'

const OWN = process.pid
const APP_A = OWN + 1
const APP_B = OWN + 2
const KEY_ESC = 53
const KEY_CMD = 55
const quiet = () => new AbortController().signal

function setup() {
  const mac = {
    trace: [],
    front: APP_A,
    running: new Set([APP_A, APP_B]),
    keysDown: new Set(),
    mouseDown: new Set(),
    hid: 7,
    closes: 0,
    cursor: { x: 27, y: 38 },
  }
  const screen = {
    getCursorScreenPoint: () => ({ ...mac.cursor }),
    getDisplayNearestPoint: () => ({
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 30, width: 1440, height: 870 },
    }),
  }
  const quartz = {
    foreground: () => mac.front,
    exists: (pid) => mac.running.has(pid),
    activate(pid) {
      if (!mac.running.has(pid)) return false
      mac.front = pid
      return true
    },
    // Counts physical key presses only; synthetic events land in mac.trace instead.
    counter: () => mac.hid,
    pressed: (code) => mac.keysDown.has(code),
    held: (b) => mac.mouseDown.has(b),
    move(pt, type, b) {
      mac.cursor = { x: pt.x, y: pt.y }
      mac.trace.push(['move', type, pt.x, pt.y, b])
    },
    button: (type, pt, b, n) => mac.trace.push(['button', type, pt.x, pt.y, b, n]),
    wheel: (dy) => mac.trace.push(['wheel', -dy]),
    key: (code, down, flags) => mac.trace.push(['key', code, down, flags]),
    unicode: (buf, len, down) => mac.trace.push(['unicode', buf.toString('utf16le'), len, down]),
    warp(pt) {
      mac.cursor = { x: pt.x, y: pt.y }
      mac.trace.push(['warp', pt.x, pt.y])
    },
    followHand: (on) => mac.trace.push(['followHand', on]),
    close: () => void mac.closes++,
  }
  return { mac, quartz, driver: openMacInput({ screen }, null, quartz) }
}

const typedText = (trace) =>
  trace
    .filter((e) => e[0] === 'unicode' && e[3])
    .map((e) => e[1])
    .join('')

test('left and right drags report matching event types and positions', () => {
  const { mac, driver } = setup()
  driver.button('left', true, { x: 12, y: 19 }, 1)
  driver.move({ x: 64, y: 88 }, true)
  driver.button('left', false, { x: 64, y: 88 }, 1)
  driver.button('right', true, { x: 72, y: 55 }, 1)
  driver.move({ x: 91, y: 103 }, true)
  driver.button('right', false, { x: 91, y: 103 }, 1)
  driver.wheel(95)
  assert.deepEqual(mac.trace, [
    ['button', 1, 12, 19, 0, 1],
    ['move', 6, 64, 88, 0],
    ['button', 2, 64, 88, 0, 1],
    ['button', 3, 72, 55, 1, 1],
    ['move', 7, 91, 103, 1],
    ['button', 4, 91, 103, 1, 1],
    ['wheel', -95],
  ])
})

test('close lifts a held button exactly once and disables the driver', () => {
  const { mac, driver } = setup()
  driver.button('left', true, { x: 35, y: 47 }, 1)
  driver.close()
  driver.close()
  assert.equal(mac.closes, 1)
  assert.deepEqual(mac.trace.at(-1), ['button', 2, 35, 47, 0, 1])
  assert.throws(() => driver.sample(), /macOS/)
  assert.throws(() => driver.move({ x: 6, y: 4 }))
})

test('focus is handed back to a live app that is not in front', () => {
  const { mac, driver } = setup()
  const target = driver.foreground()
  mac.front = APP_B
  driver.activate(target)
  assert.equal(driver.foreground(), target)
})

test('handing focus back is cancelled if the OS refuses or the app has quit', () => {
  const { mac, quartz, driver } = setup()
  const target = driver.foreground()
  mac.front = APP_B
  quartz.activate = () => false
  assert.throws(() => driver.activate(target), /cancell?ed/)
  mac.running.delete(target)
  assert.throws(() => driver.activate(target), /cancell?ed/)
})

test('when this app is frontmost nothing may be activated, pressed or typed', async () => {
  const { mac, driver } = setup()
  mac.front = OWN
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.activate(OWN), /cancell?ed/)
  assert.throws(() => driver.key('primary+l'), /cancell?ed/)
  await assert.rejects(driver.type('probe', quiet()), /cancell?ed/)
  assert.deepEqual(mac.trace, [])
})

test('an approved chord is posted as a down/up pair with the combined flags', () => {
  const { mac, driver } = setup()
  driver.key('primary+shift+t')
  const flags = (1 << 20) | (1 << 17)
  assert.deepEqual(mac.trace, [
    ['key', 17, true, flags],
    ['key', 17, false, flags],
  ])
})

test('chords outside the allowlist are refused', () => {
  const { mac, driver } = setup()
  assert.throws(() => driver.key('primary+x'))
  assert.throws(() => driver.key('q'))
  assert.deepEqual(mac.trace, [])
})

test('a physically held Command blocks keys, and every allowed key works once it is released', () => {
  const { mac, driver } = setup()
  mac.keysDown.add(KEY_CMD)
  assert.throws(() => driver.key('tab'))
  assert.deepEqual(mac.trace, [])
  mac.keysDown.clear()
  for (const name of allowedKeys) driver.key(name)
})

test('text goes out one character at a time and keeps surrogate pairs whole', async () => {
  const { mac, driver } = setup()
  await driver.type('xy🔥ক', quiet())
  const expected = []
  for (const [ch, len] of [
    ['x', 1],
    ['y', 1],
    ['🔥', 2],
    ['ক', 1],
  ]) {
    expected.push(['unicode', ch, len, true], ['unicode', ch, len, false])
  }
  assert.deepEqual(mac.trace, expected)
})

for (const cause of ['app switch', 'abort']) {
  test(`pending text halts after the first ten-key batch on ${cause}`, async () => {
    const { mac, driver } = setup()
    const stop = new AbortController()
    const job = driver.type('k'.repeat(25), stop.signal)
    if (cause === 'abort') stop.abort()
    else mac.front = APP_B
    await assert.rejects(job)
    assert.equal(mac.trace.length, 20)
  })
}

test('sample shows Esc, mouse buttons and outside typing, ignoring our own events', async () => {
  const { mac, driver } = setup()
  const idle = { x: 27, y: 38, esc: false, buttons: 0, typing: false }
  assert.deepEqual(driver.sample(), idle)
  mac.hid += 1
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
  mac.keysDown.add(KEY_ESC)
  mac.hid += 1
  assert.equal(driver.sample().esc, true)
  assert.equal(driver.sample().typing, false)
  mac.keysDown.clear()
  mac.mouseDown.add(0)
  assert.deepEqual(driver.sample(), { ...idle, buttons: 1 })
  mac.mouseDown.clear()
  driver.key('tab')
  assert.equal(driver.sample().typing, false)
  await driver.type('welcome', quiet())
  assert.equal(driver.sample().typing, false)
})

test('hardware input that was not yet sampled stops a shortcut and is still reported', () => {
  const { mac, driver } = setup()
  driver.sample()
  mac.hid += 1
  assert.throws(() => driver.key('tab'), /input/)
  assert.deepEqual(mac.trace, [])
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
})

test('hardware input between batches stops the remaining text', async () => {
  const { mac, driver } = setup()
  const job = driver.type('abcdefghijrest', quiet())
  mac.hid += 1
  await assert.rejects(job, /input/)
  assert.equal(mac.trace.length, 20)
  assert.equal(driver.sample().typing, true)
})

test('a user key pressed in the middle of a synthetic key is still noticed', () => {
  const { mac, quartz, driver } = setup()
  const post = quartz.key
  quartz.key = (...args) => {
    post(...args)
    if (args[1]) mac.hid += 1
  }
  driver.key('tab')
  assert.equal(driver.sample().typing, true)
})

test('the approval callback is consulted before each text batch even if focus is the same', async () => {
  const { mac, driver } = setup()
  let revoked = false
  let calls = 0
  const gate = () => {
    calls += 1
    if (revoked) throw new Error('voice takeover')
  }
  const job = driver.type('ABCDEFGHIJtail', quiet(), gate)
  revoked = true
  await assert.rejects(job, /voice takeover/)
  assert.equal(calls, 2)
  assert.equal(mac.trace.length, 20)
  assert.equal(typedText(mac.trace), 'ABCDEFGHIJ')
})

test('visit hides the hand, restores the cursor and unblocks even when the action throws', async () => {
  const { mac, driver } = setup()
  await assert.rejects(
    driver.visit(async () => {
      driver.move({ x: 412, y: 270 })
      driver.button('left', true, { x: 412, y: 270 }, 1)
      throw new Error('stopped')
    }),
    /stopped/,
  )
  assert.deepEqual(mac.trace, [
    ['followHand', false],
    ['move', 5, 412, 270, 0],
    ['button', 1, 412, 270, 0, 1],
    ['button', 2, 412, 270, 0, 1],
    ['warp', 27, 38],
    ['followHand', true],
  ])
  assert.equal(driver.ready(), true)
  mac.mouseDown.add(0)
  assert.equal(driver.ready(), false)
  driver.close()
})

// Menu-bar parking: clicking a menu title leaves the cursor in place so the menu stays open.
test('menu bar: the cursor is parked on an opened menu and returned after the next click', async () => {
  const { mac, driver } = setup()
  const clickAt = (pt) => async () => {
    driver.move(pt)
    driver.button('left', true, pt, 1)
    driver.button('left', false, pt, 1)
  }
  const title = { x: 214, y: 8 }
  const entry = { x: 226, y: 74 }

  await driver.visit(clickAt(title), title)
  assert.deepEqual(mac.trace.at(-1), ['followHand', true])
  assert.equal(
    mac.trace.some((e) => e[0] === 'warp'),
    false,
  )

  await driver.visit(clickAt(entry), entry)
  assert.deepEqual(mac.trace.slice(-2), [
    ['warp', 27, 38],
    ['followHand', true],
  ])
})

test('menu bar: if the user moved the mouse while the menu was open the cursor stays put', async () => {
  const { mac, driver } = setup()
  const clickAt = (pt) => async () => {
    driver.move(pt)
    driver.button('left', true, pt, 1)
    driver.button('left', false, pt, 1)
  }
  const title = { x: 214, y: 8 }
  const entry = { x: 226, y: 74 }
  await driver.visit(clickAt(title), title)
  mac.cursor = { x: 640, y: 360 }
  await driver.visit(clickAt(entry), entry)
  assert.deepEqual(mac.trace.slice(-2), [
    ['warp', 640, 360],
    ['followHand', true],
  ])
})
