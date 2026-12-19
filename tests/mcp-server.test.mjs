import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { openMcpBridge } from '../desktop/mcp-bridge.mjs'
import { connectLiveApp, createSpacediveServer, toolCatalog } from '../desktop/mcp-server.mjs'
import { sendToValen, decisionsEndpoint, findWithValen } from '../desktop/valen.mjs'
import { TaskSession } from '../core/task-session.mjs'

// 1x1 PNG
const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

let nextId = 100
const rpc = (server, method, params) => server.onMessage({ jsonrpc: '2.0', id: nextId++, method, params })
const callTool = (server, name, args) => rpc(server, 'tools/call', { name, arguments: args })
const payload = (reply, at = 0) => JSON.parse(reply.result?.content?.[at]?.text ?? reply.content?.[at]?.text)

const valenStub = (overrides = {}) => ({
  locate: async ({ target }) => ({
    model: 'tiny-vision-1',
    x: 620,
    y: 330,
    width: 90,
    height: 36,
    bbox: [0.575, 0.312, 0.665, 0.348],
    point: [0.62, 0.33],
    confidence: 0.84,
    target,
  }),
  ask: async ({ questions }) => ({
    model: 'tiny-vision-1',
    answers: questions.map((q) => ({ name: q.name, type: q.type, probability: 0.76 })),
  }),
  ...overrides,
})

// ---- hosted-model client -------------------------------------------------

test('decisionsEndpoint appends /v1/decisions once and rejects URLs with credentials', () => {
  assert.equal(decisionsEndpoint('https://valen.example.test'), 'https://valen.example.test/v1/decisions')
  assert.equal(decisionsEndpoint('http://127.0.0.1:8000/v1/'), 'http://127.0.0.1:8000/v1/decisions')
  assert.throws(() => decisionsEndpoint('https://user:pass@example.com'))
})

test('findWithValen turns a unit-square bbox into 0..1000 screen coordinates, with no auth header', async () => {
  let request
  const located = await findWithValen({
    baseUrl: 'https://valen.example.test',
    image: PIXEL,
    target: 'Export tab',
    fetcher: async (url, init) => {
      request = { url, auth: init.headers.authorization, body: JSON.parse(init.body) }
      return {
        ok: true,
        json: async () => ({
          model: 'tiny-vision-1',
          answers: [
            {
              name: 'target',
              type: 'bbox',
              bbox: [0.2, 0.3, 0.6, 0.5],
              point: [0.45, 0.35],
              confidence: 0.88,
            },
          ],
        }),
      }
    },
  })
  assert.equal(request.url, 'https://valen.example.test/v1/decisions')
  assert.equal(request.auth, undefined)
  assert.equal(request.body.input[0].content[0].type, 'input_image')
  const { x, y, width, height, confidence } = located
  assert.deepEqual(
    { x, y, width, height, confidence },
    { x: 450, y: 350, width: 400, height: 200, confidence: 0.88 },
  )
})

test('sendToValen sends the API key as a Bearer token and returns the answers', async () => {
  const result = await sendToValen({
    baseUrl: 'https://valen.example.test',
    text: 'Banner reads Erase 9 photos?',
    questions: [{ name: 'danger', type: 'predicate', instructions: 'Choosing this loses data.' }],
    apiKey: 'key-for-test',
    fetcher: async (_url, init) => {
      assert.equal(init.headers.authorization, 'Bearer key-for-test')
      return {
        ok: true,
        json: async () => ({
          model: 'tiny-vision-1',
          answers: [{ name: 'danger', type: 'predicate', probability: 0.97 }],
        }),
      }
    },
  })
  assert.equal(result.answers[0].probability, 0.97)
})

// ---- JSON-RPC surface ------------------------------------------------------

function offlineServer() {
  return createSpacediveServer({
    env: { VALEN_API_URL: 'https://valen.example.test' },
    capture: async () => PIXEL,
    ocr: { scan: async () => [{ text: 'Export', x: 280, y: 370, width: 72, height: 22 }], clear() {} },
    bridge: null,
    valen: valenStub(),
  })
}

test('initialize names the server and the initialized notification gets no reply', async () => {
  const server = offlineServer()
  const init = await rpc(server, 'initialize', {})
  assert.equal(init.result.serverInfo.name, 'spacedive')
  assert.equal(await server.onMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
})

test('tools/list exposes the whole catalog', async () => {
  const listed = await rpc(offlineServer(), 'tools/list')
  assert.equal(listed.result.tools.length, toolCatalog.length)
})

test('observe returns an image part plus OCR text when asked', async () => {
  const reply = await callTool(offlineServer(), 'spacedive_observe', { include_ocr: true })
  assert.equal(reply.result.content[0].type, 'image')
  assert.equal(payload(reply, 1).ocr[0].text, 'Export')
})

test('locate without a live app reports the mark as not drawn and names the annotation', async () => {
  const data = payload(
    await callTool(offlineServer(), 'spacedive_locate', { target: 'Profile avatar', annotate: true }),
  )
  assert.equal(data.x, 620)
  assert.equal(data.annotated, false)
  assert.equal(data.annotation.name, 'mark')
})

test('decide forwards the questions and returns the model answers', async () => {
  const reply = await callTool(offlineServer(), 'spacedive_decide', {
    questions: [{ name: 'closed', type: 'predicate', instructions: 'The popup has gone away.' }],
  })
  assert.equal(payload(reply).answers[0].probability, 0.76)
})

test('annotate refuses click and wait actions', async () => {
  const server = offlineServer()
  for (const actions of [[{ name: 'click', x: 140, y: 90 }], [{ name: 'wait', ms: 250 }]]) {
    const reply = await callTool(server, 'spacedive_annotate', { actions })
    assert.equal(reply.result.isError, true)
  }
})

test('an unknown tool is a JSON-RPC invalid-params error', async () => {
  const reply = await callTool(offlineServer(), 'no_such_tool', {})
  assert.equal(reply.error.code, -32602)
})

test('live-app URLs: IPv6 loopback is fine, remote hosts and blank tokens are not', () => {
  assert.ok(connectLiveApp({ url: 'http://[::1]:9120', token: 'tok1' }))
  assert.throws(() => connectLiveApp({ url: 'http://example.org:9120', token: 'tok1' }))
  assert.throws(() => connectLiveApp({ url: 'http://127.0.0.1:9120', token: '   ' }), /token is required/i)
})

test('observe errors on a bad image_url or image_path instead of capturing the desktop', async () => {
  const server = offlineServer()
  const svg = await callTool(server, 'spacedive_observe', { image_url: 'data:image/svg+xml;base64,AAAA' })
  assert.equal(svg.result.isError, true)
  const numeric = await callTool(server, 'spacedive_observe', { image_path: 123 })
  assert.equal(numeric.result.isError, true)
  assert.match(numeric.result.content[0].text, /non-empty string/)
  for (const input of [{ image_path: '' }, { image_url: '' }, { image_path: null }]) {
    await assert.rejects(server.callTool('spacedive_observe', input), /non-empty string|base64/)
  }
})

test('act takes either actions or a command, never both', async () => {
  const reply = await callTool(offlineServer(), 'spacedive_act', {
    actions: [{ name: 'scroll', dy: 35 }],
    command: 'scroll up a little',
  })
  assert.equal(reply.result.isError, true)
  assert.match(reply.result.content[0].text, /not both/)
})

test('without a live app act is a dry run, and live:true is an error', async () => {
  const server = offlineServer()
  const dry = payload(await callTool(server, 'spacedive_act', { command: 'scroll up a little' }))
  assert.equal(dry.mode, 'dry-run')
  assert.equal(dry.actions[0].name, 'scroll')
  const live = await callTool(server, 'spacedive_act', { command: 'scroll up a little', live: true })
  assert.equal(live.result.isError, true)
})

// ---- input guards -----------------------------------------------------------

test('switches must be real booleans and nothing is captured or dispatched when they are not', async () => {
  const touched = []
  const spy = async () => touched.push(1)
  const server = createSpacediveServer({
    env: { VALEN_API_URL: 'https://valen.example.test' },
    capture: spy,
    bridge: { observe: spy, act: spy, submit: spy, stop: spy },
    valen: { ask: spy, locate: spy },
  })
  const bad = [
    ['spacedive_act', { command: 'scroll up a little', live: 'false' }],
    ['spacedive_act', { actions: [{ name: 'scroll', dy: 35 }], live: 1 }],
    ['spacedive_decide', { text: 'Notes', include_screen: 'false' }],
    ['spacedive_locate', { target: 'Close', annotate: 'true' }],
    ['spacedive_observe', { include_ocr: null }],
    ['spacedive_stop', { clear: 0 }],
  ]
  for (const [name, args] of bad) await assert.rejects(server.callTool(name, args), /must be a boolean/)
  for (const live of [false, undefined]) {
    const reply = await server.callTool('spacedive_act', { command: 'scroll up a little', live })
    assert.equal(payload(reply).mode, 'dry-run')
  }
  assert.deepEqual(touched, [])
})

test('stop with no live app reports a dry-run no-op', async () => {
  const server = createSpacediveServer({ bridge: null, capture: async () => PIXEL })
  assert.deepEqual(payload(await server.callTool('spacedive_stop')), { mode: 'dry-run', stopped: false })
})

test('decide only captures the screen when it must, and prefers an image it was given', async () => {
  let grabs = 0
  const seen = []
  const server = createSpacediveServer({
    env: { VALEN_API_URL: 'https://valen.example.test' },
    bridge: null,
    capture: async () => {
      grabs += 1
      return PIXEL
    },
    valen: { ask: async ({ image }) => seen.push(image) },
  })
  const decide = (extra) =>
    server.callTool('spacedive_decide', { questions: [{ type: 'predicate' }], ...extra })
  await decide({ text: 'Notes' })
  await decide({ text: 'Notes', include_screen: true })
  await decide({})
  await decide({ text: 'Notes', include_screen: false, image_url: PIXEL })
  assert.equal(grabs, 2)
  assert.deepEqual(seen, [undefined, PIXEL, PIXEL, PIXEL])
})

test('without the hosted-model switch nothing leaves the computer', async () => {
  const outbound = []
  const spy = async () => outbound.push(1)
  const server = createSpacediveServer({
    env: {},
    bridge: null,
    capture: spy,
    valen: { ask: spy, locate: spy },
  })
  await assert.rejects(server.callTool('spacedive_locate', { target: 'Close' }), /nothing was sent/)
  await assert.rejects(
    server.callTool('spacedive_decide', { text: 'Notes', questions: [{ type: 'predicate' }] }),
    /nothing was sent/,
  )
  assert.deepEqual(outbound, [])
})

// ---- stop semantics over stdio -------------------------------------------------

test(
  'stop cancels queued work and late marks, while fresh calls still go through',
  { timeout: 3000 },
  async () => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const log = []
    const server = createSpacediveServer({
      env: { VALEN_API_URL: 'https://valen.example.test' },
      bridge: {
        observe: async () => PIXEL,
        annotate: async () => log.push('annotation'),
        submit: async (c) => log.push(c),
        stop: async () => log.push('stop'),
      },
      valen: {
        locate: async () => {
          entered.resolve()
          return release.promise // ignores cancellation on purpose
        },
      },
    })
    const wire = new PassThrough()
    const out = new PassThrough()
    const waiting = new Map()
    out.on('data', (chunk) => {
      const msg = JSON.parse(chunk.toString())
      waiting.get(msg.id).resolve(msg.result)
    })
    const lines = server.listenOnStdio(wire, out)
    const send = (id, name, args = {}) => {
      const slot = Promise.withResolvers()
      waiting.set(id, slot)
      wire.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
      )
      return slot.promise
    }
    try {
      const marking = send(1, 'spacedive_locate', { target: 'Close', annotate: true })
      await entered.promise
      const queued = send(2, 'spacedive_act', { command: 'scroll up a little', live: true })
      assert.equal(payload(await send(3, 'spacedive_stop')).stopped, true)
      assert.equal(payload(await send(4, 'spacedive_act', { command: 'page down', live: true })).mode, 'live')
      release.resolve({ x: 44, y: 61, width: 25, height: 18 })
      for (const res of await Promise.all([marking, queued])) {
        assert.equal(res.isError, true)
        assert.match(res.content[0].text, /Cancelled by spacedive_stop/)
      }
      assert.deepEqual(log, ['stop', 'page down'])
    } finally {
      lines.close()
    }
  },
)

// ---- loopback bridge ---------------------------------------------------------------

test('a stale batch does not replay coordinates after takeover and resume', async () => {
  let unblock
  const session = new TaskSession(
    {
      carryOut: async (action, _cfg, signal) => {
        if (action.name !== 'move') return
        await new Promise((_, reject) => {
          unblock = reject
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      plan: async () => [],
    },
    () => {},
  )
  session.config = { ...session.config, desktop: true, skipReview: true }
  const run = session.startActions([
    { name: 'move', x: 150, y: 220 },
    { name: 'click', x: 150, y: 220 },
  ])
  session.handOver()
  session.continueTask()
  assert.equal(session.state.phase, 'idle')
  await run
  assert.equal(typeof unblock, 'function')
})

test('a batch that has "done" before another action is rejected', () => {
  const session = new TaskSession({ carryOut: async () => {}, plan: async () => [] }, () => {})
  session.config = { ...session.config, desktop: true, skipReview: true }
  assert.throws(() =>
    session.startActions([
      { name: 'done', text: 'too soon' },
      { name: 'click', x: 20, y: 25 },
    ]),
  )
})

test('the bridge demands the bearer token and drives annotate, act, submit and stop', async () => {
  const marks = []
  const done = []
  const submitted = []
  const session = new TaskSession({ carryOut: async (a) => done.push(a), plan: async () => [] }, () => {})
  session.config = { ...session.config, desktop: true, skipReview: true }

  const token = 'bridge-token-for-checks-987654'
  const bridge = await openMcpBridge({
    port: 0,
    token,
    status: () => ({ desktop: true, phase: session.state.phase }),
    observe: async () => PIXEL,
    annotate: (a) => marks.push(a),
    act: (actions, goal) => {
      session.startActions(actions, goal)
      return session.state
    },
    submit: (c) => {
      submitted.push(c)
      return session.state
    },
    stop: ({ clear }) => {
      session.stopTask()
      if (clear) marks.push({ name: 'clear' })
    },
  })

  try {
    const base = `http://127.0.0.1:${bridge.port}`
    const post = (path, body) =>
      fetch(base + path, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body,
      })

    assert.equal((await fetch(`${base}/v1/status`)).status, 401)
    assert.equal(
      (await fetch(`${base}/v1/status`, { headers: { authorization: 'Bearer nope' } })).status,
      401,
    )

    for (const body of ['null', '[]', '"text"']) {
      const res = await post('/v1/act', body)
      assert.equal(res.status, 400)
      assert.match((await res.json()).error, /JSON object/)
    }
    const both = await post(
      '/v1/act',
      JSON.stringify({ actions: [{ name: 'scroll', dy: 35 }], command: 'scroll up a little' }),
    )
    assert.equal(both.status, 400)
    assert.deepEqual(submitted, [])

    const server = createSpacediveServer({
      env: { VALEN_API_URL: 'https://valen.example.test' },
      bridge: connectLiveApp({ url: base, token }),
      valen: valenStub({
        locate: async () => ({
          model: 'tiny-vision-1',
          x: 710,
          y: 480,
          width: 40,
          height: 20,
          bbox: [0.69, 0.47, 0.73, 0.49],
          point: [0.71, 0.48],
          confidence: 0.9,
        }),
        ask: async () => ({ model: 'tiny-vision-1', answers: [] }),
      }),
    })

    const located = await server.callTool('spacedive_locate', { target: 'Next\nbutton', annotate: true })
    assert.equal(payload(located).annotated, true)
    assert.equal(marks.length, 1)
    assert.equal(marks[0].name, 'mark')
    assert.equal(marks[0].label, 'Next button')

    const viaCommand = await server.callTool('spacedive_act', { command: 'type hello', live: true })
    assert.equal(payload(viaCommand).command, 'type hello')
    assert.deepEqual(submitted, ['type hello'])

    const viaActions = await server.callTool('spacedive_act', {
      actions: [{ name: 'click', x: 710, y: 480 }],
      live: true,
    })
    assert.equal(payload(viaActions).mode, 'live')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(done.length, 1)
    assert.equal(done[0].name, 'click')

    await server.callTool('spacedive_stop', { clear: true })
    assert.equal(marks.at(-1).name, 'clear')
  } finally {
    await bridge.close()
  }
})

// ---- stdio framing ----------------------------------------------------------------------

test('stdio framing answers a ping and reports a parse error for garbage lines', async () => {
  const wire = new PassThrough()
  const out = new PassThrough()
  const chunks = []
  out.on('data', (c) => chunks.push(c.toString('utf8')))
  const lines = createSpacediveServer({ capture: async () => PIXEL, bridge: null }).listenOnStdio(wire, out)
  wire.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })}\nnot-json\n`)
  wire.end()
  await new Promise((resolve) => lines.once('close', () => setTimeout(resolve, 20)))
  const msgs = chunks
    .join('')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  assert.deepEqual(
    msgs.find((m) => m.id === 10),
    { jsonrpc: '2.0', id: 10, result: {} },
  )
  assert.equal(msgs.find((m) => m.id === null)?.error?.code, -32700)
})
