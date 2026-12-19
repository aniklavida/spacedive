import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { TripRecorder } from '../core/trip-recorder.mjs'
import { textTarget } from '../core/actions.mjs'
import { readModelConfig } from '../desktop/model-config.mjs'
import { createOutcomeVerifier, planWithOutcomeCheck } from '../desktop/outcome-check.mjs'
import { flightGoal, flightGoalMet, freshFlight } from '../core/flight-state.mjs'

const never = () => new AbortController().signal
const eager = () => true

describe('Jev-backed verification', () => {
  const jevConfig = (extra = {}) =>
    readModelConfig('/missing', {
      SPACEDIVE_OUTCOME_JUDGE: 'jev',
      TYPESAFE_API_KEY: 'jev-k-41',
      ...extra,
    })

  it('sends goal and evidence with its own key and ends the run when the goal is met', async () => {
    const verifier = createOutcomeVerifier(
      jevConfig({ VALEN_API_KEY: 'valen-k-41', OPENAI_API_KEY: 'plan-k-41' }),
    )
    const goal = {
      firstRequest: 'Select Mint and rename the file to Ledger.',
      revisions: ['Select Plum instead. Keep the requested name.'],
    }
    const onScreen = { theme: 'Plum', title: 'Ledger' }
    let wire
    let plannerSignal
    const result = await planWithOutcomeCheck({
      verifier,
      task: { goal, mayVerifyOutcome: eager },
      visibleState: onScreen,
      signal: never(),
      plan: (signal) => {
        plannerSignal = signal
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      },
      send: async (url, init) => {
        wire = { url, init }
        return Response.json({
          answers: { goal_status: { type: 'choice', choice: 'complete', probabilities: { complete: 0.97 } } },
        })
      },
    })
    assert.equal(verifier.endpoint, 'https://api.typesafe.ai')
    assert.equal(wire.url, 'https://api.typesafe.ai/v1/systemone')
    assert.equal(wire.init.headers.Authorization, 'Bearer jev-k-41')
    assert.equal(wire.init.redirect, 'error')
    const payload = JSON.parse(wire.init.body)
    assert.equal(payload.model, 'jev-latest')
    assert.deepEqual(payload.state, { text: JSON.stringify(goal), context: onScreen })
    assert.match(
      payload.questions.goal_status.instructions,
      /Later revisions replace conflicting requirements/,
    )
    assert.deepEqual(Object.keys(payload.questions.goal_status.criteria), [
      'complete',
      'incomplete',
      'unknown',
    ])
    assert.deepEqual(result, [{ name: 'done', text: 'Jev verified the goal on screen.' }])
    assert.ok(plannerSignal.aborted)
  })

  it('closes the body on an HTTP failure and falls back to the planner on bad evidence', async () => {
    const verifier = createOutcomeVerifier(jevConfig())
    const job = { goal: 'Click Apply', mayVerifyOutcome: eager }
    const state = { screen: 'inbox' }
    let closed = 0
    const broken = () =>
      new Response(
        new ReadableStream({
          cancel() {
            closed += 1
            throw new Error('connection closed')
          },
        }),
        { status: 503 },
      )
    await assert.rejects(
      verifier.decide({ goal: job.goal, visibleState: state }, never(), broken),
      /HTTP 503/,
    )
    assert.equal(closed, 1)

    const fallback = [{ name: 'click', x: 140, y: 75 }]
    const badReplies = [
      broken,
      () => new Response('invalid-json'),
      () =>
        Response.json({
          answers: {
            goal_status: { type: 'choice', choice: 'complete', probabilities: { complete: '0.97' } },
          },
        }),
    ]
    for (const send of badReplies) {
      const got = await planWithOutcomeCheck({
        verifier,
        task: job,
        visibleState: state,
        signal: never(),
        send,
        plan: () => new Promise((resolve) => setImmediate(() => resolve(fallback))),
      })
      assert.deepEqual(got, fallback)
    }
    assert.equal(closed, 2)
  })

  it('is unavailable when Jev is chosen without its key', () => {
    const config = readModelConfig('/missing', {
      SPACEDIVE_OUTCOME_JUDGE: 'jev',
      VALEN_API_KEY: 'valen-k-41',
    })
    assert.equal(createOutcomeVerifier(config), null)
  })
})

describe('cancellation', () => {
  it('does not let a late "complete" end an aborted run', async () => {
    const stop = new AbortController()
    const planner = Promise.withResolvers()
    const judge = Promise.withResolvers()
    const running = planWithOutcomeCheck({
      task: { goal: 'Choose Teal', mayVerifyOutcome: eager },
      visibleState: { theme: 'Teal' },
      signal: stop.signal,
      plan: () => planner.promise,
      verifier: { name: 'Jev', decide: () => judge.promise },
    })
    stop.abort()
    judge.resolve({ choice: 'complete', probability: 0.97 })
    planner.resolve([{ name: 'done', text: 'Stale planner finished' }])
    await assert.rejects(running, { name: 'AbortError' })
  })
})

describe('OCR save handling', () => {
  it('needs a performed save and a fresh receipt before finishing early', async () => {
    const goal = 'Enter the client name, press Save report, then confirm the receipt.'
    const stall = [{ name: 'wait', ms: 100 }]
    const oldReceipt = ['Previous report saved · Birch']
    const typed = { name: 'type', text: 'Birch' }
    const saved = { name: 'click', [textTarget]: 'Save report' }
    const verifier = createOutcomeVerifier(
      readModelConfig('/missing', { VALEN_API_URL: 'https://valen.example.test', VALEN_MODEL: 'valen-4b' }),
    )
    const trip = new TripRecorder()
    let queries = 0
    let planner = async () => stall

    const look = (history, rows, changed = true) =>
      planWithOutcomeCheck({
        task: { goal, activity: trip, history, mayVerifyOutcome: () => changed },
        visibleState: { screenRows: rows },
        verifier,
        signal: never(),
        plan: planner,
        send: async (_url, { body }) => {
          queries += 1
          const sent = JSON.parse(body)
          assert.equal(sent.model, 'valen-4b')
          assert.match(sent.questions[0].instructions, /explicit confirmation for the current item/)
          return Response.json({
            answers: [
              {
                name: 'goal_status',
                type: 'choice',
                choice: 'complete',
                probabilities: [{ value: 'complete', probability: 0.97 }],
              },
            ],
          })
        },
      })

    assert.deepEqual(await look([], [['Save report'], oldReceipt], false), stall)
    assert.deepEqual(await look([typed], [['Birch', 'Save report'], oldReceipt]), stall)
    assert.deepEqual(await look([typed, saved], [oldReceipt, ['Report not saved']]), stall)
    assert.equal(queries, 0)

    planner = async () => {
      throw new Error('planner offline')
    }
    const finished = await look([typed, saved], [oldReceipt, ['Report RN-907 saved · Birch']])
    assert.equal(finished[0].name, 'done')
    assert.equal(queries, 1)

    planner = async () => stall
    const edited = [typed, saved, { name: 'type', text: 'Maple' }]
    assert.deepEqual(await look(edited, [['Maple', 'Save report'], oldReceipt]), stall)
    assert.equal(queries, 1)
  })

  it('lets a later "do not save" revision replace the first request', async () => {
    const actions = await planWithOutcomeCheck({
      task: {
        goal: {
          firstRequest: 'Enter the client and save the report.',
          revisions: ['Leave the edits in place without saving.'],
        },
        history: [{ name: 'type', text: 'Birch' }],
        mayVerifyOutcome: eager,
      },
      visibleState: { screenRows: [['Client', 'Birch'], ['Report not saved']] },
      signal: never(),
      verifier: { name: 'Valen', decide: async () => ({ choice: 'complete', probability: 0.97 }) },
      plan: async () => {
        throw new Error('planner offline')
      },
    })
    assert.equal(actions[0].name, 'done')
  })
})

describe('local goal checks', () => {
  it('requires the target beacon state plus any field the user asked to keep', () => {
    const start = { ...freshFlight, selected: 'jungle', shipName: 'Solstice', beaconOn: true }
    const goal = flightGoal('Turn off the beacon. Keep the current name and world.', start)
    assert.deepEqual(goal.expected, { beaconOn: false, selected: 'jungle', shipName: 'Solstice' })
    const checks = [
      [start, false],
      [{ ...start, beaconOn: false, shipName: 'Another title' }, false],
      [{ ...start, beaconOn: false, selected: 'ocean' }, false],
      [{ ...start, beaconOn: false }, true],
    ]
    for (const [state, met] of checks) assert.equal(flightGoalMet(goal, state), met)

    assert.deepEqual(flightGoal('Please light the beacon.', start)?.expected, { beaconOn: true })
    const compound = [
      'Reset the flight and then light the beacon',
      'Turn off the beacon if the name is Solstice',
      'Name the ship “light the beacon”',
    ]
    for (const text of compound) assert.equal(flightGoal(text, start), null, text)
  })

  it('needs a new reset count and every default, annotations included, for a reset goal', () => {
    const goal = flightGoal('Reset the flight to its default state using the Start over button.', {
      ...freshFlight,
      resetCount: 2,
    })
    assert.ok(!flightGoalMet(goal, { ...freshFlight, resetCount: 2 }))
    assert.ok(!flightGoalMet(goal, { ...freshFlight, resetCount: '3' }))
    assert.ok(!flightGoalMet(goal, { ...freshFlight, hasMarks: true, resetCount: 3 }))
    assert.ok(flightGoalMet(goal, { ...freshFlight, resetCount: 3 }))
  })

  it('skips the remote judge for a trusted canvas result and finishes only on fresh evidence', async () => {
    const stall = [{ name: 'wait', ms: 100 }]
    let plannerRuns = 0
    const shared = {
      verifier: { decide: () => assert.fail('a locally checkable goal must not reach the provider') },
      visibleState: { beaconOn: false },
      signal: never(),
      plan: async () => {
        plannerRuns += 1
        return stall
      },
    }
    const job = { goal: 'Switch the lamp off', mayVerifyOutcome: eager }

    const finished = await planWithOutcomeCheck({ ...shared, task: job, localDone: true })
    assert.equal(finished[0].name, 'done')
    assert.equal(plannerRuns, 0)

    const idle = { ...job, history: [], mayVerifyOutcome: () => false }
    assert.deepEqual(await planWithOutcomeCheck({ ...shared, task: idle, localDone: true }), finished)
    assert.equal(plannerRuns, 0)

    assert.deepEqual(await planWithOutcomeCheck({ ...shared, task: job, localDone: false }), stall)
    const stale = { ...job, history: [{ name: 'click' }], mayVerifyOutcome: () => false }
    assert.deepEqual(await planWithOutcomeCheck({ ...shared, task: stale, localDone: true }), stall)
  })
})

describe('planner failure', () => {
  const oops = new Error('planner offline')
  const base = {
    task: { goal: 'Rename the vessel', mayVerifyOutcome: eager },
    visibleState: { title: 'Ledger' },
    plan: async () => {
      throw oops
    },
  }
  const verifierSaying = (choice) => ({
    name: 'Jev',
    async decide() {
      await new Promise((resume) => setImmediate(resume))
      return { choice, probability: 0.96 }
    },
  })

  it('is covered by a usable "complete" verdict', async () => {
    const result = await planWithOutcomeCheck({
      ...base,
      signal: never(),
      verifier: verifierSaying('complete'),
    })
    assert.equal(result[0].name, 'done')
  })

  it('is rethrown when the verdict is "unknown"', async () => {
    await assert.rejects(
      planWithOutcomeCheck({ ...base, signal: never(), verifier: verifierSaying('unknown') }),
      oops,
    )
  })
})
