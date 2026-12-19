import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readModelConfig } from '../desktop/model-config.mjs'
import { selectJudge } from '../desktop/judge-services.mjs'
import { judgeRisk, createJudge, createClickReviewer } from '../desktop/click-judge.mjs'
import { judgeOutcomeVerifier, planWithOutcomeCheck, mustSave } from '../desktop/outcome-check.mjs'

const live = new AbortController().signal
const baseEnv = {
  BASE_URL: 'https://proxy.invalid/api/v1/responses',
  AUTH_TOKEN: 'pk-proxy-7',
  VALEN_API_URL: 'https://decide.invalid',
  VALEN_API_KEY: 'pk-first-7',
  JUDGE_BASE_URL: 'https://mine.invalid/prefix/v1',
  JUDGE_MODEL: 'mine-quick',
  JUDGE_API_KEY: 'pk-own-7',
  JEV_API_KEY: 'pk-jev-7',
  JEV_MODEL: 'jev-1.15',
}
const pick = (env) => selectJudge(readModelConfig('/missing', env))

// A choice answer in the shape the judge layer hands back after parsing.
const ballot = (name, value, probability = 0.97) => ({
  name,
  type: 'choice',
  choice: value,
  probabilities: [{ value, probability }],
})

describe('selectJudge', () => {
  const rawNegative = {
    type: 'choice',
    choice: 'incomplete',
    probabilities: { complete: 0.01, incomplete: 0.99, unknown: 0 },
  }
  const parsedNegative = {
    ...rawNegative,
    name: 'goal_status',
    probabilities: Object.entries(rawNegative.probabilities).map(([value, probability]) => ({
      value,
      probability,
    })),
  }
  const services = [
    {
      id: 'valen',
      url: 'https://decide.invalid/v1/decisions',
      model: 'valen-4b',
      key: 'pk-first-7',
    },
    {
      id: 'decisions',
      url: 'https://mine.invalid/prefix/v1/decisions',
      model: 'mine-quick',
      key: 'pk-own-7',
    },
    { id: 'jev', url: 'https://api.typesafe.ai/v1/systemone', model: 'jev-1.15', key: 'pk-jev-7' },
  ]
  for (const { id, url, model, key } of services)
    it(`${id}: uses that service's URL, model and key alone`, async () => {
      const judge = pick({ ...baseEnv, SPACEDIVE_CLICK_JUDGE: id })
      assert.ok(!JSON.stringify(judge).includes('pk-'))
      const verdict = await judgeOutcomeVerifier(judge).decide(
        { goal: 'Choose teal', visibleState: { selection: 'Coral' } },
        live,
        async (target, init) => {
          assert.equal(target, url)
          assert.equal(init.headers.Authorization, `Bearer ${key}`)
          assert.equal(init.redirect, 'error')
          assert.equal(JSON.parse(init.body).model, model)
          assert.ok(!init.body.includes('pk-'))
          return Response.json({ answers: id === 'jev' ? { goal_status: rawNegative } : [parsedNegative] })
        },
      )
      assert.equal(verdict.choice, 'incomplete')
      assert.equal(verdict.probability, 0.99)
    })

  it('refuses unknown profiles instead of falling back to another service', () => {
    for (const id of ['proxy', 'decisions', 'jev', 'planner', 'constructor'])
      assert.equal(pick({ SPACEDIVE_CLICK_JUDGE: id, OPENAI_API_KEY: 'stray-key' }), null, id)
  })

  it('stays off without a Valen server address and tolerates an unrelated bad URL', () => {
    assert.equal(
      pick({ ...baseEnv, JUDGE_BASE_URL: 'invalid', SPACEDIVE_CLICK_JUDGE: 'valen' }).name,
      'Valen',
    )
    assert.equal(pick({}), null)
    assert.equal(readModelConfig('/missing', {}).valenAddress, null)
    assert.equal(pick({ SPACEDIVE_CLICK_JUDGE: 'valen' }), null)
  })

  it('detects whether the goal itself demands saving', () => {
    assert.equal(mustSave('hold off on saving for now'), false)
    assert.equal(mustSave('Save every entry'), true)
  })
})

describe('risk votes', () => {
  it('treats two certain, conflicting votes as unknown', async () => {
    const quarrel = {
      async query() {
        return {
          answers: [
            {
              name: 'risk',
              type: 'choice',
              choice: 'low',
              probabilities: [
                { value: 'low', probability: 1 },
                { value: 'needs_review', probability: 1 },
              ],
            },
          ],
        }
      },
    }
    const verdict = await judgeRisk(createJudge(quarrel), {
      action: { name: 'click', x: 44, y: 61 },
      scene: { state: {}, frame: 'frame' },
      signal: live,
    })
    assert.equal(verdict, 'unknown')
  })
})

describe('click reviewer', () => {
  const region = {
    type: 'bbox',
    name: 'target_bbox',
    bbox: [0.52, 0.201, 0.668, 0.249],
    point: [0.594, 0.225],
    confidence: 0.96,
  }
  const click = { x: 560, y: 225 }
  const view = { goal: 'Click on Notifications', landmarks: [click, { x: 560, y: 262 }] }
  const noFallback = () => assert.fail('the fallback must not run')
  const mismatch = /disagree|does not match/

  it('starts a single independent read at creation and keeps it private to its own abort signal', async () => {
    let reads = 0
    const reader = async ({ input, image }) => {
      reads += 1
      assert.equal(input.point, null)
      assert.equal(image, 'clean')
      return [region]
    }
    const reviewer = createClickReviewer(reader, view, 'clean', null, noFallback, null, live)
    assert.equal(reads, 1)
    await reviewer(click, live)
    assert.equal(reads, 1)

    const own = new AbortController()
    const doomed = createClickReviewer(reader, view, 'clean', null, noFallback, null, own.signal)
    own.abort()
    await assert.rejects(doomed(click, live), { name: 'AbortError' })
  })

  it('accepts a row box for one nearby landmark but rejects every other pairing', async () => {
    const build = (v, box) => createClickReviewer(async () => [box], v, 'plain', null, noFallback)
    await build(view, region)(click, live)
    await assert.rejects(build(view, region)({ ...click, x: 564 }, live), mismatch)
    await assert.rejects(
      build({ ...view, landmarks: [click, { x: 642, y: 230 }] }, region)(click, live),
      mismatch,
    )
    await assert.rejects(build(view, { ...region, confidence: 0.77 })(click, live), mismatch)
    await assert.rejects(build(view, { ...region, bbox: [0, 0, 1, 1] })(click, live), mismatch)
  })

  it('prepares risk only for the very same click, focus and frame while its step is live', async () => {
    const stop = new AbortController()
    const asked = []
    const reviewer = createClickReviewer(
      async ({ questions, input }) => {
        asked.push(questions[0].name)
        if (questions[0].name === 'target_bbox') return [region]
        assert.deepEqual(input.proposed_action.point, [0.56, 0.225])
        return [ballot('risk', 'low')]
      },
      { ...view, unit: true },
      'plain',
      null,
      noFallback,
      null,
      stop.signal,
    )
    await new Promise((done) => setImmediate(done))
    assert.deepEqual(asked, ['target_bbox', 'risk'])

    const action = { name: 'click', ...click }
    const scene = { frame: 'plain', state: {} }
    await reviewer(action, live)
    assert.equal(await reviewer.preparedRisk(action, scene), 'low')
    const mismatches = [
      [action, { ...scene, frame: 'changed' }],
      [action, { ...scene, state: { targetInFocus: 'Send' } }],
      [{ ...action, x: 71 }, scene],
      [{ ...action, name: 'double_click' }, scene],
    ]
    for (const [a, s] of mismatches) assert.equal(reviewer.preparedRisk(a, s), undefined)
    stop.abort()
    assert.equal(reviewer.preparedRisk(action, scene), undefined)
  })
})

describe('outcome check with native verdicts', () => {
  const needsConfirm = /Could not (?:confirm|verify)|uncertain|unverified/

  it('asks for step and goal in one request and lets a failed step override a positive goal', async () => {
    const requests = []
    const feedbacks = []
    const verifier = judgeOutcomeVerifier({
      async query(request) {
        requests.push(request)
        return { answers: [ballot('goal_status', 'complete'), ballot('step_done', 'not_applied')] }
      },
    })
    const effect = 'Notifications is chosen'
    await assert.rejects(
      planWithOutcomeCheck({
        verifier,
        task: { goal: 'Click on Notifications', mayVerifyOutcome: () => true },
        visibleState: {},
        image: 'later',
        signal: live,
        outcome: { observation: { expected_effect: effect }, effect },
        async plan(_first, feedback) {
          feedbacks.push(feedback)
          return [{ name: 'done' }]
        },
      }),
      needsConfirm,
    )
    assert.deepEqual(feedbacks, [undefined, { result: 'not_applied', wantedEffect: effect }])
    assert.equal(requests.length, 1)
    assert.equal(requests[0].image, 'later')
    assert.deepEqual(
      requests[0].questions.map((q) => q.name),
      ['goal_status', 'step_done'],
    )
  })

  it('for a pending save only asks about the last step and disregards a goal vote', async () => {
    const asked = []
    const verifier = judgeOutcomeVerifier({
      async query(request) {
        asked.push(request.questions.map((q) => q.name))
        return { answers: [ballot('goal_status', 'complete'), ballot('step_done', 'applied')] }
      },
    })
    await assert.rejects(
      planWithOutcomeCheck({
        verifier,
        task: { goal: 'Save the report', mayVerifyOutcome: () => true },
        signal: live,
        visibleState: { screenRows: [['Save report']] },
        outcome: { observation: { expected_effect: 'Subject entered' } },
        plan: async () => [{ name: 'done' }],
      }),
      needsConfirm,
    )
    assert.deepEqual(asked, [['step_done']])
  })
})
