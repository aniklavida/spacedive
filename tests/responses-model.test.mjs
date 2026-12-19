import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readModelConfig, describePlanners, resolvePlanner } from '../desktop/model-config.mjs'
import { planWithResponses } from '../desktop/responses-model.mjs'
import { defaultSettings } from '../core/task-session.mjs'

const NOT_SET = /Enter an? |not configured|unavailable|Configure/
const FLASH = 'deepseek-v4.1-flash'
const cfg = (env) => readModelConfig('/missing', env)
const job = { goal: 'open the menu', config: defaultSettings, history: [], memory: [], rounds: 1 }
const proxyConfig = readModelConfig('/no-such-env', {
  BASE_URL: 'http://localhost:6100/v1/',
  AUTH_TOKEN: 'gw-only-71',
  OPENAI_API_KEY: 'stray-71',
})
const ask = (fetcher, image = '') =>
  planWithResponses(proxyConfig, job, image, new AbortController().signal, fetcher)

describe('responses transport', () => {
  it('posts to the proxy with its own token, no storage and no redirects', async () => {
    const actions = await ask(async (url, init) => {
      assert.equal(url.href, 'http://localhost:6100/v1/responses')
      assert.equal(init.headers.Authorization, 'Bearer gw-only-71')
      assert.equal(init.redirect, 'error')
      assert.equal(JSON.parse(init.body).store, false)
      assert.ok(!init.body.includes('stray-71'))
      const text = JSON.stringify({ actions: [{ name: 'done', text: 'ACK' }] })
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      })
    }, 'data:image/jpeg;base64,QkJCQg==')
    assert.ok(!JSON.stringify(proxyConfig).includes('stray-71'))
    assert.equal(actions[0].text, 'ACK')
  })

  it('reports the status code but never the response body', async () => {
    await assert.rejects(
      ask(async () => new Response('gw-only-71', { status: 401 })),
      (err) => err.message.includes('401') && !err.message.includes('gw-only-71'),
    )
    const unrelated = cfg({ BASE_URL: 'https://proxy.invalid', OPENAI_API_KEY: 'stray-71' })
    assert.equal(unrelated.token, undefined)
  })
})

describe('planner selection', () => {
  it('only switches when asked, through the same endpoint, and leaves the OCR default alone', () => {
    const both = cfg({
      BASE_URL: 'https://svc.invalid/internal/deploy',
      AUTH_TOKEN: 'gw-only-71',
      OPENAI_API_KEY: 'stray-71',
      SPACEDIVE_BACKUP_MODEL: 'gpt-6-luna',
    })
    const main = resolvePlanner(both)
    assert.deepEqual([main.model, main.withoutImages], [FLASH, true])
    const alt = resolvePlanner(both, 'alternate')
    assert.deepEqual([alt.model, alt.withoutImages, alt.effort], ['gpt-6-luna', false, 'low'])
    assert.equal(alt.responses, both.responses)
    assert.equal(alt.token, 'gw-only-71')
    assert.equal(resolvePlanner(both, 'primary').withoutImages, true)
    assert.equal(both.effort, undefined)
    assert.throws(() => resolvePlanner(both, 'gpt-6-luna'), NOT_SET)
    assert.deepEqual(describePlanners(both), {
      model: FLASH,
      withoutImages: true,
      vision: true,
      endpoint: 'https://svc.invalid',
      alternate: { model: 'gpt-6-luna', withoutImages: false },
    })
  })

  it('treats the alternate as opt-in and keeps credentials and image mode of the main model', () => {
    const base = {
      BASE_URL: 'https://example.invalid',
      SPACEDIVE_MODEL: 'gpt-6-luna',
      OPENAI_API_KEY: 'other',
    }
    for (const backup of [undefined, '', '  ', base.SPACEDIVE_MODEL]) {
      const solo = cfg({ ...base, SPACEDIVE_BACKUP_MODEL: backup })
      assert.equal(solo.withoutImages, false)
      assert.equal(describePlanners(solo).alternate, null)
      assert.throws(() => resolvePlanner(solo, 'alternate'), NOT_SET)
    }
    const duo = cfg({ ...base, SPACEDIVE_BACKUP_MODEL: FLASH })
    const alt = resolvePlanner(duo, 'alternate')
    assert.equal(alt.withoutImages, true)
    assert.equal(alt.effort, undefined)
    assert.equal(alt.token, undefined)
    assert.equal(describePlanners(duo).vision, false)
    assert.equal(resolvePlanner(cfg({})).model, 'gpt-5-mini')
  })

  const suffixes = { '': true, '-1017': true, '-20261017': false, '-1017-image': false }
  for (const [suffix, textOnly] of Object.entries(suffixes))
    it(`${FLASH}${suffix || ' (plain)'} ${textOnly ? 'uses' : 'does not use'} OCR in both slots`, () => {
      const id = FLASH + suffix
      assert.equal(resolvePlanner(cfg({ SPACEDIVE_MODEL: id })).withoutImages, textOnly)
      assert.equal(resolvePlanner(cfg({ SPACEDIVE_BACKUP_MODEL: id }), 'alternate').withoutImages, textOnly)
    })
})
