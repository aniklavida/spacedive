const NO_ANSWER = Object.freeze({ choice: 'unknown', probability: undefined })
const EPS = 1e-12

const isLabel = (v) => typeof v === 'string' && v.trim() !== ''

// Pull one validated choice and its probability out of a list of verdicts.
// Anything malformed, ambiguous or tied yields the "unknown" answer.
export function readChoice(verdicts, query) {
  if (!Array.isArray(verdicts)) return NO_ANSWER
  if (query?.type !== 'choice' || !isLabel(query.name) || !Array.isArray(query.choices)) return NO_ANSWER

  const labels = query.choices.map((c) => c?.value)
  const pending = new Set(labels)
  if (pending.size !== labels.length || labels.some((l) => !isLabel(l))) return NO_ANSWER

  const own = verdicts.filter((v) => v?.name === query.name)
  if (own.length !== 1) return NO_ANSWER
  const [verdict] = own
  if (verdict.type !== 'choice' || !pending.has(verdict.choice)) return NO_ANSWER
  if (!Array.isArray(verdict.probabilities)) return NO_ANSWER

  let sum = 0
  let winner
  let runnerUp = 0
  for (const row of verdict.probabilities) {
    const p = row?.probability
    const valid = Number.isFinite(p) && p >= 0 && p <= 1
    if (!valid || !pending.delete(row.value)) return NO_ANSWER
    sum += p
    if (row.value === verdict.choice) winner = p
    else runnerUp = Math.max(runnerUp, p)
  }

  if (winner === undefined || sum > 1.001) return NO_ANSWER
  const complete = pending.size === 0
  if (complete && sum < 0.999) return NO_ANSWER
  // With missing options, all unaccounted probability could belong to one rival.
  if (!complete) runnerUp = Math.max(runnerUp, 1 - sum)
  if (winner <= runnerUp + EPS) return NO_ANSWER
  return { choice: verdict.choice, probability: winner }
}
