import { createRequire } from 'node:module'
import { pause, allowedKeys } from '../core/actions.mjs'

// Virtual key codes for the shortcuts Spacedive may press.
const KEYCODE = new Map(
  (
    'a:0 s:1 f:3 z:6 c:8 b:11 t:17 u:32 i:34 l:37 n:45 enter:36 tab:48 space:49 backspace:51 escape:53 ' +
    'home:115 pageup:116 delete:117 end:119 pagedown:121 left:123 right:124 down:125 up:126'
  )
    .split(' ')
    .map((pair) => {
      const [name, code] = pair.split(':')
      return [name, Number(code)]
    }),
)
const KEY_ESCAPE = KEYCODE.get('escape')
// Command, shift, option, control (left and right variants) as virtual key codes.
const MODIFIER_KEYS = [62, 61, 60, 59, 58, 56, 55, 54]
const FLAG_COMMAND = 1 << 20
const FLAG_SHIFT = 1 << 17

const MSG_REFUSED = 'macOS refused input. Check window permissions.'
const MSG_NO_WINDOW = 'Could not confirm the target window. Input cancelled.'

// Events are synthetic and go to the session tap. Physical activity is read from the HID
// state (counter, Esc, buttons); no global key listener is installed.
function bindNative({ systemPreferences }) {
  if (process.platform !== 'darwin') throw Error('Desktop control is unavailable on this system.')
  const trusted = systemPreferences.isTrustedAccessibilityClient(true) // also shows the system prompt
  if (!trusted) throw Error('Grant Accessibility access in Privacy & Security and retry.')
  const nodeRequire = createRequire(import.meta.url)
  const koffi = nodeRequire('koffi')
  const quartz = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
  const foundation = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
  const runtime = koffi.load('/usr/lib/libobjc.A.dylib')

  const Point = koffi.struct({ x: 'double', y: 'double' })
  const cfRelease = foundation.func('void CFRelease(void *)')
  const eventSource = quartz.func('void *CGEventSourceCreate(int)')(-1)
  if (!eventSource) throw Error('Could not create the control event source.')

  const cg = {
    mouseEvent: quartz.func('CGEventCreateMouseEvent', 'void *', ['void *', 'uint32_t', Point, 'uint32_t']),
    keyEvent: quartz.func('void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)'),
    scrollEvent: quartz.func(
      'void *CGEventCreateScrollWheelEvent2(void *, uint32_t, uint32_t, int32_t, int32_t, int32_t)',
    ),
    setText: quartz.func('void CGEventKeyboardSetUnicodeString(void *, size_t, const void *)'),
    setFlags: quartz.func('void CGEventSetFlags(void *, uint64_t)'),
    setField: quartz.func('void CGEventSetIntegerValueField(void *, uint32_t, int64_t)'),
    post: quartz.func('void CGEventPost(uint32_t, void *)'),
    warp: quartz.func('CGWarpMouseCursorPosition', 'int', [Point]),
    decouple: quartz.func('int CGAssociateMouseAndMouseCursorPosition(bool)'),
    keyIsDown: quartz.func('bool CGEventSourceKeyState(int, uint16_t)'),
    buttonIsDown: quartz.func('bool CGEventSourceButtonState(int, uint32_t)'),
    keyCounter: quartz.func('uint32_t CGEventSourceCounterForEventType(int, uint32_t)'),
  }

  // Objective-C message sends, one typed wrapper per return/argument shape.
  const getClass = runtime.func('void *objc_getClass(const char *)')
  const selector = runtime.func('void *sel_registerName(const char *)')
  const msg = (ret, extra = []) => runtime.func('objc_msgSend', ret, ['void *', 'void *', ...extra])
  const send = {
    obj: msg('void *'),
    int: msg('int'),
    str: msg('str'),
    bool: msg('bool'),
    objWithInt: msg('void *', ['int']),
    boolWithUlong: msg('bool', ['unsigned long']),
  }
  const workspace = send.obj(getClass('NSWorkspace'), selector('sharedWorkspace'))
  const RunningApp = getClass('NSRunningApplication')
  const sel = {
    front: selector('frontmostApplication'),
    pid: selector('processIdentifier'),
    dead: selector('isTerminated'),
    byPid: selector('runningApplicationWithProcessIdentifier:'),
    raise: selector('activateWithOptions:'),
    bundle: selector('bundleIdentifier'),
    utf8: selector('UTF8String'),
  }

  const liveApp = (pid) => {
    const app = RunningApp && send.objWithInt(RunningApp, sel.byPid, pid)
    return app && !send.bool(app, sel.dead) ? app : null
  }

  // Creates, optionally tweaks, posts and always releases a CGEvent.
  function fire(event, tweak) {
    if (!event) throw Error('Could not create a system event.')
    try {
      tweak?.(event)
      cg.post(1, event)
    } finally {
      cfRelease(event)
    }
  }

  return {
    close: () => cfRelease(eventSource),
    foreground() {
      const app = workspace && send.obj(workspace, sel.front)
      return (app && send.int(app, sel.pid)) || 0
    },
    exists: (pid) => liveApp(pid) !== null,
    appId(pid) {
      const app = RunningApp && send.objWithInt(RunningApp, sel.byPid, pid)
      const ns = app && send.obj(app, sel.bundle)
      return (ns && send.str(ns, sel.utf8)) || ''
    },
    activate(pid) {
      const app = liveApp(pid)
      return Boolean(app && send.boolWithUlong(app, sel.raise, 2))
    },
    // Physical state comes from the HID system, separate from our synthetic source.
    counter: () => cg.keyCounter(1, 10),
    pressed: (code) => cg.keyIsDown(1, code),
    held: (btn) => cg.buttonIsDown(1, btn),
    warp: (at) => cg.warp(at),
    followHand: (on) => cg.decouple(on),
    move: (at, type, btn) => fire(cg.mouseEvent(eventSource, type, at, btn)),
    button: (type, at, btn, clicks) =>
      fire(cg.mouseEvent(eventSource, type, at, btn), (ev) => cg.setField(ev, 1, clicks)),
    wheel: (dy) => fire(cg.scrollEvent(eventSource, 0, 1, -dy, 0, 0)),
    key: (code, down, flags) => fire(cg.keyEvent(eventSource, code, down), (ev) => cg.setFlags(ev, flags)),
    unicode: (utf16, length, down) =>
      fire(cg.keyEvent(eventSource, 0, down), (ev) => {
        cg.setFlags(ev, 0)
        cg.setText(ev, length, utf16)
      }),
  }
}

const closeTo = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= 2

export function openMacInput(platform, _display, native = bindNative(platform)) {
  const screen = platform.screen
  const st = {
    closed: false,
    held: null, // { which, pos, count } while a mouse button is down
    parked: null, // { home, at } while the cursor rests on an open menu-bar menu
    keyTick: native.counter(),
  }

  // The menu bar is the strip between the display's top edge and its work area.
  function inMenuBar(pt) {
    const d = screen.getDisplayNearestPoint(pt)
    return pt.y >= d.bounds.y && pt.y < d.workArea.y
  }

  const personHoldsKeys = () => MODIFIER_KEYS.some((c) => native.pressed(c)) || native.pressed(KEY_ESCAPE)

  function assertFree() {
    if (st.closed || personHoldsKeys()) throw Error(MSG_REFUSED)
  }

  function frontWindow() {
    if (st.closed) return null
    const pid = native.foreground()
    return pid && pid !== process.pid ? pid : null
  }

  function assertSameFocus(target) {
    assertFree()
    if (!target || frontWindow() !== target) throw Error(MSG_NO_WINDOW)
    // Only sample() advances the counter, so a real keystroke between polls (or in the
    // middle of one of our own down/up pairs) is never swallowed.
    if (native.counter() !== st.keyTick) throw Error('Keyboard input detected. Automatic input canceled.')
  }

  function setButton(which, down, pos = screen.getCursorScreenPoint(), clicks = 1) {
    const right = which === 'right'
    const btn = right ? 1 : 0
    if (down) {
      assertFree()
      if (st.held || native.held(0) || native.held(1)) throw Error('Release the mouse buttons first.')
      native.button(right ? 3 : 1, pos, btn, clicks)
      st.held = { which, pos, count: clicks }
    } else if (st.held?.which === which) {
      st.held = null
      native.button(right ? 4 : 2, pos, btn, clicks)
    }
  }

  function releaseHeld() {
    const h = st.held
    if (h) setButton(h.which, false, h.pos, h.count)
  }

  async function visit(work, end) {
    const here = screen.getCursorScreenPoint()
    // If the person moved the cursor since we parked it, their position becomes home.
    const home = st.parked && closeTo(here, st.parked.at) ? st.parked.home : here
    st.parked = null
    native.followHand(false)
    let keepParked = false
    try {
      const result = await work()
      keepParked = result !== false && Boolean(end) && inMenuBar(end)
      return result
    } finally {
      releaseHeld()
      // An open menu follows the cursor, so after a click in the menu bar it stays put
      // until the next click chooses an item or dismisses the menu.
      if (keepParked) st.parked = { home, at: screen.getCursorScreenPoint() }
      else native.warp(home)
      native.followHand(true)
    }
  }

  function press(name, shared) {
    if (!allowedKeys.has(name)) throw Error('Unsupported shortcut.')
    const code = KEYCODE.get(name.split('+').at(-1))
    if (code == null) throw Error('Unsupported Mac key.')
    if (shared) assertFree()
    else assertSameFocus(frontWindow())
    const flags = (name.includes('primary+') ? FLAG_COMMAND : 0) | (name.includes('shift+') ? FLAG_SHIFT : 0)
    try {
      native.key(code, true, flags)
    } finally {
      native.key(code, false, flags)
    }
  }

  async function typeText(text, signal, stillApproved, steady) {
    const target = frontWindow()
    // Split on code points so a surrogate pair is never cut in half.
    const rest = Array.from(text)
    while (rest.length > 0) {
      signal.throwIfAborted()
      if (steady) await steady()
      else assertSameFocus(target)
      stillApproved?.()
      // One real key event per character; pages that read single keys need that.
      for (const ch of rest.splice(0, 10)) {
        const units = Buffer.from(ch, 'utf16le')
        try {
          native.unicode(units, ch.length, true)
        } finally {
          native.unicode(units, ch.length, false)
        }
      }
      if (rest.length > 0) await pause(18, signal)
    }
  }

  return {
    foreground: frontWindow,
    appId: (pid) => (st.closed || !pid ? '' : (native.appId?.(pid) ?? '')),
    activate(pid) {
      const valid = !st.closed && Number.isInteger(pid) && pid > 0 && pid !== process.pid
      if (!valid || !native.exists(pid) || (frontWindow() !== pid && !native.activate(pid))) {
        throw Error(MSG_NO_WINDOW)
      }
    },
    sample() {
      if (st.closed) throw Error(MSG_REFUSED)
      const at = screen.getCursorScreenPoint()
      const esc = Boolean(native.pressed(KEY_ESCAPE))
      const tick = native.counter()
      const typing = tick !== st.keyTick && !esc
      st.keyTick = tick
      const buttons = (native.held(0) ? 1 : 0) | (native.held(1) ? 4 : 0)
      return { ...at, esc, typing, buttons }
    },
    // False while the person holds a modifier or Esc, or a button we did not press.
    ready: () =>
      !st.closed && !personHoldsKeys() && (st.held !== null || (!native.held(0) && !native.held(1))),
    visit,
    move(pos, dragging) {
      assertFree()
      const right = st.held?.which === 'right'
      native.move(pos, dragging ? (right ? 7 : 6) : 5, dragging && right ? 1 : 0)
      if (st.held) st.held = { ...st.held, pos }
    },
    button: setButton,
    wheel(dy) {
      assertFree()
      native.wheel(dy)
    },
    key: press,
    type: typeText,
    close() {
      if (st.closed) return
      try {
        releaseHeld()
        if (st.parked && closeTo(screen.getCursorScreenPoint(), st.parked.at)) native.warp(st.parked.home)
      } finally {
        st.closed = true
        native.close()
      }
    },
  }
}
