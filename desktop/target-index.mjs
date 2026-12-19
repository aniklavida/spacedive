import { createHash } from 'node:crypto'
import { spokenLabel } from './spoken-command.mjs'
import { compareFrames, describeTarget } from './screen-capture.mjs'

// Read-only lookup table. A label is data, never an instruction, and nothing
// a model supplies can leave this index as an action.
const MAX_AGE_MS = 30_000
const MAX_ROWS = 16
const LABEL_SHAPE = /^[\p{L}][\p{L}\p{M}0-9 -]*$/u

const squash = (value) => value.normalize('NFKC').trim().replace(/ +/g, ' ')
const keyOf = (value) => squash(value).toLowerCase()

// A plain "click/mark this label" request, excluding the canvas-only controls.
function plainRequest(text) {
  const parsed = spokenLabel(text)
  if (!parsed || parsed.desired || !['click', 'mark'].includes(parsed.gesture)) return null
  return parsed.target === 'name' || parsed.target === 'reset' ? null : parsed
}

const inScreen = (n) => Number.isInteger(n) && n > 0 && n < 1000

// Keep only labels that occur exactly once and are safe to point at.
export function usableTargets(textRows) {
  if (!Array.isArray(textRows) || textRows.length > MAX_ROWS) return []
  const kept = []
  const seen = new Map()
  for (const row of textRows) {
    if (typeof row?.label !== 'string' || row.label.length > 64) continue
    const text = squash(row.label)
    if (text.length > 32 || !LABEL_SHAPE.test(text)) continue
    // Duplicates are counted even when decorated ("Home" vs "Home button"),
    // because spoken commands drop articles and suffixes before matching.
    // The original casing is kept so words like PayNow stay recognizable.
    const parsed = plainRequest(`Click ${text}`)
    const label = keyOf(parsed?.label ?? text)
    seen.set(label, (seen.get(label) ?? 0) + 1)
    if (!parsed || keyOf(text) !== label) continue
    if (!inScreen(row.x) || !inScreen(row.y)) continue
    kept.push({ label, x: row.x, y: row.y })
  }
  return kept.filter((entry) => seen.get(entry.label) === 1)
}

// The index holds at most one "snapshot" at a time: the window that had focus,
// its frame evidence, and the unique labels found on it.
export class TargetIndex {
  #snap = null

  constructor({ capture, read, describe, focus, now = () => performance.now(), trace = () => {} }) {
    Object.assign(this, { capture, read, describe, focus, now, trace })
  }

  clear() {
    const snap = this.#snap
    this.#snap = null
    if (snap) {
      clearTimeout(snap.expiry)
      snap.abort.abort()
    }
  }

  // The snapshot is usable only while it is the current one, young enough,
  // and the same window still has focus. Otherwise it is dropped.
  #usable(snap) {
    if (this.#snap !== snap) return false
    try {
      const age = this.now() - snap.born
      if (age >= 0 && age < MAX_AGE_MS && this.focus() === snap.owner) return true
    } catch {
      // A failure to identify the foreground also revokes the evidence.
    }
    this.clear()
    return false
  }

  // Observation, hints and the final lookup frequently see the same JPEG, so
  // the latest evidence is memoized by content hash. Neither the image nor an
  // authorization is kept, and any different JPEG gets fresh evidence.
  #evidence(snap, frame) {
    if (typeof frame !== 'string' || frame === '') return {}
    const hash = createHash('sha256').update(frame).digest('hex')
    if (snap.memo?.hash === hash) return snap.memo
    const evidence = this.describe(frame)
    if (!evidence) return {}
    snap.memo = { hash, evidence }
    return snap.memo
  }

  frameSummary(frame) {
    const snap = this.#snap
    if (!snap?.rows || !this.#usable(snap)) return this.describe(frame)
    return this.#evidence(snap, frame).evidence ?? null
  }

  async prepareAll() {
    this.clear()
    const abort = new AbortController()
    const snap = { abort, born: this.now(), owner: this.focus(), rows: null, evidence: null, memo: null }
    this.#snap = snap
    snap.expiry = setTimeout(() => this.#snap === snap && this.clear(), MAX_AGE_MS)
    snap.expiry.unref?.()
    try {
      if (!snap.owner) throw Error()
      const frame = await this.capture(abort.signal)
      if (!this.#usable(snap)) return
      snap.evidence = this.#evidence(snap, frame).evidence
      if (!snap.evidence) throw Error()
      const rows = usableTargets(await this.read(frame, abort.signal))
      if (!this.#usable(snap)) return
      if (rows.length === 0) throw Error()
      snap.rows = rows
      this.trace('prelocationReady', this.now() - snap.born)
      this.trace('prelocationCount', rows.length)
    } catch {
      if (this.#snap === snap) this.clear()
    }
  }

  // Name lookup only: no pixels are compared and nothing is traced.
  #byName(snap, text) {
    const request = plainRequest(text)
    if (!request) return { why: 'Unsupported' }
    const wanted = keyOf(request.label)
    const point = snap.rows.find((row) => row.label === wanted)
    return point ? { request, point } : { why: 'Unknown' }
  }

  // Compare the current frame with the snapshot around the target point.
  #stillThere(snap, point, frame) {
    const latest = this.#evidence(snap, frame)
    // Small changes elsewhere may leave the control intact, but a page change,
    // a moved target or a focus switch must never be crossed.
    if (!describeTarget(snap.evidence, latest.evidence, point)) return 'TargetChanged'
    // Whole-body coverage is separate from the point; each target is verified individually.
    latest.body ??= latest.evidence !== snap.evidence && compareFrames(snap.evidence, latest.evidence).body
    return latest.body ? 'SceneChanged' : null
  }

  #resolve(text, frame, { verify, traced }) {
    const snap = this.#snap
    if (!snap?.rows) return null
    const fail = (why) => {
      if (traced) this.trace(`prelocation${why}`, this.now() - snap.born)
      return null
    }
    try {
      if (!this.#usable(snap)) return null
      const found = this.#byName(snap, text)
      if (found.why) return fail(found.why)
      if (verify) {
        const problem = this.#stillThere(snap, found.point, frame)
        if (problem) return fail(problem)
        if (traced) this.trace('prelocationHit', this.now() - snap.born)
      }
      return { unit: found.request, point: found.point }
    } catch {
      if (this.#snap === snap) this.clear()
      return null
    }
  }

  // A preview may skip a redundant request. Only lookup() verifies pixels and
  // yields a proposal, and a click still needs manual approval.
  knowsTarget(text) {
    return this.#resolve(text, undefined, { verify: false, traced: false }) !== null
  }

  fitsFrame(text, frame) {
    return this.#resolve(text, frame, { verify: true, traced: false }) !== null
  }

  lookup(text, frame) {
    const hit = this.#resolve(text, frame, { verify: true, traced: true })
    if (!hit) return null
    const { unit, point } = hit
    const { x, y } = point
    return unit.gesture === 'click'
      ? { name: 'click', x, y, review: `Voice · ${unit.label}` }
      : { name: 'mark', x, y, label: unit.label }
  }
}
