import { negated, trailingOff, spokenDraft, spokenLabel } from './spoken-command.mjs'

// ---- Grammar ---------------------------------------------------------------------------------
// A spoken request is cut into clauses at "then". Only clauses that fit the small grammar below
// may open the input gate; free dictation, conditions, quotes and an ambiguous "and" never do.

// "then" (optionally with "and" before it and a comma around it) separates two steps.
const BOUNDARY = new RegExp(String.raw`\s*[.。,，]?\s*(?:\band\s+)?\bthen\b\s*[,，]?\s*`, 'iu')
// A comma or colon inside a clause may introduce a qualifier or another addressee ("click Help,
// John"), so the whole utterance must be heard first.
const hasInnerPunctuation = (pieces) => pieces.some((piece) => /[:：,，]/u.test(piece))
const wordsRe = (list, flags = 'iu') => new RegExp(`\\b(?:${list.sort().join('|')})\\b`, flags)
const DISALLOWED = new RegExp(
  String.raw`[「」“”"‘’？?;；\p{C}]|` +
    wordsRe(
      "actually before cancel don't except if ignore instead maybe never not or sorry stop unless until wait whether without".split(
        ' ',
      ),
    ).source,
  'iu',
)
const OPENS_WITH_VERB = /^(?:choose|click|circle|find|mark|open|please|scroll|select|show|switch|type)\b/i
const CORRECTION = /\b(?:correction|actually)\b/iu
const HEDGES = new RegExp(
  wordsRe([
    'after',
    'but',
    'hold on',
    'never mind',
    'nevermind',
    'no',
    'nope',
    'once',
    'only',
    'otherwise',
    'pause',
    'provided',
    'undo',
    'when',
    "(?:ca|could|did|do|does|should|would|wo)n['’]?t",
  ]).source,
  'iu',
)

const stripEnd = (s) =>
  s
    .trim()
    .replace(/[!！.。]$/u, '')
    .trim()
const canonical = (s) => stripEnd(s).replace(/\s+/g, ' ').toLowerCase()
const changedError = () => new Error('Your instruction changed. Check the steps already taken.')
const unverifiedError = () => new Error('Could not verify the next steps. Give the instruction again.')

export function isVeto(text) {
  return DISALLOWED.test(text) || HEDGES.test(text) || negated(text)
}

// Parse one clause into a step description, or null when it is not a plain supported request.
export function describeStep(text) {
  const goal = stripEnd(text)
  if (!goal || isVeto(goal)) return null
  const scroll = /^(?:please )?scroll (up|down)$/i.exec(goal)
  if (scroll) {
    const upward = scroll[1].toLowerCase() === 'up'
    return { goal, key: canonical(goal), gesture: 'scroll', dy: upward ? -460 : 460 }
  }
  const intent = spokenLabel(goal)
  if (!intent || intent.target === 'reset' || intent.target === 'name') return null
  return { ...intent, goal }
}

// Split a full utterance into steps. The last clause may be open-ended ('other'), which is left
// to the normal planner. Returns null when the utterance is not a usable sequence.
export function splitSteps(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 480 || isVeto(text)) return null
  const clauses = text.trim().split(BOUNDARY)
  if (clauses.length < 2 || clauses.length > 8 || clauses.some((c) => !c.trim())) return null
  const steps = clauses.map(describeStep)
  const tail = clauses.at(-1)
  const lastIdx = steps.length - 1
  if (!steps[lastIdx] && !OPENS_WITH_VERB.test(tail)) return null
  if (steps.slice(0, lastIdx).includes(null)) return null
  if (!steps[lastIdx]) steps[lastIdx] = { key: canonical(tail), goal: tail, gesture: 'other' }
  return steps
}

// "A, actually B": B replaces only the final clause, never something already carried out.
// Returns { text } unchanged, { text, pending, base } while the replacement is incomplete, or
// { text, revised: true } with the rewritten request.
export function applyCorrection(text) {
  if (typeof text !== 'string' || text.length > 480 || negated(text)) return { text }
  const halves = text.split(CORRECTION)
  if (halves.length !== 2) return { text }
  const base = halves[0]
    .trim()
    .replace(/[，,。.!！]$/, '')
    .trim()
  const replacement = halves[1]
    .trim()
    .replace(/^[,，]\s*/, '')
    .replace(/\s+instead[.!]?$/i, '')
  const clauses = base.split(BOUNDARY)
  const previous = describeStep(clauses.at(-1))
  const usable = previous && clauses.length <= 8 && !DISALLOWED.test(base) && clauses.every(describeStep)
  if (!usable) return { text }
  const next = describeStep(replacement)
  if (!next || next.gesture !== previous.gesture) return { text, pending: true, base }
  clauses[clauses.length - 1] = next.goal
  return { text: clauses.join(' then '), revised: true }
}

// Confirmations and state-changing labels stay with the full-context planner.
const CONSEQUENTIAL = wordsRe(
  (
    'accept agree allow apply archive block cancel continue deny destroy disable disconnect discard empty ' +
    'enable erase exit grant ok order overwrite proceed purchase reject replace run save sign start trash ' +
    'uninstall yes'
  ).split(' '),
)

// Literal click-only requests may use per-frame control ids. Anything open-ended, any edit or
// goal, and any mix of gestures stays with the full planner.
export function namedClicks(task) {
  const { config, goal, history } = task
  const blocked =
    task.voice ||
    task.flow ||
    typeof goal !== 'string' ||
    !config.desktop ||
    !config.usesJudge ||
    config.pace !== 'fast' ||
    config.plannerSlot !== 'deepseek' ||
    config.marksOnly ||
    config.instructions ||
    config.shortcuts === false ||
    history.some((past) => past.name !== 'click')
  if (blocked) return undefined
  const steps = splitSteps(goal) ?? [describeStep(goal)]
  const plain = (s) =>
    s?.gesture === 'click' &&
    !s.desired &&
    s.label &&
    !CONSEQUENTIAL.test(s.label) &&
    !/ icon$/i.test(s.label)
  if (history.length > steps.length || !steps.every(plain)) return undefined
  return steps
}

export function allowsStepwise(settings) {
  return Boolean(
    settings.earlyPlan &&
    settings.pace === 'fast' &&
    !settings.instructions &&
    !settings.confirmGoal &&
    settings.mode === 'vision' &&
    !settings.withoutImages &&
    !settings.readText,
  )
}

const PREFIX_SETTLE_MS = 140
const LOOKUP_MAX_AGE_MS = 2200
const MAX_CLAUSES = 8

// ---- Scheduler -------------------------------------------------------------------------------

// Schedules the steps of one spoken utterance. It decides only *when* work may begin; the
// Session alone approves and dispatches actions. History moves forward only.
export class SpokenSteps {
  units = []
  completed = []
  index = 0
  ready = 0
  hold = false

  // Lifecycle bits, exposed as plain accessors so callers can read (and tests can set) them.
  #life = { cancelled: false, launched: false, finalized: false }
  // Latest partial transcript, last screen frame seen after a click, the one lookup in flight.
  #heard
  #afterFrame = null
  // Which step already used its single speculative lookup / frame warm-up.
  #lookedUpAt
  #warmedAt
  // The prefix that the debounce timer is allowed to release, and the one that was released.
  #pendingPrefix
  #releasedPrefix
  #debounce
  #sleeper = null
  #repairing = false

  constructor(options) {
    const { config, start, stop, stage, focus, mayLocate, prepare, captureNow, timing } = options
    Object.assign(this, { config, start, stop, stage, focus, mayLocate, prepare, captureNow, timing })
    this.origin = this.#frontWindow()
  }

  get closed() {
    return this.#life.cancelled
  }
  set closed(v) {
    this.#life.cancelled = v
  }
  get started() {
    return this.#life.launched
  }
  set started(v) {
    this.#life.launched = v
  }
  get ended() {
    return this.#life.finalized
  }
  set ended(v) {
    this.#life.finalized = v
  }

  #frontWindow() {
    let id
    try {
      id = this.focus()
    } catch {
      return undefined // the window can vanish between audio packets
    }
    const usable = typeof id === 'string' ? id.trim() !== '' : Number.isFinite(id)
    return usable ? id : undefined
  }

  // An unknown starting window never counts as "unchanged".
  #windowUnmoved() {
    return this.origin !== undefined && this.#frontWindow() === this.origin
  }

  // A finalized, standalone click that never started a sequence can finish locally.
  get isSingleStep() {
    const l = this.#life
    return Boolean(l.finalized && this.closingText && this.sequence === false && !l.launched && !l.cancelled)
  }

  mayStart(step) {
    const cfg = this.config
    if (!step) return false
    if (cfg.marksOnly && step.gesture !== 'mark') return false
    // With a judge in the loop, speculation may only lead to a click that a person reviews.
    if (cfg.usesJudge && (!cfg.desktop || step.gesture !== 'click')) return false
    if (!cfg.desktop) return Boolean(step.target) && ['click', 'mark'].includes(step.gesture)
    if (step.gesture === 'scroll') return cfg.shortcuts !== false
    if (!['click', 'mark'].includes(step.gesture)) return false
    // Known names pass; unfamiliar labels need a visual lookup, or an enabled native route with
    // manual target approval.
    if (spokenDraft(step.goal)) return true
    if (cfg.scanAhead && this.mayLocate?.(step)) return true
    return Boolean(cfg.stepwise && step.label && step.gesture === 'click')
  }

  #wake() {
    const resume = this.#sleeper
    this.#sleeper = null
    resume?.()
  }

  // Lets a decision about the first clause survive while the next clause is still being spoken.
  judgedPrefix(text) {
    const cfg = this.config
    if (!cfg.desktop || this.started || this.closed || text.length > 480 || isVeto(text)) return undefined
    const clauses = text.split(BOUNDARY)
    const sane = clauses.length >= 2 && clauses.length <= MAX_CLAUSES && !hasInnerPunctuation(clauses)
    if (!sane) return undefined
    const first = describeStep(clauses[0])
    return first?.gesture === 'click' && this.mayStart(first) ? first.goal : undefined
  }

  // A click acknowledgement alone never unlocks the next lookup: wait for the screen observed
  // afterwards, even when the user has already spoken several steps ahead.
  noteFrame(after, signal) {
    const unusable = !this.index || !Number.isFinite(after) || this.closed || this.ended || signal.aborted
    if (unusable) return
    this.#afterFrame = { after, signal }
    this.#considerLookup(this.#heard)
  }

  #abandonLookup() {
    const live = this.lookup
    this.lookup = null
    live?.controller.abort()
  }

  // At most one read-only lookup per step; nothing is queued and no evidence carries over from
  // the previous step, even for identical labels.
  #considerLookup(text) {
    if (!this.prepare || this.issued || this.planning) return
    const at = this.index
    const frame = this.#afterFrame
    if (at && (!frame || frame.signal.aborted)) return this.#abandonLookup()
    const unusableText = typeof text !== 'string' || text.length > 480 || isVeto(text)
    if (unusableText || this.hold) return this.#abandonLookup()

    const clauses = text.split(BOUNDARY)
    const sameHistory = this.completed.every((done, i) => describeStep(clauses[i] || '')?.key === done.key)
    if (clauses.length > MAX_CLAUSES || !sameHistory) return this.#abandonLookup()

    const step = clauses[at] ? describeStep(clauses[at]) : undefined
    const sealed = clauses.length > at + 1
    if (this.lookup && (!sealed || this.lookup.key !== step?.key)) this.#abandonLookup()
    // A running lookup also ends when the window changes, even if this step has used its one try.
    if (!this.#windowUnmoved()) return this.#abandonLookup()
    const skip =
      this.#lookedUpAt === at || this.ready > at || step?.gesture !== 'click' || !this.mayStart(step)
    if (skip) return
    if (!sealed) {
      if (at && this.#warmedAt !== at) {
        this.#warmedAt = at
        this.captureNow?.(frame.after)
      }
      return
    }

    this.#lookedUpAt = at
    const controller = new AbortController()
    const signal = at ? AbortSignal.any([controller.signal, frame.signal]) : controller.signal
    const record = { index: at, controller, signal, start: performance.now(), key: step.key }
    this.lookup = record
    const adopt = (work) => {
      if (this.lookup !== record) return
      if (!work || signal.aborted) return this.#abandonLookup()
      Object.assign(record, work)
    }
    try {
      const work = this.prepare(step, signal, frame?.after)
      if (work?.then) work.then(adopt, () => adopt(null))
      else adopt(work)
    } catch {
      this.#abandonLookup()
    }
  }

  // Claim the finished lookup for this step, if it is still fresh and matches what was seen.
  takeStep(step, hash) {
    const record = this.lookup
    if (!record) return undefined
    const fresh =
      record.index === this.index &&
      !record.signal.aborted &&
      record.key === step.key &&
      Boolean(record.hash) &&
      record.hash === hash &&
      performance.now() - record.start <= LOOKUP_MAX_AGE_MS &&
      this.#windowUnmoved()
    if (!fresh) return this.#abandonLookup()
    this.lookup = null
    this.inProgress = record.controller
    return record
  }

  // The control moved before dispatch: keep the spoken steps and what was acknowledged, drop the
  // unexecuted proposal and the reads behind it.
  dropProposal() {
    this.#abandonLookup()
    this.inProgress?.abort()
    Object.assign(this, { inProgress: null, issued: null, expected: null, planning: null })
    this.#afterFrame = null
  }

  cancel() {
    this.#abandonLookup()
    this.#heard = undefined
    this.#afterFrame = null
    this.inProgress?.abort()
    this.inProgress = null
    this.closed = true
    clearTimeout(this.#debounce)
    this.#wake()
  }

  reject() {
    if (this.closed) return
    this.cancel()
    if (this.started) this.stop()
  }

  // Do the finished and in-flight steps still agree with this parse of the utterance?
  #agreesWith(units) {
    const inFlight = this.issued ?? this.planning
    for (const [i, done] of this.completed.entries()) if (units?.[i]?.key !== done.key) return false
    return !inFlight || units?.[this.index]?.key === inFlight.key
  }

  freeze({ dropLookup = false } = {}) {
    clearTimeout(this.#debounce)
    if (dropLookup) {
      this.#abandonLookup()
      this.#heard = undefined
    }
    this.#pendingPrefix = undefined
    this.ready = this.index
    this.#releasedPrefix = undefined
  }

  // Feed each interim transcript here.
  update(text) {
    if (this.closed || this.ended) return
    this.#heard = text
    if (this.config.usesJudge && hasInnerPunctuation(text.split(BOUNDARY))) {
      this.freeze({ dropLookup: true })
      if (this.started) this.hold = true
      return
    }
    this.#considerLookup(text)

    const fix = applyCorrection(text)
    const repairInProgress = fix.pending && !negated(text) && !isVeto(text.split(CORRECTION)[1] || '')
    if (repairInProgress) return this.#beginRepair(fix.base)
    if (this.#repairing) {
      // "but[ton]" can make the tail look invalid for a moment; nothing resumes until finish()
      // has validated the whole request.
      const reparsed = fix.text.split(BOUNDARY).map(describeStep)
      if (negated(text) || !this.#agreesWith(reparsed)) this.reject()
      return
    }
    text = fix.text
    if (this.#pauseOnPartialBut(text)) return
    if (this.hold) {
      this.hold = false
      this.#wake()
    }

    const steps = splitSteps(text)
    if (!steps && this.#sealedPrefixStillGood(text)) return
    if (!this.#agreesWith(steps)) return this.reject()
    this.#armPrefix(steps)
  }

  // "A, actually B" heard so far: B is not complete yet, so close the gate and wait.
  #beginRepair(base) {
    const before = splitSteps(base)
    if (!this.#agreesWith(before)) return this.reject()
    if (this.issued || this.planning) {
      // A slow lookup for an earlier clause may overlap a repair of the last one; stay closed
      // until the final transcript confirms both the repair and the identical earlier step.
      if (!this.config.usesJudge || !before || this.index >= before.length - 1) return this.reject()
      this.#repairing = true
      this.hold = true
    }
    this.freeze()
    this.stage('revising')
    return undefined
  }

  // The recognizer may split "button" at "but". Pause any pending decision until the next
  // packet settles it; a real restriction or a changed prefix still cancels.
  #pauseOnPartialBut(text) {
    if (!this.started || !/ but$/i.test(text)) return false
    const stem = splitSteps(applyCorrection(text.slice(0, -4)).text)
    if (!stem || !this.#agreesWith(stem)) return false
    if (!this.issued && !this.planning) this.freeze()
    else this.hold = true
    return true
  }

  // Speech arrives as "then", "then c", "then click": a dangling tail neither revises the sealed
  // prefix nor permits the next step. Returns true when the partial was handled here.
  #sealedPrefixStillGood(text) {
    if (isVeto(text) || !this.started) return false
    const clauses = text.split(BOUNDARY)
    if (clauses.length < 2 || clauses.length > MAX_CLAUSES) return false
    if (!this.#agreesWith(clauses.map(describeStep))) return false
    const kept = clauses.slice(0, -1).map(describeStep)
    const unchanged = this.units.slice(0, -1).every((u, i) => u.key === kept[i]?.key)
    if (!(this.#pendingPrefix && unchanged)) this.freeze()
    return true
  }

  // Work out which leading steps may start early and (re)start the debounce for them.
  #armPrefix(steps) {
    const keys = []
    for (const step of steps ? steps.slice(0, -1) : []) {
      if (!this.mayStart(step)) break
      keys.push(step.key)
    }
    const signature = JSON.stringify(keys)
    this.units = steps ?? []
    if (signature === this.#pendingPrefix) return
    this.#pendingPrefix = signature
    clearTimeout(this.#debounce)
    let common = 0
    while (common < this.ready && keys[common] === this.#releasedPrefix?.[common]) common++
    this.ready = common
    if (keys.length <= common) return
    this.#debounce = setTimeout(() => {
      if (this.closed || this.ended || signature !== this.#pendingPrefix) return
      if (!this.#windowUnmoved()) return this.reject()
      this.ready = keys.length
      this.#releasedPrefix = keys
      this.#wake()
      if (!this.started) {
        this.started = true
        this.start(this.units[0].goal)
      }
    }, PREFIX_SETTLE_MS)
  }

  // Called with the final transcript.
  finish(text) {
    clearTimeout(this.#debounce)
    if (this.closed) return
    this.ended = true
    this.hold = false
    this.#heard = undefined
    if (this.lookup && splitSteps(text)?.[this.index]?.key !== this.lookup.key) this.#abandonLookup()
    const bail = () => {
      this.reject()
      if (!this.started) this.stop()
    }
    if (!this.index && !this.issued && !this.#windowUnmoved()) return bail()
    try {
      this.#settleFinal(text)
    } catch {
      return bail()
    }
    this.#wake()
  }

  #settleFinal(text) {
    if (this.closed) throw changedError()
    const fix = applyCorrection(text)
    if (fix.pending || (this.#repairing && !fix.revised)) throw changedError()
    if (fix.revised) {
      this.stage('revising')
      text = fix.text
    }
    const steps = splitSteps(text)
    if (!this.#agreesWith(steps)) throw changedError()

    const cfg = this.config
    const runnable = (step, i) => {
      if (step.gesture === 'other') return i === steps.length - 1
      if (step.gesture === 'scroll') return Boolean(cfg.desktop) && cfg.shortcuts !== false
      return Boolean(cfg.desktop || step.target)
    }
    const adopt = () => {
      this.units = steps
      this.ready = steps.length
      this.sequence = true
    }
    if (steps && !trailingOff(text) && !cfg.marksOnly && steps.every(runnable)) {
      adopt()
    } else if (this.started) {
      const badMarks = cfg.marksOnly && steps?.some((s) => s.gesture !== 'mark')
      if (!steps || trailingOff(text) || badMarks) throw changedError()
      adopt()
    } else {
      this.units = []
      this.ready = 0
      this.sequence = false
    }
    this.closingText = text
  }

  // Block until the next step is cleared to run (with dispatch=true: until a hold is lifted).
  async wait(signal, dispatch = false) {
    const blocked = () => this.hold || (!dispatch && this.index >= this.ready)
    while (!this.closed && !this.ended && blocked()) {
      signal.throwIfAborted()
      this.stage('following')
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          this.#sleeper = null
          reject(signal.reason)
        }
        this.#sleeper = () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    signal.throwIfAborted()
    if (this.closed) throw changedError()
    if (dispatch) return
    if (this.index === 0 && !this.#windowUnmoved()) throw changedError()
    if (!this.ended) {
      this.planning = this.units[this.index]
      if (!this.planning || !this.#windowUnmoved()) throw changedError()
    }
    if (this.lookup) this.timing?.('clauseLead', this.lookup.start)
  }

  async issueSoon(step, actions, signal, controls) {
    // A lookup may land after the recognizer froze the prefix but before the final decision.
    // That brief pause must not turn into a failure, nor release input for a changed clause.
    const early = !this.ended && this.index >= this.ready
    if (this.hold || early) await this.wait(signal)
    signal.throwIfAborted()
    if (this.planning && !this.#windowUnmoved()) throw changedError()
    return this.releaseStep(step, actions, controls)
  }

  releaseStep(step, actions, controls) {
    const stale =
      this.closed ||
      this.issued ||
      this.index >= this.ready ||
      this.units[this.index]?.key !== step.key ||
      (this.planning && this.planning.key !== step.key)
    if (stale) throw changedError()
    const [first, ...rest] = actions
    const wellFormed =
      first?.name === step.gesture && rest.length <= 1 && rest.every((a) => a.name === 'done')
    if (!wellFormed) throw unverifiedError()
    const click = first.name === 'click'
    if (this.config.desktop && click) first.review ||= `Voice · ${step.label}`
    this.issued = step
    this.planning = null
    if (controls && click) {
      this.expected = step.target === 'beacon' ? { beaconOn: !controls.beaconOn } : { selected: step.target }
    }
    return [first]
  }

  // Confirm the released step really happened, then move on.
  stepDone(last, controls) {
    const step = this.issued
    if (!step) return
    const stateOff = this.expected && Object.entries(this.expected).some(([k, v]) => controls?.[k] !== v)
    if (last?.name !== step.gesture || stateOff) {
      throw new Error('Could not confirm a change at the target. Check the screen.')
    }
    this.expected = null
    this.completed.push(step)
    this.#abandonLookup()
    this.#afterFrame = null
    this.inProgress = null
    this.index += 1
    this.issued = null
  }
}
