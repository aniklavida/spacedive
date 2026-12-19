import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { readAction } from '../core/actions.mjs'

const MAX_BODY_BYTES = 64 * 1024
const MAX_SPOKEN_CHARS = 300
const MAX_STEPS = 8
export const markNames = new Set('mark arrow draw clear'.split(' '))

const digest = (text) => createHash('sha256').update(`${text}`).digest()

// Compares digests, not the raw strings, so the check takes the same time for any input.
function authorized(req, expectedDigest) {
  const [scheme, ...rest] = (req.headers.authorization ?? '').split(' ')
  if (scheme !== 'Bearer' || rest.length === 0) return false
  return timingSafeEqual(digest(rest.join(' ')), expectedDigest)
}

// Reads a JSON object body (no body means {}). Oversize bodies fail with status 413.
async function readJsonObject(req) {
  const chunks = []
  let total = 0
  // Keep draining an oversized body (without storing it) so the 413 reply can still be sent.
  for await (const chunk of req) {
    total += chunk.length
    if (total <= MAX_BODY_BYTES) chunks.push(chunk)
  }
  if (total > MAX_BODY_BYTES) throw Object.assign(Error('The request body is too large'), { status: 413 })
  if (chunks.length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)))
  } catch {
    throw Error('The body is not valid JSON')
  }
  if (Object.prototype.toString.call(parsed) !== '[object Object]') {
    throw Error('The body must be a JSON object')
  }
  return parsed
}

// Validates an optional line to speak aloud. Returns '' when absent.
function cleanLine(value) {
  if (value === undefined) return ''
  if (!(typeof value === 'string' && value.length <= MAX_SPOKEN_CHARS)) {
    throw Error(`A spoken line must be text of at most ${MAX_SPOKEN_CHARS} characters`)
  }
  return String(value).trim()
}

function sendJson(out, code, payload) {
  if (out.destroyed || out.headersSent) return
  const text = JSON.stringify(payload)
  out.statusCode = code
  out.setHeader('content-type', 'application/json')
  out.setHeader('content-length', Buffer.byteLength(text))
  out.end(text)
}

const bad = (message) => [400, { error: message }]

export function openMcpBridge(options) {
  const { token } = options
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const { status, observe, annotate, act, submit, say, stop } = options
  if (host !== '127.0.0.1' && host !== '::1') throw Error('The bridge only listens on a loopback address')
  if (!(Number.isInteger(port) && port >= 0 && port <= 65535))
    throw Error('The bridge port must be between 0 and 65535')
  const secret = typeof token === 'string' ? token.trim() : ''
  if (!secret) throw Error('A bridge token is required')
  const expected = digest(secret)

  // Each route gets the parsed request context and returns [httpStatus, jsonPayload].
  const routes = {
    'GET /v1/status': async () => [200, { ok: true, ...(await status?.()) }],

    'GET /v1/observe': async ({ signal }) => [200, { ok: true, image: await observe(signal) }],

    'POST /v1/annotate': async ({ req }) => {
      const body = await readJsonObject(req)
      const raw = 'actions' in body && Array.isArray(body.actions) ? body.actions : [body.action ?? body]
      if (raw.length === 0 || raw.length > MAX_STEPS) return bad('Send between 1 and 8 visual actions')
      const marks = raw.map(readAction)
      if (!marks.every((m) => markNames.has(m.name))) {
        return bad('This endpoint takes mark, arrow, draw and clear actions only')
      }
      for (const m of marks) await annotate(m)
      return [200, { ok: true, count: marks.length }]
    },

    'POST /v1/act': async ({ req }) => {
      const body = await readJsonObject(req)
      if (body.actions !== undefined && body.command !== undefined) {
        return bad('Send actions or a command, not both')
      }
      const command = typeof body.command === 'string' ? body.command.trim() : ''
      if (command) {
        if (!submit) return bad('This bridge cannot take commands')
        return [200, { ok: true, command, state: await submit(command) }]
      }
      const steps = body.actions
      if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
        return bad('Send between 1 and 8 actions, or a command string')
      }
      const parsed = steps.map(readAction)
      const line = cleanLine(body.say)
      if (line) void say?.(line)
      const goal = typeof body.goal === 'string' ? body.goal : 'MCP action'
      const state = await act(parsed, goal, body.repeat, body.agreed === true)
      return [200, { ok: true, count: parsed.length, state }]
    },

    'POST /v1/say': async ({ req }) => {
      const line = cleanLine((await readJsonObject(req)).text)
      if (!line) return bad('Send a short text to say')
      const spoken = say ? (await say(line)) === true : false
      return [200, { ok: true, spoken }]
    },

    'POST /v1/stop': async ({ req }) => {
      const body = await readJsonObject(req)
      const clear = body.clear !== false
      await stop({ clear })
      return [200, { ok: true }]
    },
  }

  const server = http.createServer(async (incoming, outgoing) => {
    if (!authorized(incoming, expected))
      return sendJson(outgoing, 401, { error: 'Missing or wrong bearer token' })
    const abort = new AbortController()
    outgoing.once('close', () => {
      if (outgoing.writableEnded === false) abort.abort(Error('The client went away'))
    })
    try {
      const { pathname } = new URL(incoming.url || '/', 'http://127.0.0.1')
      const key = `${incoming.method} ${pathname}`
      if (!Object.hasOwn(routes, key)) return sendJson(outgoing, 404, { error: 'No such endpoint' })
      const [code, payload] = await routes[key]({ req: incoming, signal: abort.signal })
      return sendJson(outgoing, code, payload)
    } catch (problem) {
      return sendJson(outgoing, problem?.status || 400, {
        error: problem?.message || 'The bridge could not handle the request',
      })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port, host }, () => {
      const addr = server.address()
      const actualPort = addr && typeof addr === 'object' ? addr.port : port
      const close = () => new Promise((done) => server.close(done))
      resolve({ server, port: actualPort, close })
    })
  })
}
