import assert from 'node:assert/strict'
import test from 'node:test'
import { planWithDeepSeek } from '../desktop/deepseek.mjs'
import { planWithCompatibleModel } from '../desktop/compatible-model.mjs'
import { planWithClaude } from '../desktop/claude.mjs'
import { planWithResponses } from '../desktop/responses-model.mjs'
import { TripRecorder } from '../core/trip-recorder.mjs'

const SECRET = 'key-must-stay-private'
const provider = { deepseekApiKey: SECRET }
const shot = 'data:image/jpeg;base64,AAAA'
const baseTask = {
  goal: 'Complete the form entry',
  config: { desktop: true, pace: 'fast', earlyPlan: true },
  history: [],
  memory: [],
  rounds: 1,
  onEarlyAction() {},
}
const target = { name: 'click', x: 135, y: 260 }
const openPlan = `{"actions":[${JSON.stringify(target)}`
const fullPlan = `${openPlan}]}`
const CRLF = '\r\n\r\n'
const quietSignal = () => new AbortController().signal
const settle = () => new Promise((resolve) => setImmediate(resolve))

const askDeepSeek = (transport, taskPatch = {}, signal = quietSignal()) =>
  planWithDeepSeek(provider, { ...baseTask, ...taskPatch }, shot, signal, transport)
const jsonReply = (content = fullPlan) =>
  Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
const sseBody = (payload) =>
  new Response(payload, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
// One chat-completions SSE event.
const chunkEvent = (content, finish = null, extra = {}) =>
  `data: ${JSON.stringify({ id: 'same-request', choices: [{ index: 0, delta: { content }, finish_reason: finish }], ...extra })}${CRLF}`
const DONE = `data: [DONE]${CRLF}`
const dataLine = (obj) => `data: ${JSON.stringify(obj)}\n\n`

// A byte-at-a-time streaming response, so delimiters, escapes and multi-byte
// characters can be split anywhere.
function drip() {
  let sink
  let cancelled = false
  const response = sseBody(
    new ReadableStream({
      start(c) {
        sink = c
      },
      cancel() {
        cancelled = true
      },
    }),
  )
  return {
    response,
    wasCancelled: () => cancelled,
    send(text) {
      for (const byte of Buffer.from(text)) sink.enqueue(Uint8Array.of(byte))
    },
  }
}

test(
  'a finished candidate is reported while later actions are still arriving',
  { timeout: 2500 },
  async () => {
    const wire = drip()
    const seen = []
    const gotFirst = Promise.withResolvers()
    const meter = new TripRecorder()
    const result = askDeepSeek(
      (_url, init) => {
        const sent = JSON.parse(init.body)
        assert.strictEqual(sent.stream, true)
        assert.strictEqual(sent.thinking.type, 'disabled')
        assert.doesNotMatch(init.body, new RegExp(SECRET))
        return wire.response
      },
      {
        voice: true,
        activity: meter,
        onEarlyAction(action, index) {
          seen.push([index, { ...action }])
          action.y = 1
          gotFirst.resolve()
        },
      },
    )
    wire.send(`: keep-alive${CRLF}${chunkEvent(openPlan.slice(0, -1))}`)
    await settle()
    assert.deepStrictEqual(seen, [])
    wire.send(chunkEvent('}'))
    await gotFirst.promise
    assert.strictEqual(seen.length, 1)
    assert.match(seen[0][1].review, /Check/)
    assert.strictEqual(wire.wasCancelled(), false)

    const typing = { name: 'type', text: 'Table "Example" } { \\ 11' }
    const rest = `,${JSON.stringify(typing)}]}`
    const cut = rest.indexOf('\\') + 1
    wire.send(chunkEvent(rest.slice(0, cut)) + chunkEvent(rest.slice(cut)))
    wire.send(chunkEvent(null, 'stop', { usage: { prompt_tokens: 205, completion_tokens: 61 } }) + DONE)
    const plan = await result
    assert.deepStrictEqual(plan, [{ ...target, review: seen[0][1].review }, typing])
    assert.deepStrictEqual(seen, [
      [0, plan[0]],
      [1, plan[1]],
    ])
    assert.strictEqual(wire.wasCancelled(), true)
    assert.deepStrictEqual(meter.report().tokens, { input: 205, output: 61, total: 266 })
  },
)

test('SSE: a duplicate event is skipped; gaps, conflicting repeats and request switches are fatal', async () => {
  const early = []
  const head = `id: 1\n${chunkEvent(openPlan)}`
  const tail = `id: 2\n${chunkEvent(']}', 'stop')}`
  const plan = await askDeepSeek(() => sseBody(head + head + tail + DONE), {
    onEarlyAction: (a) => early.push(a),
  })
  assert.deepStrictEqual(plan, [target])
  assert.deepStrictEqual(early, plan)
  const badTails = [
    `id: 1\n${chunkEvent(']}', 'stop')}`,
    `id: 3\n${chunkEvent(']}', 'stop')}`,
    chunkEvent(']}', 'stop', { id: 'other-stream' }),
    chunkEvent(`,${JSON.stringify({ ...target, review: 'again' })}]}`, 'stop'),
  ]
  for (const bad of badTails) {
    await assert.rejects(
      askDeepSeek(() => sseBody(head + bad + DONE)),
      /invalid/i,
    )
  }
})

test('broken or unsafe streams fail once with a message that leaks nothing', async () => {
  const ended = chunkEvent(fullPlan, 'stop')
  const streams = [
    chunkEvent(fullPlan) + DONE,
    ended,
    ended + ended + DONE,
    chunkEvent(fullPlan, 'length') + DONE,
    chunkEvent(openPlan, 'stop') + DONE,
    chunkEvent(`${fullPlan}junk`, 'stop') + DONE,
    chunkEvent(`${fullPlan.slice(0, -1)},"actions":[]}`, 'stop') + DONE,
    chunkEvent('{"actions":[{"name":"click","x":2000,"y":1}]}', 'stop') + DONE,
    chunkEvent(JSON.stringify({ actions: [{ name: 'done' }, target] }), 'stop') + DONE,
    chunkEvent(JSON.stringify({ actions: Array(11).fill({ name: 'clear' }) }), 'stop') + DONE,
    chunkEvent(' '.repeat(65537)) + ended + DONE,
    `data: {"error":{"message":"${SECRET}"}}\n\n`,
    'data: private-frame\n\n',
    `event: error\n\n${ended}${DONE}`,
    'x'.repeat(2 * 1024 * 1024 + 1),
  ]
  for (const stream of streams) {
    let tries = 0
    await assert.rejects(
      askDeepSeek(() => {
        tries += 1
        return sseBody(stream)
      }),
      (err) => /invalid/i.test(err.message) && !/private/.test(err.message),
    )
    assert.strictEqual(tries, 1)
  }
})

for (const readerIdle of [true, false]) {
  test(
    `abort ${readerIdle ? 'while the reader waits' : 'inside a callback'} stops the stream and further callbacks`,
    { timeout: 2500 },
    async () => {
      const stopper = new AbortController()
      const wire = drip()
      let callbacks = 0
      const result = askDeepSeek(
        () => wire.response,
        {
          onEarlyAction() {
            callbacks += 1
            stopper.abort()
          },
        },
        stopper.signal,
      )
      if (readerIdle) {
        await settle()
        stopper.abort()
      } else {
        wire.send(chunkEvent(`${openPlan},{"name":"key","key":"tab"}]}`, 'stop') + DONE)
      }
      await assert.rejects(result, { name: 'AbortError' })
      assert.strictEqual(wire.wasCancelled(), true)
      assert.strictEqual(callbacks, readerIdle ? 0 : 1)
    },
  )
}

test('every vision provider cancels an unread error body exactly once and keeps the HTTP code', async () => {
  const compat = { compatibleUrl: 'http://localhost/v1/chat/completions', model: 'qwen2.5vl' }
  const providers = [
    [planWithResponses, { token: 'test' }],
    [planWithClaude, { claudeApiKey: 'test' }],
    [planWithDeepSeek, provider],
    [planWithCompatibleModel, compat],
  ]
  for (const [ask, creds] of providers) {
    let cancels = 0
    const failing = async () => ({
      ok: false,
      status: 503,
      body: {
        cancel() {
          cancels += 1
        },
      },
    })
    await assert.rejects(ask(creds, baseTask, shot, quietSignal(), failing), /HTTP 503/)
    assert.strictEqual(cancels, 1)
  }
})

test('only a "streaming unsupported" rejection falls back to plain JSON, and only once', async () => {
  for (const rejectsStream of [false, true]) {
    const modes = []
    let previews = 0
    const plan = await askDeepSeek(
      (_url, init) => {
        modes.push(JSON.parse(init.body).stream)
        if (rejectsStream && modes.length === 1) {
          return Response.json({ error: { message: 'stream is not supported' } }, { status: 400 })
        }
        return jsonReply()
      },
      { onEarlyAction: () => void (previews += 1) },
    )
    assert.deepStrictEqual(modes, rejectsStream ? [true, undefined] : [true])
    assert.deepStrictEqual(plan, [target])
    assert.strictEqual(previews, 0)
  }
  let attempts = 0
  let cancels = 0
  const refusal = Response.json({ error: { message: 'broken image' } }, { status: 400 })
  refusal.body.cancel = () => {
    cancels += 1
  }
  await assert.rejects(
    askDeepSeek(() => {
      attempts += 1
      return refusal
    }),
    /HTTP 400/,
  )
  assert.strictEqual(attempts, 1)
  assert.strictEqual(refusal.bodyUsed, true)
  assert.strictEqual(cancels, 0)
})

test('single-step, reviewer, tag, normal-pace and listener-less requests stay non-streaming; guide is read-only', async () => {
  const variants = [
    { unit: true },
    { reviewing: true },
    { landmarks: [target], label: 'Docs' },
    { config: { pace: 'normal' } },
    { onEarlyAction: undefined },
  ]
  for (const variant of variants) {
    await askDeepSeek((_url, init) => {
      assert.strictEqual(JSON.parse(init.body).stream, undefined)
      return jsonReply(variant.landmarks ? '{"id":1}' : fullPlan)
    }, variant)
  }
  let heard = 0
  await assert.rejects(
    askDeepSeek(() => sseBody(chunkEvent(fullPlan, 'stop') + DONE), {
      config: { ...baseTask.config, marksOnly: true },
      onEarlyAction: () => void (heard += 1),
    }),
  )
  assert.strictEqual(heard, 0)
})

const chatUrl = 'http://localhost/v1/chat/completions'
const compatibleCases = {
  sse: { streamFlags: [true], candidates: [target] },
  ignore: { streamFlags: [true], candidates: [] },
  reject: { streamFlags: [true, undefined], candidates: [] },
  refusal: { streamFlags: [true], candidates: [target], fails: true },
}
for (const [mode, expected] of Object.entries(compatibleCases)) {
  test(`compatible chat endpoint, ${mode}`, async () => {
    const flags = []
    const candidates = []
    const promise = planWithCompatibleModel(
      { compatibleUrl: chatUrl, model: 'test' },
      { ...baseTask, onEarlyAction: (a) => candidates.push(a) },
      shot,
      quietSignal(),
      async (_u, init) => {
        flags.push(JSON.parse(init.body).stream)
        if (mode === 'reject' && flags.length === 1) {
          return Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
        }
        if (mode === 'refusal') {
          return sseBody(
            chunkEvent(openPlan) +
              'data: {"choices":[{"delta":{"refusal":"declined"}}]}\n\n' +
              chunkEvent(']}', 'stop') +
              DONE,
          )
        }
        return mode === 'sse' ? sseBody(chunkEvent(fullPlan, 'stop') + DONE) : jsonReply()
      },
    )
    if (expected.fails) await assert.rejects(promise)
    else assert.deepStrictEqual(await promise, [target])
    assert.deepStrictEqual(flags, expected.streamFlags)
    const early = mode === 'reject' || mode === 'ignore' ? [] : [target]
    assert.deepStrictEqual(candidates, early)
  })
}

test('numbered-choice stream emits one point from the current frame and nothing else', async () => {
  const tagged = { streamLabel: true, landmarks: [target], unit: true, label: 'Reports' }
  const heard = []
  const wire = drip()
  const result = askDeepSeek(
    (_url, init) => {
      assert.strictEqual(JSON.parse(init.body).stream, true)
      return wire.response
    },
    { ...tagged, onEarlyAction: (a, i) => heard.push([a, i]) },
  )
  wire.send(chunkEvent('{"id":'))
  await settle()
  assert.deepStrictEqual(heard, [])
  wire.send(chunkEvent('1}'))
  await settle()
  assert.deepStrictEqual(heard, [[target, 0]])
  wire.send(chunkEvent('', 'stop') + DONE)
  assert.deepStrictEqual(await result, [target])

  for (const payload of ['{"id":0}', '{"id":2}', '{"id":1,"x":1}', '{"id":1,"id":1}', '[{"id":1}]']) {
    const got = []
    await assert.rejects(
      askDeepSeek(() => sseBody(chunkEvent(payload, 'stop') + DONE), {
        ...tagged,
        onEarlyAction: (a) => got.push(a),
      }),
    )
    assert.deepStrictEqual(got, [])
  }
  const twice = chunkEvent('{"id":1}') + chunkEvent('{"id":1}', 'stop') + DONE
  await assert.rejects(askDeepSeek(() => sseBody(twice), tagged))
  await assert.rejects(askDeepSeek(() => sseBody(chunkEvent('{"id":1}')), tagged))
})

test('non-streamed numbered replies refuse repeated keys, non-integer ids and refusals', async () => {
  const tagged = { streamLabel: true, landmarks: [target], unit: true, label: 'Reports' }
  for (const raw of ['{"id":1,"id":1}', '{"id":1.0}', '{"id":1e0}', '{"id":1,"action":"click"}']) {
    await assert.rejects(askDeepSeek(() => jsonReply(raw), tagged))
  }
  const refused = () =>
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: '{"id":1}', refusal: 'not allowed' } }],
    })
  await assert.rejects(askDeepSeek(refused, tagged))
})

test('canvas control ids resolve to the same local point in preview and in the final plan', async () => {
  const heard = []
  const fieldStep = { name: 'click', target: 'name', x: 1, y: 2 }
  const editing = [
    { name: 'key', key: 'primary+a' },
    { name: 'type', text: 'Dune } ] “Memo”' },
  ]
  const patch = { controls: { name: target }, onEarlyAction: (a) => heard.push(a) }
  const wire = drip()
  const result = askDeepSeek(() => wire.response, patch)
  const text = JSON.stringify({ actions: [fieldStep, ...editing] })
  const cut = text.indexOf('},{') + 2
  wire.send(
    `data: {"choices":\r\ndata: ${JSON.stringify([{ delta: { content: text.slice(0, cut) } }])}}\r\n\r\n`,
  )
  await settle()
  assert.deepStrictEqual(heard, [target])
  assert.strictEqual(wire.wasCancelled(), false)
  wire.send((chunkEvent(text.slice(cut), 'stop') + DONE).replaceAll('\r\n', '\r'))
  assert.deepStrictEqual(await result, [target, ...editing])
  assert.deepStrictEqual(heard, [target, ...editing])

  const unknown = JSON.stringify({ actions: [{ ...fieldStep, target: 'constructor' }] })
  for (const reply of [sseBody(chunkEvent(unknown, 'stop') + DONE), jsonReply(unknown)]) {
    await assert.rejects(askDeepSeek(() => reply, patch))
  }
  assert.deepStrictEqual(heard, [target, ...editing])
})

// Provider event shapes for the Responses and Anthropic streams.
const sseOf = (events) => events.map(dataLine).join('')
const respDelta = { type: 'response.output_text.delta', delta: fullPlan }
const claudeText = { type: 'content_block_delta', delta: { type: 'text_delta', text: fullPlan } }
const claudeEnd = { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }
const claudeStop = { type: 'message_stop' }
const respCompleted = {
  type: 'response.completed',
  response: {
    status: 'completed',
    usage: { input_tokens: 9, output_tokens: 2 },
    output: [{ type: 'message', content: [{ type: 'output_text', text: fullPlan }] }],
  },
}

const vendors = [
  {
    name: 'Responses',
    ask: (t, signal, transport) => planWithResponses({ token: 'test' }, t, shot, signal, transport),
    opening: [respDelta, { type: 'response.output_text.done', text: fullPlan }],
    closing: [respCompleted],
    buffered: respCompleted.response,
    bad: [
      [{ type: 'response.refusal.delta', delta: fullPlan }, respCompleted],
      [respDelta, { type: 'response.incomplete' }, respCompleted],
      [respDelta, { type: 'response.completed', response: { status: 'failed' } }],
      [respDelta, { type: 'response.completed', response: { output: [] } }],
      [respDelta, { type: 'response.output_text.done', text: 'different' }, respCompleted],
      [
        { ...respDelta, sequence_number: 1 },
        { ...respCompleted, sequence_number: 3 },
      ],
    ],
  },
  {
    name: 'Anthropic',
    ask: (t, signal, transport) => planWithClaude({ claudeApiKey: 'test' }, t, shot, signal, transport),
    opening: [
      { type: 'message_start', message: { usage: { input_tokens: 9 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: fullPlan } },
      claudeText,
    ],
    closing: [claudeEnd, claudeStop],
    buffered: { content: [{ type: 'text', text: fullPlan }], stop_reason: 'end_turn' },
    bad: [
      [claudeText, claudeStop],
      [claudeText, claudeEnd],
      [claudeText, { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, claudeStop],
      [claudeText, { type: 'error' }, claudeEnd, claudeStop],
      [claudeText, claudeEnd, claudeText, claudeStop],
      [
        { type: 'content_block_start', content_block: { type: 'tool_use' } },
        claudeText,
        claudeEnd,
        claudeStop,
      ],
    ],
  },
]

for (const v of vendors) {
  test(`${v.name}: candidates appear early, final needs the terminal event, usage is counted`, async () => {
    const wire = drip()
    const heard = []
    const meter = new TripRecorder()
    const result = v.ask(
      { ...baseTask, activity: meter, onEarlyAction: (a) => heard.push(a) },
      quietSignal(),
      (_u, init) => {
        assert.strictEqual(JSON.parse(init.body).stream, true)
        return wire.response
      },
    )
    wire.send(sseOf(v.opening))
    await settle()
    assert.deepStrictEqual(heard, [target])
    assert.strictEqual(wire.wasCancelled(), false)
    wire.send(sseOf(v.closing))
    assert.deepStrictEqual(await result, [target])
    assert.strictEqual(wire.wasCancelled(), true)
    assert.deepStrictEqual(meter.report().tokens, { input: 9, output: 2, total: 11 })
  })

  test(`${v.name}: incomplete, contradictory or unsafe streams fail without a retry`, async () => {
    for (const events of [v.opening, ...v.bad]) {
      let tries = 0
      await assert.rejects(
        v.ask(baseTask, quietSignal(), () => {
          tries += 1
          return sseBody(sseOf(events))
        }),
      )
      assert.strictEqual(tries, 1)
    }
  })

  test(`${v.name}: unsupported streaming is retried once; the reviewer is never streamed`, async () => {
    const flags = []
    const transport = (_u, init) => {
      flags.push(JSON.parse(init.body).stream)
      return flags.length === 1
        ? Response.json({ error: { param: 'stream', code: 'unsupported_parameter' } }, { status: 422 })
        : Response.json(v.buffered)
    }
    for (const reviewing of [false, true]) {
      assert.deepStrictEqual(await v.ask({ ...baseTask, reviewing }, quietSignal(), transport), [target])
    }
    assert.deepStrictEqual(flags, [true, undefined, undefined])
  })
}

test('request timing is still recorded for HTTP failures, stream failures and empty bodies', async () => {
  const { readWholeReply } = await import('../desktop/plan-stream.mjs')
  await assert.rejects(readWholeReply({ headers: new Headers(), body: null }, quietSignal()), /invalid/i)

  const checkOne = (meter) => {
    const { requests } = meter.report()
    assert.strictEqual(requests.length, 1)
    assert.ok(Number.isInteger(requests[0].ms))
    assert.strictEqual(requests[0].usage, null)
  }
  const httpMeter = new TripRecorder()
  await assert.rejects(
    askDeepSeek(() => ({ ok: false, status: 503, body: { cancel() {} } }), { activity: httpMeter }),
    /HTTP 503/,
  )
  checkOne(httpMeter)
  const streamMeter = new TripRecorder()
  await assert.rejects(
    askDeepSeek(() => sseBody(chunkEvent(openPlan, 'stop') + DONE), { activity: streamMeter }),
    /invalid/i,
  )
  checkOne(streamMeter)
})

test('Claude prose around a plan is tolerated, but exactly one complete plan may run', async () => {
  const claudeStream = (pieces) =>
    sseBody(
      sseOf([
        { type: 'message_start', message: { usage: {} } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ...pieces.map((text) => ({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        })),
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' },
      ]),
    )
  const ask = async (text, patch = {}) => {
    const early = []
    const t = { ...baseTask, onEarlyAction: (a) => early.push(a), ...patch }
    const reply = t.onEarlyAction
      ? claudeStream([...text])
      : Response.json({ content: [{ type: 'text', text }], stop_reason: 'end_turn' })
    const plan = await planWithClaude(
      { claudeApiKey: SECRET, model: 'claude-opus-5-5' },
      t,
      shot,
      quietSignal(),
      async () => reply,
    )
    return { plan, early }
  }
  for (const patch of [{}, { onEarlyAction: undefined }]) {
    const wrappers = [
      fullPlan,
      `Sky is selected, not "Lava".\n\n${fullPlan}`,
      `\`\`\`json\n${fullPlan}\n\`\`\``,
      `${fullPlan}\nThat should do it.`,
    ]
    for (const text of wrappers) assert.deepStrictEqual((await ask(text, patch)).plan, [target], text)
    const chatter = await ask('The window shows a note.\nNothing to click.', patch)
    assert.deepStrictEqual(chatter.plan, [
      { name: 'done', text: 'The window shows a note. Nothing to click.' },
    ])
    await assert.rejects(ask(`${fullPlan} or ${fullPlan}`, patch), /could not be used|invalid streamed/)
    await assert.rejects(ask('Use {"name":"click"} here', patch), /could not be used|invalid streamed/)
  }
  const tricky = '{"actions":[{"name":"type","text":"a } ] \\" {"}]}'
  assert.deepStrictEqual((await ask(`Typing now. ${tricky}`)).plan, [{ name: 'type', text: 'a } ] " {' }])
})
