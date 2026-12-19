import assert from 'node:assert/strict'
import test from 'node:test'
import { TripRecorder, readTokenCounts } from '../core/trip-recorder.mjs'
import { TaskSession } from '../core/task-session.mjs'

test('phase durations are bucketed separately from model time', () => {
  let now = 0
  const rec = new TripRecorder(() => now)
  const at = (t, fn) => {
    now = t
    return fn()
  }
  rec.change('thinking')
  const reqA = rec.request()
  at(120, () => reqA({ input_tokens: 503, output_tokens: 22 }))
  rec.change('review')
  at(680, () => rec.change('running', 'click'))
  at(810, () => rec.change('paused'))
  at(850, () => rec.change('thinking'))
  const reqB = rec.request()
  at(900, () => reqB({ prompt_tokens: 317, completion_tokens: 28 }))
  rec.change('done')
  const out = rec.report()
  assert.deepStrictEqual(out.tokens, { input: 820, output: 50, total: 870 })
  assert.deepStrictEqual(
    out.requests.map((r) => r.ms),
    [120, 50],
  )
  assert.deepStrictEqual(
    [out.tookMs, out.handsOnMs, out.watchingMs, out.reviewingMs, out.waitingMs, out.actions],
    [900, 130, 170, 560, 40, 1],
  )
})

test('usage that never arrived is reported as null, zero usage as zero', () => {
  const rec = new TripRecorder()
  rec.request()
  assert.strictEqual(rec.report().tokens, null)
  rec.request()({ prompt_tokens: 0, completion_tokens: 0 })
  const out = rec.report()
  assert.strictEqual(out.tokens.total, 0)
  assert.strictEqual(out.metered, 1)
  assert.strictEqual(out.requests.length, 2)
  for (const bad of [-7, 2.5, '9', Number.MAX_SAFE_INTEGER]) {
    assert.strictEqual(readTokenCounts({ input_tokens: bad, output_tokens: 3 }), null)
  }
})

test('the session report names action kinds but never leaks typed text', async () => {
  const session = new TaskSession({ carryOut() {} }, () => {})
  await session.startTask('type "hidden words"')
  const { report } = session.state
  assert.strictEqual(report.actions, 1)
  assert.ok(report.steps.some((s) => s.kind === 'type'))
  assert.doesNotMatch(JSON.stringify(report), /hidden/)
  session.forgetHistory()
  assert.strictEqual(session.state.report, undefined)
})
