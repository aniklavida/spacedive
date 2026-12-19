import { readModelAction, screenOnly } from '../core/actions.mjs'

const ACTIONS_OPEN = /\{\s*"actions"\s*:/
const MAX_PREAMBLE = 65536
const MAX_PLAN_TEXT = 65536
const MAX_TAG_TEXT = 128
const MAX_SSE_BYTES = 2 * 1024 * 1024
const MAX_JSON_BYTES = 256 * 1024
const MAX_ACTIONS = 8

function reject() {
  throw new Error('The model sent an invalid streamed response.')
}

// Throws when the given malformation test is true.
function refuseIf(bad) {
  if (bad) reject()
}

// Walks JSON text one character at a time, tracking strings and bracket depth.
// `step` returns the new depth after each structural character; strings are skipped.
class JsonCursor {
  inString = false
  escaped = false

  // Returns 'string' while inside a string literal (the char is consumed), else null.
  consume(ch) {
    if (!this.inString) {
      if (ch === '"') {
        this.inString = true
        return 'open'
      }
      return null
    }
    if (this.escaped) this.escaped = false
    else if (ch === '\\') this.escaped = true
    else if (ch === '"') this.inString = false
    return 'inside'
  }
}

// Some models put a sentence in front of the plan or wrap it in a code fence. This wrapper
// passes only the plan object on. A reply with no plan is treated as a plain answer: it is
// shown to the user and nothing is executed.
class PlanExtractor {
  phase = 'before'
  prose = ''
  depth = 0
  cursor = new JsonCursor()

  constructor(inner) {
    this.inner = inner
  }

  append(piece) {
    if (this.phase === 'plan') return this.#feedPlan(piece)
    if (this.phase === 'after') return this.#feedTrailer(piece)
    this.prose += piece
    refuseIf(this.prose.length > MAX_PREAMBLE)
    const hit = this.prose.search(ACTIONS_OPEN)
    if (hit < 0) return undefined
    const fromPlan = this.prose.slice(hit)
    this.prose = ''
    this.phase = 'plan'
    return this.#feedPlan(fromPlan)
  }

  // Text after the plan closes. A second plan makes the reply ambiguous, so run neither.
  #feedTrailer(piece) {
    this.prose += piece
    refuseIf(ACTIONS_OPEN.test(this.prose))
  }

  #feedPlan(piece) {
    for (let i = 0; i < piece.length; i++) {
      const ch = piece[i]
      if (this.cursor.consume(ch)) continue
      if (ch === '{' || ch === '[') this.depth++
      else if ((ch === '}' || ch === ']') && --this.depth === 0) {
        this.phase = 'after'
        this.inner.append(piece.slice(0, i + 1))
        return this.#feedTrailer(piece.slice(i + 1))
      }
    }
    this.inner.append(piece)
    return undefined
  }

  complete() {
    if (this.phase !== 'before') return this.inner.complete()
    const words = this.prose.replace(/\s+/g, ' ').trim()
    refuseIf(!words || /[{}]/.test(words))
    return JSON.stringify({ actions: [{ name: 'done', text: words.slice(0, 600) }] })
  }
}

export function planFromWords(reply) {
  let collected = ''
  const sink = {
    append: (piece) => {
      collected += piece
    },
    complete: () => collected,
  }
  const extractor = new PlanExtractor(sink)
  extractor.append(reply)
  return extractor.complete()
}

// Incrementally reads the {"actions":[ ... ]} envelope and announces each action object as soon
// as it closes. The full text is still validated again by the caller at the end.
class ActionListReader {
  text = ''
  closedAt = 0
  openedAt = 0
  depth = 0
  emitted = 0
  finished = false
  cursor = new JsonCursor()
  seen = new Set()

  constructor(signal, notify, controls, convert = (action) => action) {
    this.signal = signal
    this.notify = notify
    this.controls = controls
    this.convert = convert
  }

  append(piece) {
    const from = this.text.length
    refuseIf(from + piece.length > MAX_PLAN_TEXT)
    this.text += piece
    for (let i = from; i < this.text.length; i++) {
      const ch = this.text[i]
      if (this.cursor.consume(ch) === 'inside') continue
      if (ch === '{') {
        this.depth++
        if (this.depth === 2) this.#beginObject(i)
      } else if (ch === '}') {
        this.depth--
        if (this.depth === 1) this.#endObject(i + 1)
      }
    }
  }

  #beginObject(at) {
    const gap = this.text.slice(this.closedAt, at)
    const expected = this.emitted ? /^\s*,\s*$/ : /^\s*\{\s*"actions"\s*:\s*\[\s*$/
    refuseIf(this.finished || this.emitted >= MAX_ACTIONS || !expected.test(gap))
    this.openedAt = at
  }

  #endObject(after) {
    this.closedAt = after
    const parsed = JSON.parse(this.text.slice(this.openedAt, after))
    const action = readModelAction(this.convert(parsed), this.controls)
    if (!screenOnly.has(action.name)) {
      // Streams carry no sequence numbers, so an identical input action twice cannot be told
      // apart from a duplicated delta.
      const { review, wantedEffect, ...core } = action
      const fingerprint = JSON.stringify(core)
      refuseIf(this.seen.has(fingerprint))
      this.seen.add(fingerprint)
    }
    this.finished = action.name === 'done'
    this.signal.throwIfAborted()
    this.notify(action, this.emitted++)
    this.signal.throwIfAborted()
  }

  complete() {
    const tail = this.text.slice(this.closedAt)
    refuseIf(!this.emitted || !/^\s*\]\s*\}\s*$/.test(tail))
    return this.text
  }
}

// A numbered-control reply is one small flat object. The owning adapter decodes it; anything
// extra after it is an error.
class TagReader {
  text = ''
  announced = false

  constructor(signal, notify, decode) {
    this.signal = signal
    this.notify = notify
    this.decode = decode
  }

  append(piece) {
    this.text += piece
    refuseIf(this.text.length > MAX_TAG_TEXT)
    if (this.announced) {
      refuseIf(piece.trim())
      return
    }
    if (!this.text.includes('}')) return
    const action = this.decode(this.text)
    this.signal.throwIfAborted()
    this.notify(action, 0)
    this.announced = true
  }

  complete() {
    refuseIf(!this.announced)
    return this.text
  }
}

const BAD_EVENT_TYPE = /refusal|failed|incomplete|function_call/

// ---- OpenAI Responses stream -----------------------------------------------------------------

class ResponsesStream {
  #seq = null
  #responseId = null
  #itemId = null
  #textDone = false

  constructor(plan) {
    this.plan = plan
  }

  // Common checks on every event: shape, error markers, strictly increasing sequence numbers and a
  // stable response id.
  #checkEnvelope(event) {
    const { type, response } = event
    refuseIf(typeof type !== 'string' || Boolean(event.error) || Boolean(response?.error))
    refuseIf(type === 'error' || BAD_EVENT_TYPE.test(type))
    const n = event.sequence_number
    if (n != null) {
      refuseIf(!Number.isSafeInteger(n))
      refuseIf(this.#seq !== null && n !== this.#seq + 1)
      this.#seq = n
    }
    if (response?.id != null) {
      this.#responseId ??= response.id
      refuseIf(response.id !== this.#responseId)
    }
  }

  #onTextEvent(event) {
    refuseIf(this.#textDone)
    if (event.item_id != null) {
      this.#itemId ??= event.item_id
      refuseIf(event.item_id !== this.#itemId)
    }
    if (event.type === 'response.output_text.done') {
      refuseIf(event.text !== this.plan.complete())
      this.#textDone = true
      return
    }
    refuseIf(typeof event.delta !== 'string')
    this.plan.append(event.delta)
  }

  // Returns the final response object once "response.completed" arrives; otherwise undefined.
  accept(event) {
    this.#checkEnvelope(event)
    if (event.type === 'response.output_text.delta' || event.type === 'response.output_text.done') {
      this.#onTextEvent(event)
    }
    if (event.type !== 'response.completed') return undefined

    const { response } = event
    const text = this.plan.complete()
    refuseIf(response?.status != null && response.status !== 'completed')
    const output = response?.output ?? [{ type: 'message', content: [{ type: 'output_text', text }] }]
    const shown = output.filter((item) => item.type !== 'reasoning')
    const content = shown[0]?.content
    const single =
      shown.length === 1 &&
      shown[0].type === 'message' &&
      content?.length === 1 &&
      content[0].type === 'output_text' &&
      content[0].text === text
    refuseIf(!single)
    return { status: 'completed', output, usage: response?.usage }
  }
}

// ---- Anthropic Messages stream ---------------------------------------------------------------

class MessagesStream {
  #usage
  #stop
  #begun = false

  constructor(plan) {
    this.plan = plan
  }

  #blockStart(event) {
    const block = event.content_block
    refuseIf(!['text', 'thinking', 'redacted_thinking'].includes(block?.type))
    if (block.type === 'text' && block.text) {
      refuseIf(typeof block.text !== 'string')
      this.plan.append(block.text)
    }
  }

  #blockDelta({ delta }) {
    if (['signature_delta', 'thinking_delta'].includes(delta?.type)) return
    refuseIf(delta?.type !== 'text_delta' || typeof delta.text !== 'string')
    this.plan.append(delta.text)
  }

  #messageDelta(event) {
    const reason = event.delta?.stop_reason
    this.#stop = reason
    refuseIf(reason != null && !['end_turn', 'refusal', 'stop_sequence'].includes(reason))
    this.#usage = { ...this.#usage, ...event.usage }
  }

  accept(event) {
    const { type } = event
    refuseIf(Boolean(event.error) || type === 'error' || typeof type !== 'string')
    if (type === 'ping') return undefined
    if (type === 'message_stop') {
      refuseIf(!this.#stop)
      // A refusal can truncate the plan; report it and never run the fragment.
      const content = this.#stop === 'refusal' ? [] : [{ type: 'text', text: this.plan.complete() }]
      return { content, stop_reason: this.#stop, usage: this.#usage }
    }
    refuseIf(Boolean(this.#stop))
    if (type === 'message_start') {
      refuseIf(this.#begun)
      this.#begun = true
      this.#usage = event.message?.usage
    } else if (type === 'content_block_start') this.#blockStart(event)
    else if (type === 'content_block_delta') this.#blockDelta(event)
    else if (type === 'message_delta') this.#messageDelta(event)
    else refuseIf(type !== 'content_block_stop')
    return undefined
  }
}

// ---- Chat-completions-style stream (also the fallback shape) -------------------------------

class ChatStream {
  #completionId = null
  #finish = null
  #usage

  constructor(plan, protocol) {
    this.plan = plan
    this.protocol = protocol
  }

  accept(payload) {
    if (payload === '[DONE]') {
      refuseIf(this.#finish !== 'stop')
      return {
        choices: [{ finish_reason: this.#finish, message: { content: this.plan.complete() } }],
        usage: this.#usage,
      }
    }
    const event = JSON.parse(payload)
    refuseIf(Boolean(event.error) || !Array.isArray(event.choices))
    if (event.id != null) {
      this.#completionId ??= event.id
      refuseIf(event.id !== this.#completionId)
    }
    if (event.usage) this.#usage = event.usage
    // A usage-only chunk after the finish is allowed.
    if (this.#finish && event.choices.length === 0 && event.usage) return undefined
    refuseIf(Boolean(this.#finish) || event.choices.length !== 1)

    const choice = event.choices[0]
    const { delta } = choice
    refuseIf(
      (choice.index ?? 0) !== 0 || Boolean(delta?.tool_calls || delta?.function_call || delta?.refusal),
    )
    const reason = choice.finish_reason
    this.#finish = this.protocol === 'chat' && reason === 'end_turn' ? 'stop' : reason
    refuseIf(this.#finish != null && this.#finish !== 'stop')
    if (delta?.content != null) {
      refuseIf(typeof delta.content !== 'string')
      this.plan.append(delta.content)
    }
    return undefined
  }
}

// Remembers SSE event ids. An exact replay is ignored; numeric ids must count upward by one.
class IdLedger {
  #seen = new Map()
  #last = null

  // True when this (id, payload) is a harmless repeat that should be skipped.
  isReplay(id, payload) {
    if (this.#seen.has(id)) {
      refuseIf(this.#seen.get(id) !== payload)
      return true
    }
    if (/^\d+$/.test(id)) {
      const n = Number(id)
      refuseIf(!Number.isSafeInteger(n) || (this.#last !== null && n !== this.#last + 1))
      this.#last = n
    }
    this.#seen.set(id, payload)
    return false
  }
}

// Builds the per-event callback: (data string, optional SSE id) -> final reply or undefined.
function eventDispatcher(signal, notify, { protocol, resolveTag, controls, convert }) {
  const plan = resolveTag
    ? new TagReader(signal, notify, resolveTag)
    : new ActionListReader(signal, notify, controls, convert)
  let sink
  if (protocol === 'responses') sink = new ResponsesStream(plan)
  else if (protocol === 'anthropic') sink = new MessagesStream(new PlanExtractor(plan))
  else sink = new ChatStream(plan, protocol)
  const structured = protocol === 'responses' || protocol === 'anthropic'
  const ledger = new IdLedger()
  return (payload, sseId) => {
    signal.throwIfAborted()
    if (sseId && ledger.isReplay(sseId, payload)) return undefined
    return sink.accept(structured ? JSON.parse(payload) : payload)
  }
}

// Splits a text stream into SSE events. CR, LF and CRLF all end a line, even across chunks.
class SseSplitter {
  #carry = ''
  #crPending = false
  #id
  #data = []

  // Feed decoded text; returns the list of completed { data, id } events.
  push(text) {
    if (this.#crPending && text.startsWith('\n')) text = text.slice(1)
    this.#crPending = text.endsWith('\r')
    if (!/[\r\n]/.test(text)) {
      this.#carry += text
      return []
    }
    const lines = (this.#carry + text).split(/\r\n|\r|\n/)
    this.#carry = lines.pop()
    const events = []
    for (const line of lines) {
      if (line === '') {
        if (this.#data.length) events.push({ data: this.#data.join('\n'), id: this.#id })
        this.#data = []
        this.#id = undefined
      } else if (line.startsWith('data:')) this.#data.push(line.slice(5).trimStart())
      else if (line.startsWith('id:')) this.#id = line.slice(3).trim()
      else if (line.startsWith('event:') && line.slice(6).trim() === 'error') reject()
    }
    return events
  }
}

// Reads a whole HTTP reply. Server-sent events are parsed incrementally when a notify callback is
// given; a provider that ignores stream:true and sends plain JSON is handled too. Both are
// size-limited.
export async function readWholeReply(response, signal, notify, options = {}) {
  const isSse = /^text\/event-stream\b/i.test(response?.headers?.get?.('content-type') ?? '')
  const dispatch = isSse && notify ? eventDispatcher(signal, notify, options) : null
  refuseIf(!response?.body)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = response.body.getReader()
  const stopReading = () => reader.cancel().catch(() => {})
  signal.addEventListener('abort', stopReading, { once: true })
  try {
    refuseIf(isSse && !dispatch)
    const limit = isSse ? MAX_SSE_BYTES : MAX_JSON_BYTES
    const splitter = new SseSplitter()
    let seen = 0
    let whole = ''
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        refuseIf(Boolean(dispatch))
        return JSON.parse(whole + decoder.decode())
      }
      seen += value.byteLength
      refuseIf(seen > limit)
      const text = decoder.decode(value, { stream: true })
      if (!dispatch || !text) {
        whole += text
        continue
      }
      for (const { data, id } of splitter.push(text)) {
        const result = dispatch(data, id)
        if (result) return result
      }
    }
  } finally {
    signal.removeEventListener('abort', stopReading)
    stopReading()
    reader.releaseLock()
  }
}

// After a 400/422, does the body say the provider simply doesn't do streaming? Only then is a
// non-streaming retry safe; any other failure may have had side effects and must not be retried.
export async function refusesStreaming(response, signal) {
  if (response.status !== 400 && response.status !== 422) return false
  try {
    const { error } = await readWholeReply(response, signal)
    const message = String(error?.message ?? '')
    const paramRejected = error?.param === 'stream' && error?.code === 'unsupported_parameter'
    const textRejected =
      /\bstream(?:ing)?\b/i.test(message) && /unsupported|not supported|does not support/i.test(message)
    return paramRejected || textRejected
  } catch {
    signal.throwIfAborted()
    return false
  }
}

// Release an error response's connection without letting cleanup mask the real error.
export async function dropErrorBody(response) {
  if (response.bodyUsed) return
  try {
    await response.body?.cancel?.()
  } catch {
    // the stream was already released by an abort or a closed connection
  }
}

// Shared policy for every native vision provider: streaming is opt-in, cancellable and retried
// once without streaming when the provider says it can't. Speculative lookups and independent
// reviewers never hold the session channel.
export async function streamPlan(
  task,
  signal,
  transport,
  { protocol, resolveTag, prepare: onFirstAction, buffered, convert } = {},
) {
  const wantStream =
    task.config.pace === 'fast' &&
    typeof task.onEarlyAction === 'function' &&
    !task.reviewing &&
    !buffered &&
    (Boolean(resolveTag) || (!task.unit && !task.landmarks))

  const announce = (action, index) => {
    refuseIf(task.config.marksOnly && !screenOnly.has(action.name))
    onFirstAction?.(action)
    task.onEarlyAction(action, index)
  }

  async function send(stream) {
    signal.throwIfAborted()
    let record = task.activity?.request?.()
    const close = (usage) => {
      record?.(usage)
      record = null
    }
    try {
      const response = await transport(stream ? { stream: true } : {})
      if (stream && !response.ok && (await refusesStreaming(response, signal))) {
        close()
        return await send(false)
      }
      if (!response.ok) {
        void dropErrorBody(response)
        close()
        return { res: response }
      }
      const data = stream
        ? await readWholeReply(response, signal, announce, {
            protocol,
            resolveTag,
            controls: task.controls,
            convert,
          })
        : await response.json()
      signal.throwIfAborted()
      close(data?.usage)
      return { res: response, data }
    } catch (error) {
      close()
      throw error
    }
  }
  return send(wantStream)
}
