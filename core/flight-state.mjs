// Pure helpers for the built-in test-drive page: turn a plain request into an
// expected end state, and check a later page snapshot against it.

export const freshFlight = Object.freeze({
  selected: 'ocean',
  shipName: 'Night Owl',
  beaconOn: false,
  hasMarks: false,
})

export const worldNames = Object.freeze({ ocean: 'Ocean', lava: 'Lava', jungle: 'Jungle' })

const THE = '(?:this|the)'
const RESET_RE = new RegExp(
  '^(?:(?:reset|restart) ' +
    THE +
    ' (?:flight|test drive)' +
    '(?: to (?:its |the )?defaults?(?: state)?)?(?: using the start over button)?|start over)$',
  'i',
)
const BEACON_ON_RE = new RegExp(`^(?:(?:turn on|switch on|light) ${THE} beacon|turn ${THE} beacon on)$`, 'i')
const BEACON_OFF_RE = new RegExp(
  `^(?:(?:turn off|switch off|put out) ${THE} beacon|turn ${THE} beacon off)$`,
  'i',
)
const KEEP_TAIL_RE = new RegExp(
  '[.。,，]\\s*keep (?:the )?(?:current )?' +
    '(?:(?:ship )?name and (?:the )?world|world and (?:the )?(?:ship )?name)$',
  'i',
)

function cleanRequest(request) {
  return request
    .trim()
    .replace(/^please\s+/i, '')
    .replace(/[.!。！]$/, '')
    .trim()
}

function beaconWish(intent) {
  if (BEACON_ON_RE.test(intent)) return true
  if (BEACON_OFF_RE.test(intent)) return false
  return null
}

// Only whole-request matches count; anything with conditions or extra
// actions is left for the model. Values to preserve come from `initial`.
export function flightGoal(request, initial) {
  const text = cleanRequest(request)
  if (RESET_RE.test(text)) {
    return Number.isSafeInteger(initial.resetCount)
      ? { expected: freshFlight, restoreAfter: initial.resetCount }
      : null
  }
  const keepsRest = KEEP_TAIL_RE.test(text)
  const wish = beaconWish(keepsRest ? text.replace(KEEP_TAIL_RE, '').trim() : text)
  if (wish === null) return null
  if (!keepsRest) return { expected: { beaconOn: wish } }
  const { selected, shipName } = initial
  const known = Object.hasOwn(worldNames, selected) && typeof shipName === 'string'
  return known ? { expected: { beaconOn: wish, selected, shipName } } : null
}

export function flightGoalMet(goal, snapshot) {
  const { expected, restoreAfter } = goal
  if (restoreAfter !== undefined) {
    const count = snapshot.resetCount
    if (!(Number.isSafeInteger(count) && count > restoreAfter)) return false
  }
  for (const key of Object.keys(expected)) {
    if (snapshot[key] !== expected[key]) return false
  }
  return true
}
