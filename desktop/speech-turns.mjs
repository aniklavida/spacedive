import { negated, trailingOff } from './spoken-command.mjs'

// Safety valve: a stuck decoder must never leave an approved input queued forever. This is not
// an end-of-speech detector and does not grant permission to continue.
const HOLD_LIMIT_MS = 3000
const DANGLING_WAIT_MS = 1200

// "Hey spacedive, ..." addresses the app by name.
const ADDRESSED = /^(?:hey |ok |okay )?space\s?dive[,.!]?\s+(.+)$/i

// Only a whole utterance can be a control word. Phrases such as "cancel saving" may edit one step
// of a running task, and "click Stop" may name a button, so those are not controls.
const PAUSE_PHRASES = new Set(['pause', 'hold on'])
const STOP_PHRASES = new Set(
  ['stop', 'cancel'].flatMap((verb) =>
    ['', ' the task', ' the whole task'].flatMap((object) =>
      ['', ' now'].map((tail) => verb + object + tail),
    ),
  ),
)

function controlWord(text) {
  const phrase = text
    .trim()
    .toLowerCase()
    .replace(/[.。!！]+$/u, '')
    .replace(/^please\s+/, '')
  if (PAUSE_PHRASES.has(phrase)) return 'pause'
  return STOP_PHRASES.has(phrase) ? 'stop' : undefined
}

// Quoted text, 6-digit codes, and anything about typing or credentials stays away from the judge.
const SECRETISH = [
  /[@\x22\u201c\u201d\u300c\u300d]/,
  /\d{6}/,
  /\b(?:paste|type|enter)\b/i,
  /\b(?:password|passcode|secret|token)\b/i,
  /\bapi[ _-]?key\b/i,
]

// Return the text only when it is short and free of the patterns above.
function judgeSafe(text) {
  if (!(typeof text === 'string' && text.length <= 240)) return null
  return SECRETISH.some((re) => re.test(text)) ? null : text
}

// What the judge is told about the microphone and any partial transcript.
function hearingNote(sinceOpened, final, text, wholeText) {
  const opening = Number.isFinite(sinceOpened)
    ? `This is the first utterance since the mic was switched on (${sinceOpened} ms ago); the mic stays open.`
    : 'The mic stays open between utterances.'
  // A partial may be trimmed to its first action, so include the whole partial to show who is
  // addressed and any qualifiers.
  const extra =
    !final && wholeText && wholeText !== text
      ? ` Whole partial transcript so far: ${JSON.stringify(wholeText.slice(0, 480))}`
      : ''
  return opening + extra
}

// Summary of the active request for the judge, or null when nothing is running.
function taskBrief(task, phase) {
  if (!task) return null
  const blocked = Boolean(task.local || task.external)
  const revisions = task.revisions ?? []
  const first = blocked ? null : judgeSafe(task.goal)
  const revised = blocked ? null : judgeSafe(revisions[revisions.length - 1])
  const current = (revisions.length > 0 ? revised : first) || null
  const summary = first && revised ? `${first}\nMost recent change: ${revised}` : current
  return { id: 'active-task', state: phase === 'paused' ? 'paused' : 'running', summary, current }
}

// The payload the speech judge sees. It covers only the active request: no session memory, no
// entered values, no assistant output and no unrelated speech from the room.
export function describeSpeech({ id, text, final, captured, decision, sinceOpened, task, phase, wholeText }) {
  const brief = taskBrief(task, phase)
  const current = brief?.current
  return {
    decision_ms: decision,
    speech: {
      utterance_id: id,
      captured_ms: captured,
      transcript: text,
      stage: final ? 'final' : 'partial',
      source: 'ambient',
    },
    dialogue: current ? [{ role: 'user', text: current }] : [],
    task: brief && { id: brief.id, state: brief.state, summary: brief.summary },
    visible_context: hearingNote(sinceOpened, final, text, wholeText),
  }
}

// Stop everything speculative that belongs to a turn and blank the on-screen caption.
function abandonWork(self, turn, { flowStop = 'cancel' } = {}) {
  const { flow, draft } = turn
  flow?.[flowStop]()
  draft?.cancel()
  self.preview.cancel()
  self.transcript('', true)
}

const DEPENDENCIES = [
  'preview',
  'takeover',
  'transcript',
  'submit',
  'stop',
  'timing',
  'prepare',
  'incomplete',
  'createSteps',
  'classify',
  'holdVoice',
  'busy',
]

// Routes recognized speech into at most one submitted task per utterance. A draft may prepare
// work but never submits. The turn object stays around after commit so a late withdrawal can
// still stop that same task.
export class SpeechTurns {
  constructor(deps) {
    for (const name of DEPENDENCIES) this[name] = deps[name]
  }

  // Claim the input gate as soon as audio energy appears, before any words exist. Energy alone
  // never opens a turn, sends a request or cancels a task; while an utterance is growing, its
  // semantic gate already owns the input.
  onset(active = () => true) {
    this.dropSegment = false
    const growing = this.current && !this.current.committed
    if (this.fromAudio || growing) return false
    const release = this.holdVoice?.()
    if (!release && !this.current?.pending) return false
    // A pending final now waits on this new gate; its old deadline must not shorten the next
    // speaker's recognition window.
    if (this.current) clearTimeout(this.current.watchdog)
    const gate = { release, active, ...Promise.withResolvers() }
    this.fromAudio = gate
    gate.timeout = setTimeout(() => this.fromAudio === gate && this.#watchdogFired(), HOLD_LIMIT_MS)
    gate.timeout.unref?.()
    return true
  }

  #takeGate() {
    const gate = this.fromAudio
    if (gate) {
      this.fromAudio = null
      clearTimeout(gate.timeout)
      gate.resolve()
    }
    return gate
  }

  // (Re)start the watchdog on a turn that is holding the voice gate.
  #armWatchdog(turn) {
    if (!turn.giveBack) return
    clearTimeout(turn.watchdog)
    const timer = setTimeout(() => {
      if (this.current === turn && turn.giveBack) this.#watchdogFired()
    }, HOLD_LIMIT_MS)
    timer.unref?.()
    turn.watchdog = timer
  }

  #watchdogFired() {
    const noFinalYet = Boolean(this.fromAudio) || !this.current?.committed
    this.reset()
    // If the decoder catches up later, its old segment must not become a new task. A fresh onset
    // or an endpoint ends this quarantine.
    this.dropSegment = noFinalYet
  }

  begin() {
    const gate = this.#takeGate()
    this.reset(true)
    const assess = this.classify?.()
    if (!assess) this.takeover()
    const turn = { start: performance.now(), committed: false, assess }
    this.current = turn
    if (gate?.release) {
      if (assess && gate.active()) {
        // Hand the very same hold to the turn: letting go and re-taking it could wake a click
        // that was already approved.
        Object.assign(turn, { giveBack: gate.release, ownsMic: gate.active })
        this.#armWatchdog(turn)
      } else {
        gate.release()
      }
    }
    turn.draft = this.prepare?.(turn)
    turn.flow = this.createSteps?.(turn)
    return turn
  }

  // Handle one recognizer segment. The draft budget carries across an endpoint that splits an
  // unfinished sentence; a dangling "click" or "and then" is never dispatched.
  local(text, final) {
    if (this.dropSegment) {
      if (final) this.dropSegment = false
      return undefined
    }
    const open = this.current && !this.current.committed
    if (!open && this.busy?.()) {
      const word = controlWord(text)
      if (word) return this.submit(text, word)
      const addressed = ADDRESSED.exec(text.trim())
      if (!addressed || !final) return undefined
      // The remainder of the sentence replaces the running request.
      text = addressed[1]
      const inner = controlWord(text)
      if (inner) return this.submit(text, inner)
    }

    const turn = open ? this.current : this.begin()
    clearTimeout(turn.settleTimer)
    // A clear stop in the next segment overrides a dangling "click" or "then".
    if (turn.assess && controlWord(text)) {
      return final ? this.finish(turn, text) : this.partial(text, turn)
    }
    if (!turn.assess && turn.draft && final && negated(text.trim())) {
      this.reset()
      return this.stop()
    }
    if (turn.carried) {
      const needsSpace = /[a-z]$/i.test(turn.carried) && /^[a-z]/i.test(text)
      text = turn.carried + (needsSpace ? ' ' : '') + text
    }
    if (!final) return this.partial(text, turn)
    if (turn.draft && trailingOff(text)) {
      turn.carried = text.replace(/[。.!！]$/u, '')
      turn.settleTimer = setTimeout(() => {
        if (turn === this.current && !turn.committed) {
          this.reset()
          this.incomplete?.(turn)
        }
      }, DANGLING_WAIT_MS)
      return undefined
    }
    return this.finish(turn, text)
  }

  partial(text, turn) {
    if (!turn || turn !== this.current || turn.committed) return
    if (!turn.hearing) {
      turn.hearing = true
      this.timing('firstPartial', turn.start)
    }
    this.transcript(text, false)

    const { flow, draft } = turn
    if (turn.assess) {
      // Freeze any earlier task before waiting on the recognizer or network; a background
      // verdict can release it. This turn's own running flow may keep advancing while the
      // user is still speaking.
      const interrupt = Boolean(controlWord(text)) || negated(text) || /^revise\b/i.test(text.trim())
      if (!flow?.started || interrupt) turn.giveBack ??= this.holdVoice?.()
      this.#armWatchdog(turn)
      if (interrupt) {
        turn.cutIn = true
        turn.pending?.abort()
        flow?.freeze({ dropLookup: true })
        if (flow?.started) flow.hold = true
        draft?.cancel()
        return
      }
      if (turn.cutIn) return

      if (!flow?.started) {
        // Keep a still-valid assessment instead of re-asking for each new syllable of the next
        // clause; the step scheduler separately checks the full transcript before releasing.
        const subject = flow?.judgedPrefix?.(text) ?? text
        turn.newest = text
        if (turn.askedAbout === subject) {
          if (turn.askedOk) this.#feedDraft(turn, text)
          return
        }
        if (turn.askedAbout) flow?.freeze({ dropLookup: true })
        turn.askedAbout = subject
        turn.askedOk = false
        this.#consult(turn, subject, false)
        return
      }
    }
    this.#feedDraft(turn, text)
  }

  #feedDraft(turn, text) {
    const { flow, draft } = turn
    flow?.update(text)
    if (flow?.started || flow?.closed) return
    if (draft) draft.partial(text)
    else this.preview.partial(text)
  }

  finish(turn, text) {
    if (!turn || turn !== this.current || turn.committed) return undefined
    turn.committed = true
    clearTimeout(turn.settleTimer)
    if (!turn.assess) return this.#commit(turn, text)
    const { flow } = turn
    flow?.freeze()
    if (flow?.started) flow.hold = true
    turn.giveBack ??= this.holdVoice?.(flow?.started ? flow : undefined)
    this.#armWatchdog(turn)
    return this.#consult(turn, text, true)
  }

  // Ask the judge what to do with the utterance. `final` marks the committed transcript.
  async #consult(turn, text, final) {
    turn.pending?.abort()
    const ctl = new AbortController()
    turn.pending = ctl
    try {
      const verdict =
        (final && controlWord(text)) ||
        (await turn.assess(
          text,
          final,
          ctl.signal,
          turn.draft?.activity,
          final ? undefined : () => turn.newest,
        ))
      // The previous final may still be in flight when the user starts speaking again.
      if (final && this.fromAudio && !ctl.signal.aborted) await this.fromAudio.promise
      if (ctl.signal.aborted || turn !== this.current) return

      if (!final) {
        if (verdict === 'start' && !turn.committed) {
          turn.askedOk = true
          this.#feedDraft(turn, turn.newest ?? text)
        }
        return
      }
      if (verdict === 'start') return this.#commit(turn, text)
      const dismiss = turn.flow?.started && (verdict === 'background' || verdict === 'unknown')
      abandonWork(this, turn, { flowStop: dismiss ? 'reject' : 'cancel' })
      if (verdict === 'unknown') this.#yieldInput(turn)
      if (verdict !== 'background') this.submit(text, verdict)
    } catch {
      if (!ctl.signal.aborted && turn === this.current && final) {
        this.#yieldInput(turn)
        abandonWork(this, turn, { flowStop: 'reject' })
        this.incomplete?.(turn)
      }
    } finally {
      if (turn.pending === ctl) turn.pending = null
      if (final) this.#giveUp(turn)
    }
  }

  #giveUp(turn) {
    clearTimeout(turn.watchdog)
    const give = turn.giveBack
    turn.giveBack = null
    turn.ownsMic = null
    give?.()
  }

  #yieldInput(turn) {
    const stillOurs = turn.ownsMic?.() ?? true
    if (turn.giveBack && stillOurs) this.takeover?.()
  }

  #commit(turn, text) {
    turn.draft?.lockDraft(text)
    this.preview.cancel()
    this.transcript('', true)
    this.timing('speechEndpoint', turn.start)
    const { flow } = turn
    flow?.finish(text)
    if (flow?.started || flow?.closed) return
    this.submit(text)
  }

  cancel(turn) {
    if (!turn || turn !== this.current) return
    this.reset()
    if (turn.committed || turn.flow?.started) this.stop()
  }

  reset(keepFinalSteps = false) {
    this.dropSegment = false
    const gate = this.#takeGate()
    if (gate?.release) {
      if (gate.active()) this.takeover?.()
      gate.release()
    }
    const turn = this.current
    if (!turn) return
    clearTimeout(turn.settleTimer)
    turn.pending?.abort()
    if (!keepFinalSteps || turn.cutIn) this.#yieldInput(turn)
    this.#giveUp(turn)
    if (!keepFinalSteps || !turn.flow?.ended) turn.flow?.cancel()
    turn.draft?.cancel()
    this.current = null
    this.preview.cancel()
    this.transcript('', true)
  }
}
