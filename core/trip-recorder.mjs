// In-memory log of one run. Only durations, phase kinds and token counts are
// kept; prompts, replies, screens, typed text and coordinates never are.

const COUNTED = ['thinking', 'running', 'paused', 'review']

const firstDefined = (obj, names) => names.map((n) => obj?.[n]).find((v) => v != null)
const whole = (n) => Number.isSafeInteger(n) && n >= 0

// Accepts either vendor naming for usage and returns {input, output} or null.
export function readTokenCounts(usage) {
  const input = firstDefined(usage, ['input_tokens', 'prompt_tokens'])
  const output = firstDefined(usage, ['output_tokens', 'completion_tokens'])
  const sound = whole(input) && whole(output) && whole(input + output)
  return sound ? { input, output } : null
}

export class TripRecorder {
  #now
  #origin
  #phases = []
  #open = null
  #models = []

  constructor(clock = performance.now.bind(performance)) {
    this.#now = clock
    this.#origin = clock()
  }

  // Start timing a model call. Call the returned function with its usage.
  request() {
    const entry = { began: this.#now(), usage: null, ms: undefined }
    this.#models.push(entry)
    return (counts) => {
      entry.usage = readTokenCounts(counts)
      entry.ms = Math.round(this.#now() - entry.began)
    }
  }

  // Switch to a new phase. Phases outside COUNTED only end the previous one.
  change(stage, kind) {
    const at = this.#now()
    if (this.#open) this.#open.ms = Math.round(at - this.#open.began)
    this.#open = null
    if (!COUNTED.includes(stage)) return
    this.#open = { phase: stage, kind, began: at, ms: undefined }
    this.#phases.push(this.#open)
  }

  report() {
    const at = this.#now()
    const steps = []
    const spent = { thinking: 0, running: 0, paused: 0, review: 0 }
    for (const p of this.#phases) {
      const ms = p.ms ?? Math.round(at - p.began)
      steps.push({ phase: p.phase, kind: p.kind, ms })
      spent[p.phase] += ms
    }

    const reqs = []
    const tokens = { input: 0, output: 0 }
    let metered = 0
    for (const m of this.#models) {
      reqs.push({ ms: m.ms ?? null, usage: m.usage })
      if (!m.usage) continue
      metered += 1
      tokens.input += m.usage.input
      tokens.output += m.usage.output
    }
    const known = metered > 0 || reqs.length === 0

    return {
      route: this.route ?? undefined,
      tookMs: Math.round(at - this.#origin),
      actions: steps.reduce((n, s) => n + (s.phase === 'running' ? 1 : 0), 0),
      watchingMs: spent.thinking,
      reviewingMs: spent.review,
      waitingMs: spent.paused,
      handsOnMs: spent.running,
      requests: reqs,
      steps,
      tokens: known ? { ...tokens, total: tokens.input + tokens.output } : null,
      metered,
    }
  }
}
