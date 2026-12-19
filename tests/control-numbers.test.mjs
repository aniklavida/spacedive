import test from 'node:test'
import assert from 'node:assert/strict'
import { numberControls, drawNumbers } from '../desktop/control-numbers.mjs'
import { scanWithDeepSeek, planWithDeepSeek } from '../desktop/deepseek.mjs'
import { createVisualReviewer } from '../desktop/planner-route.mjs'

const provider = { deepseekApiKey: 'fixture' }
const stopper = new AbortController().signal
const shot = 'data:image/jpeg;base64,QUJDRA=='
const ask = {
  config: {},
  goal: 'Click Billing',
  label: 'Billing',
  landmarks: [
    { x: 207, y: 733 },
    { x: 219, y: 733 },
  ],
  history: [],
  memory: [],
}
const chatReply = (payload) =>
  Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] })

test('drawNumbers marks separated high-contrast patches and skips flat, divider and bad frames', () => {
  const WIDE = 300
  const TALL = 120
  const pixels = Buffer.alloc(WIDE * TALL * 4, 255)
  const offset = (x, y) => (WIDE * y + x) * 4
  const darken = (x, y) => pixels.fill(8, offset(x, y), offset(x, y) + 3)
  for (let y = 0; y < TALL; y++) darken(150, y)
  assert.deepStrictEqual(drawNumbers(pixels, WIDE - 1, TALL), [])
  assert.deepStrictEqual(drawNumbers(pixels, WIDE, TALL), [])

  const patchCols = [60, 210]
  const eachStripe = (cb) => {
    for (const x0 of patchCols) for (let y = 60; y <= 68; y++) cb(x0, y)
  }
  eachStripe((x0, y) => {
    for (let x = x0; x < x0 + 18; x += 2) darken(x, y)
  })
  const pristine = Buffer.from(pixels)
  const marks = drawNumbers(pixels, WIDE, TALL)
  assert.deepStrictEqual(marks, [
    { x: 227, y: 533 },
    { x: 727, y: 533 },
  ])
  assert.notDeepStrictEqual(pixels, pristine)
  assert.deepStrictEqual(pixels.subarray(offset(0, 59)), pristine.subarray(offset(0, 59)))

  const scratch = Buffer.from(pristine)
  assert.deepStrictEqual(drawNumbers(scratch, WIDE, TALL, true), marks)
  for (const x0 of patchCols) {
    assert.deepStrictEqual([...scratch.subarray(offset(x0, 58), offset(x0, 58) + 3)], [176, 0, 110])
  }
  eachStripe((x0, y) =>
    assert.deepStrictEqual(
      scratch.subarray(offset(x0, y), offset(x0 + 18, y)),
      pristine.subarray(offset(x0, y), offset(x0 + 18, y)),
    ),
  )
})

test('the provider picks one numbered target and never sees the coordinate table', async () => {
  const checkingFetch = async (_url, req) => {
    const sent = JSON.parse(req.body)
    assert.deepStrictEqual(sent.thinking, { type: 'disabled' })
    assert.strictEqual(sent.max_tokens, 40)
    assert.strictEqual(sent.messages[1].content[1].image_url.url, shot)
    assert.doesNotMatch(req.body, /207|733|219/)
    return chatReply({ id: 1 })
  }
  const [firstStep] = await planWithDeepSeek(provider, ask, shot, stopper, checkingFetch)
  assert.deepStrictEqual(firstStep, { name: 'click', x: 207, y: 733 })

  const badPayloads = [
    { id: 0 },
    { id: 3 },
    { id: '1' },
    { id: 1.1 },
    { id: 1, y: 7 },
    { id: 1, steps: [{ name: 'tap' }] },
    {},
  ]
  for (const payload of badPayloads) {
    const attempt = planWithDeepSeek(provider, ask, shot, stopper, async () => chatReply(payload))
    await assert.rejects(attempt, /single target/)
  }

  const reviewerSaying = (id) =>
    createVisualReviewer(
      (req, frame, sig) => planWithDeepSeek(provider, req, frame, sig, async () => chatReply({ id })),
      ask,
      shot,
      stopper,
    )
  await reviewerSaying(1)(firstStep, stopper)
  await assert.rejects(reviewerSaying(2)(firstStep, stopper), /disagree|does not match/)
})

test('prelocation resolves known ids and discards coordinates the provider invented', async () => {
  const payload = {
    controls: [
      { label: 'Billing', x: 5, y: 6, id: 2 },
      { label: 'Inbox', id: 3, x: 5, y: 6 },
    ],
  }
  const result = await scanWithDeepSeek(provider, shot, stopper, async () => chatReply(payload), {
    image: shot,
    points: ask.landmarks,
  })
  assert.deepStrictEqual(result, [{ label: 'Billing', x: 219, y: 733 }, { label: 'Inbox' }])
})

test('numberControls gives null for an empty frame and never touches the bitmap', () => {
  let bitmapReads = 0
  const fakeElectron = {
    createFromDataURL: () => ({
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      toBitmap() {
        bitmapReads += 1
        return Buffer.alloc(0)
      },
    }),
  }
  assert.strictEqual(numberControls(fakeElectron, 'data:image/jpeg;base64,'), null)
  assert.strictEqual(bitmapReads, 0)
})
