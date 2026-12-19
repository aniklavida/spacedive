import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readModelConfig, describePlanners, resolvePlanner } from '../desktop/model-config.mjs'
import { configFromForm } from '../desktop/connections.mjs'
import { testConnection } from '../desktop/connection-test.mjs'
import { isThisComputer, planWithCompatibleModel } from '../desktop/compatible-model.mjs'
import { CLAUDE_ENDPOINT, planWithClaude } from '../desktop/claude.mjs'

const PIXELS = 'data:image/jpeg;base64,AAAA'
const NOT_READY = /Enter an? |not configured|unavailable|Configure/
const idle = () => new AbortController().signal
const simpleJob = { goal: 'Click Submit', config: { desktop: true }, history: [], memory: [], rounds: 1 }
const streamOf = (value) => ({ ok: true, body: Readable.from([Buffer.from(JSON.stringify(value))]) })
const chatChoice = (content, finish_reason = 'stop') => ({
  choices: [{ finish_reason, message: { content } }],
})

describe('chat-compatible planner', () => {
  it('needs a model id before it will send a screenshot', async () => {
    let sent = false
    for (const model of [undefined, '  ', 123]) {
      await assert.rejects(
        planWithCompatibleModel(
          { compatibleUrl: 'http://localhost/v1/chat/completions', model },
          { config: {} },
          PIXELS,
          idle(),
          async () => {
            sent = true
          },
        ),
        /model ID/,
      )
    }
    assert.equal(sent, false)
  })

  it('asks for one independent target and can resolve a canvas id', async () => {
    const result = await planWithCompatibleModel(
      { compatibleUrl: 'http://localhost/v1/chat/completions', model: ' deepseek-v4.1-flash-1017 ' },
      {
        goal: 'Mark the amount field',
        reviewing: true,
        controls: { amount: { x: 220, y: 610 } },
        config: { marksOnly: true, instructions: 'Prefer short answers' },
        history: [],
        rounds: 1,
      },
      PIXELS,
      idle(),
      async (_url, init) => {
        const payload = JSON.parse(init.body)
        assert.equal(payload.model, 'deepseek-v4.1-flash-1017')
        assert.ok(payload.max_tokens < 256)
        assert.deepEqual(payload.thinking, { type: 'disabled' })
        assert.equal(payload.stream, undefined)
        assert.match(payload.messages[0].content, /single requested UI element/)
        assert.deepEqual(JSON.parse(payload.messages[1].content[0].text), {
          mode: 'Guide only. Locate one target.',
          requestNow: 'Mark the amount field',
          sandboxControls: { amount: { x: 220, y: 610 } },
          completedActions: [],
          step: 1,
        })
        return Response.json(chatChoice('{"actions":[{"name":"mark","target":"amount"}]}'))
      },
    )
    assert.deepEqual(
      result.map(({ name, x, y }) => [name, x, y]),
      [['mark', 220, 610]],
    )
  })

  describe('local servers', () => {
    const loopback = [
      ['http://127.0.0.1:11500/v1', true],
      ['http://localhost:4321/v1', true],
      ['http://[::1]:11500/v1', true],
      ['https://openrouter.ai/api/v1', false],
      ['file://localhost/etc/passwd', false],
    ]
    for (const [url, expected] of loopback)
      it(`isThisComputer(${url}) is ${expected}`, () => assert.equal(isThisComputer(url), expected))

    it('lets Ollama run keyless on loopback but demands a key anywhere else', async () => {
      const ollama = configFromForm({ provider: 'ollama', model: 'llava-next', token: '' })
      const slot = resolvePlanner(ollama, 'chat')
      assert.equal(slot.model, 'llava-next')
      assert.equal(slot.compatibleKey, '')
      assert.equal(describePlanners(ollama).chat.local, true)

      assert.throws(() =>
        configFromForm({
          provider: 'ollama',
          baseUrl: 'https://remote.example/v1',
          model: 'llava-next',
          token: '',
        }),
      )
      assert.throws(() =>
        configFromForm({ provider: 'openrouter', model: 'anthropic/claude-opus-5.5', token: '' }),
      )

      let call
      const result = await planWithCompatibleModel(slot, simpleJob, PIXELS, idle(), async (url, init) => {
        call = { url, headers: init.headers }
        return { ok: true, json: async () => chatChoice('{"actions":[{"name":"click","x":220,"y":610}]}') }
      })
      assert.equal(call.url, 'http://127.0.0.1:11434/v1/chat/completions')
      assert.equal(call.headers.Authorization, undefined)
      assert.equal(result[0].name, 'click')
      assert.equal(result[0].x, 220)
    })

    it('lets LM Studio be probed without a key', async () => {
      const outcome = await testConnection(
        { provider: 'lmstudio', model: 'minicpm-v-8b', token: '' },
        {
          send: async (url, init) => {
            assert.equal(String(url), 'http://127.0.0.1:1234/v1/chat/completions')
            assert.equal(init.headers.Authorization, undefined)
            return streamOf(chatChoice('OK'))
          },
        },
      )
      assert.equal(outcome, 'text')
    })
  })
})

describe('OpenRouter and Anthropic', () => {
  it('keeps OpenRouter and Anthropic keys out of the planner menu', () => {
    const routed = configFromForm({
      provider: 'openrouter',
      model: 'anthropic/claude-opus-5.5',
      token: 'router-token',
    })
    const menu = describePlanners(routed)
    assert.equal(menu.chat.endpoint, 'https://openrouter.ai')
    assert.equal(menu.chat.local, false)
    assert.ok(!JSON.stringify(menu).includes('router-token'))

    const native = configFromForm({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      token: 'claude-token',
    })
    assert.equal(describePlanners(native).anthropic.endpoint, 'https://api.anthropic.com')
    assert.ok(!JSON.stringify(describePlanners(native)).includes('claude-token'))
  })

  it('calls the Anthropic API with its own headers and parses the actions', async () => {
    const native = configFromForm({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      token: 'claude-token',
    })
    let call
    const result = await planWithClaude(
      resolvePlanner(native, 'anthropic'),
      {
        goal: 'Circle Pause',
        config: { desktop: true, marksOnly: true },
        history: [],
        memory: [],
        rounds: 1,
      },
      PIXELS,
      idle(),
      async (url, init) => {
        call = { url, headers: init.headers, body: JSON.parse(init.body) }
        return {
          ok: true,
          json: async () => ({
            content: [
              { type: 'text', text: '{"actions":[{"name":"mark","x":410,"y":630,"width":64,"height":48}]}' },
            ],
            usage: { input_tokens: 96, output_tokens: 18 },
          }),
        }
      },
    )
    assert.equal(call.url, CLAUDE_ENDPOINT)
    assert.equal(call.headers['x-api-key'], 'claude-token')
    assert.equal(call.headers['anthropic-version'], '2023-06-01')
    assert.equal(call.body.messages[0].content[1].source.media_type, 'image/jpeg')
    assert.equal(result[0].name, 'mark')
  })

  it('probes Anthropic and accepts array content from OpenAI-style gateways', async () => {
    const anthropicProbe = await testConnection(
      { provider: 'anthropic', model: 'claude-sonnet-4-5', token: 'claude-token' },
      {
        send: async (url, init) => {
          assert.equal(String(url), CLAUDE_ENDPOINT)
          assert.equal(init.headers['x-api-key'], 'claude-token')
          return streamOf({ content: [{ type: 'text', text: 'OK' }] })
        },
      },
    )
    assert.equal(anthropicProbe, 'text')

    const gatewayProbe = await testConnection(
      { provider: 'openrouter', model: 'anthropic/claude-opus-5.5', token: 'router-token' },
      { send: async () => streamOf(chatChoice([{ type: 'text', text: 'OK' }])) },
    )
    assert.equal(gatewayProbe, 'text')
  })

  it('reads the OpenRouter env key only for the default OpenRouter endpoint', () => {
    const fromEnv = readModelConfig('/missing', { OPENROUTER_API_KEY: 'router-env-token' })
    const slot = resolvePlanner(fromEnv, 'chat')
    assert.equal(slot.compatibleUrl.href, 'https://openrouter.ai/api/v1/chat/completions')
    assert.equal(slot.model, 'anthropic/claude-opus-5.5')

    const local = readModelConfig('/missing', {
      CHAT_BASE_URL: 'http://127.0.0.1:11500/v1',
      OPENROUTER_API_KEY: 'router-no-leak',
    })
    assert.equal(resolvePlanner(local, 'chat').compatibleKey, '')
    const remote = readModelConfig('/missing', {
      CHAT_BASE_URL: 'https://remote.invalid/v1',
      OPENROUTER_API_KEY: 'router-no-leak',
    })
    assert.throws(() => resolvePlanner(remote, 'chat'), NOT_READY)
  })
})
