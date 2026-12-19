import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { devNull } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { readModelConfig, resolvePlanner } from '../desktop/model-config.mjs'
import { resolveSettings, planWithVision, createVisualReviewer } from '../desktop/planner-route.mjs'
import { wantsApproval } from '../core/actions.mjs'
import { mayAutoApprove } from '../core/task-session.mjs'

const NOT_CONFIGURED = /Enter an? |not configured|unavailable|Configure/
const providers = readModelConfig(devNull, {
  DEEPSEEK_API_KEY: 'kd-31',
  BASE_URL: 'https://edge.invalid',
  AUTH_TOKEN: 'kp-31',
  SPACEDIVE_MODEL: 'vis-main',
  SPACEDIVE_BACKUP_MODEL: 'vis-spare',
  ANTHROPIC_API_KEY: 'ka-31',
  CHAT_BASE_URL: 'https://talk.invalid',
  CHAT_API_KEY: 'kc-31',
  VALEN_API_URL: 'https://rank.invalid',
  VALEN_API_KEY: 'kv-31',
})
const onDesktop = { mode: 'vision', desktop: true }
const job = { goal: 'Click Settings', history: [], memory: [], rounds: 1, config: onDesktop }
const picture = 'data:image/jpeg;base64,WFlaMTI='
const press = { name: 'click', x: 388, y: 602 }
const circle = { ...press, name: 'mark' }
const finish = { name: 'done', text: 'Done' }
const calm = new AbortController().signal
const settle = (opts, cfg = providers, ...rest) => resolveSettings(opts, cfg, ...rest)

describe('resolveSettings', () => {
  it('starts native vision in fast single-check mode and keeps desktop approval manual', () => {
    for (const clickCheck of [undefined, 'dual']) {
      const s = settle({ ...onDesktop, clickCheck, skipReview: true, autoApprove: true })
      assert.equal(s.plannerSlot, 'deepseek')
      assert.equal(s.clickCheck, clickCheck ?? 'single')
      assert.equal(s.pace, 'fast')
      assert.ok(s.earlyPlan && s.stepwise)
      assert.ok(!s.scanAhead && !s.readText && !s.confirmGoal)
      assert.ok(wantsApproval(press, s))
      assert.ok(!mayAutoApprove(press, s))
    }
  })

  it('keeps dual checking under review no matter which speed-ups are requested', () => {
    const tweaks = [
      { stepwise: false },
      { earlyPlan: false },
      { instructions: 'Answer tersely' },
      { pace: 'normal' },
    ]
    for (const tweak of tweaks) {
      const s = settle({
        ...onDesktop,
        clickCheck: 'dual',
        skipReview: true,
        autoApprove: true,
        scanAhead: true,
        ...tweak,
      })
      assert.ok(!s.stepwise && !s.scanAhead && !s.skipReview && !s.autoApprove, JSON.stringify(tweak))
      assert.ok(wantsApproval(press, s))
      assert.ok(!mayAutoApprove(press, s))
    }
  })

  it('enables advance capture only when asked, on a supported desktop DeepSeek run', () => {
    const asked = { ...onDesktop, scanAhead: true, areaBounds: { x: 12, y: 9 } }
    assert.ok(settle(asked).scanAhead)
    assert.ok(settle({ ...asked, clickCheck: 'dual' }).scanAhead)
    for (const tweak of [
      { marksOnly: true },
      { plannerSlot: 'chat' },
      { desktop: false },
      { mode: 'local' },
    ]) {
      const s = settle({ ...asked, ...tweak })
      assert.ok(!s.scanAhead, JSON.stringify(tweak))
      if (!s.desktop) assert.equal(s.areaBounds, null)
    }
  })

  describe('with weak configuration', () => {
    const bare = readModelConfig(devNull, { VALEN_API_URL: 'https://valen.example.test' })
    const textOnly = readModelConfig(devNull, { BASE_URL: 'https://plain.invalid', AUTH_TOKEN: 'kt-31' })
    const stale = {
      ...onDesktop,
      clickCheck: 'dual',
      plannerSlot: 'primary',
      confirmGoal: true,
      earlyPlan: true,
    }

    it('never picks a hosted endpoint on its own', () => {
      assert.throws(() => settle(onDesktop, bare), NOT_CONFIGURED)
      assert.equal(settle({ ...onDesktop, plannerSlot: 'valen' }, bare).plannerSlot, 'valen')
      assert.throws(() => settle({ ...onDesktop, plannerSlot: 'primary' }, bare), NOT_CONFIGURED)
    })

    it('rejects unknown modes and click-check values', () => {
      assert.throws(() => settle({ ...onDesktop, mode: 'live' }), /[Uu]nknown/)
      assert.throws(() => settle({ ...onDesktop, clickCheck: 'unknown' }), /[Uu]nknown/)
    })

    it('refuses to plan with images through a slot that cannot see them', () => {
      assert.throws(() => planWithVision('unknown', providers), /does not support images/)
      assert.throws(() => planWithVision('chat', null), /does not support images/)
      assert.throws(() => planWithVision('primary', resolvePlanner(textOnly)), /does not support images/)
    })

    it('turns a text-only profile into OCR mode with a single click check', () => {
      const s = settle(stale, textOnly, true)
      assert.equal(s.clickCheck, 'single')
      assert.ok(s.readText && s.confirmGoal && !s.earlyPlan && !s.stepwise)
    })

    it('does not let a local profile go native', () => {
      const s = settle({ ...stale, mode: 'local' }, bare)
      assert.equal(s.clickCheck, 'single')
      assert.ok(!s.earlyPlan && !s.stepwise && !s.confirmGoal)
    })
  })
})

describe('planWithVision', () => {
  it('posts the picture only to the chosen endpoint using only that provider key', async (t) => {
    const log = []
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const text = JSON.stringify({ actions: [finish] })
      log.push({ href: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) })
      switch (new URL(url).pathname) {
        case '/v1/responses':
          return Response.json({
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
          })
        case '/v1/messages':
          return Response.json({ content: [{ type: 'text', text }] })
        case '/v1/decisions':
          return Response.json({ answers: [] })
        default:
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] })
      }
    })
    const matrix = [
      ['primary', 'https://edge.invalid/v1/responses', 'kp-31'],
      ['alternate', 'https://edge.invalid/v1/responses', 'kp-31'],
      ['deepseek', 'https://api.deepseek.com/chat/completions', 'kd-31'],
      ['chat', 'https://talk.invalid/v1/chat/completions', 'kc-31'],
      ['anthropic', 'https://api.anthropic.com/v1/messages', 'ka-31'],
      ['valen', 'https://rank.invalid/v1/decisions', 'kv-31'],
    ]
    for (const [slot, href, key] of matrix)
      for (const clickCheck of ['single', 'dual']) {
        const s = settle({ ...onDesktop, plannerSlot: slot, clickCheck })
        assert.equal(s.clickCheck, clickCheck)
        assert.equal(s.plannerSlot, slot)
        assert.ok(s.earlyPlan && s.stepwise && !s.readText)
        const provider = resolvePlanner(providers, s.plannerSlot)
        const plan = planWithVision(s.plannerSlot, provider)
        const [first] = await plan({ ...job, config: s, onEarlyAction() {} }, picture, calm)
        assert.equal(first.name, 'done')
        assert.equal(log.length, 1)
        const sent = log.pop()
        const native = slot === 'anthropic'
        assert.equal(sent.href, href)
        assert.equal(sent.headers.get('authorization'), native ? null : `Bearer ${key}`)
        assert.equal(sent.headers.get('x-api-key'), native ? key : null)
        assert.equal(sent.body.model, provider.model)
        assert.equal(sent.body.stream, slot === 'valen' ? undefined : true)
        const serialised = JSON.stringify(sent.body)
        assert.match(serialised, /WFlaMTI=/)
        assert.doesNotMatch(serialised, /k[pdacv]-31/)
      }
  })
})

describe('createVisualReviewer', () => {
  it('with DeepSeek asks for a buffered, independent mark that omits the proposed point', async (t) => {
    let payload
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      payload = JSON.parse(init.body)
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ actions: [circle] }) } }],
      })
    })
    const reviewer = createVisualReviewer(
      planWithVision('deepseek', resolvePlanner(providers, 'deepseek')),
      { ...job, config: { ...onDesktop, clickCheck: 'dual' } },
      picture,
      calm,
    )
    await reviewer(press, calm)
    assert.equal(payload.stream, undefined)
    assert.equal(payload.thinking.type, 'disabled')
    assert.ok(payload.max_tokens < 256)
    const [prompt, frame] = payload.messages.at(-1).content
    assert.equal(frame.image_url.url, picture)
    assert.equal(JSON.parse(prompt.text).requestNow, 'Mark Settings')
    assert.doesNotMatch(prompt.text, /388|602/)
  })

  it('begins an explicit step reading right away, before any click is proposed', async () => {
    const reply = Promise.withResolvers()
    const reads = []
    const marks = []
    const origin = { ...job, voice: true, history: [press], memory: ['confidential trail'] }
    const reviewer = createVisualReviewer(
      (read, frame) => {
        reads.push({ read, frame })
        return reply.promise
      },
      origin,
      picture,
      calm,
      (label) => marks.push(label),
    )
    assert.equal(reads.length, 1)
    const { read, frame } = reads[0]
    assert.equal(frame, picture)
    assert.equal(read.goal, 'Mark Settings')
    assert.ok(read.reviewing && read.config.marksOnly && !read.voice && !read.config.earlyPlan)
    assert.deepEqual(read.history, [])
    assert.deepEqual(read.memory, [])
    assert.doesNotMatch(JSON.stringify(read), /388|602|private history/)

    const pending = reviewer(press, calm)
    reply.resolve([circle, finish])
    assert.equal(await pending, undefined)
    assert.equal(reads.length, 1)
    assert.deepEqual(marks, ['visualReviewer'])
    assert.equal(origin.goal, 'Click Settings')
    assert.equal(origin.config.marksOnly, undefined)
  })

  it('waits for a proposal when not started early, and accepts one mark within tolerance', async () => {
    const acceptable = [[circle], [{ ...circle, x: press.x + 24, y: press.y - 18 }, finish]]
    for (const answer of acceptable) {
      let reads = 0
      const reviewer = createVisualReviewer(async () => (reads++, answer), job, picture)
      assert.equal(reads, 0)
      await reviewer(press, calm)
      assert.equal(reads, 1)
    }
  })

  describe('disagreement', () => {
    const unacceptable = {
      nothing: [],
      'only a finish': [finish],
      'a click instead of a mark': [press],
      'two marks': [circle, circle],
      'mark and two finishes': [circle, finish, finish],
      'mark and click': [circle, press],
      'too far left': [{ ...circle, x: press.x - 25 }],
      'too far down': [{ ...circle, y: press.y + 19 }],
      'fractional coordinate': [{ ...circle, x: 388.1 }],
    }
    for (const [title, answer] of Object.entries(unacceptable))
      it(`is raised for ${title}`, async () => {
        const reviewer = createVisualReviewer(async () => answer, job, picture)
        await assert.rejects(reviewer(press, calm), /disagree/)
      })

    it('is raised for an out-of-screen click', async () => {
      const reviewer = createVisualReviewer(async () => [{ ...circle, x: 0 }], job, picture)
      await assert.rejects(reviewer({ ...press, x: -1 }, calm), /disagree/)
    })
  })

  it('reports a failed background read generically and does not retry it', async () => {
    let reads = 0
    const reviewer = createVisualReviewer(
      async () => {
        reads++
        throw new Error('private failure')
      },
      job,
      picture,
      calm,
    )
    await tick()
    await assert.rejects(reviewer(press, calm), { message: 'Visual check incomplete. Click cancelled.' })
    assert.equal(reads, 1)
  })

  it('treats a timeout as a veto even if the read matches afterwards', async (t) => {
    const clock = new AbortController()
    const timer = t.mock.method(AbortSignal, 'timeout', () => clock.signal)
    const reviewer = createVisualReviewer(
      async () => {
        clock.abort()
        return [circle]
      },
      job,
      picture,
    )
    await assert.rejects(reviewer(press, calm), /Visual check incomplete/)
    assert.equal(timer.mock.calls[0].arguments[0], 4500)
  })

  describe('after the user cancels', () => {
    for (const early of [false, true])
      it(`ignores a late answer (${early ? 'read started early' : 'read started on demand'})`, async () => {
        const stop = new AbortController()
        const reply = Promise.withResolvers()
        let providerSignal
        const reviewer = createVisualReviewer(
          (_t, _i, signal) => {
            providerSignal = signal
            return reply.promise
          },
          job,
          picture,
          early ? stop.signal : undefined,
        )
        const pending = reviewer(press, stop.signal)
        stop.abort()
        assert.ok(providerSignal.aborted)
        reply.resolve([circle])
        await assert.rejects(pending, { name: 'AbortError' })
      })

    it('refuses an already-aborted consumer', async () => {
      const reviewer = createVisualReviewer(async () => [circle], job, picture, calm)
      await assert.rejects(reviewer(press, AbortSignal.abort()), { name: 'AbortError' })
    })
  })

  it('hands the reviewer the newest revision as well as the original request', async () => {
    const goal = { firstRequest: 'Choose Coral', revisions: ['Select Slate', 'Use Fern instead'] }
    const reviewer = createVisualReviewer(
      async (request) => {
        assert.equal(request.latestRevision, 'Use Fern instead')
        assert.equal(request.reviewing, true)
        assert.equal(request.onEarlyAction, undefined)
        return [circle]
      },
      { ...job, goal, onEarlyAction() {} },
      picture,
    )
    await reviewer(press, calm)
  })
})
