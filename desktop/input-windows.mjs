import { createRequire } from 'node:module'
import { pause, allowedKeys } from '../core/actions.mjs'

// Native bindings are created only when desktop control is opened on Windows, so other
// platforms never load user32.
function bindUser32() {
  const supportedArch = process.arch === 'x64' || process.arch === 'arm64'
  if (process.platform !== 'win32' || !supportedArch) {
    throw Error('Desktop control is unavailable on this system.')
  }
  const nodeRequire = createRequire(import.meta.url)
  const koffi = nodeRequire('koffi')
  const user32 = koffi.load('user32.dll')
  const getOwnerPid = user32.func('uint32_t GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)')
  const getLastInput = user32.func('int GetLastInputInfo(void *)')
  const getGuiInfo = user32.func('int GetGUIThreadInfo(uint32_t, void *)')

  // LASTINPUTINFO: { cbSize, dwTime }
  const lastInputBuf = Buffer.alloc(8)
  lastInputBuf.writeUInt32LE(lastInputBuf.length, 0)
  // GUITHREADINFO (64-bit layout); the focus handle sits at offset 16.
  const guiBuf = Buffer.alloc(72)
  guiBuf.writeUInt32LE(guiBuf.length, 0)

  return {
    current: user32.func('uintptr_t GetForegroundWindow()'),
    activate: user32.func('int SetForegroundWindow(uintptr_t)'),
    state: user32.func('int16_t GetAsyncKeyState(int)'),
    cursor: user32.func('int SetCursorPos(int, int)'),
    send: user32.func('uint32_t SendInput(uint32_t, const void *, int)'),
    owner(handle) {
      const out = [0]
      const found = getOwnerPid(handle, out)
      return found ? out[0] : 0
    },
    focus: () => (getGuiInfo(0, guiBuf) ? guiBuf.readBigUInt64LE(16) : null),
    latestInput() {
      if (!getLastInput(lastInputBuf)) throw Error('Could not monitor local input. Desktop control stopped.')
      return lastInputBuf.readUInt32LE(4)
    },
  }
}

const VK = new Map(
  (
    'primary:11 shift:10 backspace:08 tab:09 enter:0d escape:1b space:20 pageup:21 pagedown:22 ' +
    'end:23 home:24 left:25 up:26 right:27 down:28 delete:2e'
  )
    .split(' ')
    .map((pair) => {
      const [name, hex] = pair.split(':')
      return [name, parseInt(hex, 16)]
    }),
)
// shift, ctrl, alt, left win, right win
const WATCHED_MODIFIERS = [0x5c, 0x5b, 0x12, 0x11, 0x10]
const VK_ESCAPE = 0x1b
const MOUSE_VK = [1, 2, 4] // left, right, middle

const KEY_EXTENDED = 1
const KEY_UP = 2
const KEY_UNICODE = 4
const MOUSE_FLAGS = { leftDown: 2, leftUp: 4, rightDown: 8, rightUp: 16, wheel: 0x800 }

const MSG_REFUSED = 'Windows refused input. Check window permissions.'
const MSG_NO_WINDOW = 'Could not confirm the target window. Input cancelled.'

// One INPUT structure is 40 bytes on 64-bit Windows: a type DWORD, padding, then a union.
const RECORD_BYTES = 40

function keyboardRecord(vk, flags = 0, scan = 0) {
  const rec = Buffer.alloc(RECORD_BYTES)
  rec.writeUInt32LE(1, 0)
  rec.writeUInt16LE(vk, 8)
  rec.writeUInt16LE(scan, 10)
  rec.writeUInt32LE(flags, 12)
  return rec
}

function mouseRecord(flags, data = 0) {
  const rec = Buffer.alloc(RECORD_BYTES)
  rec.writeInt32LE(data, 16)
  rec.writeUInt32LE(flags, 20)
  return rec
}

// Chooses the key-up records that must still be sent when only some events were accepted.
function cleanupAfterPartial(packets, accepted, kind) {
  if (accepted <= 0 || accepted >= packets.length) return []
  if (kind === 'shortcut') return packets.slice(-Math.min(accepted, packets.length - accepted))
  // Paired down/up events: an odd count means one key is still down.
  return accepted % 2 === 1 ? [packets[accepted]] : []
}

export function openWindowsInput({ screen }, _display, native = bindUser32()) {
  const st = {
    closed: false,
    heldButton: null,
    lastTick: native.latestInput(),
    prevSample: null,
  }
  const isDown = (vk) => (native.state(vk) & 0x8000) !== 0

  function assertFree() {
    if (st.closed || WATCHED_MODIFIERS.some(isDown) || isDown(VK_ESCAPE)) throw Error(MSG_REFUSED)
  }

  // Window identity combines handle and owning process so a recycled handle is not trusted.
  function identify(handle) {
    const pid = handle && native.owner(handle)
    if (!pid || pid === process.pid) return null
    return `${handle}:${pid}`
  }
  const frontWindow = () => (st.closed ? null : identify(native.current()))

  function assertSameFocus(window, child) {
    assertFree()
    if (!window || !child || frontWindow() !== window || native.focus() !== child) {
      throw Error(MSG_NO_WINDOW)
    }
  }

  function deliver(packets, kind, heldAfter = st.heldButton) {
    const total = packets.length
    const accepted = native.send(total, Buffer.concat(packets), RECORD_BYTES)
    if (accepted !== total) {
      // Release only what actually went down; nothing is ever re-sent.
      const undo = cleanupAfterPartial(packets, accepted, kind)
      if (undo.length) native.send(undo.length, Buffer.concat(undo), RECORD_BYTES)
      throw Error(MSG_REFUSED)
    }
    st.heldButton = heldAfter
    st.lastTick = native.latestInput()
  }

  function setButton(which, pressed) {
    const right = which !== 'left' && which === 'right'
    if (pressed) {
      assertFree()
      if (st.heldButton || MOUSE_VK.some(isDown)) throw Error('Release the mouse buttons first.')
      deliver([mouseRecord(right ? MOUSE_FLAGS.rightDown : MOUSE_FLAGS.leftDown)], 'mouse', which)
    } else if (st.heldButton === which) {
      deliver([mouseRecord(right ? MOUSE_FLAGS.rightUp : MOUSE_FLAGS.leftUp)], 'mouse', null)
    }
  }

  function chordRecords(spec) {
    const codes = spec.split('+').map((p) => VK.get(p) ?? p.toUpperCase().charCodeAt(0))
    const rec = (vk, flags) => keyboardRecord(vk, flags | (vk >= 0x21 && vk <= 0x2e ? KEY_EXTENDED : 0))
    return [...codes.map((c) => rec(c, 0)), ...[...codes].reverse().map((c) => rec(c, KEY_UP))]
  }

  // UTF-16 units go out as down/up pairs of scan-less unicode events.
  function unicodeRecords(str) {
    const out = []
    for (let i = 0; i < str.length; i++) {
      const unit = str.charCodeAt(i)
      out.push(keyboardRecord(0, KEY_UNICODE, unit), keyboardRecord(0, KEY_UNICODE | KEY_UP, unit))
    }
    return out
  }

  const TEXT_BATCH = 12 // code points per SendInput call

  return {
    foreground: frontWindow,
    activate(windowId) {
      const id = windowId
      const handle = BigInt(id.split(':')[0])
      const ok = !st.closed && identify(handle) === id && (frontWindow() === id || native.activate(handle))
      if (!ok) throw Error(MSG_NO_WINDOW)
    },
    sample() {
      if (st.closed) throw Error(MSG_REFUSED)
      const at = screen.getCursorScreenPoint()
      const esc = isDown(VK_ESCAPE)
      const buttons = MOUSE_VK.reduce((mask, vk, bit) => mask | (Number(isDown(vk)) << bit), 0)
      // Only the system-wide last-input tick is read, never key contents.
      const tick = native.latestInput()
      const p = st.prevSample
      // Activity with no pointer, button or Esc change can only be the keyboard.
      const pointerIdle = p !== null && p.x === at.x && p.y === at.y && p.buttons === buttons
      const typing = pointerIdle && tick !== st.lastTick && !esc && !p.esc
      st.prevSample = { ...at, esc, buttons }
      st.lastTick = tick
      return { ...st.prevSample, typing }
    },
    move(pos) {
      assertFree()
      const px = screen.dipToScreenPoint(pos)
      if (!native.cursor(px.x, px.y)) throw Error(MSG_REFUSED)
      st.lastTick = native.latestInput()
    },
    button: setButton,
    wheel(dy) {
      assertFree()
      const notches = Math.max(1, Math.round(Math.abs(dy) / 90))
      deliver([mouseRecord(MOUSE_FLAGS.wheel, -Math.sign(dy) * notches * 120)])
    },
    key(name) {
      if (!allowedKeys.has(name)) throw Error('Unsupported shortcut.')
      const packets = chordRecords(name)
      assertSameFocus(frontWindow(), native.focus())
      deliver(packets, 'shortcut')
    },
    async type(text, signal, stillApproved) {
      const window = frontWindow()
      const child = native.focus()
      const points = [...text]
      for (let start = 0; start < points.length; start += TEXT_BATCH) {
        signal.throwIfAborted()
        assertSameFocus(window, child)
        stillApproved?.()
        deliver(unicodeRecords(points.slice(start, start + TEXT_BATCH).join('')), 'text')
        if (start + TEXT_BATCH < points.length) await pause(18, signal)
      }
    },
    close() {
      st.closed = true
      if (st.heldButton) setButton(st.heldButton, false)
    },
  }
}
