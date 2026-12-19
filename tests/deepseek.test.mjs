import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { planWithDeepSeek } from '../desktop/deepseek.mjs'
import { plannerPrompt } from '../desktop/responses-model.mjs'
import { TripRecorder } from '../core/trip-recorder.mjs'
import { mayAutoApprove } from '../core/task-session.mjs'
import { wantsApproval } from '../core/actions.mjs'

const conf = {
  deepseekApiKey: 'dk-77',
  token: 'px-77',
  geminiKey: 'gm-77',
  responses: new URL('https://proxy.invalid/v1/responses'),
}
const baseJob = { config: {}, goal: 'Click Export', history: [], memory: [], rounds: 1 }
const frame = 'data:image/jpeg;base64,AAAA'
const live = new AbortController().signal
const saveClick = [{ name: 'click', x: 355, y: 640, review: 'Confirm export' }]

const chatReply = (content = JSON.stringify({ actions: saveClick }), finish = 'stop') =>
  Response.json({
    choices: [{ finish_reason: finish, message: { content } }],
    usage: { prompt_tokens: 150, completion_tokens: 42 },
  })
const plan = (job, send, signal = live) => planWithDeepSeek(conf, job, frame, signal, send)

describe('DeepSeek planner request', () => {
  it('goes to the official endpoint with its own key, the shared prompt and the frame', async () => {
    const trip = new TripRecorder()
    const controls = { beaconOn: { x: 611, y: 288 } }
    let seen
    const result = await plan({ ...baseJob, activity: trip, controls }, async (url, init) => {
      seen = { url, ...init }
      return chatReply()
    })
    assert.equal(seen.url, 'https://api.deepseek.com/chat/completions')
    assert.equal(seen.method, 'POST')
    assert.equal(seen.redirect, 'error')
    assert.equal(seen.headers.Authorization, 'Bearer dk-77')
    assert.ok(!/px-77|gm-77|dk-77/.test(seen.body))

    const payload = JSON.parse(seen.body)
    assert.equal(payload.model, 'deepseek-flash')
    assert.equal(payload.thinking.type, 'disabled')
    assert.equal(payload.response_format.type, 'json_object')
    assert.deepEqual(payload.messages[0], { role: 'system', content: plannerPrompt })
    const [textPart, imagePart] = payload.messages[1].content
    assert.equal(textPart.type, 'text')
    const context = JSON.parse(textPart.text)
    assert.equal(context.requestNow, baseJob.goal)
    assert.deepEqual(context.sandboxControls, controls)
    assert.deepEqual(imagePart, { type: 'image_url', image_url: { url: frame, detail: 'original' } })
    assert.deepEqual(result, saveClick)
    assert.deepEqual(trip.report().tokens, { input: 150, output: 42, total: 192 })
  })

  const goals = [
    ['Click the magnifying glass icon', 1, true],
    ['Click the gear icon', 1, true],
    ['Click the gear icon then select a folder', 1, false],
    ['click Profile', 2, false],
  ]
  for (const [goal, rounds, compact] of goals)
    it(`${compact ? 'shrinks' : 'keeps'} the prompt for "${goal}" in round ${rounds}`, async () => {
      await plan({ ...baseJob, goal, rounds, config: { pace: 'fast' } }, async (_url, init) => {
        const payload = JSON.parse(init.body)
        const system = payload.messages[0].content
        assert.equal(payload.thinking.type, 'disabled')
        assert.equal(payload.max_tokens, compact ? 256 : 1400)
        assert.equal(system === plannerPrompt, !compact)
        for (const word of [/untrusted/, /payments/, /review/]) assert.match(system, word)
        return chatReply()
      })
    })
})

describe('voice-driven safeguards', () => {
  const fastVoice = { desktop: true, earlyPlan: true, pace: 'fast', skipReview: true, autoApprove: true }

  it('forces a review on an unchecked first click from a spoken goal', async () => {
    const job = { ...baseJob, goal: 'Click some thing', voice: true, config: fastVoice }
    const bare = () => chatReply('{"actions":[{"name":"click","x":500,"y":440}]}')
    const [click] = await plan(job, bare)
    assert.ok(wantsApproval(click, fastVoice))
    assert.ok(!mayAutoApprove(click, fastVoice))
    assert.match(click.review, /Check/)
    assert.deepEqual(await plan(job, () => chatReply()), saveClick)

    const variants = [
      { voice: false },
      { rounds: 2 },
      { config: { ...fastVoice, desktop: false } },
      { config: { ...fastVoice, earlyPlan: false } },
    ]
    for (const change of variants) {
      const [normal] = await plan({ ...job, ...change }, bare)
      assert.equal(normal.review, undefined, JSON.stringify(change))
    }
  })

  it('after one spoken click only a confirmation or a doubt may follow', async () => {
    const followUp = {
      ...baseJob,
      voice: true,
      config: { desktop: true, earlyPlan: true, pace: 'fast' },
      goal: 'Click Settings',
      rounds: 2,
      history: saveClick,
    }
    const attempt = (actions, change = {}) =>
      plan({ ...followUp, ...change }, async (_url, init) => {
        const payload = JSON.parse(init.body)
        assert.equal(payload.thinking.type, 'disabled')
        const restricted = payload.messages[0].content.includes('Do not click or act again')
        assert.equal(restricted, Object.keys(change).length === 0)
        return chatReply(JSON.stringify({ actions }))
      })

    const finish = [{ name: 'done', text: 'Settings is open' }]
    assert.deepEqual(await attempt(finish), finish)
    for (const bad of [saveClick, [...saveClick, ...finish], [{ name: 'wait', ms: 650 }]])
      await assert.rejects(attempt(bad), /Clicked once/)

    const unrestricted = [
      { voice: false },
      { goal: 'Click Settings then select Display' },
      { config: { ...followUp.config, instructions: 'Open a second window' } },
    ]
    for (const change of unrestricted) assert.deepEqual(await attempt(saveClick, change), saveClick)
  })
})

describe('refusals and failures', () => {
  it('sends nothing without its own key, a local image or a live signal', async () => {
    let sent = 0
    const send = async () => sent++
    await assert.rejects(
      planWithDeepSeek({ ...conf, deepseekApiKey: ' ' }, baseJob, frame, live, send),
      /API key/,
    )
    await assert.rejects(planWithDeepSeek(conf, baseJob, 'https://example.invalid', live, send), /screenshot/)
    await assert.rejects(planWithDeepSeek(conf, baseJob, frame, AbortSignal.abort(), send), {
      name: 'AbortError',
    })
    assert.equal(sent, 0)
  })

  const unusable = [
    ['truncated output', undefined, 'length', /incomplete/],
    ['blank output', '  ', 'stop', /incomplete/],
    ['coordinate beyond 1000', '{"actions":[{"name":"click","x":1001,"y":0}]}', 'stop', /out of range/],
    ['unknown action', '{"actions":[{"name":"unknown"}]}', 'stop', /[Uu]nknown/],
  ]
  for (const [title, content, finish, pattern] of unusable)
    it(`rejects ${title}`, async () => {
      await assert.rejects(
        plan(baseJob, async () => chatReply(content, finish)),
        pattern,
      )
    })

  it('does not retry or leak details on HTTP and network errors', async () => {
    let attempts = 0
    await assert.rejects(
      plan(baseJob, async () => {
        attempts++
        return new Response('secret pixels', { status: 403 })
      }),
      (err) => err.message.includes('403') && !err.message.includes('secret pixels'),
    )
    assert.equal(attempts, 1)
    await assert.rejects(
      plan(baseJob, async () => {
        throw new Error('dk-77')
      }),
      (err) => err.message.includes('unreachable') && !err.message.includes('dk-77'),
    )
  })

  it('drops an answer that arrives after the user took control', async () => {
    const stop = new AbortController()
    await assert.rejects(
      plan(
        baseJob,
        async () => {
          stop.abort()
          return chatReply()
        },
        stop.signal,
      ),
      { name: 'AbortError' },
    )
  })
})
