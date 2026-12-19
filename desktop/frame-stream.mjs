// Keeps at most one recent screen frame in memory. Nothing leaves this object unless a consumer
// asks for it. A frame's age is measured from when its capture STARTED, not when encoding ended.
const FAST_MS = 100
const SLOW_MS = 800
const stopped = () => new DOMException('Screen capture stopped', 'AbortError')

// Lets one reader give up without cancelling the shared capture other readers wait on.
function raceAbort(promise, signal) {
  const gate = Promise.withResolvers()
  const onAbort = () => gate.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  return Promise.race([promise, gate.promise]).finally(() => signal.removeEventListener('abort', onAbort))
}

export class FrameStream {
  #deps
  #lane = null // the current sampling lane, or null when stopped
  #pending = null // { lane, work } while a capture is running
  #laneCount = 0

  constructor(deps) {
    const { capture, digest, focus, wants } = deps
    this.#deps = { capture, digest, focus, wants, now: deps.now ?? (() => performance.now()) }
  }

  get active() {
    if (!this.#lane) return false
    try {
      if (this.#deps.wants()) return true
    } catch {
      // A closed panel or a missing permission simply means: do not capture.
    }
    this.stop()
    return false
  }

  start(owner, compact = false) {
    const lane = this.#lane
    const same = this.active && lane.owner === owner && lane.compact === compact
    if (same) return
    this.#open(owner, compact, Symbol(), false)
  }

  stop() {
    const lane = this.#lane
    if (!lane) return
    this.#lane = null
    lane.sample = null
    clearTimeout(lane.timer)
    lane.abort.abort()
  }

  // Input happened, so whatever is stored may predate it: start a fresh lane for the same owner.
  markStale() {
    const lane = this.#lane
    if (lane) this.#open(lane.owner, lane.compact, lane.lease, true)
  }

  // Hint that a frame will be wanted soon. Reads still check the capture time and focus.
  captureNow({ after = -Infinity, maxAge = 110 } = {}) {
    if (!this.active || this.#pending || this.latest({ after, maxAge })) return
    if (this.#lane) this.#kick(this.#lane)
  }

  latest({ after = -Infinity, maxAge = 120 } = {}) {
    const sample = this.active ? this.#lane.sample : null
    if (sample === null) return null
    try {
      if (sample.focus === this.#deps.focus()) {
        const age = this.#deps.now() - sample.startedAt
        const fresh = age >= 0 && age <= maxAge && sample.startedAt >= after
        return fresh ? sample : null
      }
    } catch {
      // Fall through and drop the sample; it must not come back if focus returns.
    }
    this.#lane.sample = null
    return null
  }

  async read(signal, options) {
    if (signal.aborted) throw signal.reason
    if (!this.active) throw stopped()
    const lease = this.#lane.lease
    // One shared capture may have begun before an input or a focus change. Allow up to two
    // waits for a replacement, then give up instead of spinning.
    for (let waits = 0; ; waits++) {
      if (signal.aborted) throw signal.reason
      const lane = this.#lane
      if (lane?.lease !== lease) throw stopped()
      const hit = this.latest(options)
      if (hit) return hit.frame
      if (waits === 2) throw Error('The screen capture is out of date. Give the instruction again.')
      const cancel = AbortSignal.any([signal, lane.abort.signal])
      try {
        await raceAbort(this.#launch(lane), cancel)
      } catch (failure) {
        // Replacing the lane after input is fine for this reader; stop() then start() is not.
        if (this.#lane?.lease !== lease || this.#lane === lane) throw failure
      }
    }
  }

  #open(owner, compact, lease, afterInput) {
    this.stop()
    const lane = {
      owner,
      compact,
      lease,
      id: ++this.#laneCount,
      abort: new AbortController(),
      interval: FAST_MS,
      sample: null,
      timer: undefined,
    }
    this.#lane = lane
    if (this.active === false) return
    // After an input the session stamps its time only once perform() has returned, so a capture
    // begun inside perform() would always look too old. Wait one tick instead.
    if (afterInput) this.#arm(lane, 0)
    else this.#kick(lane)
  }

  #arm(lane, delay) {
    lane.timer = setTimeout(() => this.#kick(lane), delay)
    lane.timer.unref?.()
  }

  // Opportunistic capture: failures just slow the lane down; explicit reads report errors.
  #kick(lane) {
    this.#launch(lane).catch(() => {})
  }

  async #launch(lane) {
    if (this.#lane !== lane || !this.active) throw stopped()
    clearTimeout(lane.timer)
    const running = this.#pending
    if (running) {
      if (running.lane === lane) return running.work
      // A native capture may ignore abort, so never overlap captures across lanes.
      await running.work.catch(() => {})
      return this.#launch(lane)
    }
    const work = this.#grab(lane)
    this.#pending = { lane, work }
    try {
      const outcome = await work
      return outcome
    } finally {
      this.#pending = null
      if (this.#lane === lane && this.active) this.#arm(lane, lane.interval)
    }
  }

  async #grab(lane) {
    const { focus, now, capture, digest } = this.#deps
    try {
      const focusBefore = focus()
      const startedAt = now()
      const frame = await capture(lane.abort.signal, lane.compact)
      const completedAt = now()
      if (this.#lane !== lane || !this.active) throw stopped()
      if (focus() !== focusBefore) {
        lane.interval = FAST_MS
        lane.sample = null
        return
      }
      const hash = digest(frame)
      lane.interval = hash === lane.sample?.hash ? Math.min(SLOW_MS, lane.interval * 2) : FAST_MS
      lane.sample = Object.freeze({
        frame,
        hash,
        focus: focusBefore,
        startedAt,
        completedAt,
        generation: lane.id,
      })
    } catch (failure) {
      lane.sample = null
      lane.interval = SLOW_MS
      throw failure
    }
  }
}
