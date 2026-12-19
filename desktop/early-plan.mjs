import { readAction } from '../core/actions.mjs'
import { TripRecorder } from '../core/trip-recorder.mjs'
import { planShortcut } from '../core/shortcut-plan.mjs'
import { chooseLabel } from './screen-text.mjs'
import { spokenDraft, spokenIntent, spokenPreview } from './spoken-command.mjs'

const HZ = 16000
const DRAFT_TTL_MS = 2200
const WINDOW_CHECK_MS = 120
const SAME_SCREEN_WAIT_MS = 150

// Which planner path handles speech-first requests: 'vision', 'text', or null for none.
export function routeForSpeech(settings, provider) {
  const eligible = settings.earlyPlan && !settings.confirmGoal && settings.mode === 'vision'
  if (!eligible) return null
  if (!provider?.withoutImages) return 'vision'
  return ['primary', 'alternate'].includes(settings.plannerSlot) ? 'text' : null
}

const meanPower = (chunk) => chunk.reduce((sum, v) => sum + v * v, 0) / chunk.length

// A cheap loudness gate over microphone chunks. It may interrupt a running task before any
// transcript exists but can never start one, and it re-arms only after a stretch of quiet.
export class VoiceDetector {
  #loudRun = 0
  #quietRun = 0
  #armed = false
  #hearing = false
  #firstLoudAt
  #idleRun = 0
  #burstAt

  constructor(timing) {
    this.timing = timing
  }

  // Latency origin = first audible chunk; a lone burst is forgotten after a long silence.
  #trackOrigin(power, length) {
    if (power >= 1e-4) {
      this.#firstLoudAt ??= performance.now()
      this.#idleRun = 0
      return
    }
    if (this.#firstLoudAt == null) return
    this.#idleRun += length
    if (this.#idleRun >= HZ * 1.5) this.#firstLoudAt = undefined
  }

  push(samples) {
    const n = samples.length
    if (n === 0) return false
    const power = meanPower(samples)
    if (this.timing) this.#trackOrigin(power, n)

    if (power < 0.015 ** 2) {
      this.#loudRun = 0
      this.#quietRun += n
      if (this.#quietRun >= HZ / 5) this.#armed = false
      return false
    }
    if (this.#loudRun === 0 && !this.#armed && this.timing) {
      this.#burstAt = this.#hearing ? performance.now() : this.#firstLoudAt
    }
    this.#quietRun = 0
    this.#loudRun += n
    if (this.#armed || this.#loudRun < HZ / 20) return false
    this.#armed = true
    return true
  }

  held() {
    if (this.#burstAt != null) this.timing?.('voiceToHold', this.#burstAt)
  }

  transcript(final) {
    if (!final && !this.#hearing && this.#firstLoudAt != null) {
      this.timing?.('voiceToFirstPartial', this.#firstLoudAt)
    }
    this.#hearing = !final
    if (final) this.#firstLoudAt = undefined
  }
}

// Screen position this intent would act on, as an action with coordinates, or null.
function aimFor(intent, scene) {
  if (!intent || intent.target === 'reset') return null
  if (scene.controls) {
    const box = intent.target ? scene.controls[intent.target] : undefined
    const alreadyThere = intent.desired && scene.controls.selected === intent.target
    if (!box || alreadyThere) return null
    return readAction({ name: intent.gesture, x: box.x, y: box.y, width: box.width, height: box.height })
  }
  if (!scene.labels || intent.desired) return null
  try {
    return chooseLabel(intent, scene.labels)
  } catch {
    return null
  }
}

const permitted = (intent, marksOnly) =>
  intent != null && intent.target !== 'reset' && (!marksOnly || intent.gesture === 'mark')

const usableWindowId = (id) => (typeof id === 'string' ? id.trim() !== '' : Number.isFinite(id))

// Holds a first-step proposal only. It has no access to mouse, keyboard, approvals or the
// executor; the session validates whatever it returns.
export class EarlyPlan {
  activity = new TripRecorder()
  spent = false
  // 'open' accepts partials; 'final' means the full transcript arrived; 'withdrawn' is terminal.
  #phase = 'open'
  #painted = false
  #effect = null

  constructor({ route, settings, focus, read, plan, preview, stage, timing }) {
    Object.assign(this, { route, settings, focus, read, plan, preview, stage, timing })
  }

  #windowNow() {
    try {
      return this.focus()
    } catch {
      return null
    }
  }

  #alive(job) {
    return this.job === job && !job.abort.signal.aborted && job.window === this.#windowNow()
  }

  partial(text) {
    if (this.#phase !== 'open') return
    const intent = spokenPreview(text)
    if (!permitted(intent, this.settings.marksOnly)) return this.#discard()
    if (this.job?.intent.key === intent.key) return
    this.#discard()
    const window = this.#windowNow()
    if (!usableWindowId(window)) return

    const job = { intent, window, t0: performance.now(), abort: new AbortController(), timers: {} }
    this.job = job
    this.stage('preparing')
    if (this.settings.desktop) {
      job.timers.poll = setInterval(() => {
        if (this.job === job && !this.#alive(job)) this.#discard()
      }, WINDOW_CHECK_MS)
    }
    const urgent = this.route === 'vision' && this.settings.pace === 'fast' && spokenDraft(text)
    job.timers.start = setTimeout(
      () => {
        job.proposal = this.#compose(job, text).catch(() => null)
      },
      urgent ? 25 : 100,
    )
    job.timers.expire = setTimeout(() => this.job === job && this.#discard(), DRAFT_TTL_MS)
  }

  async #compose(job, text) {
    const stale = () => this.#phase !== 'open' || !this.#alive(job)
    if (stale()) return null
    const { signal } = job.abort
    const scene = await this.read(signal, job.intent)
    if (stale() || !scene) return null
    job.scene = scene.id

    // An already-indexed visual match is only feedback; don't paint again or re-ask the model.
    if (scene.indexed) {
      this.stage('located')
      this.timing('earlyTarget', job.t0)
      return null
    }

    job.target = aimFor(job.intent, scene)
    if (job.target) {
      this.preview({
        name: 'mark',
        x: job.target.x,
        y: job.target.y,
        width: 76,
        height: 92,
        shape: 'circle',
        color: 'clay',
        preview: true,
      })
      this.#painted = true
      this.stage('located')
      this.timing('earlyTarget', job.t0)
    }

    // Previews may follow corrections, but the network is used once per utterance and only for
    // a single well-known action.
    if (this.spent || !spokenDraft(text) || planShortcut(text, this.settings)) return null
    if (this.route === 'text' && !job.target) return null
    this.spent = true
    this.stage('planning')
    this.timing('earlyRequest', job.t0)
    const proposal = await this.plan(text, scene, signal, this.activity)
    if (!this.#alive(job)) return null
    this.timing('earlyResponse', job.t0)
    return proposal
  }

  #unpaint() {
    if (this.#painted) this.preview({ name: 'removePreview' })
    this.#painted = false
    this.stage('')
  }

  #discard() {
    const job = this.job
    this.job = null
    if (!job) return
    for (const handle of Object.values(job.timers)) {
      clearTimeout(handle)
      clearInterval(handle)
    }
    job.abort.abort()
    this.#unpaint()
  }

  cancel() {
    this.#phase = 'withdrawn'
    this.#discard()
  }

  // Final transcript arrived: stop taking partials, keep the draft only if it still matches.
  lockDraft(text) {
    if (this.#phase === 'open') this.#phase = 'final'
    const job = this.job
    if (!job) return
    clearTimeout(job.timers.start)
    if (!job.scene || spokenIntent(text)?.key !== job.intent.key) return this.#discard()
    this.#unpaint()
  }

  mayMatch(text) {
    if (this.#phase !== 'final' || !spokenDraft(text)) return false
    return permitted(spokenIntent(text), this.settings.marksOnly)
  }

  // On the practice canvas the real control state is visible, so remember which change the
  // click should cause and verify it afterwards instead of assuming it happened.
  #expectChange(intent, controls) {
    if (!controls || this.settings.desktop || this.settings.instructions) return
    if (intent.gesture !== 'click') return
    if (intent.target === 'beacon') {
      if (typeof controls.beaconOn === 'boolean') {
        this.#effect = { key: intent.key, field: 'beaconOn', value: !controls.beaconOn }
      }
      return
    }
    const world = ['ocean', 'lava', 'jungle'].includes(intent.target)
    if (world && controls.selected !== intent.target) {
      this.#effect = { key: intent.key, field: 'selected', value: intent.target }
    }
  }

  confirm(text, controls) {
    const want = this.#effect
    if (this.#phase === 'withdrawn' || !want) return null
    if (spokenDraft(text) !== want.key || controls?.[want.field] !== want.value) return null
    this.#effect = null
    return [{ name: 'done', text: 'Done' }]
  }

  async match(text, scene, signal) {
    signal.throwIfAborted()
    if (!this.mayMatch(text)) return null
    const job = this.job
    const intent = spokenIntent(text)
    if (!job || !this.#alive(job) || job.scene !== scene?.id || intent.key !== job.intent.key) {
      this.#discard()
      return null
    }

    // From here the draft is just this task's first model call: let it run, and tie it to the
    // task's own abort signal.
    clearTimeout(job.timers.expire)
    const onTaskAbort = () => this.#discard()
    signal.addEventListener('abort', onTaskAbort, { once: true })
    const dropped = new Promise((resolve) => {
      job.abort.signal.addEventListener('abort', () => resolve(null), { once: true })
    })
    try {
      const waitedFrom = performance.now()
      const proposal = await Promise.race([job.proposal, dropped])
      signal.throwIfAborted()
      if (!this.#alive(job) || !proposal?.length) return null

      if (performance.now() - waitedFrom > SAME_SCREEN_WAIT_MS) {
        const again = await this.read(signal)
        signal.throwIfAborted()
        if (!this.#alive(job) || again?.id !== job.scene) {
          throw new Error('The screen changed. Please repeat your command.')
        }
      }

      const [step, ...tail] = proposal
      if (step.name !== intent.gesture) return null
      if (tail.length > 1 || (tail.length === 1 && tail[0].name !== 'done')) return null

      const painted = job.target
      if (painted && (step.x !== painted.x || step.y !== painted.y)) {
        // The model's coordinates may sit slightly off-center. Only on the practice canvas, and
        // only when inside the middle half of the control, snap to the control's center.
        const box = scene.controls?.[intent.target]
        const nearMiddle =
          box && Math.abs(step.x - box.x) < box.width / 4 && Math.abs(step.y - box.y) < box.height / 4
        if (this.settings.desktop || step.name !== 'click' || !nearMiddle) return null
        step.x = box.x
        step.y = box.y
      }

      this.#expectChange(intent, scene.controls)
      this.timing('earlyMatch', job.t0)
      // On the desktop keep the exact local OCR binding, which carries its own approval and
      // hover-time label check, instead of the model's version of the click.
      if (this.settings.desktop && step.name === 'click') {
        return [job.target ?? { ...step, review: step.review || `Voice · ${intent.label}` }]
      }
      return proposal
    } finally {
      signal.removeEventListener('abort', onTaskAbort)
      this.#discard()
    }
  }
}
