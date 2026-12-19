import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readModelConfig, describePlanners, resolvePlanner } from '../desktop/model-config.mjs'
import { sendToValen, findWithValen, planWithValen } from '../desktop/valen.mjs'
import { createOutcomeVerifier, planWithOutcomeCheck } from '../desktop/outcome-check.mjs'
import { wantsApproval } from '../core/actions.mjs'
import { TaskSession } from '../core/task-session.mjs'

const PIC = 'data:image/jpeg;base64,AAAA'
const enabled = () => readModelConfig('/missing', { VALEN_API_URL: 'https://valen.example.test' })
const slot = () => resolvePlanner(enabled(), 'valen')
const calm = () => new AbortController().signal
const reply = (answers) => async () => ({ ok: true, json: async () => ({ answers }) })

const goalDone = {
  name: 'goal_status',
  type: 'choice',
  choice: 'complete',
  probabilities: [{ value: 'complete', probability: 0.98 }],
}
const targetAnswer = (over = {}) => ({
  name: 'target',
  type: 'bbox',
  bbox: [0.2, 0.2, 0.4, 0.3],
  point: [0.3, 0.25],
  confidence: 0.92,
  ...over,
})
const intentAnswer = (choice = 'click') => ({ name: 'intent', type: 'choice', choice })
const riskAnswer = (probability) => ({ name: 'risky', type: 'predicate', probability })
const names = (actions) => actions.map((a) => a.name)

describe('Valen as an outcome verifier', () => {
  const verifier = () => createOutcomeVerifier(enabled())

  it('can finish a text-planned task from fresh visible state alone', async () => {
    const job = { goal: 'Choose Teal and call the vessel Anchor', mayVerifyOutcome: () => true }
    const visible = { theme: 'teal', title: 'Anchor' }
    let plannerSignal
    const actions = await planWithOutcomeCheck({
      verifier: verifier(),
      task: job,
      visibleState: visible,
      signal: calm(),
      plan: (signal) => {
        plannerSignal = signal
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      },
      send: async (url, init) => {
        assert.equal(url, 'https://valen.example.test/v1/decisions')
        assert.equal(init.headers.Authorization, undefined)
        assert.equal(init.redirect, 'error')
        const body = JSON.parse(init.body)
        assert.deepEqual(JSON.parse(body.input), { goal: job.goal, visibleState: visible })
        assert.deepEqual(
          body.questions.map((q) => [q.name, q.type]),
          [['goal_status', 'choice']],
        )
        return Response.json({ answers: [goalDone] })
      },
    })
    assert.deepEqual(names(actions), ['done'])
    assert.match(actions[0].text, /Valen/)
    assert.ok(plannerSignal.aborted)
  })

  const notChecked = {
    'a stale frame': [false, { title: 'Anchor' }],
    'an oversized observation': [true, { screenRows: [['z'.repeat(4000)]] }],
    'no observation': [true, null],
  }
  for (const [title, [fresh, state]] of Object.entries(notChecked))
    it(`skips verification for ${title}`, async () => {
      const wait = [{ name: 'wait', ms: 100 }]
      let sent = 0
      const actions = await planWithOutcomeCheck({
        verifier: verifier(),
        task: { goal: 'Retitle vessel', mayVerifyOutcome: () => fresh },
        visibleState: state,
        signal: calm(),
        plan: async () => wait,
        send: async () => (sent++, Response.json({ answers: [goalDone] })),
      })
      assert.deepEqual(actions, wait)
      assert.equal(sent, 0)
    })

  describe('leaves the planner in charge after', () => {
    const planned = [{ name: 'click', target: 'name' }]
    const answers = (patch) => Response.json({ answers: [{ ...goalDone, ...patch }] })
    const outcomes = {
      'an incomplete verdict': () => answers({ choice: 'incomplete' }),
      'an unknown verdict': () => answers({ choice: 'unknown' }),
      'a low-confidence verdict': () =>
        answers({ probabilities: [{ value: 'complete', probability: 0.94 }] }),
      'scores as an object': () => answers({ probabilities: { complete: 0.98 } }),
      'a score above one': () => answers({ probabilities: [{ value: 'complete', probability: 2 }] }),
      'an answer to another question': () => answers({ name: 'another_question' }),
      'an HTTP 429': () => new Response('', { status: 429 }),
    }
    for (const [title, make] of Object.entries(outcomes))
      it(title, async () => {
        let sent = 0
        const actions = await planWithOutcomeCheck({
          verifier: verifier(),
          task: { goal: 'Use Teal and set title', mayVerifyOutcome: () => true },
          visibleState: { theme: 'teal', title: 'Dawn patrol' },
          signal: calm(),
          plan: () => new Promise((resolve) => setImmediate(resolve, planned)),
          send: async () => (sent++, make()),
        })
        assert.equal(sent, 1)
        assert.deepEqual(actions, planned)
      })
  })

  it('discards a late verdict and a late plan once the task is superseded', async () => {
    const stop = new AbortController()
    let verifierSignal
    let plannerSignal
    let answerCheck
    let answerPlan
    const running = planWithOutcomeCheck({
      verifier: verifier(),
      task: { goal: 'Retitle vessel', mayVerifyOutcome: () => true },
      visibleState: { title: 'Anchor' },
      signal: stop.signal,
      plan: (signal) => {
        plannerSignal = signal
        return new Promise((resolve) => (answerPlan = resolve))
      },
      send: (_url, { signal }) => {
        verifierSignal = signal
        return new Promise((resolve) => (answerCheck = resolve))
      },
    })
    stop.abort()
    assert.ok(verifierSignal.aborted && plannerSignal.aborted)
    answerCheck(Response.json({ answers: [goalDone] }))
    answerPlan([{ name: 'click', target: 'name' }])
    await assert.rejects(running, { name: 'AbortError' })
  })
})

describe('Valen model configuration', () => {
  it('is keyless by default, normalises decision URLs and keeps its key private', () => {
    const plain = resolvePlanner(enabled(), 'valen')
    assert.equal(plain.model, 'valen-2b')
    assert.equal(plain.valenApiKey, '')
    assert.equal(plain.valenAddress.href, 'https://valen.example.test/v1/decisions')
    assert.equal(describePlanners(enabled()).valen.endpoint, 'https://valen.example.test')

    const own = readModelConfig('/missing', {
      VALEN_API_URL: '  http://127.0.0.1:9090/v1/decisions/  ',
      VALEN_MODEL: 'valen-0.5b',
      VALEN_API_KEY: 'vs-3321',
    })
    const picked = resolvePlanner(own, 'valen')
    assert.equal(picked.model, 'valen-0.5b')
    assert.equal(picked.valenApiKey, 'vs-3321')
    assert.equal(picked.valenAddress.href, 'http://127.0.0.1:9090/v1/decisions')
    assert.doesNotMatch(JSON.stringify(describePlanners(own)), /vs-3321/)
  })
})

describe('planWithValen', () => {
  it('drives a two-round session: one click, then a check that stops further clicking', async () => {
    const provider = slot()
    const done = []
    const phases = []
    let round = 0
    let hash = 'before-click'

    const session = new TaskSession(
      {
        async plan(task, signal) {
          round += 1
          task.observe({ hash })
          return planWithValen(provider, task, PIC, signal, async (_url, init) => {
            const body = JSON.parse(init.body)
            if (round === 1) {
              assert.equal(body.questions.length, 3)
              const first = {
                model: 'valen-2b',
                answers: [
                  {
                    name: 'target',
                    type: 'bbox',
                    bbox: [0.58, 0.29, 0.66, 0.37],
                    point: [0.62, 0.33],
                    confidence: 0.94,
                  },
                  { name: 'intent', type: 'choice', choice: 'click', probabilities: { click: 0.91 } },
                  { name: 'risky', type: 'predicate', probability: 0.07 },
                ],
                usage: { input_tokens: 420, output_tokens: 0 },
              }
              return { ok: true, json: async () => first }
            }
            assert.equal(body.questions.length, 1)
            assert.equal(body.questions[0].name, 'completed')
            const second = {
              model: 'valen-2b',
              answers: [{ name: 'completed', type: 'predicate', probability: 0.93 }],
            }
            return { ok: true, json: async () => second }
          })
        },
        async carryOut(action) {
          done.push(action)
          hash = 'after-click'
        },
      },
      (state) => phases.push(state),
    )
    session.config = {
      ...session.config,
      desktop: true,
      mode: 'vision',
      plannerSlot: 'valen',
      skipReview: true,
    }

    await session.startTask('Click the cog near the top edge')
    assert.equal(round, 2)
    assert.equal(done.length, 1)
    assert.deepEqual([done[0].name, done[0].x, done[0].y], ['click', 620, 330])
    assert.equal(phases.at(-1).phase, 'done')
  })

  describe('failing closed', () => {
    const plan = (goal, answers) =>
      planWithValen(slot(), { goal, config: { desktop: true } }, PIC, calm(), reply(answers))

    it('asks for review at high risk', async () => {
      const wide = { bbox: [0.3, 0.6, 0.5, 0.66], point: [0.4, 0.63], confidence: 0.88 }
      const [action] = await plan('Click Discard', [targetAnswer(wide), intentAnswer(), riskAnswer(0.93)])
      assert.equal(action.review, 'Valen · Risk 93%')
      assert.equal(wantsApproval(action, { desktop: true, skipReview: true }), true)
    })

    it('asks for review when the risk score is missing, even in fast mode', async () => {
      const wide = { bbox: [0.3, 0.6, 0.5, 0.66], point: [0.4, 0.63], confidence: 0.88 }
      const [action] = await plan('Click Confirm', [targetAnswer(wide), intentAnswer()])
      assert.equal(action.review, 'Valen · Risk unknown')
      assert.equal(wantsApproval(action, { desktop: true, skipReview: true }), true)
    })

    const badBoxes = {
      'pixel units': { bbox: [400, 500, 600, 560], point: [500, 530] },
      'inverted corners': { bbox: [0.6, 0.5, 0.4, 0.56], point: [0.5, 0.53] },
      'a NaN edge': { bbox: [0, 0, NaN, 1], point: [0.5, 0.5] },
    }
    for (const [title, box] of Object.entries(badBoxes))
      it(`ends the task on ${title}`, async () => {
        const out = await plan('Click the switch', [
          targetAnswer({ ...box, confidence: 0.95 }),
          intentAnswer(),
          riskAnswer(0.1),
        ])
        assert.deepEqual(names(out), ['done'])
      })

    it('ends the task on an unknown intent instead of guessing a click', async () => {
      const out = await plan('Take care of it', [
        targetAnswer({ bbox: [0.2, 0.2, 0.4, 0.4], point: [0.3, 0.3], confidence: 0.9 }),
        intentAnswer('unknown'),
        riskAnswer(0.1),
      ])
      assert.deepEqual(names(out), ['done'])
    })
  })

  describe('reading the goal text', () => {
    const plan = (goal, config = { desktop: true }) =>
      planWithValen(
        slot(),
        { goal, config },
        PIC,
        calm(),
        reply([targetAnswer(), intentAnswer(), riskAnswer(0.05)]),
      )

    it('makes a mark for a Chinese-style circle request despite a click intent', async () => {
      const out = await plan('Circle Anchor', { desktop: true, marksOnly: false })
      assert.equal(out[0].name, 'mark')
    })

    it('does not mistake "enter" inside "center" for a keypress', async () => {
      assert.deepEqual(names(await plan('click center "Preferences"')), ['click'])
    })

    it('extracts a quoted string containing an apostrophe', async () => {
      const out = await plan('click lookup then type "can\'t wait"')
      assert.deepEqual(names(out), ['click', 'type'])
      assert.equal(out[1].text, "can't wait")
    })

    it('extracts text inside curly quotes', async () => {
      const out = await plan('Click the lookup box and type “Teal Cove”')
      assert.deepEqual(names(out), ['click', 'type'])
      assert.equal(out[1].text, 'Teal Cove')
    })
  })
})

describe('transport helpers', () => {
  const ready = { name: 'ok', type: 'predicate', instructions: 'Is it live?' }

  it('sendToValen refuses redirects and closes the body of an error reply', async () => {
    let redirectMode
    let closed = false
    const body = new ReadableStream({
      pull: (c) => c.enqueue(new Uint8Array(10)),
      cancel: () => void (closed = true),
    })
    await assert.rejects(
      sendToValen({
        baseUrl: 'https://valen.example.test',
        text: 'Liveness poll',
        questions: [ready],
        fetcher: async (_url, init) => {
          redirectMode = init.redirect
          return new Response(body, { status: 502 })
        },
      }),
      /HTTP 502/,
    )
    assert.equal(redirectMode, 'error')
    assert.equal(closed, true)
  })

  it('sendToValen rejects a 200 reply that is not JSON', async () => {
    await assert.rejects(
      sendToValen({
        baseUrl: 'https://valen.example.test',
        text: 'Liveness poll',
        questions: [ready],
        fetcher: async () => new Response('<p>upstream error</p>', { status: 200 }),
      }),
      /invalid response/,
    )
  })

  const brokenBoxes = {
    'inverted horizontally': { bbox: [0.7, 0.1, 0.5, 0.4], point: [0.6, 0.2] },
    'zero height': { bbox: [0.1, 0.6, 0.3, 0.6], point: [0.2, 0.6] },
    'in pixels': { bbox: [300, 150, 700, 450], point: [500, 300] },
  }
  for (const [title, box] of Object.entries(brokenBoxes))
    it(`findWithValen rejects a box that is ${title}`, async () => {
      await assert.rejects(
        findWithValen({
          baseUrl: 'https://valen.example.test',
          image: PIC,
          target: 'Confirm',
          fetcher: async () => Response.json({ answers: [{ name: 'target', type: 'bbox', ...box }] }),
        }),
        /bounding box/,
      )
    })
})
