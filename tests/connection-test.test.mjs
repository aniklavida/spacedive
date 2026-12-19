import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { testConnection } from '../desktop/connection-test.mjs'

const KEY = 'kz-90417'
const form = {
  provider: 'proxy',
  token: KEY,
  baseUrl: 'https://relay.invalid/acme/v9',
  model: 'probe-vision',
  alternate: 'backup-x',
  instructions: 'private notes',
  screenshot: 'private frame',
  persist: true,
}
const textPart = { type: 'output_text', text: 'OK' }
const okResponses = { output: [{ content: [textPart], type: 'message' }], status: 'completed' }
const okChat = { choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] }

// A fake transport that records what it was asked and answers with the given JSON.
function recorder(json) {
  const log = []
  const send = async (url, init) => {
    log.push({ href: url.href, init })
    return Response.json(json)
  }
  return { log, send }
}

describe('testConnection request shape', () => {
  const routes = [
    {
      provider: 'deepseek',
      model: 'deepseek-flash',
      href: 'https://api.deepseek.com/chat/completions',
      json: okChat,
    },
    {
      provider: 'openai',
      model: 'probe-vision',
      href: 'https://api.openai.com/v1/responses',
      json: okResponses,
    },
    {
      provider: 'proxy',
      model: form.model,
      href: 'https://relay.invalid/acme/v9/responses',
      json: okResponses,
    },
    {
      provider: 'proxy',
      model: 'deepseek-v4.1-flash',
      href: 'https://relay.invalid/acme/v9/chat/completions',
      json: okChat,
    },
  ]
  for (const route of routes)
    it(`sends one fixed prompt to ${route.href}`, async () => {
      const { log, send } = recorder(route.json)
      const input = {
        ...form,
        provider: route.provider,
        model: route.provider === 'deepseek' ? 'ignored' : route.model,
      }
      const snapshot = structuredClone(input)

      assert.equal(await testConnection(input, { send }), 'text')

      assert.deepEqual(input, snapshot, 'caller input must stay untouched')
      assert.equal(log.length, 1)
      const { href, init } = log[0]
      assert.equal(href, route.href)
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers.Authorization, `Bearer ${KEY}`)
      assert.ok(!/private|90417|backup-x|audio|image|screenshot/.test(init.body))
      const sent = JSON.parse(init.body)
      assert.equal(sent.model, route.model)
      assert.equal(sent.messages?.[0].content ?? sent.input, 'Reply with OK.')
    })

  it('talks to DeepSeek with a minimal token budget and nothing from the user', async () => {
    const { log, send } = recorder(okChat)
    assert.equal(await testConnection({ provider: 'deepseek', token: KEY }, { send }), 'text')
    assert.equal(log.length, 1)
    assert.equal(log[0].href, 'https://api.deepseek.com/chat/completions')
    assert.deepEqual(JSON.parse(log[0].init.body), {
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      thinking: { type: 'disabled' },
      max_tokens: 16,
    })
    await assert.rejects(testConnection({ ...form, provider: 'retired-service' }, { send }), /provider/)
    assert.equal(log.length, 1)
  })
})

describe('testConnection validation', () => {
  const broken = {
    'plain http': { baseUrl: 'http://gateway.invalid' },
    'credentials in the URL': { baseUrl: 'https://guest:pw@gateway.invalid' },
    'empty key': { token: '' },
    'key with a newline': { token: 'one\ntwo' },
    'model with a space': { model: 'two words' },
  }
  for (const [title, patch] of Object.entries(broken))
    it(`rejects ${title} before any network call`, async () => {
      let attempts = 0
      await assert.rejects(testConnection({ ...form, ...patch }, { send: () => attempts++ }), /valid|HTTPS/)
      assert.equal(attempts, 0)
    })
})

describe('testConnection outcomes', () => {
  const statusToOutcome = [
    ...[401, 403].map((c) => [c, 'access']),
    ...[402, 429].map((c) => [c, 'quota']),
    ...[404, 307].map((c) => [c, 'model']),
    ...[503, 200].map((c, i) => [c, i ? 'invalid' : 'service']),
  ]
  for (const [status, label] of statusToOutcome)
    it(`maps HTTP ${status} to ${label} without echoing the body`, async () => {
      const send = async () => new Response(KEY, { status })
      assert.equal(await testConnection(form, { send }), label)
    })

  const unusable = {
    'empty object': {},
    'unfinished status': { ...okResponses, status: 'failed' },
    'oversized payload': { ...okResponses, padding: 'q'.repeat(65537) },
  }
  for (const [title, json] of Object.entries(unusable))
    it(`flags a ${title} reply as invalid`, async () => {
      assert.equal(await testConnection(form, { send: async () => Response.json(json) }), 'invalid')
    })

  it('hides the text of a thrown error', async () => {
    const send = async () => {
      throw new Error(KEY)
    }
    assert.equal(await testConnection(form, { send }), 'network')
  })

  it('aborts a request that never answers', async () => {
    const send = (_url, { signal }) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('too slow')), { once: true }),
      )
    assert.equal(await testConnection(form, { send, timeout: 10 }), 'timeout')
  })

  it('stops reading an endless body', async () => {
    let cancelled = 0
    const endless = new ReadableStream({
      pull: (ctl) => ctl.enqueue(new Uint8Array(40000)),
      cancel: () => void cancelled++,
    })
    assert.equal(await testConnection(form, { send: async () => new Response(endless) }), 'invalid')
    assert.equal(cancelled, 1)
  })
})

describe('chat-style providers', () => {
  const blocks = {
    choices: [{ message: { content: [{ type: 'text', text: 'OK' }] }, finish_reason: 'end_turn' }],
  }

  it('accepts end_turn from a routed provider but not from native DeepSeek', async () => {
    const send = async () => Response.json(blocks)
    const routed = { provider: 'openrouter', token: KEY, model: 'anthropic/claude-haiku-4.5' }
    assert.equal(await testConnection(routed, { send }), 'text')
    assert.equal(await testConnection({ provider: 'deepseek', token: KEY }, { send }), 'invalid')
  })

  it('lets a local Ollama run without a key', async () => {
    let seenUrl
    let seenAuth = 'unset'
    const send = async (url, init) => {
      seenUrl = url.href
      seenAuth = init.headers.Authorization
      return Response.json({ choices: [{ message: { content: 'OK' } }] })
    }
    assert.equal(
      await testConnection({ provider: 'ollama', token: '', model: 'llava-next' }, { send }),
      'text',
    )
    assert.equal(seenUrl, 'http://127.0.0.1:11434/v1/chat/completions')
    assert.equal(seenAuth, undefined)
  })
})
