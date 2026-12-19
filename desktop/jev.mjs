import * as crypto from 'node:crypto'
import { dropErrorBody } from './plan-stream.mjs'

export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone'
export const JEV_DEFAULT_MODEL = 'jev-latest'
export const namesJev = (model) => /(?:^|[^a-z0-9])jev(?:$|[^a-z])/i.test(model ?? '')

const LIMITS = { image: 16 * 1024 * 1024, request: 32 * 1024 * 1024 }
const BOXLESS_MODEL = /^jev-1\.13(?:\.|$)/
const PNG_OR_JPEG = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/]+={0,2})$/

const inUnit = (n) => typeof n === 'number' && n >= 0 && n <= 1
const hasContent = (v) => typeof v === 'string' && v.trim().length > 0
const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

// Decode a screenshot data URL, enforcing type and size.
function decodeScreenshot(image) {
  const match = typeof image === 'string' ? PNG_OR_JPEG.exec(image) : null
  if (!match) throw Error('Jev needs a valid PNG or JPEG screenshot.')
  const [, format, data] = match
  if (data.length % 4 !== 0 || Buffer.byteLength(data, 'base64') > LIMITS.image) {
    throw Error('Jev needs a valid PNG or JPEG screenshot.')
  }
  return { format, data }
}

// Structured observations arrive as JSON text; plain text may merely start with "{".
function interpretText(text) {
  if (text && typeof text !== 'string') throw Error('Invalid Jev input.')
  if (!text?.trimStart().startsWith('{')) return text
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function stateFrom(text, image) {
  const parsed = interpretText(text)
  if (!image) {
    if (!hasContent(text)) throw Error('Jev needs text or a screenshot.')
    return { state: parsed }
  }
  const { format, data } = decodeScreenshot(image)
  // Asset references are expanded anywhere inside a string (OCR text too),
  // so the screenshot is referred to by a fresh random id.
  const ref = crypto.randomUUID()
  const base = isRecord(parsed) ? parsed : { text }
  return {
    state: { ...base, screenshot: ref },
    assets: { [ref]: { type: 'image', format, data_base64: data } },
  }
}

// Compile generic questions into Jev's wire form plus a list of readers that
// know how to turn each wire answer back into the generic shape.
function compile(questions, allowBox) {
  if (!Array.isArray(questions) || !questions.length) throw Error('Jev needs at least one question.')
  const wire = Object.create(null)
  const readers = []

  for (const q of questions) {
    if (!hasContent(q?.name) || !hasContent(q.instructions) || q.name in wire) {
      throw Error('A Jev question is invalid or duplicated.')
    }
    if (q.type === 'bbox') {
      if (!allowBox || (q.image != null && q.image !== 0)) continue
      const presence = `${q.name}_visible`
      if (presence in wire) throw Error('A Jev question is duplicated.')
      // A box always has edges even for an absent target, so presence is asked separately.
      wire[q.name] = { type: 'box', instructions: `In the \`screenshot\`: ${q.instructions}` }
      wire[presence] = {
        type: 'noul',
        instructions: `Does the \`screenshot\` clearly show exactly one target matching this request? ${q.instructions}`,
      }
      readers.push({ kind: 'box', name: q.name, presence })
      continue
    }
    const options = q.choices
    if (q.type !== 'choice' || !Array.isArray(options) || options.length < 2 || options.length > 255) {
      throw Error('Jev needs 2 to 255 choices.')
    }
    const criteria = Object.create(null)
    for (const { value, description } of options.map((o) => ({
      value: o?.value,
      description: o?.description,
    }))) {
      if (!hasContent(value) || value in criteria) throw Error('A Jev choice is invalid or duplicated.')
      criteria[value] = description ?? null
    }
    wire[q.name] = { type: 'choice', instructions: q.instructions, criteria }
    readers.push({ kind: 'choice', name: q.name, criteria })
  }
  return { wire, readers }
}

function readBoxAnswer(reader, answers) {
  const found = answers[reader.name]
  const presence = answers[reader.presence]
  if (presence?.type !== 'noul' || !(presence.noul >= 0.9) || !inUnit(presence.noul)) return null
  if (found?.type !== 'box' || !inUnit(found.confidence)) return null
  const edges = found.box ?? {}
  const bbox = [edges.left, edges.top, edges.right, edges.bottom]
  const [l, t, r, b] = bbox
  if (!bbox.every(inUnit) || l >= r || t >= b) return null
  return {
    name: reader.name,
    type: 'bbox',
    bbox,
    point: [(l + r) / 2, (t + b) / 2],
    confidence: found.confidence,
  }
}

function readChoiceAnswer(reader, answers) {
  const found = answers[reader.name]
  const labels = Object.keys(reader.criteria)
  const picked = found?.choice
  const odds = found?.probabilities
  if (found?.type !== 'choice' || typeof picked !== 'string' || !(picked in reader.criteria)) return null
  if (!isRecord(odds) || Object.keys(odds).length !== labels.length) return null

  const probabilities = labels.map((value) => ({ value, probability: odds[value] }))
  const allValid = probabilities.every((p) => inUnit(p.probability) && p.probability <= odds[picked])
  const total = probabilities.reduce((sum, p) => sum + p.probability, 0)
  if (!allValid || Math.abs(total - 1) > 0.001) return null
  return { name: reader.name, type: 'choice', choice: picked, probabilities }
}

// OCR and native vision share this one official transport, so no base URL,
// planner key or redirect can change where the TypeSafe key is sent.
export function createJevClient({ jevKey, jevModel }) {
  if (!hasContent(jevKey)) return null
  const authorization = 'Bearer ' + jevKey.trim()
  return {
    name: 'TypeSafe',
    endpoint: new URL(JEV_ENDPOINT).origin,
    model: jevModel || JEV_DEFAULT_MODEL,
    post(init, transport) {
      return transport(JEV_ENDPOINT, { ...init, headers: { ...init.headers, Authorization: authorization } })
    },
  }
}

export async function sendToJev(client, payload, signal, transport = fetch) {
  signal?.throwIfAborted()
  const body = JSON.stringify({ model: client.model, ...payload })
  if (Buffer.byteLength(body) > LIMITS.request) throw Error('The Jev request is too large.')

  const headers = { 'Content-Type': 'application/json' }
  if (payload.assets) headers['TypeSafe-Danger-Zone-Images'] = 'true'
  const timeout = AbortSignal.timeout(30000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout

  const outcome = await Promise.resolve()
    .then(() => client.post({ method: 'POST', headers, body, redirect: 'error', signal: stop }, transport))
    .then(async (res) => {
      if (res.ok) return { res, data: await res.json() }
      void dropErrorBody(res)
      return { res }
    })
    .catch(() => {
      stop.throwIfAborted()
      throw Error('TypeSafe Jev is unreachable or sent an invalid response.')
    })
  stop.throwIfAborted()
  if (!outcome.res.ok) throw Error(`TypeSafe Jev request failed (HTTP ${outcome.res.status}).`)
  if (!isRecord(outcome.data?.answers)) throw Error('TypeSafe Jev returned an invalid response.')
  return outcome.data
}

export async function askJev(client, { image, text, questions }, signal, transport = fetch) {
  signal?.throwIfAborted()
  const { wire, readers } = compile(questions, image && !BOXLESS_MODEL.test(client.model))
  if (readers.length === 0) return { answers: [], usage: undefined }

  const data = await sendToJev(client, { ...stateFrom(text, image), questions: wire }, signal, transport)
  const answers = readers
    .map((r) => (r.kind === 'box' ? readBoxAnswer(r, data.answers) : readChoiceAnswer(r, data.answers)))
    .filter(Boolean)
  return { answers, usage: data.usage }
}
