import { test } from 'node:test'
import assert from 'node:assert/strict'
import { repairTrailingWord, silenceBeforeEnd, LeadBuffer } from '../desktop/transcriber.mjs'

const STRIDE = 2560

test('LeadBuffer holds back near-silence and releases at most one stride when sound starts', () => {
  const burst = new Float32Array([0.001, -0.002, -0.004, 0.31, 0, 0.27])
  for (const quietLength of [0, 11, STRIDE - 1, STRIDE, STRIDE + 1, 95000]) {
    const quiet = new Float32Array(quietLength).map((_, i) => ((i % 29) - 14) * 0.0001)
    const everything = Float32Array.of(...quiet, ...burst)
    for (const packet of [200, 411, 2048]) {
      const buf = new LeadBuffer()
      for (let from = 0; from < quietLength; from += packet) {
        assert.strictEqual(buf.take(quiet.subarray(from, from + packet)), null)
      }
      const released = buf.take(burst)
      assert.deepStrictEqual(released, everything.slice(Math.max(0, quietLength + 2 - STRIDE)))
      assert.deepStrictEqual(buf.take(Float32Array.of(1)), Float32Array.of(1))
    }
  }
})

test('trailing silence is shortened for fast mode alone', () => {
  assert.strictEqual(silenceBeforeEnd('fast'), 0.4)
  for (const other of [undefined, 'normal', 'slow', 'bogus']) {
    assert.strictEqual(silenceBeforeEnd(other), 0.55)
  }
})

test('repairTrailingWord defers only for a dangling repair word, inside limits', () => {
  const dangling = ['Click Reports actually', 'Click Lava then click Jungle, correction']
  for (const text of dangling) {
    assert.ok(repairTrailingWord(text, 0, 0))
    assert.ok(!repairTrailingWord(text, 6400, 0))
    assert.ok(!repairTrailingWord(text, 0, 5))
  }
  for (const text of ['Click Billing', 'Stop', 'Cancel', 'actually click Orders']) {
    assert.ok(!repairTrailingWord(text, 0, 0))
  }
})
