import { readAction, describeAction } from '../core/actions.mjs'

export const VALEN_DEFAULT_MODEL = 'valen-2b'

const MARK_WORDS = /^(?:(?:circle|mark|highlight|point(?:\s+out)?|show\s+me)\b)/i
const CLICK_KINDS = new Set(['click', 'doubleClick', 'rightClick'])
const DATA_IMAGE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/
const BAD_ANSWER = 'Valen-Decision returned an invalid response.'

// A typed phrase in a request, e.g. type "hello". Several quote styles are accepted.
const QUOTE_BODY = (open, close) => `${open}([^${close}\\u0000-\\u001f\\u007f]{1,500})${close}`
const TYPE_PHRASE = new RegExp(
  '\\b(?:then\\s+|and\\s+)?(?:type|enter|write)\\b\\s*(?:' +
    [
      QUOTE_BODY('"', '"'),
      QUOTE_BODY("'", "'"),
      QUOTE_BODY('“', '”'),
      QUOTE_BODY('「', '」'),
      QUOTE_BODY('『', '』'),
    ].join('|') +
    ')',
  'i',
)

const isFraction = (n) => Number.isFinite(n) && n >= 0 && n <= 1
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const toThousandths = (n) => Math.round(n * 1000)

export function decisionsEndpoint(base) {
  if (!base?.trim()) throw Error('Set VALEN_API_URL to your Valen-Decision server first')
  const parsed = new URL(base)
  const credentials = parsed.username || parsed.password
  if (!/^https?:$/.test(parsed.protocol) || credentials || parsed.search || parsed.hash) {
    throw Error('VALEN_API_URL must be a plain HTTP(S) base URL')
  }
  const stem = parsed.pathname.replace(/\/+$/, '').replace(/\/v1(?:\/decisions)?$/, '')
  parsed.pathname = stem + '/v1/decisions'
  return parsed.toString()
}

function shortLabel(text) {
  const cleaned = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ')
  return cleaned.trim().slice(0, 60)
}

function quotedText(goal) {
  const hit = TYPE_PHRASE.exec(goal)
  return hit ? hit.slice(1).find(Boolean) || '' : ''
}

// Validate a bbox answer; returns the numbers or null.
function readBoxAnswer(answer) {
  if (answer?.type !== 'bbox') return null
  const { bbox, point } = answer
  if (!Array.isArray(bbox) || bbox.length !== 4 || !Array.isArray(point) || point.length !== 2) return null
  if (![...bbox, ...point].every(isFraction)) return null
  const [x1, y1, x2, y2] = bbox
  if (x2 <= x1 || y2 <= y1) return null
  return { x1, y1, x2, y2, px: point[0], py: point[1] }
}

function asPlannerBox(answer) {
  const box = readBoxAnswer(answer)
  if (!box) return null
  return {
    x: toThousandths(box.px),
    y: toThousandths(box.py),
    width: Math.max(24, toThousandths(box.x2 - box.x1)),
    height: Math.max(24, toThousandths(box.y2 - box.y1)),
    confidence: Number.isFinite(answer.confidence) ? answer.confidence : 0,
  }
}

// The "input" field: plain text alone, or a user turn holding text and a picture.
function buildInput(image, text) {
  if (!image) return String(text)
  const parts = image && text ? [{ type: 'input_text', text: String(text) }] : []
  return [{ role: 'user', content: [...parts, { type: 'input_image', image_url: image }] }]
}

// Post one decisions request; `explain` maps a failure kind to its message.
async function exchange(
  { url, key, model, image, text, questions, temperature, signal, transport, capitalized },
  explain,
) {
  const [typeName, authName] = capitalized
    ? ['Content-Type', 'Authorization']
    : ['content-type', 'authorization']
  const headers = { [typeName]: 'application/json' }
  if (key) headers[authName] = `Bearer ${key}`
  const body = { model, input: buildInput(image, text), questions }
  if (Number.isFinite(temperature) && temperature > 0) body.temperature = temperature
  const res = await transport(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  })
  return explain(res)
}

// Direct client call used by the MCP server and the locate tool.
export async function sendToValen({
  image,
  text,
  questions,
  model = process.env.VALEN_MODEL || VALEN_DEFAULT_MODEL,
  baseUrl = process.env.VALEN_API_URL,
  apiKey = process.env.VALEN_API_KEY,
  temperature,
  signal,
  fetcher: transport = fetch,
}) {
  const count = Array.isArray(questions) ? questions.length : 0
  if (count < 1 || count > 8) throw Error('Valen-Decision requires 1 to 8 questions per request')
  if (!image && !text) throw Error('Valen-Decision requires an image or text input')

  const limit = AbortSignal.timeout(30000)
  const bad = () => Error('Valen-Decision API returned an invalid response')
  const data = await exchange(
    {
      url: decisionsEndpoint(baseUrl),
      key: apiKey?.trim(),
      model,
      image,
      text,
      questions,
      temperature,
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
      transport,
    },
    async (res) => {
      if (!res.ok) {
        await res.body?.cancel?.()
        throw Error(`Valen-Decision API returned HTTP ${res.status}`)
      }
      return res.json().catch(() => {
        throw bad()
      })
    },
  )
  if (!Array.isArray(data?.answers)) throw bad()
  return { model: data.model || model, answers: data.answers }
}

export async function findWithValen({ image, target, ...options }) {
  if (!image) throw Error('An image is required to locate a UI target')
  const wanted = String(target || '').trim()
  if (!wanted) throw Error('target description must be non-empty')

  const { model, answers } = await sendToValen({
    ...options,
    image,
    questions: [{ name: 'target', type: 'bbox', instructions: wanted, image: 0 }],
  })
  const answer = answers.find((a) => a?.type === 'bbox')
  const box = readBoxAnswer(answer)
  if (!box) throw Error('Valen-Decision did not return a bounding box')
  const { bbox, point, confidence } = answer
  return {
    model,
    x: clamp(toThousandths(box.px), 0, 1000),
    y: clamp(toThousandths(box.py), 0, 1000),
    width: clamp(toThousandths(box.x2 - box.x1), 4, 1000),
    height: clamp(toThousandths(box.y2 - box.y1), 4, 1000),
    bbox,
    point,
    confidence,
  }
}

// Call the decisions endpoint on behalf of a planner or judge.
export async function askValen(provider, { image, text, questions }, signal, transport) {
  if (!provider?.valenAddress) throw Error('Valen-Decision endpoint is not configured.')
  let status = 0
  let data
  try {
    data = await exchange(
      {
        url: String(provider.valenAddress),
        key: provider.valenApiKey?.trim(),
        model: provider.model || VALEN_DEFAULT_MODEL,
        image,
        text,
        questions,
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        transport,
        capitalized: true,
      },
      async (res) => {
        status = res.status
        return res.ok ? await res.json() : null
      },
    )
  } catch (err) {
    signal?.throwIfAborted()
    throw Error(
      err.name === 'TimeoutError'
        ? 'Valen-Decision did not respond within 30 seconds.'
        : 'Valen-Decision is unreachable or sent an invalid response.',
    )
  }
  signal?.throwIfAborted()
  if (data === null) {
    throw Error(`Valen-Decision request failed (HTTP ${status}). Try again later or check the endpoint.`)
  }
  if (!Array.isArray(data?.answers)) throw Error(BAD_ANSWER)
  return data
}

// After an action has run, ask once whether it took effect and then stop.
async function confirmAfterActions(provider, task, goal, image, signal, transport, onUsage) {
  const steps = task.history.map(describeAction).join('; ')
  const data = await askValen(
    provider,
    {
      image,
      text: `User request: ${goal}\nActions already taken: ${steps}`,
      questions: [
        {
          name: 'completed',
          type: 'predicate',
          instructions: `The screen now shows the result of these steps: (${steps}). Did the request "${goal.slice(0, 400)}" succeed or visibly take effect?`,
        },
      ],
    },
    signal,
    transport,
  )
  onUsage?.(data.usage)
  const verdict = data.answers.find((a) => a?.name === 'completed' && a?.type === 'predicate')
  const likely = isFraction(verdict?.probability) ? verdict.probability : 0
  const text =
    likely >= 0.5
      ? `Done: ${describeAction(task.history.at(-1))}`
      : 'Action sent. Check the screen to confirm the result.'
  return [readAction({ name: 'done', text })]
}

const INTENT_CHOICES = [
  { value: 'click', description: 'One click on a button, link, tab, input or icon' },
  { value: 'doubleClick', description: 'Double-click a file, folder or icon' },
  { value: 'rightClick', description: 'Right-click to bring up a context menu' },
  { value: 'mark', description: 'Only circle, point at or highlight the target; no click' },
  { value: 'done', description: 'Nothing left to do, or no matching target is visible' },
]

const RISK_QUESTION =
  'Would using this target send a message, delete something, pay, submit a form, grant a permission or enter credentials?'

// Single-pass planner: one decisions call finds the box, picks the gesture and
// rates the risk. Once actions exist, a follow-up call only confirms the result,
// so a session never loops or clicks twice.
export async function planWithValen(provider, task, image, signal, transport = fetch) {
  signal?.throwIfAborted()
  if (typeof image !== 'string' || !DATA_IMAGE.test(image))
    throw Error('Invalid screenshot for Valen-Decision.')
  const goal = String(task?.goal || '').trim()
  if (!goal) throw Error('Enter an instruction to run.')
  const onUsage = task?.activity?.request?.()

  if (Array.isArray(task?.history) && task.history.length > 0) {
    return confirmAfterActions(provider, task, goal, image, signal, transport, onUsage)
  }

  const prefs = task?.config?.instructions ? ` (${String(task.config.instructions).trim()})` : ''
  const data = await askValen(
    provider,
    {
      image,
      text: `User request: ${goal}`,
      questions: [
        { name: 'target', type: 'bbox', instructions: `${goal}${prefs}`.slice(0, 2000), image: 0 },
        {
          name: 'intent',
          type: 'choice',
          instructions: `Pick the one desktop action that fits the request "${goal.slice(0, 400)}".`,
          choices: INTENT_CHOICES,
        },
        { name: 'risky', type: 'predicate', instructions: RISK_QUESTION },
      ],
    },
    signal,
    transport,
  )
  onUsage?.(data.usage)

  const pick = (name, type) => data.answers.find((a) => a?.name === name && a?.type === type)
  const box = asPlannerBox(pick('target', 'bbox'))
  const intent = pick('intent', 'choice')?.choice
  const risk = pick('risky', 'predicate')?.probability
  const markOnly = Boolean(task?.config?.marksOnly) || intent === 'mark' || MARK_WORDS.test(goal)

  const minConfidence = markOnly ? 0.12 : 0.15
  if (!box || box.confidence < minConfidence || (!markOnly && !CLICK_KINDS.has(intent))) {
    return [
      readAction({
        name: 'done',
        text: 'No matching target found on screen. Rephrase or take over manually.',
      }),
    ]
  }

  if (markOnly) {
    const label = shortLabel(goal)
    const mark = readAction({
      name: 'mark',
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      shape: 'box',
      color: 'clay',
      ...(label && { label }),
    })
    return [mark, readAction({ name: 'done', text: describeAction(mark) })]
  }

  // A missing or malformed risk score must never skip review.
  let review
  if (!isFraction(risk)) review = 'Valen · Risk unknown'
  else if (risk >= 0.5) review = `Valen · Risk ${Math.round(risk * 100)}%`

  const actions = [readAction({ name: intent, x: box.x, y: box.y, ...(review && { review }) })]
  const typed = quotedText(goal)
  if (typed) actions.push(readAction({ name: 'type', text: typed }))
  return actions
}
