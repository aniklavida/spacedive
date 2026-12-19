import {
  readAction,
  pause,
  describeAction,
  approvalReason,
  textTarget,
  screenOnly,
  asksForWeighty,
  staysGuarded,
} from './actions.mjs'
import { PlanTurn, OutdatedPlan, unlessAborted } from './plan-turn.mjs'
import { TripRecorder } from './trip-recorder.mjs'
import { planShortcut } from './shortcut-plan.mjs'
import { planOffline, takenBack } from './offline-plan.mjs'

// Orchestrates one task at a time: plans steps (offline grammar, shortcuts or a
// model), asks for approval when needed, drives the desktop host, and publishes
// state for the UI. Hosts supply the real screen/input; this file holds the rules.

export const AUTO_APPROVE_MS = 2500

// A plain, unflagged click may be approved by a countdown instead of a button.
export function mayAutoApprove(a, config) {
  if (a.name !== 'click' || a[textTarget] || a.review) return false
  if (config.desktop !== true || config.autoApprove === false) return false
  return !config.stepwise && config.clickCheck !== 'dual'
}

export const defaultSettings = Object.freeze({
  mode: 'local',
  desktop: false,
  pace: 'normal',
  clickCheck: 'single',
  instructions: '',
  stepwise: false,
  scanAhead: false,
  marksOnly: false,
  skipReview: false,
  autoApprove: true,
  confirmGoal: false,
  acceptsCorrections: false,
  usesJudge: false,
  earlyPlan: false,
  shortcuts: true,
  readText: false,
  areaBounds: null,
})

const POINTER_CLICKS = new Set(['rightClick', 'doubleClick', 'click'])
const MARKS_ONLY = 'Marks only is on. Try “Circle the beacon”.'
const NEEDS_OCR = 'Enable “Find labels with local OCR” in Settings.'
const STEP_LIMIT = 36
const ROUND_LIMIT = 12
const SERIES_STEP_LIMIT = 60

// Does this step draw only (a mark, arrow or clear)? A deferred lookup counts by its gesture.
const isAnnotation = (a) => screenOnly.has(a.name === 'locate' ? a.gesture : a.name)

// Does this step send input to the machine (as opposed to drawing or waiting)?
const sendsInput = (a) => a.name !== 'move' && !screenOnly.has(a.name)

const REVISE_RE = new RegExp(
  '^(?:revise\\s*[:：]\\s*|revise the current task\\b\\s*[:：,]?\\s*)([\\s\\S]*)$',
  'i',
)

// "Revise: make it blue" gives "make it blue"; anything else gives undefined.
function reviseText(text) {
  const hit = REVISE_RE.exec(text)
  return hit ? hit[1].trim() : undefined
}

// What the planner is told the goal is: the plain text, or the original plus edits.
function describeGoal(goal, edits) {
  return edits ? { firstRequest: goal, revisions: edits } : goal
}

// True when `a` would just redo recent input. Coordinates are thousandths of
// the viewport; small aiming errors, moves and waits are ignored so toggling
// loops are caught too. Distinct OCR labels may share a location.
function redoesInput(history, a) {
  if (a.name === 'type') {
    const lastInput = history.findLast((h) => sendsInput(h) && h.key !== 'primary+a')
    return lastInput?.name === 'type' && lastInput.text === a.text
  }
  if (!POINTER_CLICKS.has(a.name)) return false
  const recent = history.filter((h) => POINTER_CLICKS.has(h.name)).slice(-4)
  return recent.some((h) => {
    const labelA = a[textTarget]
    const labelH = h[textTarget]
    if (labelA && labelH && String(labelA).toLowerCase() !== String(labelH).toLowerCase()) return false
    return Math.abs(a.x - h.x) <= 8 && Math.abs(a.y - h.y) <= 8
  })
}

const COMMAND_START_RE = new RegExp(
  '^(?:click|press|type|drag|select|open|save|enter|change|choose|toggle|turn on|turn off)\\b',
  'i',
)
const SUCCESS_CLAIM_RE = new RegExp(
  '^(?:done|completed|success(?:ful(?:ly)?)?|clicked|pressed|typed|entered|dragged|selected|opened|saved|' +
    'changed|turned|toggled)\\b',
  'i',
)

// An answer or a limitation is fine with zero inputs; only a success claim
// about an explicit manipulation request is rejected.
function claimsSuccessWithoutActing(goal, verdict) {
  if (/[?？]/.test(goal)) return false
  const request = goal.replace(/^please\s*/i, '')
  if (!COMMAND_START_RE.test(request)) return false
  return SUCCESS_CLAIM_RE.test(verdict.trim().replace(/^i(?:'ve| have)? /i, ''))
}

const NO_CHANGE = 'No visible change detected. Check the screen to confirm the result.'
const REPEATED = 'Repeated action detected. Take over or rephrase your request.'

// Throws when `a` is not acceptable as the next step of this task.
function checkStep(task, a, config) {
  const { history } = task
  if (a.name === 'done') {
    const didInput = history.some(sendsInput)
    const noFreshFrame = task.before == null || task.frame == null || task.before === task.frame
    if (didInput && noFreshFrame) throw Error(NO_CHANGE)
    if (didInput || !config.desktop || config.marksOnly) return
    const goals = [task.goal, ...(task.revisions ?? [])]
    if (goals.some((g) => claimsSuccessWithoutActing(g, a.text)))
      throw Error('No action was taken. Check the screen to confirm the result.')
    return
  }
  const lastTwo = history.slice(-2)
  const sameTwice =
    !POINTER_CLICKS.has(a.name) &&
    lastTwo.length === 2 &&
    lastTwo.every((h) => describeAction(h) === describeAction(a))
  if (sameTwice || redoesInput(history, a)) throw Error(REPEATED)
}

// `wanted === undefined` means no desktop guard. null is a real reading (the
// panel itself is active), so it is compared like any other id.
function windowDrifted(host, wanted) {
  return wanted !== undefined && host.currentFocusId?.() !== wanted
}

function insistOnWindow(host, wanted) {
  if (windowDrifted(host, wanted)) throw Error('Could not confirm the target window. Input cancelled.')
}

// One screenshot can ground one interaction: a click, a field edit (select
// all + type) or a lone key. Anything after that is planned on a fresh screen,
// except waits, which only give the screen time to settle.
function firstInteraction(batch) {
  if (!batch.some(sendsInput)) return batch
  const start = batch.findIndex((a) => sendsInput(a) || a.name === 'wait')
  let stop = start
  const at = (i) => batch[i]
  if (at(stop).name === 'click') stop += 1
  if (at(stop)?.key === 'primary+a' && at(stop + 1)?.name === 'type') stop += 1
  if (at(stop)?.name === 'type') stop += 1
  if (stop === start) stop += 1
  while (at(stop)?.name === 'wait') stop += 1
  return batch.slice(0, stop)
}

// Steps that need no look at the screen first. Where ordinary steps run
// unasked, they follow the first interaction at once.
const BLIND_OK = new Set(['wait', 'type', 'key', 'openApp'])
function stepsUntilNextLook(batch) {
  const head = firstInteraction(batch)
  if (head.some((a) => a.review)) return head
  let stop = head.length
  while (BLIND_OK.has(batch[stop]?.name) && !batch[stop].review) stop += 1
  return batch.slice(0, stop)
}
const runsAhead = (config) => config.desktop && config.skipReview && !config.usesJudge

// Shared by JSON plans and the tail of a finished stream.
function shapeBatch(batch, adaptive, before, frame, ahead = false) {
  if (batch.slice(0, -1).some((a) => a.name === 'done')) throw Error('Only the final action may be done.')
  // Completion claims are untrustworthy until the input has been observed.
  if (batch.at(-1)?.name === 'done' && batch.some(sendsInput)) batch.pop()
  if (!adaptive) return batch
  const kept = ahead ? stepsUntilNextLook(batch) : firstInteraction(batch)
  const unchanged = before != null && (frame == null || frame === before)
  if (unchanged && kept.some(sendsInput)) throw Error(NO_CHANGE)
  return kept
}

// Fingerprint of the pending batch, to catch a model repeating itself.
function fingerprintBatch(task) {
  const key = JSON.stringify(task.pending.map((a) => [describeAction(a), a[textTarget]]))
  const repeats = task.previousBatch === key
  if (repeats && (task.repeatedBatch || task.pending.some((a) => a.name === 'type'))) throw Error(REPEATED)
  return key
}

// Ask the planner for the next steps of this observation. The frame digest
// stays local: it never goes into the provider request, reports or history.
async function planNextBatch(host, task, config, recent, signal, voiceHolds) {
  const { goal, history, before } = task
  const { revisions, rounds, activity, voice, turn } = task
  let digest
  let adaptive = false
  let focus = config.desktop && !config.marksOnly ? host.currentFocusId?.() : undefined
  Object.assign(task, { reviewer: null, evidence: undefined })
  if (rounds === 1) {
    const wrongWindow = focus === null || focus !== task.correctedTarget
    if (revisions && wrongWindow)
      throw Error('Revise an active task in its original window, or enter a complete request.')
    if (config.acceptsCorrections) task.correctedTarget = focus
  }

  const startWatching = (frame, compact) => {
    guardSignal(signal)
    if (!config.desktop || !host.watchPlanning) return
    turn.watch((opts) =>
      host.watchPlanning({
        ...opts,
        frame,
        compact,
        focusAtStart: focus,
        baseline: task.evidence,
        calm: Boolean(host.keepsGoing?.()),
        trusting: (task.staleTargets ?? 0) >= 2,
      }),
    )
  }

  // Preview ink for a streamed annotation, shown only while nothing else
  // (voice, a held flow, another window) has taken over.
  const streamEarly = (run, callSignal, guarded) => {
    const owner = config.desktop && host.previewMark ? host.currentFocusId?.() : null
    const pen =
      owner == null
        ? null
        : {
            draw(a) {
              const blocked = voiceHolds() || task.flow?.hold || windowDrifted(host, owner)
              if (!blocked) host.previewMark(a)
            },
            clear: () => host.removePreview?.(),
          }
    return turn.stream(run, callSignal, guarded, pen)
  }

  // Look right away; retry only while a visible change has not appeared yet.
  // Just the last sample goes on to OCR or the model.
  const sampleAfterChange = async (grab, hash, enough) => {
    adaptive = true
    const delays = before != null && sendsInput(history.at(-1)) ? [0, 50, 150] : [0]
    let sample
    for (const delay of delays) {
      if (delay) await pause(delay, signal)
      guardSignal(signal)
      // A click may open a new window; if focus moved mid-capture, drop the
      // ambiguous sample and look at the new target instead.
      if (focus !== undefined && delay) focus = host.currentFocusId?.()
      sample = await grab()
      guardSignal(signal)
      if (windowDrifted(host, focus)) {
        if (delay !== delays.at(-1)) continue
        throw Error('Could not confirm the target window. Input cancelled.')
      }
      digest = hash(sample)
      if (digest !== before && (!enough || enough(sample))) break
    }
    if (task.actedAt != null) host.timing?.('screenFeedback', task.actedAt)
    return sample
  }

  const request = {
    followFrame: startWatching,
    matchesDraft: (actions) => turn.matchesEarly(actions),
    useEarlyActions: streamEarly,
    goal: describeGoal(goal, revisions),
    history,
    rounds,
    activity,
    voice,
    flow: task.flow,
    actedAt: task.actedAt,
    earlierEvidence: task.earlierEvidence,
    saveEvidence(value) {
      guardSignal(signal)
      task.evidence = value
    },
    adoptGoal(text) {
      guardSignal(signal)
      if (task.flow && text) task.goal = text
    },
    setClickReviewer(fn) {
      guardSignal(signal)
      task.reviewer = fn
    },
    config,
    memory: recent.slice(),
    unchanged: (h) => before != null && h === before,
    mayVerifyOutcome: () => before != null && digest != null && digest !== before,
    requireNextStep: (step) => checkStep({ goal, revisions, history, before, frame: digest }, step, config),
    observe: ({ hash }) => {
      digest = hash
    },
    observeChange: sampleAfterChange,
  }

  const planned = await unlessAborted(host.plan(request, signal), signal)
  guardSignal(signal)
  turn.select(planned)
  const batch = shapeBatch(
    planned.map((a) => readAction(a)),
    adaptive && !config.marksOnly,
    before,
    digest,
    runsAhead(config),
  )
  Object.assign(task, { adaptive, focus, frame: digest, actedAt: null })
  return batch
}

// Drive a generator that yields promises. It runs synchronously until the
// first yielded promise, so purely local steps never wait a tick.
async function runSteps(gen) {
  let step = gen.next()
  while (!step.done) {
    let value
    try {
      value = await step.value
    } catch (error) {
      step = gen.throw(error)
      continue
    }
    step = gen.next(value)
  }
  return step.value
}

function guardSignal(signal) {
  if (signal.aborted) throw signal.reason
}

// A repeated series (a reminder every 30 seconds). One approval covers all
// rounds, and a place on screen must stay the same so nothing lands elsewhere.
function expandSeries(steps, repeat) {
  const { times, seconds, keep } = repeat ?? {}
  if (!(Number.isInteger(times) && times >= 2 && times <= 12)) throw Error('Repeat 2 to 12 times.')
  if (!(Number.isFinite(seconds) && seconds >= 5 && seconds <= 300))
    throw Error('Repeat every 5 to 300 seconds.')
  const inRange = (v) => Number.isFinite(v) && v >= 0 && v <= 1000
  if (!(inRange(keep?.x) && inRange(keep?.y)))
    throw Error('Give the place that must stay the same while this repeats.')
  const unsuitable = steps.some((a) => a.name === 'done' || a.name === 'locate')
  if (unsuitable || steps.length * times > SERIES_STEP_LIMIT)
    throw Error(`This series is too long. Use at most ${SERIES_STEP_LIMIT} steps.`)
  const expanded = []
  for (let round = 1; round <= times; round++) {
    for (const a of steps) {
      expanded.push(readAction(a.name === 'type' ? { ...a, text: a.text.replaceAll('{n}', round) } : a))
    }
  }
  return {
    steps: expanded,
    series: { size: steps.length, times, seconds, keep: { x: keep.x, y: keep.y }, approved: false },
  }
}

export class TaskSession {
  // One owner of the actuator at a time. Each await that can outlive its
  // request is followed by an abort check, even for providers ignoring cancel.
  constructor(host, publish, { approveInMs = AUTO_APPROVE_MS } = {}) {
    Object.assign(this, { host, publish, approveInMs, seq: 0, escapedAt: -Infinity })
    this.config = { ...defaultSettings }
    this.state = { phase: 'idle', text: '', step: 0 }
    this.memory = []
  }

  setState(phase, text, extra = {}) {
    const task = this.task
    task?.activity.change(phase, extra.kind)
    if (task && (phase === 'done' || phase === 'error' || phase === 'idle'))
      extra.report = task.activity.report()
    this.state = { phase, text, step: task?.history.length ?? 0, ...extra }
    this.publish(this.state)
  }

  interruptTask() {
    const task = this.task
    if (task) {
      task.turn?.abort()
      task.turn = null
      task.reviewer = null
    }
    const { approval, controller } = this
    this.approval = this.controller = null
    approval?.clear?.()
    controller?.abort()
    this.host.cancel?.()
  }

  stopTask(statusText = 'Stopped') {
    this.scroll = null
    this.interruptTask()
    this.setState('idle', statusText)
    this.task = null
  }

  forgetHistory() {
    this.stopTask('History cleared')
    this.memory.length = 0
    this.host.forget?.()
  }

  // One Esc stops; a second one within a second also hides the bar.
  pressEscape(now = performance.now()) {
    const gap = now - this.escapedAt
    if (gap >= 0 && gap <= 1000) {
      this.escapedAt = -Infinity
      this.stopTask()
      this.host.exit?.()
      return
    }
    this.escapedAt = now
    this.stopTask('Stopped. Esc again hides the bar')
  }

  handOver(reason = 'You took over') {
    if (!this.controller || !this.task) return
    this.interruptTask()
    this.setState('paused', reason)
  }

  // Pause input while speech is still being heard. Returns a release function.
  holdForVoice(holder) {
    if (!this.controller || !this.task) return
    const task = this.task
    task.voiceEpoch = (task.voiceEpoch ?? 0) + 1
    const gate = new AbortController()
    const previous = this.heldForVoice
    const hold = { task, owner: holder, signal: gate.signal, wake: () => gate.abort() }
    this.heldForVoice = hold
    // Waiters on the old hold move over to this one as it is retired.
    previous?.wake()
    return () => {
      if (this.heldForVoice === hold) this.heldForVoice = null
      gate.abort()
    }
  }

  async waitForVoice(task, signal) {
    for (;;) {
      const hold = this.heldForVoice
      if (!hold || hold.task !== task || hold.signal.aborted) break
      guardSignal(signal)
      const either = AbortSignal.any([signal, hold.signal])
      await new Promise((resolve) => either.addEventListener('abort', resolve, { once: true }))
    }
    guardSignal(signal)
  }

  continueTask() {
    const task = this.task
    if (this.state.phase !== 'paused' || !task) return
    if (task.external)
      return this.stopTask('The external action was interrupted. Give the instruction again.')
    const flow = task.flow
    if (flow?.closed && !flow.closingText)
      return this.stopTask('The voice sequence was interrupted. Please give a new instruction.')
    if (flow?.closed) {
      task.goal = flow.closingText
      task.flow = null
    }
    // The world may have changed while paused, so a model plan is dropped and
    // re-observed; offline steps keep theirs. A half-sent input is never
    // replayed because we cannot tell whether it landed or moved focus.
    if (task.inputInFlight) {
      return this.stopTask(
        POINTER_CLICKS.has(task.inputInFlight)
          ? 'Click interrupted. Please issue a new command.'
          : 'Action interrupted. Give a new instruction.',
      )
    }
    if (!task.local) task.pending = []
    return this.runActions()
  }

  answerReview(id, accept) {
    const open = this.approval
    if (!open || open.id !== id) return
    if (!accept) return this.stopTask('Cancelled')
    this.approval = null
    open.resolve()
  }

  // A hand on the mouse means the person wants to decide: keep the request
  // open and wait for the button instead of auto-approving or dropping it.
  stopCountdown() {
    const { phase, text, id, review, approveInMs } = this.state
    if (phase !== 'review' || !(approveInMs > 0) || this.approval?.id !== id) return
    this.approval.clear()
    this.setState(phase, text, { id, review, approveInMs: 0 })
  }

  askApproval(a, signal, title = describeAction(a)) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const countdown = mayAutoApprove(a, this.config) ? this.approveInMs : 0
      let timer = null
      const stopTimer = () => {
        clearTimeout(timer)
        timer = null
      }
      const onAbort = () => {
        stopTimer()
        if (this.approval?.id === id) this.approval = null
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.approval = {
        id,
        clear: stopTimer,
        resolve() {
          stopTimer()
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      if (countdown > 0) timer = setTimeout(() => this.answerReview(id, true), countdown)
      this.setState('review', title, { id, review: a.review || '', approveInMs: countdown })
    })
  }

  startTask(text, { voice = false, hearingVoice, flow, route: planPath } = {}) {
    text = text.trim()
    if (!text || text.length > 2500) return this.stopTask('Enter 1 to 2500 characters.')
    const wantsStop = /^(?:stop|cancel)[。.!！]?$/i.test(text)
    const localOrEarly = this.config.mode === 'local' || (voice && this.config.earlyPlan)
    if (wantsStop || (localOrEarly && takenBack(text))) return this.stopTask()
    if (/^resume[。.!！]?$/i.test(text) && this.state.phase === 'paused') return this.continueTask()

    const prev = this.task
    let edit
    if (this.config.acceptsCorrections) edit = reviseText(text) ?? (planPath === 'revise' ? text : undefined)
    let goal = text
    let edits
    if (edit !== undefined) {
      if (!edit || !prev || prev.local)
        return this.stopTask('Revise an active task in its original window, or enter a complete request.')
      goal = prev.goal
      edits = [...(prev.revisions ?? []), edit]
      if (JSON.stringify(describeGoal(goal, edits)).length > 2500)
        return this.stopTask('The revised task is too long. Enter the complete request again.')
    }
    this.interruptTask()
    if (prev && !edits) this.noteAction(prev, 'Interrupted by a new instruction')
    const earlier = this.scroll
    this.scroll = null
    this.task = {
      activity: (voice && !edits && hearingVoice) || new TripRecorder(),
      goal,
      revisions: edits,
      correctedTarget: edits ? prev.correctedTarget : undefined,
      voice,
      flow: edits ? undefined : flow,
      history: [],
      pending: [],
      rounds: 0,
      local: this.config.mode === 'local',
    }
    // A local follow-up may use only the preceding scroll; its direction and
    // time are never part of the task text handed to a model planner.
    return this.runActions(earlier)
  }

  // Offline commands only. Deferred OCR steps come from the local parser alone,
  // so an external command is never sent to a cloud planner or resumed later.
  startLocalCommand(text) {
    const usable = typeof text === 'string' && text.trim() !== '' && text.length <= 2500
    if (!usable) throw Error('Enter 1 to 2500 characters.')
    const plan = planOffline(text.trim())
    // The final entry is the parser's own completion marker.
    if (plan.length > 9) throw Error('Provide 1 to 8 actions.')
    return this.#beginPrepared(plan, text)
  }

  // `agreed` means the person already said yes to exactly these steps in chat.
  startActions(list, goal = 'MCP action', repeat, agreed = false) {
    if (!Array.isArray(list) || list.length < 1 || list.length > 8) throw Error('Provide 1 to 8 actions.')
    let steps = list.map((item) => readAction(item))
    let series
    if (repeat !== undefined) {
      if (!this.config.desktop || this.config.marksOnly) throw Error('Repeating needs desktop control.')
      ;({ steps, series } = expandSeries(steps, repeat))
    }
    if (steps.slice(0, -1).some((a) => a.name === 'done')) throw Error('Only the final action may be done.')
    if (steps.at(-1).name !== 'done') steps.push({ name: 'done', text: 'Done' })
    return this.#beginPrepared(steps, goal, series, agreed === true)
  }

  // Prepared steps carry no window of their own. Text goes to whichever window
  // the last click or opened app brought forward; inside a series, always the
  // same one.
  #windowFor(task, a) {
    const current = this.host.currentFocusId?.()
    if (!task.external || !this.host.keepsGoing?.()) return current
    if (a.name !== 'key' && a.name !== 'type') {
      if (a.name !== 'wait') task.focus = undefined
      return current
    }
    const owner = task.series ?? task
    owner.focus ??= current
    return owner.focus
  }

  // Before each round of a series: approval for the first, a timed pause and a
  // check that the watched place is still the same for the others.
  *#beginRound(task, signal) {
    const { series, history, goal } = task
    const round = history.length / series.size
    const host = this.host
    if (round === 0 && !task.agreed) {
      const typed = task.pending.filter((a) => a.name === 'type').map((a) => `“${a.text}”`)
      const sample = typed.length > 1 ? `${typed[0]} to ${typed.at(-1)}` : (typed[0] ?? 'The same steps')
      const note = `${sample}, ${series.times} times, one every ${series.seconds} seconds. One Approve covers all of them. Esc stops.`
      yield this.askApproval({ ...task.pending[0], review: note }, signal, goal)
      guardSignal(signal)
    }
    if (round === 0) {
      series.approved = true
      series.place = yield host.rememberPlace(series.keep, signal)
      if (!host.samePlace(series.place, series.place))
        throw Error('Could not recognise the place that must stay the same. Nothing was sent.')
    } else {
      this.setState('running', `${round} of ${series.times} done. Waiting for the next one.`, {
        kind: 'wait',
      })
      yield pause(Math.max(0, series.startedAt + series.seconds * 1000 - performance.now()), signal)
      const giveUpAt = performance.now() + 20_000
      for (;;) {
        const here = yield host.rememberPlace(series.keep, signal)
        if (host.samePlace(series.place, here)) break
        guardSignal(signal)
        if (performance.now() > giveUpAt)
          throw Error(`The window is no longer in view. Stopped after ${round} of ${series.times}.`)
        yield pause(1000, signal)
      }
    }
    guardSignal(signal)
    series.startedAt = performance.now()
    series.round = round
  }

  #beginPrepared(pending, goal, series, agreed = false) {
    const config = this.config
    if (config.marksOnly && pending.some((a) => !isAnnotation(a))) throw Error(MARKS_ONLY)
    if (!config.readText && pending.some((a) => a.name === 'locate')) throw Error(NEEDS_OCR)
    const prev = this.task
    this.interruptTask()
    if (prev) this.noteAction(prev, 'Interrupted by a new instruction')
    this.scroll = null
    this.task = {
      activity: new TripRecorder(),
      goal: String(goal || 'MCP action').slice(0, 200),
      voice: false,
      history: [],
      pending,
      rounds: 1,
      local: true,
      external: true,
      series,
      agreed,
    }
    return this.runActions()
  }

  // Remember a finished or interrupted task so the next planner call has context.
  noteAction(task, outcome) {
    if (task.external || (task.local && this.config.mode !== 'local')) return
    this.memory.push({
      goal: describeGoal(task.goal, task.revisions),
      actions: task.history.slice(-5).map(describeAction),
      result: outcome,
    })
    while (this.memory.length > 4) this.memory.shift()
  }

  async runActions(earlier) {
    const settings = { ...this.config }
    const task = this.task
    const abort = (this.controller = new AbortController())
    let churn = 0
    let seenSteps = task.history.length
    for (;;) {
      try {
        await this.driveTask(task, settings, earlier, abort.signal)
        return
      } catch (error) {
        if (abort.signal.aborted) return
        if (!(error instanceof OutdatedPlan) || task.inputInFlight) {
          this.interruptTask()
          this.setState('error', error.message || 'Action interrupted.')
          this.task = null
          return
        }
        // The screen moved under a model plan: drop it and look again.
        const turn = task.turn
        if (turn) {
          this.host.timing?.('planInterrupted', turn.started)
          this.host.timing?.('invalidated' + error.reason, turn.started)
        }
        turn?.abort(error)
        Object.assign(task, { turn: null, reviewer: null, pending: [] })
        this.host.dropPlan?.(task)
        if (error.reason === 'target') task.staleTargets = (task.staleTargets ?? 0) + 1
        if (error.reason === 'focus' && !this.host.keepsGoing?.())
          return this.handOver('The target window changed. Check it before you continue.')
        if (seenSteps !== task.history.length) {
          churn = 0
          seenSteps = task.history.length
        }
        churn += 1
        if (churn <= (this.host.keepsGoing?.() ? 6 : 2)) continue
        this.interruptTask()
        this.setState('error', 'The screen keeps changing. Try again when it is stable.')
        this.task = null
        return
      }
    }
  }

  // The main loop: one iteration vets and performs one step.
  driveTask(task, settings, earlier, parent) {
    return runSteps(this.#loop(task, settings, earlier, parent))
  }

  *#loop(task, settings, earlier, parent) {
    for (;;) {
      guardSignal(parent)
      const s = { task, settings, parent, host: this.host, batchKey: undefined }
      const waiting = this.#ensureQueue(s, earlier)
      if (waiting) yield waiting
      s.signal = task.turn?.signal ?? parent
      guardSignal(s.signal)
      // The step about to run; a deferred OCR lookup becomes concrete here.
      // (Inlined: extra async layers would delay the state tests observe.)
      const head = task.pending[0]
      s.a = head
      if (head.name === 'locate') {
        if (!settings.desktop || !settings.readText) throw Error(NEEDS_OCR)
        this.setState('thinking', head.label)
        guardSignal(s.signal)
        s.a = readAction(yield this.host.locate(head, s.signal))
        guardSignal(s.signal)
        if (s.a.name !== head.gesture) throw Error('Invalid text location result.')
      }
      if (settings.marksOnly && !screenOnly.has(s.a.name)) throw Error(MARKS_ONLY)
      if (!task.local) checkStep(task, s.a, settings)
      if (s.a.name === 'done') return yield* this.#complete(s)

      if (task.series && task.series.round !== Math.floor(task.history.length / task.series.size))
        yield* this.#beginRound(task, s.signal)
      const cap = task.series ? SERIES_STEP_LIMIT : STEP_LIMIT
      if (task.history.length >= cap) throw Error(`Reached the ${STEP_LIMIT}-step limit.`)

      this.#pickWindow(s)
      yield* this.#vet(s)
      yield* this.#closeStream(s)
      yield* this.#awaitQuiet(s)
      yield* this.#dispatch(s)
      yield* this.#afterStep(s)
    }
  }

  // Fill task.pending: take the next streamed step, or plan a new batch. It
  // returns a promise only when something really has to be awaited, so purely
  // local work stays synchronous.
  #ensureQueue(s, earlier) {
    const { task, parent } = s
    if (!task.pending.length && task.turn) {
      return task.turn.next().then((streamed) => {
        guardSignal(parent)
        if (streamed) task.pending.push(streamed)
        else {
          task.turn.abort()
          task.turn = null
        }
        return this.#planIfEmpty(s, earlier)
      })
    }
    return this.#planIfEmpty(s, earlier)
  }

  #planIfEmpty(s, earlier) {
    const { task, settings, parent } = s
    if (task.pending.length) return
    if (++task.rounds > ROUND_LIMIT)
      throw Error('Reached the 12-round limit. Check the progress before you continue.')
    this.setState('thinking', task.revisions?.at(-1) ?? task.goal)
    guardSignal(parent)
    task.activity.route = 'local'
    const firstLook = task.rounds === 1 && !task.flow && !task.revisions
    const shortcut = firstLook
      ? planShortcut(task.goal, settings, earlier, undefined, this.host.findApp)
      : null
    task.local = settings.mode === 'local' || Boolean(shortcut)
    if (task.local) {
      const plan = shortcut ?? planOffline(task.goal, this.host.anchors?.(), { voice: task.voice })
      return this.#takePlan(s, plan)
    }
    task.activity.route = settings.mode
    task.turn = new PlanTurn(parent, this.host.timing)
    const inVoiceHold = () => this.heldForVoice?.task === task
    return planNextBatch(this.host, task, settings, this.memory, task.turn.signal, inVoiceHold).then((plan) =>
      this.#takePlan(s, plan),
    )
  }

  #takePlan(s, plan) {
    const { task, settings, parent } = s
    guardSignal(parent)
    task.pending = plan
    if (task.pending.length === 0) throw Error('There is no action to run.')
    if (!task.local) s.batchKey = fingerprintBatch(task)
    if (settings.marksOnly && task.pending.some((a) => !isAnnotation(a))) throw Error(MARKS_ONLY)
  }

  *#complete(s) {
    const { task, a, signal, parent } = s
    yield task.turn?.check(a)
    guardSignal(signal)
    task.turn?.abort()
    const only = task.history.length === 1 ? task.history[0] : null
    if (task.local && !task.external && only?.name === 'scroll')
      this.scroll = { direction: Math.sign(only.dy), time: performance.now() }
    this.noteAction(task, a.text)
    this.setState('done', a.text)
    guardSignal(parent)
    this.controller = this.task = null
  }

  // Which window must stay in front for this step (undefined: no guard).
  #pickWindow(s) {
    const { task, settings, a } = s
    if (!settings.desktop || screenOnly.has(a.name)) s.focus = undefined
    else s.focus = task.local ? this.#windowFor(task, a) : task.focus
  }

  // Throws unless it is still safe to send input to the intended window.
  #sameWindow(s) {
    const { task, focus } = s
    if (task.flow?.hold) throw Error('The instruction is not confirmed. Paused.')
    // A prepared list cannot ask a planner again: a click chooses its window by
    // place and typing brings its own window back first.
    const keeps = this.host.keepsGoing?.()
    if (task.external && keeps) return
    // Nothing has been sent yet, so look again rather than give up.
    if (keeps && windowDrifted(this.host, focus)) {
      task.inputInFlight = null
      throw new OutdatedPlan('focus')
    }
    insistOnWindow(this.host, focus)
  }

  // Risk judging, the optional second click check and the person's approval.
  *#vet(s) {
    const { task, settings, signal, host } = s
    const clickStep = POINTER_CLICKS.has(s.a.name)
    // The person may have switched windows. Text belongs to the window it was
    // planned for, so bring that one back before anything else.
    if (
      (s.a.name === 'key' || s.a.name === 'type') &&
      s.focus &&
      host.keepsGoing?.() &&
      windowDrifted(host, s.focus)
    )
      yield host.regainFocus(s.focus, signal)

    // A second model call runs next to the human decision and can only veto.
    s.secondCheck = settings.clickCheck === 'dual' && !task.local && clickStep
    if (s.secondCheck && !task.reviewer) throw Error('Visual check incomplete. Click cancelled.')
    const eager = (settings.usesJudge || task.turn?.streaming) && s.secondCheck
    const early = eager
      ? Promise.resolve(task.reviewer(s.a, signal)).then(
          () => null,
          (err) => err,
        )
      : null
    const confirmTarget = async () => {
      if (!early) return task.reviewer(s.a, signal)
      const err = await early
      if (err) throw err
    }

    if (settings.usesJudge && !task.local && sendsInput(s.a)) {
      if (task.flow?.hold) yield task.flow.wait(signal, true)
      this.#sameWindow(s)
      // A fresh sample and the risk vote are independent, read-only work. The
      // approved input still gets its own check after review.
      const [judged] = yield unlessAborted(
        Promise.all([host.judgeAction(s.a, task, signal), task.turn?.check(s.a)]),
        signal,
      )
      s.a = judged
      guardSignal(signal)
    }

    // A closed stream item can be reviewed already; the actuator is still
    // guarded by final validation and the scene check just before dispatch.
    const a = s.a
    const wording = [task.goal, ...(task.revisions ?? [])].join(' ')
    // Prepared steps carry text written by the assistant, not the person's words.
    const personAsked =
      !task.external && settings.skipReview && host.requestApproves?.() && asksForWeighty(wording)
    const app = host.focusedApp?.()
    const preApproved = (task.agreed || task.series?.approved || personAsked) && !staysGuarded(a, app)
    const reason = preApproved ? '' : approvalReason(a, settings, { goal: wording, app })
    s.review = reason !== '' || (s.secondCheck && settings.desktop)

    if (task.turn && a.name !== 'wait') {
      if (!settings.usesJudge || !sendsInput(a)) yield task.turn.check(a)
      guardSignal(signal)
      task.turn.preview = Boolean(s.review && a.x != null && host.preview)
      // Our own annotation must not be mistaken for an obscured click target.
      if (screenOnly.has(a.name)) task.turn.target = undefined
    }

    if (s.review) {
      if (task.flow?.hold) yield task.flow.wait(signal, true)
      this.#sameWindow(s)
      host.preview?.(a)
      guardSignal(signal)
      const asked = performance.now()
      const shown = settings.skipReview && reason ? { ...a, review: reason } : a
      const approved = this.askApproval(shown, signal).then(() => {
        guardSignal(signal)
        host.timing?.('approval', asked)
        if (s.secondCheck) this.setState('thinking', 'Checking click location…', { verifyingTarget: true })
      })
      if (s.secondCheck) yield unlessAborted(Promise.all([approved, confirmTarget()]), signal)
      else yield approved
    } else if (s.secondCheck) {
      yield unlessAborted(confirmTarget(), signal)
    }
    guardSignal(signal)
    if (s.review || s.secondCheck) task.reviewer = null
  }

  // After approval: finish reading a streamed reply and stop watching the screen.
  *#closeStream(s) {
    const { task, settings, signal, a, host } = s
    const turn = task.turn
    // A wait is a boundary too: a later click must not reuse the old frame just
    // because the two actions arrived separately.
    const boundary = !screenOnly.has(a.name) || (a.name === 'wait' && turn?.streaming)
    if (!turn || !boundary) return
    const rest = yield turn.finish()
    guardSignal(signal)
    if (rest) {
      // A streamed click may be followed by one field edit: same one-interaction
      // limit as a plan delivered as JSON.
      task.pending = shapeBatch(
        rest,
        task.adaptive && !settings.marksOnly,
        task.before,
        task.frame,
        runsAhead(settings),
      )
      s.batchKey = fingerprintBatch(task)
    }
    if (a.name === 'wait') return
    // The approval badge covers the click point; remove it before looking there
    // again. Native click checks do this already (and wait for the compositor),
    // so skip a second acquisition when one of them will run.
    const checksLater =
      (settings.usesJudge && sendsInput(a)) ||
      (s.review && task.evidence && POINTER_CLICKS.has(a.name) && host.lookAgain)
    if (!checksLater && turn.watcher && (s.review || rest || s.secondCheck)) {
      if (turn.preview) {
        host.removePreview?.()
        yield pause(40, signal)
        turn.preview = false
      }
      yield turn.check(a)
      guardSignal(signal)
    }
    turn.endWatching()
  }

  // Last checks before input: wait out a voice hold, re-validate the target.
  *#awaitQuiet(s) {
    const { task, settings, signal, a, host } = s
    s.whileHeld = Boolean(settings.usesJudge && sendsInput(a))
    let announced = false
    for (;;) {
      if (s.whileHeld) yield this.waitForVoice(task, signal)
      if (task.flow?.hold) yield task.flow.wait(signal, true)
      guardSignal(signal)
      const edits = task.voiceEpoch
      if (s.whileHeld && !task.local) {
        this.#sameWindow(s)
        const current = yield unlessAborted(host.recheckPlan(a, task, signal), signal)
        guardSignal(signal)
        if (!current) throw new OutdatedPlan('revalidation')
      } else if (s.review && task.evidence && POINTER_CLICKS.has(a.name)) {
        this.#sameWindow(s)
        const quick = settings.pace === 'fast' && !settings.readText
        yield unlessAborted(host.lookAgain?.(task.evidence, a, signal, quick), signal)
        guardSignal(signal)
      }
      if (!announced) this.setState('running', describeAction(a), { kind: a.name })
      announced = true
      guardSignal(signal)
      // A voice hold may start and end during the final capture; refresh the
      // evidence once it clears, even if no new command arrived.
      if (task.flow?.hold) continue
      if (!s.whileHeld || (edits === task.voiceEpoch && this.heldForVoice?.task !== task)) return
    }
  }

  // Send the step to the host.
  *#dispatch(s) {
    const { task, settings, signal, a, host } = s
    this.#sameWindow(s)
    // A takeover may discard an unapproved plan, so the batch is counted only
    // when its first step actually goes out.
    if (s.batchKey !== undefined) {
      task.repeatedBatch = task.previousBatch === s.batchKey
      task.previousBatch = s.batchKey
    }
    // Dequeue first: a half-delivered key or drag must never be replayed.
    task.inputInFlight = sendsInput(a) ? a.name : null
    task.pending.shift()
    let editsAtSend = task.voiceEpoch

    // The end of the SAME utterance can arrive while the pointer travels. A
    // still-identical issued clause may then continue after final speech
    // recognition and a new screen check; new speech or a second hold vetoes.
    const issued = s.whileHeld && a.name === 'click' && task.flow?.issued
    const settleVoice = issued
      ? async () => {
          const hold = this.heldForVoice
          const stillOurs =
            hold?.task === task &&
            hold.owner === task.flow &&
            !task.flow.ended &&
            task.voiceEpoch === (editsAtSend ?? 0) + 1
          if (!stillOurs) return
          const seen = task.voiceEpoch
          await this.waitForVoice(task, signal)
          const flow = task.flow
          const changed =
            flow.closed ||
            !flow.ended ||
            flow.issued !== issued ||
            flow.units[flow.index]?.key !== issued.key ||
            seen !== task.voiceEpoch
          if (changed) throw Error('The instruction changed. Paused.')
          this.#sameWindow(s)
          if (!(await unlessAborted(host.recheckPlan(a, task, signal), signal)))
            throw Error('The target changed. Give the instruction again.')
          guardSignal(signal)
          editsAtSend = seen
        }
      : undefined

    if (a.name === 'wait') {
      yield host.waitForScreen?.(a.ms, signal) ?? pause(a.ms, signal)
    } else {
      const lastCheck = () => {
        // New speech may begin during pointer travel or a focus restore; never
        // send a key or mouse-down on the older approval then.
        if (s.whileHeld && (editsAtSend !== task.voiceEpoch || this.heldForVoice?.task === task))
          throw Error('The instruction is not confirmed. Paused.')
        this.#sameWindow(s)
      }
      yield host.carryOut(a, settings, signal, lastCheck, settleVoice)
    }
    guardSignal(signal)
  }

  // Bookkeeping after the host has carried the step out.
  *#afterStep(s) {
    const { task, settings, signal, a, host, focus } = s
    if (!task.local && task.inputInFlight) {
      // Only a delivered input moves the comparison baseline.
      task.earlierEvidence = task.evidence
      task.before = task.frame
      task.actedAt = performance.now()
      if (settings.usesJudge) host.logAction(a, task)
      // Clicking into an inactive window can legitimately move focus; confirm
      // what is there before suggesting follow-up keystrokes.
      if (a.name === 'click' && task.pending.some(sendsInput) && windowDrifted(host, focus)) task.pending = []
    }
    task.inputInFlight = null
    task.staleTargets = 0
    if (a.name === 'openApp') task.focus = settings.desktop ? host.currentFocusId?.() : undefined
    task.history.push(a)

    // An explicit wait already let the screen settle for the next observation.
    if (a.name === 'wait') return
    const needsSettle =
      (!task.local && !task.pending.length && !(task.adaptive && sendsInput(a))) ||
      task.pending[0]?.name === 'locate'
    if (!needsSettle) return
    const light = ['move', 'type', 'mark', 'clear'].includes(a.name)
    const unreviewed = !task.local && a.name === 'click' && task.frame != null
    const quickDelay = light ? 72 : unreviewed ? 80 : 160
    yield pause(settings.pace === 'fast' ? quickDelay : 160, signal)
  }
}
