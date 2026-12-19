import test from 'node:test'
import assert from 'node:assert/strict'
import { framesDiffer, settleWait } from '../desktop/screen-settle.mjs'

const frame = (fill, width = 40, height = 20) => {
  const data = Buffer.alloc(width * height * 4, fill)
  return { data, width, height }
}
const withDot = (base, x, y) => {
  const copy = { ...base, data: Buffer.from(base.data) }
  copy.data[(y * base.width + x) * 4] = 255
  return copy
}

// A clock that moves only when the wait sleeps, so the tests are exact.
function fakeTime(frames) {
  let now = 0
  let index = 0
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    sample: async () => frames(now, index++),
  }
}

test('a few pixels, like a caret, do not count as a change', () => {
  const base = frame(10)
  assert.equal(framesDiffer(base, withDot(base, 3, 3)), false)
  assert.equal(framesDiffer(base, frame(200)), true)
})

test('the area of the bar is left out of the comparison', () => {
  const base = frame(10)
  const changed = { ...frame(10), data: Buffer.from(base.data) }
  for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) changed.data[(y * 40 + x) * 4] = 250
  assert.equal(framesDiffer(base, changed), true)
  assert.equal(framesDiffer(base, changed, { x: 0, y: 0, width: 20, height: 10 }), false)
})

test('a still screen waits the full time, as before', async () => {
  const still = frame(10)
  const time = fakeTime(() => still)
  const result = await settleWait({ ms: 2000, ...time })
  assert.equal(result.early, false)
  assert.equal(time.now(), 2000)
})

test('the wait ends soon after the screen changes and settles', async () => {
  const before = frame(10)
  const after = frame(200)
  const time = fakeTime((now) => (now < 400 ? before : after))
  const result = await settleWait({ ms: 3000, ...time })
  assert.equal(result.early, true)
  assert.ok(time.now() >= 700 && time.now() < 900, `ended at ${time.now()}`)
})

test('a screen that keeps changing waits the full time', async () => {
  const time = fakeTime((now, i) => frame(i % 2 ? 10 : 200))
  const result = await settleWait({ ms: 1500, ...time })
  assert.equal(result.early, false)
  assert.equal(time.now(), 1500)
})

test('without frames it is a plain wait', async () => {
  const time = fakeTime(() => null)
  const result = await settleWait({ ms: 900, ...time })
  assert.equal(result.early, false)
  assert.equal(time.now(), 900)
})
