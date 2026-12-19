import { pause, textTarget, toScreenPoint, glide, screenOnly } from '../core/actions.mjs'
import { confirmTextTarget } from './screen-text.mjs'
import { cropToArea } from '../core/area-view.mjs'
import { openX11Input } from './input-x11.mjs'
import { openMacInput } from './input-macos.mjs'
import { openWindowsInput } from './input-windows.mjs'

const inRect = (r, p) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height
function dist({ x: ax, y: ay }, { x: bx, y: by }) {
  return Math.hypot(bx - ax, by - ay)
}
// Throws the abort reason if the task has been cancelled.
const checkpoint = (signal) => signal.throwIfAborted()

// Milliseconds.
const REST_FOR = 150 // the hand must stay still this long after Approve
const REST_GIVE_UP = 4000
const MOVE_ARRIVAL = 400 // how long a pointer event may take to show up in the sample
const QUIET_FOR = 350 // the person's own typing must pause this long
const QUIET_GIVE_UP = 20_000

const MISSED = 'The pointer missed the target. Stopped.'
const NO_WINDOW = 'Could not confirm the target window. Input cancelled.'
const NO_FOCUS = 'Could not confirm which window has keyboard focus.'

// Which mouse button and how many presses an action stands for.
const pressPlan = (action) => ({
  button: action.name === 'rightClick' ? 'right' : 'left',
  presses: action.name === 'doubleClick' ? 2 : 1,
})

const DRIVERS = { darwin: openMacInput, linux: openX11Input, win32: openWindowsInput }

export class DesktopControl {
  // Public state used by the app and the tests.
  display
  area
  driver
  target // window the bar's actions are meant for
  ownPointer // true when the driver can borrow the cursor, so the person's mouse stays free
  held = null // { button, count } of a mouse button we pressed
  acting = false

  #screen
  #panel
  #events
  #last // latest input sample
  #closed = false
  #pulse
  #movedAt = -Infinity
  #typedAt = -Infinity
  #ours = [] // recent pointer positions we produced ourselves

  constructor(platform, panel, callbacks, driverFactory) {
    this.#panel = panel
    this.#events = callbacks
    this.#screen = platform.screen
    this.display = this.#screen.getPrimaryDisplay()
    this.area = cropToArea(this.display.bounds, callbacks.areaBounds)
    const open = driverFactory ?? DRIVERS[process.platform]
    if (!open) throw Error('Desktop control is unavailable on this system.')
    this.driver = open(platform, this.display)
    try {
      this.#last = this.driver.sample()
      this.target = this.driver.foreground()
    } catch (failure) {
      this.driver.close()
      throw failure
    }
    this.ownPointer = Boolean(this.driver.visit)
    this.#pulse = setInterval(() => {
      try {
        this.#poll()
      } catch {
        callbacks.fault('Could not monitor local input. Desktop control stopped.')
      }
    }, 16)
  }

  // Reads the input state once and reports Esc, a takeover by the person, or a window switch.
  observe() {
    if (this.#closed) return
    const cur = this.driver.sample()
    const prev = this.#last
    this.#last = cur
    if (cur.esc) {
      if (!prev.esc) this.#events.escape()
      return
    }
    const onPanel = inRect(this.#panel.getBounds(), cur)
    const panelHasFocus = this.#panel.isFocused()
    if (!panelHasFocus) {
      const front = this.driver.foreground()
      if (front) this.target = front
    }
    const t = performance.now()
    const mine = this.#ours.some((p) => t - p.time < MOVE_ARRIVAL + 100 && dist(p, cur) <= 2)
    const handMoved = dist(cur, prev) > 1 && !mine
    if (handMoved) this.#movedAt = t
    if (this.ownPointer) {
      if (cur.typing) this.#typedAt = t
      if (handMoved && !this.acting) this.#events.user({ onPanel, focusSwitched: false, acting: false })
      return
    }
    const clicked = Boolean(cur.buttons) && !prev.buttons && !this.held
    const typed = cur.typing && !panelHasFocus
    if (handMoved || (clicked && !onPanel) || typed) {
      const switched = (clicked && !onPanel) || typed
      this.#events.user({ onPanel, focusSwitched: switched, acting: this.acting })
    }
  }

  // Bundle id of the app that would receive typing, or '' when unknown.
  focusedApp() {
    const id = this.#panel.isFocused() ? this.target : this.driver.foreground()
    return (id && this.driver.appId?.(id)) || ''
  }

  requireSameDisplay() {
    const now = this.#screen.getPrimaryDisplay()
    const was = this.display
    const moved = ['width', 'height', 'x', 'y'].some((k) => now.bounds[k] !== was.bounds[k])
    if (this.#closed || now.id !== was.id || now.scaleFactor !== was.scaleFactor || moved) {
      throw Error('The display changed. Turn desktop control on again.')
    }
  }

  #poll() {
    this.observe()
  }

  // Refreshes the input state, then bails out if the task was cancelled.
  #look(signal) {
    this.#poll()
    checkpoint(signal)
  }

  // Polls until `target` is in front and the bar has let go of focus.
  async #awaitFront(target, signal, tries, step) {
    for (let i = 0; i < tries; i++) {
      await pause(step, signal)
      if (!this.#panel.isFocused() && this.driver.foreground() === target) return
    }
    throw Error(NO_WINDOW)
  }

  async restore(signal) {
    if (!this.#panel.isFocused()) return
    const target = this.target
    if (!target) throw Error('Focus the target window first.')
    this.#panel.blur()
    this.driver.activate(target)
    await this.#awaitFront(target, signal, 20, 25)
  }

  async bringBack(target, signal) {
    if (this.#panel.isFocused()) this.#panel.blur()
    this.driver.activate(target)
    await this.#awaitFront(target, signal, 40, 25)
  }

  release() {
    const h = this.held
    if (!h) return
    this.held = null
    this.driver.button(h.button, false, this.#last, h.count)
  }

  // Finished once the app is in front, so the next key goes to it.
  async openApp(name, signal) {
    const before = this.driver.foreground()
    await this.#events.openApp(name)
    for (let i = 0; i < 40; i++) {
      await pause(16, signal)
      const front = this.driver.foreground()
      if (front && !this.#panel.isFocused() && (front !== before || i > 8)) break
    }
    this.#poll()
  }

  // Waits until the person's own typing and clicking pause, then (given a target) makes sure
  // the intended window is in front.
  async settle(signal, target) {
    const began = performance.now()
    for (;;) {
      this.#look(signal)
      const calm = target == null || performance.now() - this.#typedAt >= QUIET_FOR
      if (calm && this.driver.ready()) {
        if (target == null) return
        if (!this.#panel.isFocused() && this.driver.foreground() === target) return
        await this.bringBack(target, signal)
        continue
      }
      if (performance.now() - began > QUIET_GIVE_UP) {
        throw Error('Your mouse or keyboard stayed busy. Ask again when you are ready.')
      }
      await pause(16, signal)
    }
  }

  // Without an own pointer, the real mouse must be at rest and unpressed before we start.
  async #awaitHandRest(signal) {
    const began = performance.now()
    for (;;) {
      this.#look(signal)
      const t = performance.now()
      if (!this.#last.buttons && t - this.#movedAt >= REST_FOR) return
      if (t - began > REST_GIVE_UP) throw Error('The mouse kept moving. Let it rest and ask again.')
      await pause(16, signal)
    }
  }

  async carryOut(action, settings, signal, requireSameWindow, beforeClick) {
    checkpoint(signal)
    this.requireSameDisplay()
    if (screenOnly.has(action.name)) {
      this.#events.overlay(action)
      return
    }
    if (settings.marksOnly) throw Error('Marks only mode cannot use the mouse or keyboard.')
    if (action.name === 'openApp') return this.openApp(action.app, signal)
    if (this.ownPointer) await this.settle(signal)
    else await this.#awaitHandRest(signal)
    // From here on, a pointer movement that is not ours means the person took over.
    this.acting = true
    try {
      return await this.#deliver(action, settings, signal, requireSameWindow, beforeClick)
    } finally {
      this.acting = false
    }
  }

  async #deliver(action, settings, signal, requireSameWindow, beforeClick) {
    if (action.name === 'key' || action.name === 'type') {
      if (this.ownPointer) return this.#keysOwnPointer(action, signal, requireSameWindow)
      return this.#keysSharedPointer(action, signal, requireSameWindow)
    }
    const checkSpot = (p) => {
      if (inRect(this.#panel.getBounds(), p)) {
        throw Error('The control bar overlaps the target. Drag it away and retry.')
      }
      if (!inRect(this.area, p)) throw Error('Move your pointer back to the workspace.')
    }
    if (this.ownPointer)
      return this.#mouseOwnPointer(action, signal, requireSameWindow, beforeClick, checkSpot)
    return this.#mouseSharedPointer(action, settings, signal, requireSameWindow, beforeClick, checkSpot)
  }

  async #keysSharedPointer(action, signal, sameWindow) {
    await this.restore(signal)
    checkpoint(signal)
    if (this.#panel.isFocused() || !this.driver.foreground()) throw Error(NO_FOCUS)
    sameWindow?.()
    if (action.name === 'key') {
      this.driver.key(action.key)
      return
    }
    await this.driver.type(action.text, signal, sameWindow)
    if (!action.enter) return
    await pause(40, signal)
    this.#look(signal)
    sameWindow?.()
    this.driver.key('enter')
  }

  async #keysOwnPointer(action, signal, sameWindow) {
    const target = this.#panel.isFocused() ? this.target : this.driver.foreground()
    if (!target) throw Error(NO_FOCUS)
    const steady = () => this.settle(signal, target)
    const tap = async (name) => {
      await steady()
      sameWindow?.()
      this.driver.key(name, true)
    }
    if (action.name === 'key') return tap(action.key)
    await this.driver.type(action.text, signal, sameWindow, steady)
    if (!action.enter) return
    await pause(40, signal)
    await tap('enter')
  }

  async #mouseSharedPointer(action, settings, signal, sameWindow, beforeClick, checkSpot) {
    const pace = settings.pace
    const textual = Boolean(action[textTarget])
    const quickLinuxClick =
      process.platform === 'linux' && pace === 'fast' && action.name === 'click' && !textual
    const offTarget = () => dist(toScreenPoint(action, this.area), this.#last) > 3

    const goTo = async (dest, dragging) => {
      const end = toScreenPoint(dest, this.area)
      checkSpot(end)
      const advance = (p) => {
        this.#look(signal)
        if (dragging) checkSpot(p)
        this.#ours = [...this.#ours.slice(-5), { ...p, time: performance.now() }]
        this.driver.move(p, dragging)
      }
      const direct = pace === 'fast' && action.name !== 'drag'
      if (direct) advance(end)
      else await glide(this.#last, end, pace, signal, advance)
      await pause(quickLinuxClick ? 8 : direct && !textual ? 18 : 36, signal)
      this.#look(signal)
      const since = performance.now()
      while (dist(end, this.#last) > 3 && performance.now() - since < MOVE_ARRIVAL) {
        await pause(8, signal)
        this.#look(signal)
      }
      if (dist(end, this.#last) > 3) throw Error(MISSED)
    }

    if (action.x != null) await goTo(action, false)
    if (action.name === 'move') return
    if (action.name === 'click' && beforeClick) {
      await beforeClick()
      checkpoint(signal)
      this.#poll()
      if (offTarget()) throw Error(MISSED)
    }
    if (textual) {
      // Read the text again after the pointer settled, and watch for a takeover meanwhile.
      await confirmTextTarget(action, this.#events.locate, signal)
      this.#look(signal)
      if (offTarget()) throw Error(MISSED)
    }
    checkpoint(signal)
    this.requireSameDisplay()
    checkSpot(this.#last)
    // Travel and text lookup take time, so check the window again just before sending.
    if (action.name === 'scroll') {
      sameWindow?.()
      return this.driver.wheel(action.dy)
    }
    const { button, presses } = pressPlan(action)
    for (let count = 1; count <= presses; count++) {
      checkpoint(signal)
      if (this.#last.buttons) throw Error('Release the mouse buttons first.')
      sameWindow?.()
      this.held = { button, count }
      try {
        this.driver.button(button, true, this.#last, count)
        if (action.name === 'drag') await goTo({ x: action.x2, y: action.y2 }, true)
        else await pause(quickLinuxClick ? 16 : 38, signal)
      } finally {
        this.release()
      }
      if (presses === 2 && count === 1) {
        await pause(55, signal)
        this.#look(signal)
      }
    }
    await this.#waitPanelBlur(signal)
  }

  // After a click the target window needs a moment to take focus from the bar.
  async #waitPanelBlur(signal) {
    for (let i = 0; i < 25 && this.#panel.isFocused(); i++) await pause(16, signal)
    this.#poll()
  }

  async #mouseOwnPointer(action, signal, sameWindow, beforeClick, checkSpot) {
    const end = toScreenPoint(action, this.area)
    checkSpot(end)
    if (beforeClick) await beforeClick()
    if (action[textTarget]) await confirmTextTarget(action, this.#events.locate, signal)
    checkpoint(signal)
    this.requireSameDisplay()
    this.#events.overlay({ name: 'pointer', x: action.x, y: action.y, press: action.name !== 'move' })
    await this.settle(signal)
    sameWindow?.()
    const { button, presses } = pressPlan(action)

    // Moves the cursor and waits briefly for it to arrive; false if the hand won.
    const reach = async (p) => {
      this.driver.move(p, false)
      const since = performance.now()
      while (dist(p, this.driver.sample()) > 3) {
        if (performance.now() - since > 120) return false
        await pause(4, signal)
      }
      return true
    }
    const gesture = async () => {
      if (!(await reach(end))) return false
      if (action.name === 'move') return pause(60, signal)
      if (action.name === 'scroll') {
        this.driver.wheel(action.dy)
        return pause(30, signal)
      }
      for (let count = 1; count <= presses; count++) {
        this.driver.button(button, true, end, count)
        let releaseAt = end
        await pause(14, signal)
        if (action.name === 'drag') {
          releaseAt = toScreenPoint({ x: action.x2, y: action.y2 }, this.area)
          checkSpot(releaseAt)
          this.#events.overlay({ name: 'pointer', x: action.x2, y: action.y2, press: true })
          for (let k = 1; k <= 12; k++) {
            const along = (a, b) => a + (b * k) / 12
            this.driver.move(
              { x: along(end.x, releaseAt.x - end.x), y: along(end.y, releaseAt.y - end.y) },
              true,
            )
            await pause(14, signal)
          }
        }
        this.driver.button(button, false, releaseAt, count)
        await pause(presses === 2 && count === 1 ? 50 : 14, signal)
      }
      return true
    }

    // If the person's hand wins the cursor nothing has been pressed, so waiting and retrying is safe.
    for (let attempt = 1; ; attempt++) {
      if ((await this.driver.visit(gesture, end)) !== false) break
      if (attempt === 5) throw Error(MISSED)
      await pause(150, signal)
      await this.settle(signal)
      sameWindow?.()
    }
    await this.#waitPanelBlur(signal)
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#pulse)
    try {
      this.release()
    } finally {
      this.driver.close()
    }
  }
}
