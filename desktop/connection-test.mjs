import { configFromForm } from './connections.mjs'
import { resolvePlanner } from './model-config.mjs'
import { CLAUDE_ENDPOINT, claudeRequestOptions } from './claude.mjs'

const MAX_BODY = 65536
const PROBE = 'Reply with OK.'
const GEMINI_HOST = 'generativelanguage.googleapis.com'

// Only fixed result codes leave this module. Server bodies, URLs and network
// errors are never passed on.
function failureCode(status) {
  const table = { 401: 'access', 403: 'access', 402: 'quota', 429: 'quota' }
  return table[status] ?? (status >= 500 ? 'service' : 'model')
}

const hasText = (v) => typeof v === 'string' && v.trim() !== ''

// Decide which API the saved connection talks to.
function pickRoute(config) {
  if (config.deepseekApiKey) {
    const { model } = resolvePlanner(config, 'deepseek')
    return {
      kind: 'deepseek',
      style: 'chat',
      model,
      url: new URL('https://api.deepseek.com/chat/completions'),
    }
  }
  if (config.claudeApiKey) {
    const { model } = resolvePlanner(config, 'anthropic')
    return { kind: 'anthropic', style: 'anthropic', model, url: new URL(CLAUDE_ENDPOINT) }
  }
  if (config.compatibleUrl) {
    const { model } = resolvePlanner(config, 'chat')
    return { kind: 'chat', style: 'chat', model, url: new URL(config.compatibleUrl) }
  }
  const url = new URL(config.responses)
  if (config.withoutImages) {
    url.pathname = url.pathname.replace(/responses$/, 'chat/completions')
    return { kind: 'text-only', style: 'chat', model: config.model, url }
  }
  return { kind: 'responses', style: 'responses', model: config.model, url }
}

function probeBody(route) {
  const { style, model, url, kind } = route
  if (style === 'anthropic') {
    return {
      model,
      max_tokens: 2000,
      ...claudeRequestOptions(model),
      messages: [{ role: 'user', content: PROBE }],
    }
  }
  if (style === 'responses') return { model, input: PROBE, max_output_tokens: 128, store: false }
  const noThinking = kind === 'deepseek' || kind === 'text-only'
  return {
    model,
    messages: [{ role: 'user', content: PROBE }],
    ...(noThinking && { thinking: { type: 'disabled' } }),
    ...(url.hostname === GEMINI_HOST ? { max_tokens: 2000, reasoning_effort: 'low' } : { max_tokens: 16 }),
  }
}

function probeHeaders(route, config) {
  const headers = { 'Content-Type': 'application/json' }
  if (route.style === 'anthropic') {
    headers['x-api-key'] = config.claudeApiKey
    headers['anthropic-version'] = '2023-06-01'
    return headers
  }
  const bearer = config.deepseekApiKey || config.compatibleKey || config.token
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  return headers
}

// Read at most MAX_BODY bytes. A custom endpoint might stream forever.
async function readLimited(response) {
  const parts = []
  let total = 0
  let tooBig = false
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > MAX_BODY) {
      tooBig = true
      break
    }
    parts.push(chunk)
  }
  if (tooBig) {
    await response.body.cancel?.()
    return null
  }
  return Buffer.concat(parts).toString()
}

function joinText(content) {
  if (!Array.isArray(content)) return content
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

function replyIsUsable(route, reply) {
  if (route.style === 'anthropic') {
    return Array.isArray(reply?.content) && reply.content.some((b) => b?.type === 'text' && hasText(b.text))
  }
  if (route.style === 'responses') {
    if (reply?.status !== 'completed' || !Array.isArray(reply.output)) return false
    return reply.output.some(
      (item) =>
        item?.type === 'message' &&
        Array.isArray(item.content) &&
        item.content.some((p) => p?.type === 'output_text' && hasText(p.text)),
    )
  }
  const choice = reply?.choices?.[0]
  const reason = choice?.finish_reason
  const finished =
    reason === 'stop' ||
    (reason === 'end_turn' && route.kind !== 'deepseek') ||
    (route.kind === 'chat' && !reason)
  return finished && hasText(joinText(choice?.message?.content))
}

async function probe(config, signal, transport) {
  const route = pickRoute(config)
  const response = await transport(route.url, {
    method: 'POST',
    headers: probeHeaders(route, config),
    body: JSON.stringify(probeBody(route)),
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel()
    return failureCode(response.status)
  }
  if (!response.body) return 'invalid'
  const raw = await readLimited(response)
  if (raw === null) return 'invalid'
  let reply
  try {
    reply = JSON.parse(raw)
  } catch {
    return 'invalid'
  }
  return replyIsUsable(route, reply) ? 'text' : 'invalid'
}

// Check a draft connection without touching any saved one, the desktop,
// history or the microphone.
export async function testConnection(input, { send: transport = fetch, timeout = 12000 } = {}) {
  const config = configFromForm(input)
  const stopper = new AbortController()
  const alarm = setTimeout(() => stopper.abort(), timeout)
  try {
    return await probe(config, stopper.signal, transport)
  } catch {
    return stopper.signal.aborted ? 'timeout' : 'network'
  } finally {
    clearTimeout(alarm)
  }
}
