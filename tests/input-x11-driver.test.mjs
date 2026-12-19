// A fake X server stands in for XTest: nothing here talks to a display,
// reads real keys or moves a real cursor.
import test from 'node:test'
import assert from 'node:assert/strict'
import { openX11Input } from '../desktop/input-x11.mjs'
import { allowedKeys } from '../core/actions.mjs'

const KEYCODES = {
  escape: 9,
  Control_L: 37,
  Control_R: 105,
  Shift_L: 50,
  Shift_R: 62,
  Alt_L: 64,
  Alt_R: 108,
  Super_L: 133,
  Super_R: 134,
  primary: 37,
  shift: 50,
  enter: 36,
  tab: 23,
  space: 65,
  backspace: 22,
  delete: 119,
  home: 110,
  end: 115,
  left: 113,
  right: 114,
  up: 111,
  down: 116,
  pageup: 112,
  pagedown: 117,
  a: 38,
  b: 56,
  c: 54,
  f: 41,
  i: 31,
  l: 46,
  n: 57,
  s: 39,
  t: 28,
  u: 30,
  v: 55,
  z: 52,
}
const ESC = 9
const MODIFIER_CODES = [ESC, 105, 50, 62, 64, 108, 133, 134]
const never = () => new AbortController().signal

class FakeX {
  constructor() {
    this.log = []
    this.window = 61
    this.cursor = { x: 45, y: 24, buttons: 0 }
    this.down = new Set()
    this.closeCalls = 0
    this.flushCalls = 0
    this.clip = { text: 'earlier', kinds: ['text/plain'] }
  }

  // Native surface consumed by the driver.
  surface() {
    return {
      close: () => void this.closeCalls++,
      flush: () => void this.flushCalls++,
      scanCode: (name) => KEYCODES[name] ?? 0,
      foreground: () => this.window,
      activate: (id) => {
        this.window = id
        this.log.push(['activate', id])
      },
      pointer: () => ({ ...this.cursor }),
      keymap: () => {
        const bits = Buffer.alloc(32)
        for (const code of this.down) bits[code >> 3] |= 1 << (code & 7)
        return bits
      },
      move: (x, y) => this.log.push(['move', x, y]),
      button: (b, isDown) => this.log.push(['button', b, isDown]),
      key: (code, isDown) => this.log.push(['key', code, isDown]),
    }
  }

  board() {
    return {
      read: async () => this.clip.kinds.map((k) => ({ types: [k] })),
      readText: async () => this.clip.text,
      writeText: async (s) => {
        this.clip.text = s
      },
      clear: () => {
        this.clip.text = ''
      },
    }
  }
}

function rig() {
  const x = new FakeX()
  const board = x.board()
  const driver = openX11Input({ clipboard: board }, { scaleFactor: 1.5 }, x.surface())
  return { x, board, driver }
}

const press = (x, ...codes) => codes.forEach((c) => x.down.add(c))

test('pointer actions are scaled from DIPs and each one flushes', () => {
  const { x, driver } = rig()
  driver.button('right', true)
  driver.move({ x: 90, y: 40 })
  driver.button('right', false)
  driver.button('left', true)
  driver.button('left', false)
  assert.equal(x.flushCalls, 4)
  driver.wheel(150)
  driver.wheel(-70)
  // a scroll is one flush no matter how many ticks it contains
  assert.equal(x.flushCalls, 6)
  assert.deepEqual(x.log, [
    ['button', 3, true],
    ['move', 135, 60],
    ['button', 3, false],
    ['button', 1, true],
    ['button', 1, false],
    ['button', 5, true],
    ['button', 5, false],
    ['button', 5, true],
    ['button', 5, false],
    ['button', 4, true],
    ['button', 4, false],
  ])
})

test('releasing a button that is not held does nothing', () => {
  const { x, driver } = rig()
  driver.button('left', false)
  assert.deepEqual(x.log, [])
})

test('a held button blocks a second one, and an externally held button blocks too', () => {
  const { driver, x } = rig()
  driver.button('left', true)
  assert.throws(() => driver.button('right', true), /Release the mouse/)
  const second = rig()
  second.x.cursor.buttons = 2
  assert.throws(() => second.driver.button('left', true), /Release the mouse/)
  assert.deepEqual(second.x.log, [])
  assert.equal(x.log.length, 1)
})

test('close releases a held button once, even while Esc is down, then locks the driver', () => {
  const { x, driver } = rig()
  driver.button('left', true)
  press(x, ESC)
  driver.close()
  driver.close()
  assert.equal(x.closeCalls, 1)
  assert.deepEqual(x.log.at(-1), ['button', 1, false])
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.sample(), /X11/)
  assert.throws(() => driver.move({ x: 7, y: 2 }), /X11/)
  assert.throws(() => driver.wheel(120), /X11/)
  assert.throws(() => driver.activate(61), /cancell?ed/)
})

test('only plausible window ids count as a foreground window', () => {
  const { x, driver } = rig()
  assert.equal(driver.foreground(), 61)
  for (const bad of [0, 1, -1, 2.5, NaN, 0x100000000, '61']) {
    x.window = bad
    assert.equal(driver.foreground(), null, `foreground for ${String(bad)}`)
    assert.throws(() => driver.activate(bad), /cancell?ed/)
  }
  for (const bad of [null, 0, 1]) assert.throws(() => driver.activate(bad), /cancell?ed/)
  driver.activate(77)
  assert.equal(driver.foreground(), 77)
})

test('without a usable foreground window both shortcuts and typing are cancelled', async () => {
  const { x, driver } = rig()
  x.window = 0
  assert.throws(() => driver.key('primary+n'), /cancell?ed/)
  await assert.rejects(driver.type('greetings', never()), /cancell?ed/)
  assert.deepEqual(x.log, [])
})

test('a shortcut presses modifiers first and releases them in reverse', () => {
  const { x, driver } = rig()
  driver.key('primary+shift+t')
  assert.deepEqual(x.log, [
    ['key', 37, true],
    ['key', 50, true],
    ['key', 28, true],
    ['key', 28, false],
    ['key', 50, false],
    ['key', 37, false],
  ])
})

test('keys outside the allowlist are refused', () => {
  const { x, driver } = rig()
  for (const combo of ['primary+x', 'q'])
    assert.throws(() => driver.key(combo), /does not support|Unsupported/)
  assert.deepEqual(x.log, [])
})

test('every allowlisted key can be sent', () => {
  const { driver } = rig()
  for (const name of allowedKeys) driver.key(name)
})

test('a physically held Control blocks every kind of synthetic input', () => {
  const { x, driver } = rig()
  press(x, 37)
  assert.throws(() => driver.key('tab'), /X11/)
  assert.throws(() => driver.move({ x: 12, y: 4 }), /X11/)
  assert.throws(() => driver.button('left', true), /X11/)
  assert.throws(() => driver.wheel(90))
})

test('Esc and each physical modifier alone block keystrokes', () => {
  const { x, driver } = rig()
  for (const code of MODIFIER_CODES) {
    x.down.clear()
    press(x, code)
    assert.throws(() => driver.key('tab'), /X11/, `code ${code}`)
  }
  assert.deepEqual(x.log, [])
})

test('sample reports scaled pointer position, typing, Esc and buttons', () => {
  const { x, driver } = rig()
  const base = { x: 30, y: 16, esc: false, typing: false, buttons: 0 }
  assert.deepEqual(driver.sample(), base)
  press(x, 31)
  x.cursor.buttons = 1
  assert.deepEqual(driver.sample(), { ...base, typing: true, buttons: 1 })
  x.down.clear()
  press(x, ESC)
  x.cursor.buttons = 0
  assert.equal(driver.sample().esc, true)
})

test('plain-text typing goes through a paste and puts the old clipboard back', async () => {
  const { x, driver } = rig()
  await driver.type('দিগন্ত dive', never())
  assert.equal(x.clip.text, 'earlier')
  assert.deepEqual(x.log, [
    ['key', 37, true],
    ['key', 55, true],
    ['key', 55, false],
    ['key', 37, false],
  ])
})

test('an empty prior clipboard is restored to empty', async () => {
  const { x, driver } = rig()
  x.clip.text = ''
  await driver.type('content', never())
  assert.equal(x.clip.text, '')
})

test('typing refuses to overwrite a clipboard that holds more than text', async () => {
  const { x, driver } = rig()
  x.clip.kinds = ['image/png']
  await assert.rejects(driver.type('refused', never()), /more than plain text/)
  assert.deepEqual(x.log, [])
})

test('aborting before the paste leaves nothing behind in the clipboard', async () => {
  const { x, driver } = rig()
  x.clip.text = ''
  const stop = new AbortController()
  const job = driver.type('cut-short', stop.signal)
  stop.abort()
  await assert.rejects(job)
  assert.equal(x.clip.text, '')
})

test('losing the window while the clipboard is written cancels and restores it', async () => {
  const { x, board, driver } = rig()
  const write = board.writeText
  board.writeText = async (s) => {
    x.window = 0
    await write(s)
  }
  await assert.rejects(driver.type('moved-away', never()), /cancell?ed/)
  assert.equal(x.clip.text, 'earlier')
})

test('an abort that lands right after the clipboard write restores the clipboard', async () => {
  const { x, board, driver } = rig()
  const stop = new AbortController()
  const write = board.writeText
  board.writeText = async (s) => {
    await write(s)
    setTimeout(() => stop.abort(), 10)
  }
  await assert.rejects(driver.type('stop-halfway', stop.signal))
  assert.equal(x.clip.text, 'earlier')
})

test('the approval callback is re-checked after the clipboard write even if focus is unchanged', async () => {
  const { x, board, driver } = rig()
  let revoked = false
  const write = board.writeText
  board.writeText = async (s) => {
    await write(s)
    revoked = true
  }
  const gate = () => {
    if (revoked) throw new Error('voice takeover')
  }
  await assert.rejects(driver.type('outdated', never(), gate), /voice takeover/)
  assert.equal(x.window, 61)
  assert.deepEqual(x.log, [])
  assert.equal(x.clip.text, 'earlier')
})
