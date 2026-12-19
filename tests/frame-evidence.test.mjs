import test from 'node:test'
import assert from 'node:assert/strict'
import {
  measureFrame,
  compareFrames,
  describeTarget,
  findSelectedPanels,
  targetStillThere,
} from '../desktop/screen-capture.mjs'

const clickMid = { name: 'click', x: 500, y: 500 }
const noChange = { changed: false, target: false, body: false, relevant: false }
const W = 160
const H = 100

// Default scene: pale page with a small dark text block under the click point.
const textBlock = (x, y) => (x >= 77 && x <= 83 && y >= 48 && y <= 52 ? 16 : 240)

// Fake Electron bitmap (BGRA, opaque) made from a per-pixel painter.
function fakeImage(painter = textBlock, width = W, height = H) {
  const buf = Buffer.alloc(width * height * 4, 255)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = painter(x, y)
      buf.set(Array.isArray(v) ? v : [v, v, v], (y * width + x) * 4)
    }
  }
  return { isEmpty: () => false, getSize: () => ({ width, height }), toBitmap: () => buf }
}
const frameOf = (...args) =>
  measureFrame({ createFromDataURL: () => fakeImage(...args) }, 'data:image/jpeg,...')

const withDialog = frameOf((x, y) => (x > 22 && x < 129 && y > 9 && y < 43 ? 135 : textBlock(x, y)))
const withCover = frameOf((x, y) => (x > 70 && x < 90 && y > 39 && y < 58 ? 128 : textBlock(x, y)))

test('small unrelated motion (clock, banner) does not confirm a click', () => {
  const a = frameOf()
  const b = frameOf((x, y) => (x < 38 && y < 30 ? 24 : textBlock(x, y)))
  assert.deepStrictEqual(compareFrames(a, b, clickMid), { ...noChange, changed: true })
  assert.strictEqual(describeTarget(a, b, clickMid), true)
  const slightlyBrighter = frameOf((x, y) => textBlock(x, y) + 4)
  assert.deepStrictEqual(compareFrames(a, slightlyBrighter, clickMid), noChange)
  assert.ok(describeTarget(a, slightlyBrighter, clickMid))
})

test('a recolored or shifted target no longer counts as the approved one', () => {
  const a = frameOf()
  const recolored = frameOf((x, y) => (textBlock(x, y) === 16 ? [16, 16, 220] : 240))
  assert.deepStrictEqual(compareFrames(a, recolored, clickMid), {
    changed: true,
    target: true,
    body: false,
    relevant: true,
  })
  assert.strictEqual(describeTarget(a, recolored, clickMid), false)
  assert.strictEqual(
    describeTarget(
      a,
      frameOf((x, y) => textBlock(x + 1, y)),
      clickMid,
    ),
    false,
  )
  assert.strictEqual(compareFrames(a, recolored, clickMid, { targetChange: 0.9 }).relevant, false)
})

test('a big content swap away from the click still asks for another look', () => {
  const a = frameOf()
  const b = frameOf((x, y) => (x > 22 && x < 130 && y > 14 && y < 66 ? 130 : textBlock(x, y)))
  const offToTheSide = { ...clickMid, x: 70, y: 55 }
  assert.deepStrictEqual(compareFrames(a, b, offToTheSide), {
    changed: true,
    target: false,
    body: true,
    relevant: true,
  })
  assert.strictEqual(compareFrames(a, b, offToTheSide, { screenChange: 0.9 }).body, false)
})

test('the app panel growing over the page is not a content change nor a stable target', () => {
  const a = frameOf()
  const panelled = frameOf((x, y) => (y < 68 ? [238, 233, 229] : textBlock(x, y)))
  assert.deepStrictEqual(compareFrames(a, panelled, clickMid), noChange)
  assert.deepStrictEqual(compareFrames(panelled, a, clickMid), noChange)
  assert.strictEqual(describeTarget(a, panelled, clickMid), false)
  assert.strictEqual(describeTarget(panelled, panelled, clickMid), false)
})

test('stray panel-coloured pixels inside JPEG label edges do not hide a stable target', () => {
  // Glyph edge pixels can land exactly on the panel colour after resampling.
  const button = (x, y, edge = [239, 233, 228]) => {
    if ((y === 47 && x >= 78 && x <= 81) || (x === 84 && y === 51)) return edge
    return textBlock(x, y) === 16 ? [66, 39, 20] : [255, 245, 237]
  }
  const a = frameOf(button)
  const recompressed = frameOf((x, y) => button(x, y, [246, 238, 232]))
  assert.ok(describeTarget(a, a, clickMid))
  assert.ok(describeTarget(a, recompressed, clickMid))
  assert.deepStrictEqual(compareFrames(a, recompressed, clickMid), noChange)
  assert.strictEqual(
    describeTarget(
      a,
      frameOf((x, y) => button(x + 1, y)),
      clickMid,
    ),
    false,
  )

  // A solid panel-coloured patch over the label is a real obstruction.
  const patched = frameOf((x, y) =>
    x >= 82 && x <= 84 && y >= 49 && y <= 51 ? [238, 233, 229] : button(x, y),
  )
  assert.strictEqual(describeTarget(a, patched, clickMid), false)
  assert.strictEqual(describeTarget(patched, patched, clickMid), false)
})

test('no target approval on empty areas, plain dividers, bad coordinates or unusable frames', () => {
  const a = frameOf()
  for (const flat of [frameOf(() => 128), frameOf((x) => (x < 80 ? 0 : 255))]) {
    assert.strictEqual(describeTarget(flat, flat, clickMid), false)
  }
  for (const x of [NaN, null, undefined, -1, 1001]) {
    assert.strictEqual(describeTarget(a, a, { x, y: 500 }), false)
  }
  const unreadable = measureFrame(
    {
      createFromDataURL() {
        throw Error()
      },
    },
    'broken',
  )
  assert.strictEqual(unreadable, null)
  const otherSize = measureFrame({ createFromDataURL: () => fakeImage(textBlock, W - 1) }, 'other')
  for (const bad of [otherSize, { ...a }, unreadable]) {
    assert.strictEqual(describeTarget(a, bad, clickMid), false)
    assert.deepStrictEqual(compareFrames(a, bad, clickMid), noChange)
  }
})

test('oversized captures are downscaled and the sample serializes to plain sizes only', () => {
  const huge = {
    isEmpty: () => false,
    getSize: () => ({ width: 1440, height: 960 }),
    resize(opts) {
      assert.deepStrictEqual(opts, { width: 768, height: 512, quality: 'good' })
      return fakeImage(textBlock, opts.width, opts.height)
    },
  }
  const sample = measureFrame({ createFromDataURL: () => huge }, 'image')
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sample)), {
    width: 768,
    height: 512,
    sourceWidth: 1440,
    sourceHeight: 960,
  })
})

test('a faint tab outline plus changed text rows may trigger a recheck, but only that combination', () => {
  const a = frameOf()
  const variant = (rows, outline) =>
    frameOf((x, y) => {
      if (rows && (y === 22 || y === 34) && x >= 35 && x <= 108) return 80
      if (outline && y === 47 && x >= 73 && x <= 87) return 216
      return textBlock(x, y)
    })
  for (const [rows, outline] of [
    [true, true],
    [true, false],
    [false, true],
  ]) {
    const b = variant(rows, outline)
    assert.strictEqual(compareFrames(a, b, clickMid).relevant, false)
    const withList = compareFrames(a, b, clickMid, { listMayChange: true })
    assert.strictEqual(withList.relevant, rows && outline)
    assert.strictEqual(withList.target, false)
    assert.strictEqual(withList.body, false)
  }
})

test('selected-panel comparison crops one shared region and stacks before over after', () => {
  const crops = []
  const nativeImage = {
    createFromDataURL: (key) => ({
      isEmpty: () => false,
      getSize: () => ({ width: key === 'moved' ? 999 : 1000, height: 640 }),
      crop(rect) {
        crops.push(rect)
        return { toBitmap: () => Buffer.alloc(rect.width * rect.height * 4, key === 'before' ? 1 : 2) }
      },
    }),
    createFromBitmap: (buffer, size) => ({ toDataURL: () => ({ buffer, size }) }),
  }
  const stacked = findSelectedPanels(nativeImage, 'before', 'after', { x: 990, y: 30 })
  assert.deepStrictEqual(crops, [
    { x: 280, y: 0, width: 720, height: 320 },
    { x: 280, y: 0, width: 720, height: 320 },
  ])
  assert.deepStrictEqual(stacked.size, { width: 720, height: 640 })
  const half = 720 * 320 * 4
  assert.strictEqual(stacked.buffer[half - 1], 1)
  assert.strictEqual(stacked.buffer[half], 2)
  assert.strictEqual(findSelectedPanels(nativeImage, 'before', 'moved', clickMid), undefined)
  assert.strictEqual(findSelectedPanels(nativeImage, null, 'after', clickMid), undefined)
  assert.strictEqual(findSelectedPanels(nativeImage, 'before', 'after', { x: NaN, y: 1 }), undefined)
})

// Runs targetStillThere with scripted captures; `frames` is consumed in order.
function recheck({
  frames,
  review = () => assert.fail('Unexpected model review'),
  action = clickMid,
  ...more
}) {
  return targetStillThere({
    planned: { evidence: frameOf() },
    action,
    capture: async () => {
      assert.ok(frames.length, 'Unexpected additional capture')
      return { evidence: frames.shift() }
    },
    review,
    signal: new AbortController().signal,
    confirmTarget: action.name === 'click',
    ...more,
  })
}

test('before sending, a covered target fails locally while a corner-only update passes unreviewed', async () => {
  const cornerOnly = frameOf((x, y) => (x < 24 && y < 20 ? 95 : textBlock(x, y)))
  assert.strictEqual(await recheck({ frames: [withCover] }), false)
  assert.strictEqual(await recheck({ frames: [cornerOnly] }), true)
})

test('a distant dialog forces a fresh verdict; only "keep" on a steady screen passes a click', async () => {
  for (const verdict of ['unknown', 'replan', 'keep']) {
    const queue = verdict === 'keep' ? [withDialog, withDialog] : [withDialog]
    const ok = await recheck({
      frames: queue,
      review: async (latest) => {
        assert.strictEqual(latest.evidence, withDialog)
        return verdict
      },
    })
    assert.strictEqual(ok, verdict === 'keep')
    assert.strictEqual(queue.length, 0)
  }
  assert.strictEqual(await recheck({ frames: [withDialog, withCover], review: async () => 'keep' }), false)
})

test('keyboard input is refused when the frame size changed, even after a keep verdict', async () => {
  const smaller = frameOf(textBlock, 140)
  const enterKey = { name: 'key', key: 'Enter' }
  assert.strictEqual(await recheck({ action: enterKey, frames: [smaller] }), false)
  assert.strictEqual(
    await recheck({ action: enterKey, frames: [withDialog, smaller], review: async () => 'keep' }),
    false,
  )
  assert.strictEqual(
    await recheck({ action: enterKey, frames: [withDialog, null], review: async () => 'keep' }),
    false,
  )
})

test('aborting during review voids a keep verdict before another capture', async () => {
  const stop = new AbortController()
  const attempt = recheck({
    frames: [withDialog],
    signal: stop.signal,
    review: async () => {
      stop.abort(Error('focus changed'))
      return 'keep'
    },
  })
  await assert.rejects(attempt, /focus changed/)
})

test('a short-lived approval overlay is waited out, but cannot buy a retry after review', async () => {
  const waits = []
  const queue = [withCover, frameOf()]
  const passed = await recheck({
    settle: [40, 115, 160],
    capture: async (ms) => {
      waits.push(ms)
      return { evidence: queue.shift() }
    },
  })
  assert.strictEqual(passed, true)
  assert.deepStrictEqual(waits, [40, 115])

  const remaining = [withDialog, withCover, frameOf()]
  const secondTry = await recheck({
    frames: remaining,
    settle: [40, 115, 160],
    review: async () => 'keep',
  })
  assert.strictEqual(secondTry, false)
  assert.strictEqual(remaining.length, 1)
})
