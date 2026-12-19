import test from 'node:test'
import assert from 'node:assert/strict'
import { textTarget } from '../core/actions.mjs'
import { mayAutoApprove, TaskSession } from '../core/task-session.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const nextPhase = async (session, phase) => {
  while (session.state.phase !== phase) await pause(4)
}
// Builds a session whose agent clicks once, then reports done.
function clickSession({ approveInMs, onState = () => {}, action, config, probe }) {
  const log = { acted: [] }
  const agent = {
    async plan(task) {
      if (probe) task.observe({ hash: probe })
      return task.history.length
        ? [{ name: 'done', text: 'Done' }]
        : [action ?? { name: 'click', x: 640, y: 215 }]
    },
    async carryOut(a) {
      log.acted.push(a)
    },
  }
  const session = new TaskSession(agent, (s) => onState(s, session), { approveInMs })
  session.config = { ...session.config, desktop: true, mode: 'vision', skipReview: false, ...config }
  return { session, log }
}

const eligibility = [
  ['plain click', { name: 'click', x: 220, y: 310 }, {}, true],
  ['flagged click', { name: 'click', x: 220, y: 310, review: 'Valen · Risk 92%' }, {}, false],
  ['click on text target', { name: 'click', x: 220, y: 310, [textTarget]: 'Export' }, {}, false],
  ['double click', { name: 'doubleClick', x: 220, y: 310 }, {}, false],
  ['right click', { name: 'rightClick', x: 220, y: 310 }, {}, false],
  ['typing', { name: 'type', text: 'yo' }, {}, false],
  ['key press', { name: 'key', key: 'enter' }, {}, false],
  ['drag', { name: 'drag', x: 30, y: 40, x2: 90, y2: 120 }, {}, false],
  ['click when not on desktop', { name: 'click', x: 220, y: 310 }, { desktop: false }, false],
  ['click with dual check', { name: 'click', x: 220, y: 310 }, { clickCheck: 'dual' }, false],
]
for (const [label, action, extra, expected] of eligibility) {
  test(`auto-approval eligibility: ${label} -> ${expected}`, () => {
    assert.strictEqual(mayAutoApprove(action, { desktop: true, autoApprove: true, ...extra }), expected)
  })
}

test('an ordinary click goes ahead after the delay and the review state carries it', async () => {
  const seen = []
  let screen = 'first'
  const log = []
  const session = new TaskSession(
    {
      async plan(task) {
        task.observe({ hash: screen })
        return task.history.length ? [{ name: 'done', text: 'Done' }] : [{ name: 'click', x: 640, y: 215 }]
      },
      async carryOut(a) {
        log.push(a)
        screen = 'second'
      },
    },
    (s) => seen.push(s),
    { approveInMs: 55 },
  )
  session.config = { ...session.config, desktop: true, mode: 'vision', skipReview: false }
  await session.startTask('Click settings')
  assert.strictEqual(seen.find((s) => s.phase === 'review').approveInMs, 55)
  assert.deepStrictEqual(
    log.map((a) => a.name),
    ['click'],
  )
  assert.strictEqual(seen.at(-1).phase, 'done')
})

for (const how of ['takeOver', 'escape', 'deny']) {
  test(`${how} during the delay prevents the click`, async () => {
    const { session, log } = clickSession({
      approveInMs: 35,
      probe: 'f1',
      onState(s, sess) {
        if (s.phase !== 'review') return
        if (how === 'takeOver') sess.handOver()
        else if (how === 'escape') sess.pressEscape()
        else sess.answerReview(s.id, false)
      },
    })
    await session.startTask('Click button')
    await pause(60)
    assert.strictEqual(log.acted.length, 0)
  })
}

test('a click flagged as risky never gets a delay', async () => {
  const reviews = []
  const { session, log } = clickSession({
    approveInMs: 25,
    probe: 'f1',
    action: { name: 'click', x: 740, y: 120, review: 'Valen · Risk 95%' },
    onState: (s) => s.phase === 'review' && reviews.push(s),
  })
  const run = session.startTask('Click Delete')
  await pause(65)
  assert.strictEqual(reviews.length, 1)
  assert.strictEqual(reviews[0].approveInMs, 0)
  assert.strictEqual(log.acted.length, 0)
  session.stopTask()
  await run
})

test('stopCountdown freezes the timer but leaves the question open', async () => {
  const log = []
  const session = new TaskSession(
    {
      capture: async () => ({ image: 'data:image/png;base64,AAAA' }),
      plan: async (task) =>
        task.history.length ? [{ name: 'done', text: 'Done' }] : [{ name: 'click', x: 740, y: 120 }],
      carryOut: async (a) => log.push(a),
    },
    () => {},
    { approveInMs: 60 },
  )
  session.config = { desktop: true, mode: 'vision', marksOnly: false, clickCheck: 'single' }
  const run = session.startTask('Click the button')
  await nextPhase(session, 'review')
  const pendingId = session.state.id
  session.stopCountdown()
  assert.strictEqual(session.state.id, pendingId)
  assert.strictEqual(session.state.approveInMs, 0)
  await pause(120)
  assert.strictEqual(log.length, 0)
  expectPhase(session, 'review')
  session.answerReview(pendingId, true)
  await run
  assert.strictEqual(log.length, 1)
})

test('an unflagged Send control is held for a manual answer', async () => {
  const { session, log } = clickSession({
    approveInMs: 20,
    action: { name: 'click', x: 740, y: 120, label: 'Send' },
    config: { skipReview: true },
  })
  const run = session.startTask('Finish the mail')
  await pause(80)
  expectPhase(session, 'review')
  assert.match(session.state.review, /send/)
  assert.strictEqual(log.acted.length, 0)
  session.answerReview(session.state.id, true)
  await run
  assert.strictEqual(log.acted.length, 1)
})
