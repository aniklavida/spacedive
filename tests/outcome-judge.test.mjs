import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { PlanTurn } from '../core/plan-turn.mjs'
import { planWithOutcomeCheck, mustSave } from '../desktop/outcome-check.mjs'

const FINISH = [{ name: 'done', text: 'Theme and caption changed.' }]
const FOLLOW_UP = [{ name: 'click', x: 655, y: 340 }]
const WANTED = 'The panel shows Cobalt.'
const baseJob = {
  goal: 'Choose Cobalt and edit the caption.',
  history: [{ name: 'click', x: 90, y: 340 }],
  mayVerifyOutcome: () => true,
}
const YES = { choice: 'complete', probability: 0.97 }
const NO = { choice: 'incomplete', probability: 0.97 }
const UNVERIFIED = /Could not (?:confirm|verify)|uncertain|unverified/
const stepFeedback = { result: 'not_applied', wantedEffect: WANTED }
const pendingUntilAborted = (signal) =>
  new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
const afterTicks = async (n = 2) => {
  for (let i = 0; i < n; i++) await tick()
}

// Runs the checker with sensible defaults; each test overrides what it cares about.
function run(over = {}) {
  const { step = Promise.resolve('applied'), decide = async () => YES, ...rest } = over
  return planWithOutcomeCheck({
    task: baseJob,
    signal: new AbortController().signal,
    image: 'snap',
    visibleState: { theme: 'Cobalt' },
    outcome: { step, effect: WANTED },
    plan: async () => FINISH,
    verifier: { name: 'Valen', decide },
    ...rest,
  })
}

describe('planner and goal verdict racing', () => {
  it('holds a quick planner "done" until a slow goal check says incomplete, then re-plans once', async () => {
    const verdict = Promise.withResolvers()
    const advice = []
    const running = run({
      decide: () => verdict.promise,
      plan: async (_signal, hint) => {
        advice.push(hint)
        return hint ? FOLLOW_UP : FINISH
      },
    })
    await tick()
    assert.deepEqual(advice, [undefined])
    verdict.resolve(NO)
    assert.deepEqual(await running, FOLLOW_UP)
    assert.deepEqual(advice, [undefined, { result: 'incomplete' }])
  })

  it('lets a verified goal cancel a slow planner once the step result agrees', async () => {
    const stepResult = Promise.withResolvers()
    let plannerSignal
    const running = run({
      step: stepResult.promise,
      plan: (signal) => {
        plannerSignal = signal
        return pendingUntilAborted(signal)
      },
    })
    await tick()
    assert.equal(plannerSignal.aborted, false)
    stepResult.resolve('applied')
    const [finish] = await running
    assert.match(finish.text, /Valen/)
    assert.equal(plannerSignal.aborted, true)
  })

  it('does not hold a valid next action for goal verification', async () => {
    let checkSignal
    const result = await run({
      plan: async () => FOLLOW_UP,
      decide: (_evidence, signal) => {
        checkSignal = signal
        return pendingUntilAborted(signal)
      },
    })
    assert.deepEqual(result, FOLLOW_UP)
    assert.equal(checkSignal.aborted, true)
  })
})

describe('failed step handling', () => {
  it('overrides a fast "complete" goal even when the planner also claims success', async () => {
    const stepResult = Promise.withResolvers()
    const hints = []
    const running = run({
      step: stepResult.promise,
      plan: async (_signal, hint) => {
        hints.push(hint)
        return FINISH
      },
    })
    await tick()
    stepResult.resolve('not_applied')
    await assert.rejects(running, UNVERIFIED)
    assert.deepEqual(hints, [undefined, stepFeedback])
  })

  it('blocks the quick goal fallback when the planner itself fails', async () => {
    const boom = new Error('planner offline')
    await assert.rejects(
      run({
        step: Promise.resolve('not_applied'),
        plan: async () => {
          throw boom
        },
      }),
      boom,
    )
  })

  it('stops even an independent click and asks for one correction', async () => {
    const hints = []
    const fixed = [{ ...FOLLOW_UP[0], x: 470 }]
    const result = await run({
      outcome: { observation: { expected_effect: WANTED }, effect: WANTED },
      decide: async () => ({ ...YES, step: 'not_applied' }),
      plan: async (_signal, hint) => {
        hints.push(hint)
        return hint ? fixed : FOLLOW_UP
      },
    })
    assert.deepEqual(hints, [undefined, stepFeedback])
    assert.deepEqual(result, fixed)
  })

  it('keeps a repeated click waiting for a late verdict so it cannot bypass a failed step', async () => {
    const lateVerdict = Promise.withResolvers()
    const reached = Promise.withResolvers()
    const running = run({
      task: {
        ...baseJob,
        requireNextStep: () => {
          reached.resolve()
          throw new Error('duplicate press')
        },
      },
      outcome: { observation: { expected_effect: WANTED }, effect: WANTED },
      decide: () => lateVerdict.promise,
      plan: async () => FOLLOW_UP,
    })
    await reached.promise
    lateVerdict.resolve({ ...YES, step: 'not_applied' })
    await assert.rejects(running, /duplicate press/)
  })

  const cases = [
    ['an unchanged screen', { mayVerifyOutcome: () => false }],
    ['an unconfirmed save', { goal: 'Save the memo' }],
  ]
  for (const [label, override] of cases)
    it(`holds a lone click for the step result after ${label}`, async () => {
      const stepResult = Promise.withResolvers()
      const hints = []
      let settled = false
      const running = run({
        task: { ...baseJob, ...override },
        step: stepResult.promise,
        decide: async () => NO,
        plan: async (_signal, hint) => {
          hints.push(hint)
          return hint ? [{ ...FOLLOW_UP[0], x: 585 }] : FOLLOW_UP
        },
      })
      running.then(() => (settled = true))
      await afterTicks()
      assert.equal(settled, false)
      stepResult.resolve('not_applied')
      assert.equal((await running)[0].x, 585)
      assert.deepEqual(hints, [undefined, stepFeedback])
    })
})

describe('unverified native outcomes', () => {
  it('never end the task as a success', async () => {
    const weakJudges = [
      async () => ({ choice: 'unknown', probability: 0.97 }),
      async () => ({ choice: 'complete', probability: 0.94 }),
      async () => {
        throw new DOMException('Timed out', 'TimeoutError')
      },
    ]
    for (const decide of weakJudges)
      await assert.rejects(
        run({ decide, plan: async () => [{ name: 'wait', ms: 100 }, ...FINISH] }),
        UNVERIFIED,
      )

    await assert.rejects(run({ task: { ...baseJob, mayVerifyOutcome: () => false } }), UNVERIFIED)
    await assert.rejects(
      run({
        task: { ...baseJob, goal: 'Save the memo' },
        visibleState: { screenRows: [['Save memo'], ['Memo not saved']] },
      }),
      UNVERIFIED,
    )
    assert.equal(
      mustSave({ firstRequest: 'Save the memo', revisions: ['Only fill it in, do not save yet'] }),
      false,
    )
  })

  it('let the planner answer questions that need no input, even without the optional verifier', async () => {
    const reply = [{ name: 'done', text: 'Cobalt is chosen.' }]
    const question = { goal: 'Which theme is chosen?', history: [], mayVerifyOutcome: () => false }
    assert.deepEqual(await run({ outcome: undefined, task: question, plan: async () => reply }), reply)
    assert.deepEqual(await run({ outcome: undefined, image: undefined, decide: async () => NO }), FINISH)
  })
})

describe('one retry with a fresh frame', () => {
  for (const recovers of [false, true])
    it(
      recovers
        ? 'resolves a contradiction once the new frame agrees'
        : 'fails when the new frame still disagrees',
      async () => {
        const seen = []
        const decide = async ({ image }) => {
          seen.push(image)
          return image === 'newer' && recovers ? YES : NO
        }
        const retry = async (signal, hint) => {
          assert.equal(hint.result, 'incomplete')
          return run({
            signal,
            decide,
            image: 'newer',
            outcome: {
              retried: true,
              step: Promise.resolve('applied'),
              retry: () => assert.fail('only one new frame is allowed'),
            },
          })
        }
        const running = run({
          decide,
          image: 'earlier',
          outcome: { retry, step: Promise.resolve('applied') },
        })
        if (recovers) assert.equal((await running)[0].name, 'done')
        else await assert.rejects(running, UNVERIFIED)
        assert.deepEqual(seen, ['earlier', 'newer'])
      },
    )
})

describe('proposals while the step verdict is pending', () => {
  // The step and goal questions share a request; skipping a slow vote for an
  // independent proposal must not loosen the final guard.
  for (const proposal of [FOLLOW_UP[0], { name: 'scroll', dy: 320 }])
    it(`a fresh lone ${proposal.name} goes on to session review`, async () => {
      let seenByGuard
      let checkSignal
      const verdict = Promise.withResolvers()
      const result = await run({
        task: { ...baseJob, requireNextStep: (p) => void (seenByGuard = p) },
        outcome: { observation: { expected_effect: WANTED }, effect: WANTED },
        decide: (_input, signal) => {
          checkSignal = signal
          return verdict.promise
        },
        plan: async () => [proposal],
      })
      assert.deepEqual(result, [proposal])
      assert.equal(seenByGuard, proposal)
      assert.equal(checkSignal.aborted, true)
      verdict.resolve({ ...NO, step: 'not_applied' })
    })

  const dependent = [
    FINISH,
    [{ ...FOLLOW_UP[0], review: 'Approve this edit' }],
    [{ name: 'key', key: 'primary+p' }],
    [{ name: 'type', text: 'Memo' }],
    [...FOLLOW_UP, { name: 'type', text: 'Memo' }],
  ]
  for (const proposal of dependent)
    it(`${proposal.map((a) => a.name).join(' + ')} waits for the step result`, async () => {
      const stepResult = Promise.withResolvers()
      let asked = false
      let settled = false
      const running = run({
        step: stepResult.promise,
        decide: async () => (proposal === FINISH ? YES : NO),
        plan: async () => {
          asked = true
          return proposal
        },
      })
      running.then(() => (settled = true))
      await afterTicks()
      assert.equal(asked, true)
      assert.equal(settled, false)
      stepResult.resolve('applied')
      assert.equal((await running)[0].name, proposal[0].name)
    })

  it('ignores a late step and a stale vote when the dependent plan was interrupted', async () => {
    const interrupt = new AbortController()
    const verdict = Promise.withResolvers()
    let checkSignal
    const running = run({
      signal: interrupt.signal,
      outcome: { observation: { expected_effect: WANTED }, effect: WANTED },
      decide: (_input, signal) => {
        checkSignal = signal
        return verdict.promise
      },
      plan: async (_signal, hint) => {
        assert.equal(hint, undefined)
        return [{ name: 'type', text: 'Memo' }]
      },
    })
    await tick()
    interrupt.abort(new Error('superseded'))
    assert.equal(checkSignal.aborted, true)
    verdict.resolve({ ...YES, step: 'not_applied' })
    await assert.rejects(running, /superseded/)
  })

  it('cannot let a first streamed click skip a failed step while an edit is outstanding', async () => {
    const parent = new AbortController()
    const turn = new PlanTurn(parent.signal)
    const tail = Promise.withResolvers()
    const stepResult = Promise.withResolvers()
    const fixed = [{ ...FOLLOW_UP[0], x: 470 }]
    const running = run({
      task: { ...baseJob, matchesDraft: (actions) => turn.matchesEarly(actions) },
      step: stepResult.promise,
      decide: async () => NO,
      plan: (signal, hint) => {
        if (hint) return Promise.resolve(fixed)
        return turn.stream(
          async (emit) => {
            emit(FOLLOW_UP[0], 0)
            await tail.promise
            const typing = { name: 'type', text: 'Memo' }
            emit(typing, 1)
            return [FOLLOW_UP[0], typing]
          },
          signal,
          true,
        )
      },
    })
    await afterTicks()
    tail.resolve()
    await tick()
    stepResult.resolve('not_applied')
    const final = await running
    turn.select(final)
    assert.deepEqual(final, fixed)
    assert.equal(turn.streaming, false)
    turn.abort()
  })
})
