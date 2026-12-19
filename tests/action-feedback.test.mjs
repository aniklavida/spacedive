import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises'
import { TaskSession, defaultSettings } from '../core/task-session.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const target = { name: 'click', x: 418, y: 233 }
const finish = { name: 'done', text: 'ok' }
const annotations = [
  { name: 'mark', x: 31, y: 64, label: 'Pending label' },
  { name: 'arrow', x: 12, y: 45, x2: 140, y2: 190, label: 'Next marker' },
  {
    name: 'draw',
    points: [
      [12, 45],
      [89, 100],
    ],
    label: 'Third',
  },
]
const limit = { timeout: 3000 }

// A session whose planner streams actions to the test through `notify`,
// letting each test decide when candidates, the full reply and reviews land.
function harness({ guide = false, rejectCheck = false } = {}) {
  const h = {
    frames: [],
    verifications: [],
    reviewIds: [],
    executed: [],
    previewed: [],
    trail: [],
    focusToken: 'original',
  }
  h.session = new TaskSession(
    {
      currentFocusId: () => h.focusToken,
      watchPlanning({ markStale }) {
        h.frames.at(-1).markStale = markStale
        return { check() {}, stop() {} }
      },
      plan(task, signal) {
        task.observe({ hash: task.rounds })
        if (task.history.length) return [finish]
        const frame = { tail: Promise.withResolvers() }
        h.frames.push(frame)
        task.followFrame(`frame-${task.rounds}`, true)
        task.setClickReviewer(async (action, sig) => {
          h.verifications.push({ x: action.x, signal: sig })
          if (rejectCheck) throw Error('wrong target')
        })
        return task.useEarlyActions((notify, generation) => {
          Object.assign(frame, { notify, generation })
          return frame.tail.promise
        }, signal)
      },
      previewMark(a) {
        h.previewed.push({ ...a })
        h.trail.push('preview')
      },
      removePreview: () => h.trail.push('clear'),
      carryOut(a) {
        h.executed.push(a)
        h.trail.push('perform')
      },
    },
    (s) => {
      if (s.phase === 'review') h.reviewIds.push(s.id)
    },
  )
  h.session.config = {
    ...defaultSettings,
    mode: 'vision',
    clickCheck: 'dual',
    desktop: true,
    pace: 'fast',
    shortcuts: false,
    autoApprove: false,
    marksOnly: guide,
  }
  h.run = h.session.startTask('Find the requested panel')
  h.leaveWindow = () => {
    h.focusToken = 'other'
    h.frames.at(-1).markStale('focus')
  }
  return h
}

const outcomes = {
  approved: { phase: 'done', performs: true },
  veto: { phase: 'error', performs: false },
  truncated: { phase: 'error', performs: false },
  takeover: { phase: 'paused', performs: false },
}
for (const [how, expected] of Object.entries(outcomes)) {
  test(`streamed click is held until the whole reply and its check agree (${how})`, limit, async () => {
    const h = harness({ rejectCheck: how === 'veto' })
    const frame = h.frames[0]
    frame.notify(target, 0)
    await flush()
    assert.strictEqual(h.verifications.length, 1)
    assert.strictEqual(h.reviewIds.length, 1)
    h.session.answerReview(h.reviewIds[0], true)
    await flush()
    assert.strictEqual(h.executed.length, 0)
    if (how === 'takeover') h.session.handOver()
    if (how === 'truncated') frame.tail.reject(Error('truncated'))
    else frame.tail.resolve([target])
    await h.run
    assert.strictEqual(h.verifications.length, 1)
    assert.deepStrictEqual(h.executed, expected.performs ? [target] : [])
    expectPhase(h.session, expected.phase)
    if (!expected.performs) assert.ok(h.verifications[0].signal.aborted && frame.generation.aborted)
  })
}

test('a click seen on a superseded frame is never approved; the new frame gets its own', limit, async () => {
  const h = harness()
  const stale = h.frames[0]
  stale.notify(target, 0)
  await flush()
  stale.markStale('body')
  await flush()
  assert.ok(stale.generation.aborted && h.verifications[0].signal.aborted)
  const fresh = h.frames[1]
  const moved = { ...target, x: 450 }
  fresh.notify(moved, 0)
  await flush()
  assert.deepStrictEqual(
    h.verifications.map((v) => v.x),
    [target.x, moved.x],
  )
  assert.strictEqual(h.reviewIds.length, 2)
  assert.notStrictEqual(h.reviewIds[0], h.reviewIds[1])
  stale.tail.resolve([target])
  fresh.tail.resolve([moved])
  h.session.answerReview(h.reviewIds[0], true)
  await flush()
  assert.strictEqual(h.executed.length, 0)
  expectPhase(h.session, 'review')
  h.session.answerReview(h.reviewIds[1], true)
  await h.run
  assert.deepStrictEqual(h.executed, [moved])
})

test('leaving the window before any candidate means no preview, no check, no approval', limit, async () => {
  const h = harness()
  const frame = h.frames[0]
  h.leaveWindow()
  await h.run
  expectPhase(h.session, 'paused')
  assert.ok(frame.generation.aborted)
  assert.throws(() => frame.notify(target, 0))
  frame.tail.resolve([target])
  await flush()
  assert.deepStrictEqual([...h.previewed, ...h.reviewIds, ...h.verifications, ...h.executed], [])
})

for (const ending of ['complete', 'truncated', 'focus']) {
  test(
    `guide shapes show without model text and run only if the stream completes (${ending})`,
    limit,
    async () => {
      const h = harness({ guide: true })
      const frame = h.frames[0]
      for (const [i, shape] of annotations.entries()) {
        frame.notify(shape, i)
        // the session may pause briefly between shapes
        for (let tries = 0; tries < 50 && h.previewed.length <= i; tries++) await delay(10)
        assert.strictEqual(h.previewed[i]?.name, shape.name)
        assert.strictEqual(h.previewed[i].preview, true)
        assert.strictEqual(h.previewed[i].label, '')
        assert.strictEqual(h.executed.length, 0)
      }
      const full = [...annotations, finish]
      if (ending === 'complete') {
        frame.notify(finish, annotations.length)
        await flush()
        assert.strictEqual(h.executed.length, 0)
        frame.tail.resolve(full)
      } else if (ending === 'truncated') {
        frame.tail.reject(Error('truncated'))
      } else {
        h.leaveWindow()
        assert.throws(() => frame.notify(finish, annotations.length))
        frame.tail.resolve(full)
      }
      await h.run
      assert.strictEqual(h.previewed.length, annotations.length)
      assert.ok(h.trail.includes('clear'))
      if (ending === 'complete') {
        expectPhase(h.session, 'done')
        assert.ok(h.trail.indexOf('clear') < h.trail.indexOf('perform'))
        const pairs = (list) => list.map((a) => [a.name, a.label])
        assert.deepStrictEqual(pairs(h.executed), pairs(annotations))
        assert.ok(h.executed.every((a) => !a.preview))
      } else {
        expectPhase(h.session, ending === 'focus' ? 'paused' : 'error')
        assert.strictEqual(h.executed.length, 0)
      }
    },
  )
}
