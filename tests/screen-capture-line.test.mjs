import test from 'node:test'
import assert from 'node:assert/strict'
import { cutLine, sameLine } from '../desktop/same-place.mjs'

const W = 1000
const H = 800

// Fake image whose gray level at (x, y) comes from the given function.
const paint = (level) => ({
  createFromDataURL() {
    const pixels = Buffer.alloc(W * H * 4)
    for (let i = 0; i < W * H; i++) pixels.fill(level(i % W, Math.floor(i / W)), i * 4, i * 4 + 3)
    return { getSize: () => ({ width: W, height: H }), toBitmap: () => pixels }
  },
})
const lineOf = (level) => cutLine(paint(level), 'frame', { x: 500, y: 500 })

const stripes = (x) => (Math.floor(x / 5) % 3 === 0 ? 220 : 30)

test('the same text row matches itself and a darker copy of itself', () => {
  const ref = lineOf(stripes)
  assert.ok(sameLine(ref, lineOf(stripes)))
  assert.ok(
    sameLine(
      ref,
      lineOf((x) => 20 + stripes(x) / 2),
    ),
  )
})

test('content outside the row is irrelevant', () => {
  const ref = lineOf(stripes)
  assert.ok(
    sameLine(
      ref,
      lineOf((x, y) => (Math.abs(y - 400) > 12 ? 128 : stripes(x))),
    ),
  )
})

test('a differently striped row, a blank row, or two blank rows do not match', () => {
  const ref = lineOf(stripes)
  assert.ok(
    !sameLine(
      ref,
      lineOf((x) => (Math.floor(x / 7) % 2 ? 220 : 30)),
    ),
  )
  const empty = lineOf(() => 90)
  assert.ok(!sameLine(ref, empty))
  assert.ok(!sameLine(empty, empty))
})
