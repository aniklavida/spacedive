import { readAction } from './actions.mjs'
import { readShortcut } from './offline-plan.mjs'

// Fast paths that skip the model. Only exact, whole-request phrases qualify,
// so a condition or a changed mind ("scroll down if ...") still reaches the
// model instead of being swallowed by the offline grammar.

const COORD = '(-?\\d+)'
const POINT_COMMAND_RE = new RegExp(`^([a-z]+)\\s*${COORD}\\s*[,，]\\s*${COORD}$`, 'i')
const POINT_VERBS = new Set(['click', 'move', 'mark', 'circle'])
const SCROLL_MORE = new Set(['a little more', 'a bit more', 'scroll a little more'])
const QUOTE_PAIRS = { '"': '"', '“': '”', '「': '」' }
const NAMED_CONTROL_RE = /^(click|circle|mark)\s+(\S.*)$/i
const FIND_PREFIX = 'find then type '
const POLITE_LEAD_RE = /^(?:(?:please|can you|could you)\s+)?/i
const LAUNCH_VERB_RE = new RegExp('^(?:open|launch|start)(?:\\s+up)?\\s+(?:the\\s+)?', 'i')
const APP_TEXT_RE = new RegExp("^[\\p{L}\\p{N}][\\p{L}\\p{N} .&+'-]{0,40}$", 'u')

const FOLLOW_UP_WINDOW_MS = 15000
const FINISHED = { name: 'done', text: 'Done' }

const solo = (action) => [readAction(action), FINISHED]

// Text between a matching pair of quote marks, or null.
function insideQuotes(text, { allowOtherQuotes }) {
  const closer = QUOTE_PAIRS[text[0]]
  if (!closer || text.length < 2 || text.at(-1) !== closer) return null
  const inside = text.slice(1, -1)
  if (allowOtherQuotes) return inside.includes(closer) || inside.includes('\n') ? null : inside
  return /["“”「」]/.test(inside) ? null : inside
}

// "open the Notes app please" gives "Notes"; null when it is not a bare launch.
function launchTarget(phrase) {
  const body = phrase.replace(POLITE_LEAD_RE, '')
  const verb = LAUNCH_VERB_RE.exec(body)
  if (!verb) return null
  const name = body
    .slice(verb[0].length)
    .replace(/\s+please$/i, '')
    .replace(/\s+app$/i, '')
  return APP_TEXT_RE.test(name) ? name : null
}

export function planShortcut(text, settings, earlier, now = performance.now(), findApp) {
  const { mode } = settings
  if (!settings.desktop || (mode !== 'vision' && mode !== 'local')) return null
  const trimmed = text.trim()
  const phrase = /[。.!！]$/.test(trimmed) ? trimmed.slice(0, -1) : trimmed
  const vision = mode === 'vision'

  if (SCROLL_MORE.has(phrase.toLowerCase())) {
    const fresh = earlier && now >= earlier.time && now - earlier.time < FOLLOW_UP_WINDOW_MS
    if (settings.shortcuts !== false && fresh) return solo({ name: 'scroll', dy: earlier.direction * 200 })
    // Left to the offline grammar this would be read as a downward scroll.
    if (mode === 'local') throw Error('Say whether to scroll up or down.')
    return null
  }
  if (settings.shortcuts === false) return null

  if (vision && trimmed.toLowerCase().startsWith(FIND_PREFIX)) {
    const rest = trimmed.slice(FIND_PREFIX.length)
    const query = rest.startsWith('"') ? insideQuotes(rest, { allowOtherQuotes: false }) : null
    if (query !== null) {
      if (!query.trim() || query.length > 120) throw Error('Search text must be 1 to 120 characters.')
      return [
        readAction({ name: 'key', key: 'primary+f' }),
        readAction({ name: 'type', text: query }),
        FINISHED,
      ]
    }
  }

  const launch = vision && !settings.marksOnly ? launchTarget(phrase) : null
  const installed = launch ? findApp?.(launch) : null
  if (installed) {
    return [readAction({ name: 'openApp', app: installed }), { name: 'done', text: `Opened ${installed}` }]
  }

  const keyed = readShortcut(phrase)
  if (keyed) return solo(keyed)

  const at = POINT_COMMAND_RE.exec(phrase)
  if (at && POINT_VERBS.has(at[1].toLowerCase())) {
    const verb = at[1].toLowerCase()
    return solo({
      name: verb === 'click' || verb === 'move' ? verb : 'mark',
      x: Number(at[2]),
      y: Number(at[3]),
    })
  }

  // A quoted label is looked up on screen only when OCR is configured. If it
  // proves ambiguous the run stops locally instead of guessing coordinates.
  const named = settings.readText ? NAMED_CONTROL_RE.exec(phrase) : null
  const label = named ? (insideQuotes(named[2], { allowOtherQuotes: true })?.trim() ?? null) : null
  if (named && label !== null) {
    if (!label || label.length > 90) throw Error('Use a short control label.')
    return [
      { name: 'locate', gesture: named[1].toLowerCase() === 'click' ? 'click' : 'mark', label },
      FINISHED,
    ]
  }
  return null
}
