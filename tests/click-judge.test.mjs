import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { SpeechTurns } from '../desktop/speech-turns.mjs'
import {
  listSelectionHolds,
  createJudge,
  buildQuestion,
  createClickReviewer,
  judgeRoute,
  readVerdict,
} from '../desktop/click-judge.mjs'
import { TaskSession, defaultSettings } from '../core/task-session.mjs'

const { signal: calm } = new AbortController()
const target1 = { name: 'click', x: 310, y: 260, wantedEffect: 'The draft opens.' }
const MISMATCH = /disagree|does not match/

// One parsed "choice" answer in the shape the judge layer returns.
const vote = (name, picked, probability = 0.99) => ({
  name,
  type: 'choice',
  choice: picked,
  probabilities: [{ value: picked, probability }],
})
const boxVote = (confidence = 0.93) => ({
  name: 'target_bbox',
  type: 'bbox',
  confidence,
  bbox: [0.27, 0.24, 0.35, 0.28],
  point: [0.31, 0.26],
})
const abortOnSignal = (signal) =>
  new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))

describe('judge basics', () => {
  it('returns nothing when the service is unreachable, and "unknown" for unusable votes', async () => {
    const question = buildQuestion('risk')
    const judge = createJudge({ valenAddress: 'http://localhost/v1/decisions' }, async () => {
      throw new Error('unavailable')
    })
    assert.deepEqual(await judge({ input: { action: 'Enter' }, questions: [question], signal: calm }), [])
    const unusable = [
      vote('risk', 'authorization'),
      vote('risk', 'low', 2),
      { ...vote('risk', 'low'), probabilities: [null] },
    ]
    for (const v of unusable) assert.equal(readVerdict([v], question), 'unknown')
  })

  it('maps addressee/completeness hints onto a route only on an explicit gesture', () => {
    const unsure = { addressed: 'unknown', complete: 'ready', route: 'start' }
    assert.equal(judgeRoute(unsure, {}), 'unknown')
    assert.equal(judgeRoute(unsure, { justOpenedMic: true }), 'start')
    assert.equal(judgeRoute(unsure, { saidCorrection: true }), 'revise')
    assert.equal(judgeRoute({ ...unsure, addressed: 'background' }, { justOpenedMic: true }), 'background')
    assert.equal(judgeRoute({ ...unsure, complete: 'wait' }, { saidCorrection: true }), 'unknown')
  })
})

describe('listSelectionHolds', () => {
  const base = { action: target1, label: 'Owner', frame: 'newest', signal: calm }

  const rows = [
    ['bottom', 0.98, true],
    ['bottom', 0.74, false],
    ['bottom', 0.8201, false],
    ['top', 0.99, false],
    ['unknown', 0.99, false],
  ]
  for (const [pick, p, expected] of rows)
    it(`${pick} at ${p} gives ${expected}`, async () => {
      const judge = async ({ questions, input, image }) => {
        assert.equal(questions.length, 1)
        assert.equal(questions[0].name, 'selection')
        assert.deepEqual(input, { target_label: 'Owner' })
        assert.equal(image, 'newest')
        return [vote('selection', pick, p)]
      }
      assert.equal(await listSelectionHolds(judge, base), expected)
    })

  it('does not even ask without a label, a frame or a click', async () => {
    const forbidden = () => assert.fail('nothing should be asked')
    for (const missing of [{ label: '' }, { frame: null }, { action: { name: 'type' } }])
      assert.ok(!(await listSelectionHolds(forbidden, { ...base, ...missing })))
  })

  it('throws AbortError if cancelled while waiting', async () => {
    const stop = new AbortController()
    await assert.rejects(
      listSelectionHolds(
        async () => {
          stop.abort()
          return [vote('selection', 'bottom')]
        },
        { ...base, signal: stop.signal },
      ),
      { name: 'AbortError' },
    )
  })
})

describe('click reviewer: label matching', () => {
  it('cannot choose between duplicate labels of an unqualified request, however many candidates', async () => {
    const ocr = [
      { text: 'Store', x: target1.x, y: target1.y },
      ...Array.from({ length: 40 }, (_, i) => ({ text: `Line ${i}`, x: 30, y: i * 20 })),
      { text: ' ＳＴＯＲＥ ', x: 640, y: 520 },
    ]
    let asked = 0
    const judge = async () => {
      asked += 1
      return [vote('target', 'ocr-0')]
    }
    for (const goal of ['Click Store', 'Click the Store button']) {
      const reviewer = createClickReviewer(
        judge,
        { goal },
        'shot',
        {},
        () => assert.fail('no click from ambiguity'),
        ocr,
      )
      await assert.rejects(reviewer(target1, calm), MISMATCH)
    }
    assert.equal(asked, 0)
  })

  it('can tell duplicates apart by pane, but still wants the coordinates to agree', async () => {
    const job = { goal: 'Click Store in the left pane' }
    const ocr = [
      { text: 'Store', x: target1.x, y: target1.y },
      { text: 'Store', x: 640, y: 520 },
    ]
    const noFallback = () => assert.fail('a decisive target needs no visual fallback')
    const reviewerFor = (pick) =>
      createClickReviewer(async () => [vote('target', pick)], job, 'shot', {}, noFallback, ocr)
    await reviewerFor('ocr-0')(target1, calm)
    for (const pick of ['ambiguous', 'ocr-1'])
      await assert.rejects(reviewerFor(pick)(target1, calm), MISMATCH)
  })

  it('vetoes repeated OCR labels and neighbouring landmarks for a typed-tag click', async () => {
    const judge = async () => [{ ...boxVote(0.75), bbox: [0.27, 0.24, 0.35, 0.28], point: [0.31, 0.26] }]
    const reviewerFor = (ocr, landmarks) =>
      createClickReviewer(
        judge,
        {
          goal: 'Click Summary',
          streamLabel: true,
          label: 'Summary',
          landmarks,
          tagLabels: Promise.resolve(ocr),
        },
        'shot',
        null,
        () => assert.fail('no fallback on ambiguity'),
      )
    await assert.rejects(
      reviewerFor([{ text: 'Summary' }, { text: ' summary ' }], [target1])(target1, calm),
      /[Mm]ore than one/,
    )
    await assert.rejects(reviewerFor([], [target1, { x: 325, y: 260 }])(target1, calm), MISMATCH)
    await reviewerFor([{ text: 'Summary' }], [target1])(target1, calm)
  })
})

describe('click reviewer: fast judge versus visual fallback', () => {
  const flight = { goal: 'Fly to Amber and name the ship Blue Harbor.' }
  const known = { amber: target1, moss: { x: 640, y: 520 } }

  it('asks the visual check straight away when the fast judge is unsure', async () => {
    const fallback = async (proposal) => assert.equal(proposal, target1)
    const reviewer = createClickReviewer(
      async () => [vote('target', 'amber', 0.6811)],
      flight,
      'shot',
      known,
      fallback,
    )
    await reviewer(target1, calm)
  })

  it('launches the visual check once and holds the click until the slow judge has voted', async () => {
    const slow = Promise.withResolvers()
    const launched = Promise.withResolvers()
    let launches = 0
    const reviewer = createClickReviewer(
      () => slow.promise,
      flight,
      'shot',
      known,
      async () => {
        launches += 1
        launched.resolve()
      },
    )
    let released = false
    const finished = reviewer(target1, calm).then(() => (released = true))
    await launched.promise
    assert.equal(released, false)
    slow.resolve([])
    await finished
    assert.equal(launches, 1)
  })

  it('cancels the speculative visual check when the judge firmly disagrees', async () => {
    const slow = Promise.withResolvers()
    const launched = Promise.withResolvers()
    const reviewer = createClickReviewer(
      () => slow.promise,
      flight,
      'shot',
      known,
      (_c, signal) => {
        launched.resolve(signal)
        return abortOnSignal(signal)
      },
    )
    const outcome = reviewer(target1, calm)
    const visualSignal = await launched.promise
    slow.resolve([vote('target', 'moss')])
    await assert.rejects(outcome, MISMATCH)
    assert.equal(visualSignal.aborted, true)
  })

  it('does not release the click if the visual check fails while the judge abstains', async () => {
    const slow = Promise.withResolvers()
    const launched = Promise.withResolvers()
    const reviewer = createClickReviewer(
      () => slow.promise,
      flight,
      'shot',
      known,
      async () => {
        launched.resolve()
        throw new Error('visual timed out')
      },
    )
    const outcome = reviewer(target1, calm)
    await launched.promise
    await flush()
    slow.resolve([])
    await assert.rejects(outcome, /visual timed out/)
  })

  it('invalidates both checks when the task is cancelled before a late judge answers', async () => {
    const stop = new AbortController()
    const slow = Promise.withResolvers()
    const launched = Promise.withResolvers()
    const reviewer = createClickReviewer(
      () => slow.promise,
      flight,
      'shot',
      known,
      async (_c, signal) => {
        launched.resolve(signal)
      },
    )
    const outcome = reviewer(target1, stop.signal)
    const visualSignal = await launched.promise
    stop.abort(new Error('revision'))
    assert.equal(visualSignal.aborted, true)
    slow.resolve([vote('target', 'amber')])
    await assert.rejects(outcome, /revision/)
  })

  it('revokes a running visual fallback when its early read is withdrawn', async () => {
    const early = new AbortController()
    const running = Promise.withResolvers()
    const answer = Promise.withResolvers()
    const reviewer = createClickReviewer(
      async () => [],
      flight,
      'shot',
      known,
      (_c, signal) => {
        running.resolve(signal)
        return answer.promise
      },
      null,
      early.signal,
    )
    const outcome = reviewer(target1, calm)
    const visualSignal = await running.promise
    early.abort(new Error('withdrawn'))
    assert.equal(visualSignal.aborted, true)
    answer.resolve()
    await assert.rejects(outcome, /withdrawn/)
  })
})

describe('click reviewer: question content', () => {
  it('asks a trusted canvas only for a choice, adding progress context', async () => {
    const goal = { firstRequest: 'Use Amber, then light the beacon', revisions: ['Use Moss instead.'] }
    const beacon = { name: 'click', x: 705, y: 880 }
    const reviewer = createClickReviewer(
      async ({ input, image, questions }) => {
        assert.deepEqual(
          questions.map((q) => q.name),
          ['target'],
        )
        assert.match(questions[0].instructions, /Later revisions replace conflicting instructions/)
        assert.equal(image, undefined)
        assert.equal(input.latest_revision, goal.revisions.at(-1))
        assert.deepEqual(input.request, goal)
        assert.equal(input.current.selected, 'moss')
        assert.equal(input.current.beaconOn, false)
        assert.equal(input.completed_actions[0].type, 'click')
        return [vote('target', 'beacon')]
      },
      { goal, history: [target1] },
      'shot',
      { beacon, selected: 'moss', beaconOn: false },
      () => assert.fail('the anchored control already corroborates the proposal'),
    )
    await reviewer(beacon, calm)
  })

  it('lets a revision steer a desktop-only box question', async () => {
    const goal = { firstRequest: 'Click Support', revisions: ['Click Archive instead'] }
    const reviewer = createClickReviewer(
      async ({ questions, input, image }) => {
        assert.deepEqual(
          questions.map((q) => q.name),
          ['target_bbox'],
        )
        assert.match(questions[0].instructions, /latest_revision/)
        assert.equal(input.latest_revision, 'Click Archive instead')
        assert.equal(image, 'bare')
        return [boxVote()]
      },
      { goal },
      'bare',
      null,
      () => assert.fail('the desktop reader already located the target'),
    )
    await reviewer(target1, calm)
  })
})

describe('voice and approval interplay', () => {
  const dualConfig = (extra = {}) => ({
    ...defaultSettings,
    mode: 'vision',
    clickCheck: 'dual',
    usesJudge: true,
    desktop: true,
    shortcuts: false,
    ...extra,
  })
  const approveLater = (session) => (state) => {
    if (state.phase === 'review') queueMicrotask(() => session.answerReview(state.id, true))
  }

  it('drops a late recognition result from a superseded utterance', async () => {
    const parked = []
    const handedIn = []
    const turns = new SpeechTurns({
      preview: { cancel() {}, partial() {} },
      timing() {},
      takeover() {
        assert.fail('microphone onset is not evidence of an addressed request')
      },
      transcript() {},
      classify: () => (_t, _f, signal) => new Promise((resolve) => parked.push({ resolve, signal })),
      submit: (...args) => handedIn.push(args),
    })
    const older = turns.begin()
    const waiting = turns.finish(older, 'Click Store')
    const newer = turns.begin()
    assert.equal(parked[0].signal.aborted, true)
    parked[0].resolve('start')
    await waiting
    const closing = turns.finish(newer, 'revise to the morning shift')
    parked[1].resolve('revise')
    await closing
    assert.deepEqual(handedIn, [['revise to the morning shift', 'revise']])
  })

  it('discards a reviewed action that went stale, then asks again for the replacement', async () => {
    const ran = []
    const reviews = []
    const session = new TaskSession(
      {
        currentFocusId: () => 'window-a',
        plan(task) {
          task.observe({ hash: task.rounds })
          task.setClickReviewer(() => {})
          if (task.rounds === 1) return [target1]
          if (task.rounds === 2) return [{ ...target1, x: 640 }]
          return [{ name: 'done', text: 'The draft is open.' }]
        },
        judgeAction: (action) => ({ ...action, review: 'Valen · Risk needs review' }),
        recheckPlan: (action) => action.x === 640,
        logAction() {},
        carryOut: (action) => ran.push(action),
      },
      (state) => {
        if (state.phase !== 'review') return
        reviews.push(state)
        queueMicrotask(() => session.answerReview(state.id, true))
      },
    )
    session.config = dualConfig()
    await session.startTask('Open the invoice')
    assert.equal(session.state.phase, 'done')
    assert.equal(reviews.length, 2)
    assert.notEqual(reviews[0].id, reviews[1].id)
    assert.deepEqual(
      ran.map(({ x, wantedEffect }) => [x, wantedEffect]),
      [[640, target1.wantedEffect]],
    )
  })

  it('refuses an approved key press if the window changes during the fresh-screen check', async () => {
    let window = 'window-a'
    const checking = Promise.withResolvers()
    const verdict = Promise.withResolvers()
    const session = new TaskSession(
      {
        currentFocusId: () => window,
        plan: () => [{ name: 'key', key: 'enter', review: 'Confirm the search' }],
        judgeAction: (action) => action,
        recheckPlan() {
          checking.resolve()
          return verdict.promise
        },
        carryOut() {
          assert.fail('the key must not be sent into the new window')
        },
      },
      (state) => approveLater(session)(state),
    )
    session.config = dualConfig()
    const running = session.startTask('Run the lookup')
    await checking.promise
    window = 'window-b'
    verdict.resolve(true)
    await running
    assert.equal(session.state.phase, 'error')
  })

  it('keeps an old approval from running while a spoken revision is being classified', async () => {
    const goalsSeen = []
    const session = new TaskSession(
      {
        currentFocusId: () => 'window-a',
        plan(task) {
          goalsSeen.push(task.goal)
          task.setClickReviewer(() => {})
          return typeof task.goal === 'string'
            ? [target1]
            : [{ name: 'done', text: 'The draft is ready for editing.' }]
        },
        judgeAction: (action) => ({ ...action, review: 'Valen · Needs approval' }),
        recheckPlan: () => true,
        carryOut() {
          assert.fail('the old reviewed action must never run')
        },
      },
      () => {},
    )
    session.config = dualConfig({ acceptsCorrections: true, autoApprove: false })
    const classified = Promise.withResolvers()
    let second
    const turns = new SpeechTurns({
      preview: { cancel() {} },
      timing() {},
      transcript() {},
      classify: () => () => classified.promise,
      holdVoice: () => session.holdForVoice(),
      submit: (text, route) => {
        second = session.startTask(text, { voice: true, route })
      },
    })
    const first = session.startTask('Save the invoice')
    await flush()
    assert.equal(session.state.phase, 'review')
    const staleId = session.state.id
    const routed = turns.finish(turns.begin(), 'Just fill in the form, but hold off on saving')
    session.answerReview(staleId, true)
    await flush()
    assert.equal(goalsSeen.length, 1)
    classified.resolve('revise')
    await routed
    await Promise.all([first, second])
    assert.deepEqual(goalsSeen[1], {
      firstRequest: 'Save the invoice',
      revisions: ['Just fill in the form, but hold off on saving'],
    })
    assert.equal(session.state.phase, 'done')
  })

  it('lets background speech release a waiting action without replacing the task', async () => {
    const keys = []
    const session = new TaskSession(
      {
        plan: (task) =>
          task.history.length ? [{ name: 'done', text: 'Finished' }] : [{ name: 'key', key: 'enter' }],
        judgeAction: (action) => ({ ...action, review: 'Valen · Needs approval' }),
        recheckPlan: () => true,
        logAction() {},
        carryOut: (action) => keys.push(action.key),
      },
      () => {},
    )
    session.config = dualConfig({ autoApprove: false })
    const classified = Promise.withResolvers()
    const turns = new SpeechTurns({
      preview: { cancel() {} },
      transcript() {},
      classify: () => () => classified.promise,
      holdVoice: () => session.holdForVoice(),
      submit: () => assert.fail('background speech must not submit a task'),
    })
    const running = session.startTask('Confirm the current choice')
    await flush()
    const routed = turns.finish(turns.begin(), 'Priya, please grab the morning shift')
    session.answerReview(session.state.id, true)
    await flush()
    assert.deepEqual(keys, [])
    classified.resolve('background')
    await Promise.all([routed, running])
    assert.deepEqual(keys, ['enter'])
  })

  it('stops the mouse press when a new utterance arrives during pointer travel', async () => {
    let travelled = false
    let pressed = false
    const session = new TaskSession(
      {
        currentFocusId: () => 'window-a',
        plan(task) {
          task.setClickReviewer(() => {})
          return [target1]
        },
        judgeAction: (action) => ({ ...action, review: 'Confirm' }),
        recheckPlan: () => true,
        carryOut(_a, _c, _s, requireSameWindow) {
          travelled = true
          const release = session.holdForVoice()
          try {
            requireSameWindow()
            pressed = true
          } finally {
            release()
          }
        },
      },
      (state) => approveLater(session)(state),
    )
    session.config = dualConfig()
    await session.startTask('Open the invoice')
    assert.equal(travelled, true)
    assert.equal(pressed, false)
    assert.equal(session.state.phase, 'error')
  })
})
