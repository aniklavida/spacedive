import { createRequire } from 'node:module'
import { pause, allowedKeys } from '../core/actions.mjs'

// Spacedive key name -> X keysym name.
const KEYSYMS = new Map(
  (
    'primary=Control_L shift=Shift_L enter=Return tab=Tab escape=Escape space=space ' +
    'backspace=BackSpace delete=Delete home=Home end=End left=Left right=Right up=Up down=Down ' +
    'pageup=Page_Up pagedown=Page_Down'
  )
    .split(' ')
    .map((pair) => pair.split('=')),
)

// Keys that, when physically held by the person, mean they are using the keyboard.
const GUARDED_KEYSYMS = ['Control', 'Shift', 'Alt', 'Super'].flatMap((n) => [`${n}_L`, `${n}_R`])

const MSG_REFUSED = 'X11 refused input. Check window permissions.'
const MSG_NO_WINDOW = 'Could not confirm the target window. Input cancelled.'

// Binds the few Xlib / XTest entry points we need. koffi is loaded lazily so that
// importing this module never touches native code.
function bindXlib() {
  const { DISPLAY, XDG_SESSION_TYPE } = process.env
  if (XDG_SESSION_TYPE === 'wayland' || !DISPLAY) {
    throw Error('Desktop control requires an X11 session on Linux.')
  }
  const nodeRequire = createRequire(import.meta.url)
  const koffi = nodeRequire('koffi')
  const xlib = koffi.load('libX11.so.6')
  const xtst = koffi.load('libXtst.so.6')
  const fn = {
    open: xlib.func('void *XOpenDisplay(const char *)'),
    close: xlib.func('int XCloseDisplay(void *)'),
    sync: xlib.func('int XSync(void *, int)'),
    keysym: xlib.func('unsigned long XStringToKeysym(const char *)'),
    keycode: xlib.func('unsigned char XKeysymToKeycode(void *, unsigned long)'),
    queryPointer: xlib.func(
      'int XQueryPointer(void *, unsigned long, _Out_ unsigned long *, _Out_ unsigned long *, _Out_ int *, _Out_ int *, _Out_ int *, _Out_ int *, _Out_ unsigned int *)',
    ),
    queryKeymap: xlib.func('int XQueryKeymap(void *, void *)'),
    defaultRoot: xlib.func('unsigned long XDefaultRootWindow(void *)'),
    getFocus: xlib.func('int XGetInputFocus(void *, _Out_ unsigned long *, _Out_ int *)'),
    setFocus: xlib.func('int XSetInputFocus(void *, unsigned long, int, unsigned long)'),
    fakeMotion: xtst.func('int XTestFakeMotionEvent(void *, int, int, int, unsigned long)'),
    fakeButton: xtst.func('int XTestFakeButtonEvent(void *, unsigned int, int, unsigned long)'),
    fakeKey: xtst.func('int XTestFakeKeyEvent(void *, unsigned int, int, unsigned long)'),
  }
  const dpy = fn.open(null)
  if (!dpy) throw Error('Could not connect to the X11 display.')
  const root = fn.defaultRoot(dpy)
  const flush = () => fn.sync(dpy, 0)

  return {
    close: () => fn.close(dpy),
    flush,
    scanCode: (name) => fn.keycode(dpy, fn.keysym(KEYSYMS.get(name) ?? name)),
    foreground: () => {
      const out = [0]
      fn.getFocus(dpy, out, [0])
      return Number(out[0])
    },
    activate: (id) => {
      fn.setFocus(dpy, id, 2, 0)
      flush()
    },
    pointer() {
      const px = [0]
      const py = [0]
      const mask = [0]
      fn.queryPointer(dpy, root, [0], [0], px, py, [0], [0], mask)
      return { x: px[0], y: py[0], buttons: (mask[0] >> 8) & 31 }
    },
    keymap() {
      const state = Buffer.alloc(32, 0)
      fn.queryKeymap(dpy, state)
      return state
    },
    move: (x, y) => {
      fn.fakeMotion(dpy, -1, x, y, 0)
      flush()
    },
    button: (n, down) => void fn.fakeButton(dpy, n, down ? 1 : 0, 0),
    key: (code, down) => void fn.fakeKey(dpy, code, down ? 1 : 0, 0),
  }
}

const bitSet = (map, code) => Boolean(code) && (map[code >> 3] & (1 << (code & 7))) !== 0

// Window ids from XGetInputFocus can also be None (0) or PointerRoot (1).
const usableWindow = (id) => Number.isInteger(id) && id > 1 && id <= 0xffffffff

const MOUSE_BUTTON = { left: 1, right: 3 }

// Everything the X server sees is in device pixels; callers speak in Electron DIPs and
// are converted here. Only a single X screen is supported.
export function openX11Input({ clipboard }, display, native = bindXlib()) {
  const factor = display.scaleFactor
  const guard = {
    esc: native.scanCode('escape'),
    mods: GUARDED_KEYSYMS.map((n) => native.scanCode(n)).filter(Boolean),
  }
  const state = { open: true, heldButton: null }

  function assertFree() {
    if (!state.open) throw Error(MSG_REFUSED)
    const map = native.keymap()
    if (bitSet(map, guard.esc) || guard.mods.some((c) => bitSet(map, c))) throw Error(MSG_REFUSED)
  }

  function focusedWindow() {
    if (!state.open) return null
    const id = native.foreground()
    return usableWindow(id) ? id : null
  }

  function chord(spec) {
    assertFree()
    const codes = spec.split('+').map((part) => native.scanCode(part))
    if (!codes.every(Boolean)) throw Error('The current keyboard layout does not support this shortcut.')
    try {
      codes.forEach((c) => native.key(c, true))
    } finally {
      codes.reverse().forEach((c) => native.key(c, false))
      native.flush()
    }
  }

  function setButton(which, down) {
    const name = which === 'right' ? 'right' : 'left'
    const num = MOUSE_BUTTON[name]
    if (down) {
      assertFree()
      if (state.heldButton || native.pointer().buttons & 7) throw Error('Release the mouse buttons first.')
      native.button(num, true)
      state.heldButton = name
      native.flush()
      return
    }
    if (state.heldButton !== name) return
    state.heldButton = null
    native.button(num, false)
    native.flush()
  }

  async function pasteText(text, signal, stillApproved) {
    assertFree()
    const target = focusedWindow()
    if (!target) throw Error(MSG_NO_WINDOW)
    // XTest cannot type arbitrary Unicode, so we paste. Never overwrite non-text clipboard data.
    const items = await clipboard.read()
    if (items.some((it) => it.types.some((t) => !/^text\/plain\b/i.test(t)))) {
      throw Error('The clipboard holds more than plain text. Typing was cancelled so it is not overwritten.')
    }
    const saved = await clipboard.readText()
    signal.throwIfAborted()
    await clipboard.writeText(text)
    try {
      signal.throwIfAborted()
      if (focusedWindow() !== target) throw Error(MSG_NO_WINDOW)
      // Approval may have been withdrawn while the clipboard was written.
      stillApproved?.()
      chord('primary+v')
      await pause(170, signal)
    } finally {
      // Put the person's clipboard back, unless something else has replaced our text meanwhile.
      const current = await clipboard.readText()
      if (current === text) {
        if (!saved) clipboard.clear()
        else await clipboard.writeText(saved)
      }
    }
  }

  return {
    foreground: () => focusedWindow(),
    activate: (id) => {
      if (!state.open || !usableWindow(id)) throw Error(MSG_NO_WINDOW)
      native.activate(id)
    },
    sample() {
      if (!state.open) throw Error(MSG_REFUSED)
      const p = native.pointer()
      // Only "something is pressed" and Esc are reported; key identities are never kept.
      const map = native.keymap()
      return {
        x: Math.round(p.x / factor),
        y: Math.round(p.y / factor),
        esc: bitSet(map, guard.esc),
        typing: map.some((b) => b !== 0),
        buttons: p.buttons,
      }
    },
    move(pos) {
      assertFree()
      native.move(Math.round(pos.x * factor), Math.round(pos.y * factor))
    },
    button: setButton,
    wheel(dy) {
      assertFree()
      const num = dy > 0 ? 5 : 4
      const ticks = Math.max(1, Math.round(Math.abs(dy) / 90))
      for (let n = 0; n < ticks; n++) {
        native.button(num, true)
        native.button(num, false)
      }
      native.flush()
    },
    key(name) {
      if (!allowedKeys.has(name)) throw Error('Unsupported shortcut.')
      if (!focusedWindow()) throw Error(MSG_NO_WINDOW)
      chord(name)
    },
    type: pasteText,
    close() {
      if (!state.open) return
      try {
        if (state.heldButton) setButton(state.heldButton, false)
      } finally {
        state.open = false
        native.close()
      }
    },
  }
}
