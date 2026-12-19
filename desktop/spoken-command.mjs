import { takenBack } from '../core/offline-plan.mjs'

export function negated(text) {
  if (takenBack(text)) return true
  const core = text.replace(/[?？.。!！]+$/u, '')
  const lastWord = core.split(/[\s,，.。!！?？]+/).pop()
  return lastWord.toLowerCase() === 'pause'
}

// True when the sentence looks cut off mid-thought, so more speech should be awaited.
// Silence alone never counts as a go-ahead.
export function trailingOff(text) {
  const bare = text.trim().replace(/[.。!！]$/u, '')
  const lowered = bare.toLowerCase()
  if (['…', '、', '，', ',', '...'].some((mark) => text.endsWith(mark))) return true
  if (['please', 'click', 'circle', 'mark'].includes(lowered.replace(/^please /, '')) || lowered === 'please')
    return true
  if (/\bthen$/.test(lowered) || /\bclick (?:on )?(?:the)?$/.test(lowered)) return true
  return /\b(?:save|export) .+ as$/.test(lowered)
}

// Demo-sandbox vocabulary: spoken name -> target id.
const SANDBOX_NAMES = new Map([
  ['beacon', 'beacon'],
  ['lava', 'lava'],
  ['ocean', 'ocean'],
  ['jungle', 'jungle'],
  ['ship name', 'name'],
  ['start over', 'reset'],
])
const WORLDS = new Set(['lava', 'ocean', 'jungle'])

const ICON_NAMES = new Set([
  'filter',
  'gear',
  'help',
  'home',
  'menu',
  'search',
  'settings',
  'calendar',
  'magnifying glass',
])
const PLAIN_LABELS = new Set(
  (
    'back,calendar,details,filter,find,help,home,inbox,menu,next page,preview,previous page,refresh,' +
    'search,settings,sort,view,afternoon slot,evening slot,morning slot,save,save agenda,save note'
  ).split(','),
)
const knownLabel = (label) => {
  const low = label.toLowerCase()
  return PLAIN_LABELS.has(low) || (low.endsWith(' icon') && ICON_NAMES.has(low.slice(0, -5)))
}

// Leading phrases for "point at X" commands, longest first; the gesture is click or mark.
const POINT_VERBS = [
  ['click on ', 'click'],
  ['click ', 'click'],
  ['circle ', 'mark'],
  ['mark ', 'mark'],
  ['highlight ', 'mark'],
  ['point to ', 'mark'],
]
// Leading phrases for "switch to world X" commands.
const WORLD_PREFIXES = [
  'use ',
  'choose ',
  'select ',
  'switch to ',
  'drive to ',
  'fly to ',
  'go to ',
  'travel to ',
]
const WORLD_SETTERS = /^(?:set|change|switch) (?:the )?(?:world|planet) to /i

// "fly to the lava world" -> "lava"; null when the phrase is not a world switch.
function worldName(body) {
  const lowered = body.toLowerCase()
  const prefix = WORLD_PREFIXES.find((p) => lowered.startsWith(p))
  let rest
  if (prefix) rest = body.slice(prefix.length)
  else if (WORLD_SETTERS.test(body)) rest = body.replace(WORLD_SETTERS, '')
  else return null
  rest = rest.replace(/^the\s+/i, '').replace(/\s(?:world|planet)$/i, '')
  return rest || null
}

// Build a whole-word, case-insensitive matcher from a plain list.
const anyWord = (words) => new RegExp(`\\b(?:${[...words].sort().join('|')})\\b`, 'i')

// Words that mean a second instruction, a correction or typed input follows; free-form labels
// containing one are not accepted.
const COMPOUND_WORDS = anyWord(
  (
    'after again also and actually but before click circle drag enter except fill followed highlight if ' +
    'input insert maybe mark mean meant never no not oops only or otherwise pause paste perhaps please ' +
    'press provided rather rather scroll sorry tap then type undo unless until wait when while without write instead'
  ).split(' '),
)
// Words that point to a sensitive or irreversible control.
const SENSITIVE_WORDS = anyWord(
  (
    'accept account address allow approve authorize bank buy card clear close confirm delete download email ' +
    'erase execute forward install key log otp pay phone pin post private publish purchase quit remove reset ' +
    'secret send share sign submit subscribe transfer upload withdraw'
  ).split(' '),
)
const CREDENTIAL_WORDS = /checkout|login|passcode|passwd|password|payment|secret|signin|token|apikey/i
const VAGUE = new Set([
  'ok',
  'it',
  'here',
  'there',
  'button',
  'these',
  'those',
  'this',
  'that',
  'this one',
  'that one',
])
const DANGLING_END = new Set(['at', 'to', 'on', 'of', 'is', 'a', 'an', 'for', 'the', 'that', 'this'])

// Could this free-form label plausibly be the visible name of one control?
function plausibleLabel(label) {
  const shape = /^[a-z]+(?:[- ](?:\d{1,2}|[a-z]+)){0,3}$/i
  const checks = [
    () => shape.test(label),
    () => label.length >= 2 && label.length <= 36,
    () => !VAGUE.has(label.toLowerCase()),
    () => !DANGLING_END.has(label.toLowerCase().split(/\W+/).pop()),
    () => !takenBack(label),
    () => !CREDENTIAL_WORDS.test(label.split(/[- ]/).join('')),
    () => {
      const spaced = label.replace(/(?<=[a-z])(?=[A-Z])/g, ' ')
      return !COMPOUND_WORDS.test(spaced) && !SENSITIVE_WORDS.test(spaced)
    },
  ]
  return checks.every((check) => check())
}

function unquote(value) {
  const m = /^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」)$/.exec(value.trim())
  return m ? (m[1] ?? m[2] ?? m[3]).trim() : value.trim()
}

// Normalize a transcript into the canonical phrase that is compared and keyed.
function canonicalPhrase(text) {
  const squeezed = text.normalize('NFC').replace(/ {2,}/g, ' ').trim()
  return squeezed.replace(/[。.!！]$/u, '').trim()
}

const sandboxTarget = (label) => SANDBOX_NAMES.get(label.toLowerCase())

function interpret(text, allowFreeLabel) {
  const unusable = typeof text !== 'string' || text.length > 140 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)
  if (unusable) return null
  const phrase = canonicalPhrase(text)
  // The whole utterance is matched as-is; near matches and aliases are not accepted.
  const key = phrase.toLowerCase()
  const body = key.startsWith('please ') ? phrase.slice(7) : phrase
  const lowerBody = body.toLowerCase()

  const verb = POINT_VERBS.find(([lead]) => lowerBody.startsWith(lead))
  if (verb && body.length > verb[0].length) {
    const [lead, gesture] = verb
    const cleaned = body
      .slice(lead.length)
      .trim()
      .replace(/^the /i, '')
      .replace(/ button$/i, '')
    const label = unquote(cleaned)
    const target = sandboxTarget(label)
    if (target) return { key, label, gesture, target }
    const accepted = knownLabel(label) || (allowFreeLabel && plausibleLabel(label))
    return accepted ? { key, label, gesture } : null
  }

  const named = worldName(body)
  if (!named) return null
  const label = unquote(named)
  const target = sandboxTarget(label)
  return WORLDS.has(target) ? { key, label, gesture: 'click', target, desired: true } : null
}

export const spokenIntent = (text) => interpret(text, false)

// A label by itself never authorizes an action: the finished clause still has to pass a
// boundary check, grounding on the screenshot and desktop approval.
export const spokenLabel = (text) => interpret(text, true)

// With an explicit "then", keep locating the first control while the user describes the next
// step. The plan is never built from a partial sentence.
export function spokenPreview(text) {
  const direct = spokenLabel(text)
  if (direct || typeof text !== 'string' || text.length > 240 || /[\p{C}]/u.test(text)) return direct
  const parts = /^(.+?)(?:,? (?:and )?then\b)(.*)$/i.exec(text)
  if (!parts || takenBack(text) || /\b(if|unless|wait|instead|actually|not|stop)\b/i.test(parts[2]))
    return null
  const first = spokenLabel(parts[1])
  return first && { ...first, key: `sequence:${first.key}` }
}

// Only the closed set of ordinary control names can start a request early. The final
// transcript must produce the same key, and dispatch re-observes the screen.
export function spokenDraft(text) {
  const intent = spokenIntent(text)
  if (!intent || intent.target === 'reset' || intent.target === 'name') return ''
  return intent.key
}

// After one voice-requested click is delivered, the next look may only verify it.
export function onlyChecks(task) {
  const { config, history } = task
  return Boolean(
    config.earlyPlan &&
    !config.instructions &&
    task.voice &&
    task.rounds === 2 &&
    history?.length === 1 &&
    history[0].name === 'click' &&
    spokenDraft(task.goal) &&
    spokenIntent(task.goal)?.gesture === 'click',
  )
}

export const checkPrompt =
  'That single requested click has already gone out. Look at the latest image and answer with done plus a short note on what is visible, or say the outcome cannot be confirmed. Do not click or act again.'

export function requireCheck(actions) {
  const onlyDone = actions.length === 1 && actions[0].name === 'done'
  if (!onlyDone) throw new Error('Clicked once. The result is unverified, so further actions were blocked.')
  return actions
}
