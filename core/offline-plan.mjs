// Offline command grammar: a small, fixed set of phrases that turn into
// actions without any model. No eval, no shell, no raw key codes.
import { readAction } from './actions.mjs'

const POINT_RE = new RegExp('(-?\\d+)\\s{0,9}[ ，,]\\s{0,9}(-?\\d+)', 'g')
const QUOTE_PAIRS = [
  ['"', '"'],
  ['“', '”'],
  ['「', '」'],
]
const QUOTED_RE = new RegExp(QUOTE_PAIRS.map(([o, c]) => `${o}[^${c}]*${c}`).join('|'), 'g')
const hasQuoteMark = (text) => QUOTE_PAIRS.some(([o, c]) => text.includes(o) || text.includes(c))
const CONDITION_RE = /\b(?:if|unless|when|provided that)\b/i
const CLAUSE_BREAK_RE = new RegExp(`${QUOTED_RE.source}|\\s*[;；]\\s*|,?\\s+then,?\\s+`, 'gi')

const WORLD_HINTS = [
  ['lava', /\b(?:lava|volcano|fire)\b/i],
  ['ocean', /\b(?:ocean|sea|water)\b/i],
  ['jungle', /\b(?:jungle|forest)\b/i],
]

const RENAME_RE = new RegExp(
  '^(?:please )?(?:' +
    '(?:re)?name (?:the |my |this )?(?:ship|car)(?: to)?' +
    "|(?:change|set) (?:the |my )?(?:ship(?:'s)? )?name(?: of the (?:ship|car))? to" +
    '|call (?:the |my |this )?(?:ship|car|it)' +
    ')\\s+(.+)$',
  'i',
)

// Whole phrases (lowercase) that press a single key.
const KEY_BY_PHRASE = new Map()
const phrasesFor = (key, ...phrases) => phrases.forEach((p) => KEY_BY_PHRASE.set(p, key))
phrasesFor('primary+t', 'new tab', 'open a new tab')
phrasesFor('primary+tab', 'next tab', 'go to next tab', 'go to the next tab')
phrasesFor('primary+shift+tab', 'previous tab', 'go to previous tab', 'go to the previous tab')
phrasesFor('primary+shift+t', 'reopen tab', 'reopen closed tab')
phrasesFor('primary+b', 'bold', 'bold the selection')
phrasesFor('primary+i', 'italic')
phrasesFor('primary+u', 'underline')
phrasesFor('primary+a', 'select all')
phrasesFor('primary+z', 'undo')
phrasesFor('primary+shift+z', 'redo')
phrasesFor(
  'primary+f',
  'find',
  'find on page',
  'find on this page',
  'find on the page',
  'search page',
  'search this page',
  'search the page',
)
phrasesFor('home', 'scroll to top', 'scroll to the top')
phrasesFor('end', 'scroll to bottom', 'scroll to the bottom')
phrasesFor('pageup', 'page up')
phrasesFor('pagedown', 'page down')

// "can you ...?" is a polite request; a bare question is not a command.
function isBareQuestion(raw) {
  const asks = raw.endsWith('?') || raw.endsWith('？')
  const polite = /^(?:could|can|would) you |^please |please.$/i.test(raw)
  return asks && !polite
}

function scrollAmount(tail) {
  if (tail === '') return 380
  const digits = /^(-?\d+)(?:\s*(?:px|pixels?))?$/i.exec(tail)
  if (digits) return Number(digits[1])
  return /^a (?:little|bit)$/i.test(tail) ? 200 : null
}

// Only whole recognised phrases match, so a trailing condition, a change of
// mind or a second request never slips through as a shortcut.
export function readShortcut(text) {
  const raw = text.trim()
  if (isBareQuestion(raw)) return null
  const asked = /^(?:could|can|would) you /i
  const core = (
    asked.test(raw) ? raw.replace(asked, '').replace(/^please /i, '') : raw.replace(/^please[ ,]+/i, '')
  )
    .replace(/[。.!！?？]$/, '')
    .replace(/,? please$/i, '')
    .trim()

  const key = KEY_BY_PHRASE.get(core.toLowerCase())
  if (key) return { name: 'key', key }
  if (/^clear marks$/i.test(core)) return { name: 'clear' }

  const lead = /^scroll (?:the page )?(up|down)/i.exec(core)
  if (!lead) return null
  const amount = scrollAmount(core.slice(lead[0].length).trim())
  if (amount === null) return null
  if (amount < 0) throw Error('Give a positive scroll distance.')
  return { name: 'scroll', dy: lead[1].toLowerCase() === 'up' ? -amount : amount }
}

// Replace quoted values so their contents cannot trigger keyword checks.
const blankQuotes = (text) => text.replace(QUOTED_RE, '""')

export function takenBack(text) {
  return /\b(?:never ?mind|do not|don['’]t|cancel|hold on|stop|actually no)\b/i.test(blankQuotes(text))
}

function stripQuoteMarks(value) {
  const m = /^(?:"([^"]*)"|“([^”]*)”|「([^」]*)」)$/.exec(value)
  return m ? (m[1] ?? m[2] ?? m[3]) : value
}

const COLOR_WORDS = ['red', 'green', 'amber', 'white', 'black']
function pickColor(text) {
  return COLOR_WORDS.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(text)) ?? 'clay'
}

function gestureFor(verb) {
  if (/^double/i.test(verb)) return 'doubleClick'
  if (/^right/i.test(verb)) return 'rightClick'
  return /click/i.test(verb) ? 'click' : 'mark'
}

function keyFromWords(words) {
  const k = words.toLowerCase()
  const paged = /^page (up|down)$/.exec(k)
  if (paged) return `page${paged[1]}`
  const lettered = /^(?:control|ctrl|command|cmd) ([a-z])$/.exec(k)
  if (lettered) return `primary+${lettered[1]}`
  return /^(?:cmd|ctrl|command)\+/.test(k) ? 'primary' + k.slice(k.indexOf('+')) : k
}

const TARGET_VERB_RE =
  /^(click |double[ -]?click |right[ -]?click |circle |mark |highlight |point to )\s*(.+)$/i
const DRAG_OR_ARROW_RE =
  /^(?:drag|(?:draw\s+(?:an?\s+)?)?(?:(?:red|green|blue|amber|white|black)\s+)?arrow)\s*(?:from )?\s*#\s*(?:to|->|\s)\s*#$/i
const POINT_VERB_RE = /^(?:click|double[ -]?click|right[ -]?click|move(?: to)?)\s*#$/i
const MARK_WORDS_RE = /circle|highlight|mark|where|show me/i

const TRY_ANCHORED = 'Try “Fly to Lava”, “Name the ship Comet” or “Circle the beacon”.'
const TRY_PLAIN =
  'Try “mark 500,500 Center”, “click 250,400” or “scroll down”. For natural language, switch to Vision.'

const ANCHOR_LABELS = { name: 'The name of the ship', beacon: 'The beacon', reset: 'Start over' }

// Clause forms that need a label located on screen (no anchors available).
function planByLabel(s, color) {
  const hit = TARGET_VERB_RE.exec(s)
  if (hit) {
    const wanted = hit[2].trim()
    const label = stripQuoteMarks(wanted)
    if (label === wanted && hasQuoteMark(wanted)) throw Error('Use a short control label.')
    if (!label || label.length > 90) throw Error('Use a short control label.')
    return [{ name: 'locate', gesture: gestureFor(hit[1]), label }]
  }
  if (/^label /i.test(s)) {
    const label = s.replace(/^label\s*/i, '')
    return [{ name: 'mark', x: 500, y: 500, shape: 'label', label, color }]
  }
  return null
}

// Clause forms for the built-in test-drive page, which has known anchors.
function planByAnchor(s, anchors, point, color, wantsMark) {
  const newName = RENAME_RE.exec(s)?.[1]
  if (newName) {
    return [
      { name: 'click', ...anchors.name },
      { name: 'key', key: 'primary+' + 'a' },
      { name: 'type', text: stripQuoteMarks(newName.trim()) },
    ]
  }
  let target
  if (/\bname\b/i.test(s)) target = 'name'
  else if (/\b(?:reset|start over)\b/i.test(s)) target = 'reset'
  else if (/\b(?:beacon|lamp)\b/i.test(s)) target = 'beacon'
  else if (!point) target = WORLD_HINTS.find(([, re]) => re.test(s))?.[0]
  const spot = anchors[target]
  if (!spot) return null
  if (wantsMark) return [{ name: 'mark', ...spot, color, label: ANCHOR_LABELS[target] ?? 'Fly here' }]
  return [{ name: 'click', ...spot }]
}

function planClause(text, anchors, voice) {
  // Speech recognition may add a final period; ellipses and quoted values stay.
  const trimmed = text.trim().replace(/[。！!]+$/, '')
  const s = voice ? trimmed.replace(/(?<!\.)\.$/, '') : trimmed

  const quick = readShortcut(s)
  if (quick) return [quick]
  if (takenBack(s) || CONDITION_RE.test(blankQuotes(s)))
    throw Error('State the action plainly, without conditions.')

  const points = [...s.matchAll(POINT_RE)].map(([, x, y]) => ({ x: Number(x), y: Number(y) }))
  const [point, endPoint] = points
  const color = pickColor(s)

  if (s.toLowerCase() === 'clear') return [{ name: 'clear' }]
  if (/^type /i.test(s))
    return [{ name: 'type', text: stripQuoteMarks(text.trim().replace(/^type\s*/i, '')) }]
  if (/^(?:key|press) /i.test(s))
    return [{ name: 'key', key: keyFromWords(s.replace(/^(?:key|press)\s*/i, '')) }]

  const wait = /^wait(?:\s*(\d+)(?:\s*ms)?)?$/i.exec(s)
  if (wait) return [{ name: 'wait', ms: wait[1] === undefined ? 600 : Number(wait[1]) }]
  if (/^scroll/i.test(s)) throw Error('Say whether to scroll up or down.')

  if (!anchors && (!point || /["“「]/.test(s))) {
    const found = planByLabel(s, color)
    if (found) return found
  }

  // With every coordinate pair collapsed to '#', the rest of the sentence can
  // be matched strictly even when shortcuts are switched off.
  const shape = s.replace(POINT_RE, '#')
  if (points.length === 2 && DRAG_OR_ARROW_RE.test(shape)) {
    const name = /^drag/i.test(s) ? 'drag' : 'arrow'
    return [{ name, ...point, x2: endPoint.x, y2: endPoint.y, color }]
  }
  if (points.length === 1 && POINT_VERB_RE.test(shape)) {
    const name = /^move/i.test(s) ? 'move' : gestureFor(s) === 'mark' ? 'click' : gestureFor(s)
    return [{ name, ...point }]
  }
  if (point && /^(?:drag|click|double|right|move)/i.test(s))
    throw Error('Use plain coordinates with nothing extra.')

  const wantsMark = MARK_WORDS_RE.test(s)
  if (wantsMark && point) {
    const label = s.replace(/^.*?\d{1,4}\s*[,， ]\s*\d{1,4}/, '').trim() || undefined
    return [{ name: 'mark', ...point, color, label }]
  }
  if (anchors) {
    const found = planByAnchor(s, anchors, point, color, wantsMark)
    if (found) return found
  }
  throw Error(anchors ? TRY_ANCHORED : TRY_PLAIN)
}

// Split on ';' and 'then' outside quotes.
function splitClauses(text, voice) {
  const pieces = []
  let from = 0
  for (const hit of text.matchAll(CLAUSE_BREAK_RE)) {
    if (/^["“「]/.test(hit[0])) continue
    // "then," can be dictation punctuation inside a key sequence, but in
    // typed input or a typed value the comma is ordinary prose.
    if (/\bthen,/i.test(hit[0]) && (!voice || /^\s*type /i.test(text.slice(from)))) continue
    pieces.push(text.slice(from, hit.index))
    from = hit.index + hit[0].length
  }
  pieces.push(text.slice(from))
  return pieces
}

export function planOffline(text, anchors, { voice = false } = {}) {
  const steps = splitClauses(text, voice)
    .filter((part) => part.trim())
    .flatMap((part) => planClause(part, anchors, voice))
    .map((step) => (step.name === 'locate' ? step : readAction(step)))
  if (steps.length < 1 || steps.length > 16) throw Error('A local command must contain 1 to 16 actions.')
  return [...steps, { name: 'done', text: 'Done' }]
}
