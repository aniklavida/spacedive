// Action vocabulary shared by every planner: validation of what a model (or the
// offline grammar) proposes, plus the approval rules that decide when a person
// must confirm a step. Positions are 0..1000 across the visible viewport.

const NAV_KEYS = 'enter tab space escape backspace delete left right up down home end pageup pagedown'
const PRIMARY_LETTERS = 'a b c f i l n s t u z'
const keyList = [
  ...NAV_KEYS.split(' '),
  'shift+tab',
  ...PRIMARY_LETTERS.split(' ').map((c) => `primary+${c}`),
  ...['tab', 'shift+tab', 'shift+t', 'shift+z'].map((k) => `primary+${k}`),
]
export const allowedKeys = new Set(keyList)

// Local code alone may tie an OCR hit to a click. A symbol key passes through
// validation but is never serialised into prompts or stored history.
export const textTarget = Symbol('OCR target')

export const screenOnly = new Set(['done', 'wait', 'clear', 'draw', 'arrow', 'mark'])

const CLICK_ACTIONS = ['click', 'doubleClick', 'rightClick']
const POINTER_ACTIONS = [...CLICK_ACTIONS, 'move', 'drag', 'arrow', 'mark']
const DRAWING_ACTIONS = ['mark', 'arrow', 'draw']
const PALETTE = 'clay blue red green amber white black'.split(' ')
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const APP_NAME = new RegExp("^(?=[\\p{L}\\p{N}])[\\p{L}\\p{N} .&+'-]{1,60}$", 'u')

function num(value, min = 0, max = 1000) {
  if (!Number.isFinite(value) || value < min || value > max)
    throw Error('Coordinates or values out of range.')
  return Math.round(value)
}

function str(value, max) {
  const ok = typeof value === 'string' && value.length > 0 && value.length <= max
  if (!ok || CONTROL_CHARS.test(value))
    throw Error('Text must be non-empty, short enough and free of control characters.')
  return value
}

const MODIFIER_ALIASES = ['cmd', 'command', 'meta', 'ctrl', 'control']

function normalizeKey(key) {
  if (typeof key !== 'string') return key
  const lower = key.toLowerCase()
  const plus = lower.indexOf('+')
  if (plus > 0 && MODIFIER_ALIASES.includes(lower.slice(0, plus))) return 'primary' + lower.slice(plus)
  if (lower === 'return') return 'enter'
  return lower
}

function readPath(points) {
  if (!Array.isArray(points) || !(points.length >= 2 && points.length <= 100))
    throw Error('Drawn lines need between 2 and 100 points.')
  const path = []
  for (const pt of points) {
    const pair = Array.isArray(pt) && pt.length === 2 ? pt : null
    if (!pair) throw Error('Invalid action format.')
    path.push(pair.map((n) => num(n)))
  }
  return path
}

// Per-kind field readers. Each receives the output object and the raw input.
const noExtras = () => undefined
const withEnd = (out, input) => {
  out.x2 = num(input.x2)
  out.y2 = num(input.y2)
}
const KIND_READERS = {
  move: noExtras,
  click: noExtras,
  doubleClick: noExtras,
  rightClick: noExtras,
  clear: noExtras,
  drag: withEnd,
  arrow: withEnd,
  draw(out, input) {
    out.points = readPath(input.points)
  },
  mark(out, input) {
    out.shape = input.shape === 'box' || input.shape === 'label' ? input.shape : 'circle'
    out.height = num(input.height ?? 100, 4)
    out.width = num(input.width ?? 110, 4)
  },
  scroll(out, input) {
    out.dy = num(input.dy, -1200, 1200)
    if (!out.dy) throw Error('Scrolling needs a non-zero distance.')
    if (input.x == null && input.y == null) return
    out.x = num(input.x)
    out.y = num(input.y)
  },
  type(out, input) {
    // A trailing line break from a model stands for pressing Enter.
    const raw = input.text
    const endsWithBreak = /[\r\n]$/.test(raw)
    out.text = str(typeof raw === 'string' ? raw.replace(/[\r\n]+$/, '') : raw, 500)
    if (input.enter === true || endsWithBreak) out.enter = true
  },
  key(out, input) {
    out.key = normalizeKey(input.key)
    if (!allowedKeys.has(out.key)) throw Error('That key combination is not supported.')
  },
  openApp(out, input) {
    // A plain name only: never a path, link or option.
    const name = input.app
    if (typeof name !== 'string' || !APP_NAME.test(name)) throw Error('Provide an app name.')
    out.app = name
  },
  wait(out, input) {
    out.ms = num(input.ms ?? 450, 50, 3000)
  },
  done(out, input) {
    out.text = str(input.text || 'Done', 600)
  },
}

function fillByKind(out, input) {
  const reader = Object.hasOwn(KIND_READERS, out.name) ? KIND_READERS[out.name] : null
  if (!reader) throw Error('Unknown kind of action.')
  reader(out, input)
}

export function readAction(input) {
  if (!input || typeof input !== 'object' || typeof input.name !== 'string')
    throw Error('Invalid action format.')
  const out = { name: input.name }
  if (POINTER_ACTIONS.includes(out.name)) {
    out.x = num(input.x)
    out.y = num(input.y)
  }
  fillByKind(out, input)

  if (DRAWING_ACTIONS.includes(out.name)) {
    out.color = PALETTE.includes(input.color) ? input.color : 'clay'
    if (input.label) out.label = str(input.label, 100)
  }
  const clickLike = out.name === 'drag' || CLICK_ACTIONS.includes(out.name)
  if (clickLike && typeof input.label === 'string') {
    const tidy = input.label.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    if (tidy) out.label = tidy.slice(0, 100)
  }
  if (input.review) out.review = str(input.review, 160)
  if (input.wantedEffect && !screenOnly.has(out.name)) out.wantedEffect = str(input.wantedEffect, 240)
  const bound = input[textTarget]
  if (bound) out[textTarget] = bound
  return out
}

// A model may point at a numbered canvas control instead of giving x/y; the
// control's own position wins. Used for streamed and final plans alike.
export function readModelAction(input, controls) {
  const wantsControl = input?.target != null && CLICK_ACTIONS.concat('mark').includes(input.name)
  if (!controls || !wantsControl) return readAction(input)
  const { target } = input
  const spot = typeof target === 'string' && Object.hasOwn(controls, target) ? controls[target] : undefined
  if (!(Number.isFinite(spot?.x) && Number.isFinite(spot?.y)))
    throw Error('The model referred to a control that is not on the canvas.')
  return readAction({ ...input, x: spot.x, y: spot.y })
}

export function readReply(response, controls, convert) {
  const stripped = String(response)
    .trim()
    .replace(/^```(?:json)?\s*|\s*```$/gi, '')
  let list
  try {
    list = JSON.parse(stripped)?.actions
  } catch {
    throw Error('The model reply could not be read, so the run stopped.')
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > 8)
    throw Error('A reply must hold between 1 and 8 actions.')
  const checked = []
  for (const item of list) checked.push(readModelAction(convert ? convert(item) : item, controls))
  const doneEarly = checked.findIndex((a) => a.name === 'done') < checked.length - 1
  if (checked.some((a) => a.name === 'done') && doneEarly) throw Error('Only the final action may be done.')
  return checked
}

export function toScreenPoint({ x, y }, rect) {
  const along = (origin, size, v) => Math.round(origin + (v / 1000) * (size - 1))
  return { x: along(rect.x, rect.width, x), y: along(rect.y, rect.height, y) }
}

const VERBS = {
  click: 'Click',
  doubleClick: 'Double-click',
  rightClick: 'Right-click',
  move: 'Move',
  drag: 'Drag',
  mark: 'Mark',
  arrow: 'Arrow',
  draw: 'Draw',
  clear: 'Clear marks',
  wait: 'Wait',
}

export function describeAction(a) {
  switch (a.name) {
    case 'type':
      return `Type “${a.text}”${a.enter ? ' and press Enter' : ''}`
    case 'key':
      return `Press ${a.key}`
    case 'openApp':
      return `Open ${a.app}`
    case 'scroll':
      return a.dy > 0 ? 'Scroll down' : 'Scroll up'
    case 'done':
      return a.text
  }
  if (a.label && CLICK_ACTIONS.includes(a.name)) return `${VERBS[a.name]} “${a.label}”`
  let line = VERBS[a.name]
  if (a.x != null) line += ` (${a.x}, ${a.y})`
  if (a.x2 != null) line += ` → (${a.x2}, ${a.y2})`
  if (a.label) line += ` · ${a.label}`
  return line
}

// ---- approval rules -------------------------------------------------------
// These run whatever the model says, so a step it forgot to flag still pauses.

// Button/link labels that start an action with side effects.
const RISKY_LABEL_WORDS = [
  'accept',
  'agree',
  'allow',
  'authorize',
  'buy',
  'check out',
  'checkout',
  'confirm',
  'delete',
  'donate',
  'empty (?:the )?(?:trash|bin|cart)',
  'erase',
  'install',
  'log out',
  'move to (?:trash|bin)',
  'order',
  'pay',
  'place',
  'post',
  'publish',
  'purchase',
  'remove',
  'send',
  'sign out',
  'submit',
  'subscribe',
  'transfer',
  'tweet',
  'uninstall',
  'withdraw',
]
const RISKY_LABEL = new RegExp(`^\\W*(?:${RISKY_LABEL_WORDS.join('|')})\\b|^\\W*(?:পাঠা|মুছ|কিন|জমা)`, 'i')

// Words in the user's own request that make Enter a possible "send".
const RISKY_GOAL_WORDS = [
  'buy',
  'comment',
  'delete',
  'e-?mail',
  'erase',
  'message',
  'order',
  'pathao',
  'pathaw',
  'patha',
  'pay',
  'post',
  'publish',
  'purchase',
  'remove',
  'reply',
  'send',
  'submit',
  'transfer',
  'tweet',
]
const RISKY_GOAL = new RegExp(`\\b(?:${RISKY_GOAL_WORDS.join('|')})\\b|পাঠা|মুছ|কিন|জমা|মেসেজ`, 'i')

// Apps that can change the machine or hold credentials.
const SENSITIVE_APP_NAMES = [
  'terminal',
  'iterm',
  'warp',
  'ghostty',
  'kitty',
  'alacritty',
  'wezterm',
  'hyper',
  'scripteditor',
  'systempreferences',
  'keychain',
  'passwords',
  '1password',
  'bitwarden',
  'lastpass',
  'dashlane',
]
const SENSITIVE_APP = new RegExp(SENSITIVE_APP_NAMES.join('|'), 'i')

// Why a step must wait for a person; '' means it may simply run.
export function approvalReason(a, config, { goal = '', app = '' } = {}) {
  if (!config.desktop || screenOnly.has(a.name)) return ''
  if (a.review) return a.review

  const pointerStep = a.name === 'drag' || CLICK_ACTIONS.includes(a.name)
  const keyboardStep = a.name === 'key' || a.name === 'type'
  const launchStep = a.name === 'openApp'
  if (!pointerStep && !keyboardStep && !launchStep) return ''

  if (!config.skipReview) return 'Press Approve to run this step.'

  if (launchStep) return SENSITIVE_APP.test(a.app) ? 'This app can change your computer or accounts.' : ''
  if (pointerStep)
    return RISKY_LABEL.test(a.label ?? '') ? 'This may send, buy, change or delete something.' : ''

  // Keyboard input lands in whatever has focus.
  if (!app) return 'Check which window receives the text.'
  if (SENSITIVE_APP.test(app)) return 'This types into an app that can change your computer or accounts.'
  const pressesEnter = a.enter || a.key === 'enter'
  return pressesEnter && RISKY_GOAL.test(goal) ? 'Enter may send or submit this.' : ''
}

// A chat "yes" must never unlock terminals, settings or password managers.
export function staysGuarded(a, app = '') {
  return SENSITIVE_APP.test(a.name === 'openApp' ? a.app : app)
}

// True when the person's own words already ask for something weighty
// ("send Rina a message").
export function asksForWeighty(goal) {
  return RISKY_GOAL.test(goal)
}

export function wantsApproval(a, config, context) {
  return approvalReason(a, config, context) !== ''
}

// Resolve after `ms`, or reject with the abort reason if `signal` fires first.
export function pause(ms, signal) {
  if (signal.aborted) throw signal.reason
  return new Promise((done, abort) => {
    const onStop = () => {
      clearTimeout(handle)
      abort(signal.reason)
    }
    const handle = setTimeout(() => {
      signal.removeEventListener('abort', onStop)
      done()
    }, ms)
    signal.addEventListener('abort', onStop, { once: true })
  })
}

const GLIDE_SPEED = { slow: 1.8, normal: 0.7, fast: 0.25 }

// Move the pointer along an eased path from one point to another.
export async function glide(from, to, pace, signal, move) {
  const dist = Math.hypot(to.x - from.x, to.y - from.y)
  const total = Math.min(1400, Math.max(90, dist * (GLIDE_SPEED[pace] ?? GLIDE_SPEED.normal)))
  const t0 = performance.now()
  let progress = 0
  while (progress < 1) {
    signal.throwIfAborted()
    progress = Math.min(1, (performance.now() - t0) / total)
    const eased = progress * progress * (3 - 2 * progress)
    move({
      x: Math.round(from.x + eased * (to.x - from.x)),
      y: Math.round(from.y + eased * (to.y - from.y)),
    })
    if (progress < 1) await pause(14, signal)
  }
}
