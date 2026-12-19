import { readReply } from '../core/actions.mjs'
import { plannerPrompt, buildRequestText, reviewerPrompt } from './responses-model.mjs'
import { planFromWords, streamPlan } from './plan-stream.mjs'
import {
  fromPixels,
  imageSize,
  pixelInstructions,
  fitImage,
  supportsEffort,
  historyInPixels,
} from './image-scale.mjs'

export const CLAUDE_ENDPOINT = 'https://api.anthropic.com/v1/messages'
export const CLAUDE_DEFAULT_MODEL = 'claude-opus-5-5'

const JSON_ONLY_SUFFIX =
  '\nStart your reply with { and finish it with }. Anything you want to tell the person goes into the done text.'
const INCOMPLETE = 'Claude returned an incomplete response. Stopped.'
const FINISHED_REASONS = ['end_turn', 'stop_sequence']

const API_MESSAGES = {
  slow: 'Anthropic did not respond within 45 seconds.',
  unreachable: 'Anthropic is unreachable or sent an invalid response.',
  status: (code) => `Anthropic request failed (HTTP ${code}). Check the API key, access and quota.`,
}

function splitDataUrl(image) {
  const hit = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(String(image || ''))
  if (!hit) throw Error('Invalid screenshot for Claude.')
  return { media_type: hit[1], data: hit[2] }
}

// Every turn is a quick single step, so ask for low effort when supported.
// Sampling parameters are rejected by current models and are not sent.
export function claudeRequestOptions(model) {
  return supportsEffort(model) ? { output_config: { effort: 'low' } } : {}
}

// Plan one step through the Messages API using the person's own key.
export async function planWithClaude(provider, task, image, signal, transport = fetch) {
  signal?.throwIfAborted()
  const apiKey = provider?.claudeApiKey?.trim()
  if (!apiKey) throw Error('Enter an Anthropic API key in Settings.')
  const send = (url, { headers, ...rest }) =>
    transport(url, { ...rest, headers: { ...headers, 'x-api-key': apiKey } })
  return runClaude({
    model: provider.model || CLAUDE_DEFAULT_MODEL,
    task,
    image,
    signal,
    send,
    problems: API_MESSAGES,
  })
}

function collectText(data) {
  if (!Array.isArray(data?.content)) return ''
  return data.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

// Build the Messages API request body for one planning turn.
function messageBody({ model, task, system, text, media_type, b64 }) {
  return {
    model,
    // Thinking tokens count towards this cap; a plan itself is much smaller.
    max_tokens: 8000,
    ...claudeRequestOptions(model),
    system,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text },
          { type: 'image', source: { type: 'base64', media_type, data: b64 } },
        ],
      },
    ],
  }
}

// One planning turn. The caller-supplied `send` decides who is billed:
// an API key or a Claude plan.
export async function runClaude({ model, task, image, signal, send, problems }) {
  signal?.throwIfAborted()
  const { media_type, data: b64 } = splitDataUrl(image)
  const dims = imageSize(b64)
  const size = dims && fitImage(dims, model)
  const prompt = (task.reviewing ? reviewerPrompt : plannerPrompt) + JSON_ONLY_SUFFIX
  const body = messageBody({
    model,
    task,
    media_type,
    b64,
    system: size ? pixelInstructions(prompt, size) : prompt,
    text: buildRequestText(size ? historyInPixels(task, size) : task),
  })
  const toNormalized = size ? (action) => fromPixels(action, size) : undefined

  const timer = AbortSignal.timeout(45000)
  const stop = signal ? AbortSignal.any([signal, timer]) : timer
  let answered = false
  const post = async (extra) => {
    const reply = await send(CLAUDE_ENDPOINT, {
      method: 'POST',
      headers: { 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, ...extra }),
      redirect: 'error',
      signal: stop,
    })
    answered = true
    return reply
  }

  const { res, data } = await streamPlan(task, stop, post, {
    protocol: 'anthropic',
    convert: toNormalized,
  }).catch((err) => {
    signal?.throwIfAborted()
    const message =
      err.name === 'TimeoutError'
        ? problems.slow
        : answered
          ? 'Claude gave an answer that could not be used. Please ask again.'
          : problems.unreachable
    throw Error(message, { cause: err })
  })
  signal?.throwIfAborted()

  if (!res.ok) throw Error(problems.status(res.status))
  const why = data?.stop_reason
  if (why === 'refusal') throw Error('Claude declined this request. Stopped.')
  if (why && !FINISHED_REASONS.includes(why)) throw Error(INCOMPLETE)
  const text = collectText(data)
  if (!text.trim()) throw Error(INCOMPLETE)
  return readReply(planFromWords(text), task.controls, toNormalized)
}
