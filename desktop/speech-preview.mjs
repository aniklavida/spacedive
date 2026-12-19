import { readAction } from '../core/actions.mjs'
import { planOffline, takenBack } from '../core/offline-plan.mjs'
import { chooseLabel } from './screen-text.mjs'

const TTL_MS = 1200
const QUIET_BEFORE_SCAN_MS = 95
const WINDOW_POLL_MS = 120

const CONNECTORS = new Set([
  'and',
  'enter',
  'if',
  'instead',
  'maybe',
  'never',
  'no',
  'not',
  'or',
  'paste',
  'then',
  'type',
  'unless',
  'when',
  'write',
])
const SELF_WORDS = new Set(['click', 'mark', 'circle', 'highlight'])
const FILLER_LABELS = new Set(['it', 'on', 'that', 'the', 'this'])

// Cleans a transcript into the bare command text, or null when it looks multi-part.
function simplify(text) {
  if (typeof text !== 'string' || text.length > 140) return null
  if (/[\n\r;,；，]/.test(text)) return null
  let s = text.normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (/^please /i.test(s)) s = s.slice(7)
  if (/^click on /i.test(s)) s = 'click ' + s.slice(9)
  s = s.replace(/[.!。！]$/, '')
  if (takenBack(s)) return null
  const words = s.toLowerCase().split(/\W+/)
  return words.some((w) => CONNECTORS.has(w)) ? null : s
}

// Lowercase label to highlight for a plain single "click <thing>" request, else undefined.
function previewLabel(text) {
  const command = simplify(text)
  if (!command) return undefined
  let steps
  try {
    steps = planOffline(command)
  } catch {
    return undefined // unfinished or unsupported phrasing: wait for the final transcript
  }
  const [locate, end] = steps
  if (locate.name !== 'locate' || end.name !== 'done') return undefined
  const { label } = locate
  const wellFormed = /^[\p{L}\p{N}][\p{L}\p{N} _-]{1,89}$/u.test(label) && /\p{L}/u.test(label)
  if (!wellFormed) return undefined
  const lower = label.toLowerCase()
  if (FILLER_LABELS.has(lower) || lower.split(/\W+/).some((w) => SELF_WORDS.has(w))) return undefined
  return lower
}

// Foreground window id from the probe, or undefined when it cannot be read.
function frontWindow(probe) {
  let id
  try {
    id = probe()
  } catch {
    return undefined // no foreground window: nothing safe to preview
  }
  if (typeof id === 'string') return id.trim() ? id : undefined
  return Number.isFinite(id) ? id : undefined
}

// Draws a faint ring on the control named in a half-spoken command, only while the same window
// stays in front and only briefly.
export class SpeechPreview {
  #io
  #slot = null
  #scanning = false

  constructor(io) {
    this.#io = io
  }

  get current() {
    return this.#slot
  }

  set current(value) {
    this.#slot = value
  }

  #front() {
    return frontWindow(this.#io.focus)
  }

  partial(text) {
    const label = previewLabel(text)
    const focus = label ? this.#front() : undefined
    if (focus === undefined) return this.cancel()
    const now = this.#slot
    if (now?.label === label && now.focus === focus) return
    this.cancel()

    const slot = { label, focus, abort: new AbortController(), expires: performance.now() + TTL_MS }
    this.#slot = slot
    slot.settle = setTimeout(() => {
      slot.ready = true
      void this.#scan()
    }, QUIET_BEFORE_SCAN_MS)
    slot.reaper = setTimeout(() => {
      if (this.#slot === slot) this.cancel()
    }, TTL_MS)
  }

  cancel() {
    const slot = this.#slot
    if (!slot) return
    this.#slot = null
    clearTimeout(slot.settle)
    clearTimeout(slot.reaper)
    clearInterval(slot.poll)
    slot.abort.abort()
    if (slot.drawn) this.#io.clear()
  }

  async #scan() {
    const slot = this.#slot
    if (!slot?.ready || this.#scanning) return
    this.#scanning = true
    const expired = () => performance.now() >= slot.expires
    const moved = () => this.#front() !== slot.focus
    try {
      if (expired() || moved()) return
      slot.poll = setInterval(() => {
        if (this.#slot === slot && moved()) this.cancel()
      }, WINDOW_POLL_MS)
      const words = await this.#io.scan(slot.abort.signal)
      if (this.#slot !== slot || expired() || moved()) return
      const ring = readAction(chooseLabel({ label: slot.label, gesture: 'mark' }, words))
      this.#io.mark({ ...ring, preview: true })
      slot.drawn = true
    } catch {
      // cancelled, OCR failure or ambiguous label: show nothing
    } finally {
      if (!slot.drawn) clearInterval(slot.poll)
      // A superseded scan may still be settling; start the newest revision once it has.
      this.#scanning = false
      if (this.#slot !== slot) void this.#scan()
    }
  }
}
