import { readAction, screenOnly } from './actions.mjs'

// A PlanTurn covers one look at the screen: the planner stream, the watcher
// that notices a stale screen, and the early preview of the first action.
// Tasks can outlive a cancelled turn; turns never share a stream.

export class OutdatedPlan extends Error {
  constructor(why) {
    super('The screen changed. Planning again.')
    this.reason = why
  }
}

// Settle with `job`, or reject the moment `signal` aborts, whichever happens first.
export function unlessAborted(job, signal) {
  return new Promise((ok, fail) => {
    const bail = () => fail(signal.reason)
    signal.addEventListener('abort', bail, { once: true })
    Promise.resolve(job)
      .then(ok, fail)
      .finally(() => signal.removeEventListener('abort', bail))
    if (signal.aborted) bail()
  })
}

const INK_KINDS = new Set(['draw', 'arrow', 'mark'])
const STREAM_CAP = 8

// Paints faint hints for leading annotations while the model is still writing.
class HintInk {
  #pen
  #live
  #dirty = false

  constructor(pen) {
    this.#pen = pen
    this.#live = Boolean(pen)
  }

  offer(action) {
    if (!this.#live) return
    if (!INK_KINDS.has(action.name)) {
      // Text, clears and permanent ink wait for the complete reply.
      this.#live = false
      return
    }
    this.#dirty = true
    this.#pen.draw({ ...action, label: '', preview: true })
  }

  wipe() {
    if (this.#dirty) this.#pen.clear()
    this.#dirty = false
  }
}

function guard(signal) {
  if (signal.aborted) throw signal.reason
}

function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}

const identical = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export class PlanTurn {
  #halt = new AbortController()
  #log

  constructor(outer, log) {
    this.#log = log
    this.started = (globalThis.performance ?? Date).now()
    this.signal = AbortSignal.any([this.#halt.signal, outer])
    this.signal.addEventListener('abort', () => this.endWatching(), { once: true })
  }

  #ensureLive() {
    guard(this.signal)
  }

  watch(launch) {
    this.#ensureLive()
    this.endWatching()
    ;[this.target, this.preview] = [null, false]
    const { signal } = this
    this.watcher = launch({
      signal,
      // While an approval overlay hides the click point, background and focus
      // checks continue; the point is rechecked once the overlay is gone.
      // Preview shapes appear in our own capture and are not pending input.
      action: () => (this.preview || screenOnly.has(this.target?.name) ? undefined : this.target),
      markStale: (why) => this.abort(new OutdatedPlan(why)),
    })
  }

  endWatching() {
    const current = this.watcher
    this.watcher = undefined
    current?.stop()
  }

  async check(candidate) {
    this.#ensureLive()
    this.target = candidate
    if (this.watcher) await unlessAborted(this.watcher.check(), this.signal)
    this.#ensureLive()
  }

  abort(why) {
    this.#halt.abort(why)
  }

  // Run one planner call. `run(emit, signal)` calls emit(raw, index) for each
  // parsed action and resolves with the full list. This resolves with the first
  // action once it is safe to start on, or with the whole plan. Passing the
  // same array back to select() claims the stream for this turn.
  async stream(run, callerSignal, guarded = false, penForHints) {
    guard(callerSignal)
    this.#ensureLive()
    this.channel?.halt.abort()

    const began = performance.now()
    const halt = new AbortController()
    const signal = AbortSignal.any([this.signal, halt.signal])
    const forward = () => halt.abort(callerSignal.reason)
    callerSignal.addEventListener('abort', forward, { once: true })

    const gate = deferred()
    const lane = { items: [], halt, cursor: 0, nudge: null }
    const hints = new HintInk(penForHints)
    const wipeHints = () => hints.wipe()
    signal.addEventListener('abort', wipeHints, { once: true })
    this.channel = lane

    // May the first action begin before the whole reply has arrived?
    const mayStartNow = (action) => {
      if (action.name === 'done') return false
      if (penForHints && screenOnly.has(action.name) && action.name !== 'wait') return false
      // Under guard only a concrete input qualifies; a leading annotation or
      // wait must not be mistaken for a finished result.
      return !guarded || (!screenOnly.has(action.name) && action.name !== 'move')
    }

    const emit = (raw, index) => {
      guard(signal)
      if (this.channel !== lane || lane.sealed || index !== lane.items.length || index >= STREAM_CAP)
        throw Error('Invalid streamed action index.')
      const action = readAction(raw)
      lane.items.push(action)
      hints.offer(action)
      if (index === 0) {
        this.#log?.('streamFirstAction', began)
        this.target = action
        if (mayStartNow(action)) {
          lane.head = [readAction(action)]
          lane.cursor = 1
          gate.resolve(lane.head)
        }
      }
      lane.nudge?.()
    }

    const complete = async () => {
      const plan = await run(emit, signal)
      guard(signal)
      const early = lane.items
      if (early.length > 0) {
        const differs =
          early.length !== plan.length || early.some((e, i) => !identical(e, readAction(plan[i])))
        if (differs) throw Error('The streamed action does not match the final plan.')
      }
      lane.sealed = true
      this.#log?.('planComplete', began)
      return plan
    }

    lane.outcome = complete()
      .then(
        (plan) => {
          gate.resolve(plan)
          return Object.freeze({ plan })
        },
        (error) => {
          gate.reject(error)
          if (lane.claimed) this.abort(error)
          lane.error = error
          return Object.freeze({ error })
        },
      )
      .finally(() => lane.nudge?.())

    try {
      return await unlessAborted(gate.promise, signal)
    } finally {
      // After a prefix exists this turn owns the stream; an unclaimed one is
      // cancelled in select(), including when a verifier wins the race.
      signal.removeEventListener('abort', wipeHints)
      hints.wipe()
      callerSignal.removeEventListener('abort', forward)
    }
  }

  // The first streamed action might still gain a dependent field edit, so it
  // is standalone only once a closed one-item reply confirms it.
  matchesEarly(actions) {
    const lane = this.channel
    if (!lane || !actions || lane.head !== actions) return false
    return !lane.sealed || lane.items.length !== actions.length
  }

  get streaming() {
    return this.channel?.claimed === true
  }

  select(chosen) {
    const lane = this.channel
    if (!lane) return
    if (lane.head !== chosen) {
      lane.halt.abort()
      this.channel = undefined
      return
    }
    if (lane.error) throw lane.error
    lane.claimed = true
  }

  // Hand out streamed items in order while the model keeps writing. Even an
  // early "done" waits until the stream has ended cleanly.
  async next() {
    const lane = this.channel
    if (!lane?.claimed) return
    while (lane.cursor >= lane.items.length && !lane.sealed) {
      await unlessAborted(new Promise((resume) => (lane.nudge = resume)), this.signal)
    }
    this.#ensureLive()
    const item = lane.items[lane.cursor++]
    if (item && item.name === 'done') await this.finish()
    // A copy, because reviewers may attach risk or OCR metadata to it.
    return item && readAction(item)
  }

  async finish() {
    const lane = this.channel
    if (!lane?.claimed) return
    const { plan, error } = await unlessAborted(lane.outcome, this.signal)
    if (error !== undefined) throw error
    this.#ensureLive()
    this.channel = undefined
    return plan.slice(lane.cursor - 1).map((a) => readAction(a))
  }
}
