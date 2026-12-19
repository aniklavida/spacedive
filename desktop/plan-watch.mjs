import { compareFrames, describeTarget } from './screen-capture.mjs'

const CLICK_NAMES = new Set(['click', 'doubleClick', 'rightClick'])
const CAPTURE_LIMIT_MS = 2000

// Keeps checking the screen while a plan is being prepared and calls `markStale(reason)` once the
// screenshot the planner used is out of date. The reference frame is fixed, so slow drift still
// accumulates. Only the local pixel sampler runs; a tick never contacts a model.
class ScreenWatch {
  #life = new AbortController()
  #tick = null
  #limit = null
  #inFlight = null
  #cachedFrame
  #cachedEvidence

  constructor(opts) {
    this.o = opts
  }

  get #dead() {
    return this.#life.signal.aborted
  }

  begin() {
    const { signal } = this.o
    signal.addEventListener('abort', this.stop, { once: true })
    if (signal.aborted) this.stop()
    else this.#schedule()
  }

  stop = () => {
    clearTimeout(this.#tick)
    clearTimeout(this.#limit)
    this.o.signal.removeEventListener('abort', this.stop)
    this.#life.abort()
    this.#cachedFrame = this.#cachedEvidence = undefined
  }

  #stale(reason) {
    if (this.#dead) return
    this.stop()
    this.o.markStale(reason)
  }

  #schedule() {
    if (this.#dead) return
    this.#tick = setTimeout(() => this.#sample(), this.o.intervalMs ?? 100)
    this.#tick.unref?.()
  }

  // Was the clicked control legible at plan time but not now?
  #lostTarget(act, now) {
    const base = this.o.baseline
    return CLICK_NAMES.has(act?.name) && describeTarget(base, base, act) && !describeTarget(base, now, act)
  }

  async #inspect() {
    const { focus, focusAtStart, read, evidence, baseline, action } = this.o
    const { calm = false, trusting = false } = this.o
    const drifted = () => focusAtStart !== focus()
    if (this.#dead) return
    if (drifted()) return this.#stale('focus')
    const frame = await read(this.#life.signal)
    if (this.#dead) return
    if (drifted()) return this.#stale('focus')
    if (frame == null) return this.#stale('capture')
    if (frame !== this.#cachedFrame) {
      this.#cachedFrame = frame
      this.#cachedEvidence = evidence(frame)
    }
    const now = this.#cachedEvidence
    if (!now || !baseline) return this.#stale('capture')
    if (now.sourceWidth !== baseline.sourceWidth || now.sourceHeight !== baseline.sourceHeight) {
      return this.#stale('display')
    }
    const act = action()
    const diff = compareFrames(baseline, now, act, { screenChange: 0.03 })
    if (trusting) return
    if (diff.body && !calm) return this.#stale('body')
    if (diff.target) return this.#stale('target')
    // Fine-detail comparison only for clicks that were readable at the start, so an unrelated
    // clock tick cannot invalidate a click aimed at an empty spot.
    if (diff.changed && this.#lostTarget(act, now)) return this.#stale('target')
  }

  #sample() {
    if (this.#dead) return undefined
    if (this.#inFlight) return this.#inFlight
    clearTimeout(this.#tick)
    this.#limit = setTimeout(() => this.#stale('capture'), CAPTURE_LIMIT_MS)
    this.#limit.unref?.()
    const run = this.#inspect()
      .catch(() => this.#stale('capture'))
      .finally(() => {
        clearTimeout(this.#limit)
        this.#inFlight = null
        this.#schedule()
      })
    this.#inFlight = run
    return run
  }

  // A proposal that landed mid-capture must not be judged by that older frame: let it finish,
  // then take a fresh sample.
  check = async () => {
    if (this.#inFlight) await this.#inFlight
    await this.#sample()
  }
}

export function watchScreen(options) {
  const watch = new ScreenWatch(options)
  watch.begin()
  return { stop: watch.stop, check: watch.check }
}
