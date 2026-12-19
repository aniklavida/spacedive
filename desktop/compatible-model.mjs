import { readReply } from '../core/actions.mjs'
import { plannerPrompt, buildRequestText, reviewerPrompt } from './responses-model.mjs'
import { streamPlan } from './plan-stream.mjs'
import { readsTextOnly } from './text-planner.mjs'

const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/
const DATA_IMAGE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/
const NO_ENDPOINT = 'Configure a compatible vision model endpoint in Settings.'
const UNFINISHED = 'The model returned an incomplete response.'

const isWeb = (url) => url.protocol === 'http:' || url.protocol === 'https:'

// True when the address points back at this machine.
export function isThisComputer(value) {
  let url
  try {
    url = value instanceof URL ? value : new URL(String(value))
  } catch {
    return false
  }
  if (!isWeb(url)) return false
  return url.hostname === 'localhost' || url.hostname === '[::1]' || LOOPBACK_V4.test(url.hostname)
}

function tokenBudget(task, model, url) {
  if (task.reviewing && readsTextOnly(model)) return 192
  return url.hostname === 'generativelanguage.googleapis.com' ? 6000 : 1400
}

// Check the provider settings and the screenshot; return what a request needs.
function prepareTarget(provider, image) {
  if (!provider?.compatibleUrl) throw Error(NO_ENDPOINT)
  const url = new URL(String(provider.compatibleUrl))
  if (!isWeb(url)) throw Error(NO_ENDPOINT)
  const apiKey = (provider.compatibleKey ?? '').trim()
  if (!apiKey && !isThisComputer(url)) throw Error('A remote vision model requires an API key.')
  const model = typeof provider.model === 'string' ? provider.model.trim() : ''
  if (!model) throw Error('Enter a model ID for the compatible vision model.')
  if (typeof image !== 'string' || !DATA_IMAGE.test(image))
    throw Error('Invalid screenshot for vision model.')
  return { url, apiKey, model }
}

// The assistant text of a chat completion, or null when it is unusable.
function completionText(data) {
  const choice = data?.choices?.[0]
  const reason = choice?.finish_reason
  const cutShort = reason && reason !== 'stop' && reason !== 'end_turn'
  if (choice?.message?.refusal || cutShort) return null
  const content = choice?.message?.content
  const text = Array.isArray(content)
    ? content
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('')
    : content
  return typeof text === 'string' && text.trim() ? text : null
}

// Planner for any OpenAI-style Chat Completions endpoint that accepts images
// (Ollama, LM Studio, OpenRouter, Qwen-VL and so on). A missing API key is
// only acceptable for servers on this computer.
export async function planWithCompatibleModel(provider, task, image, signal, transport = fetch) {
  signal?.throwIfAborted()
  const { url, apiKey, model } = prepareTarget(provider, image)

  const payload = {
    model,
    messages: [
      { role: 'system', content: task.reviewing ? reviewerPrompt : plannerPrompt },
      {
        role: 'user',
        content: [
          { type: 'text', text: buildRequestText(task) },
          { type: 'image_url', image_url: { url: image } },
        ],
      },
    ],
    temperature: 0,
    max_tokens: tokenBudget(task, model, url),
  }
  if (url.hostname === 'generativelanguage.googleapis.com') payload.reasoning_effort = 'low'
  if (task.reviewing && readsTextOnly(model)) payload.thinking = { type: 'disabled' }

  const headers = { 'Content-Type': 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) }
  const timer = AbortSignal.timeout(45000)
  const stop = signal ? AbortSignal.any([signal, timer]) : timer
  const post = (extra) =>
    transport(url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...payload, ...extra }),
      redirect: 'error',
      signal: stop,
    })

  const { res, data } = await streamPlan(task, stop, post, { protocol: 'chat' }).catch((err) => {
    signal?.throwIfAborted()
    throw Error(
      err.name === 'TimeoutError'
        ? 'The model did not respond within 45 seconds.'
        : 'Could not connect to the model. Check the endpoint.',
    )
  })
  signal?.throwIfAborted()
  if (!res.ok) throw Error(`Model request failed (HTTP ${res.status}). Check the model ID, access and quota.`)

  const text = completionText(data)
  if (text === null) throw Error(UNFINISHED)
  return readReply(text, task.controls)
}
