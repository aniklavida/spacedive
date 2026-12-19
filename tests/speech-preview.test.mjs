import test from 'node:test'
import assert from 'node:assert/strict'
import { SpeechPreview } from '../desktop/speech-preview.mjs'

const fileBox = { text: 'Export file', x: 330, y: 270, width: 72, height: 30 }
const otherBox = { ...fileBox, text: 'Share', x: 540 }
const twoBoxes = [fileBox, otherBox]

// Wires a SpeechPreview to recorders; time is driven by mocked timers.
function rigUp(t, onScan = async () => twoBoxes) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const seen = { focus: 0, abortSignals: [], rings: [], wipes: 0 }
  const speech = new SpeechPreview({
    scan(signal) {
      seen.abortSignals.push(signal)
      return onScan(signal)
    },
    mark: (a) => seen.rings.push(a),
    clear: () => {
      seen.wipes += 1
    },
    focus: () => seen.focus,
  })
  const pump = async (ms = 100) => {
    t.mock.timers.tick(ms)
    await new Promise(setImmediate)
  }
  return { speech, seen, pump }
}

test('rapid partials collapse into one scan and one short-lived ring', async (t) => {
  const { speech, seen, pump } = rigUp(t)
  speech.partial('click Export')
  await pump(55)
  speech.partial('please click on "EXPORT file".')
  await pump(55)
  assert.strictEqual(seen.abortSignals.length, 0)
  await pump()
  assert.deepStrictEqual(seen.rings, [
    {
      name: 'mark',
      x: 330,
      y: 270,
      width: 96,
      height: 56,
      shape: 'circle',
      label: 'Export file',
      color: 'clay',
      preview: true,
    },
  ])
  speech.partial('circle Export file')
  await pump()
  assert.strictEqual(seen.abortSignals.length, 1)
  await pump(1200)
  assert.strictEqual(seen.wipes, 1)
  speech.partial('please mark 「Share」!')
  await pump()
  assert.strictEqual(seen.rings[1].x, otherBox.x)
  speech.partial('do not click Share')
  assert.strictEqual(seen.wipes, 2)
  speech.cancel()
  assert.strictEqual(seen.wipes, 2)
})

test('a throwing overlay causes no extra clear and no lingering focus polling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let wipes = 0
  let pollCount = 0
  const speech = new SpeechPreview({
    scan: async () => twoBoxes,
    mark() {
      throw Error('overlay unavailable')
    },
    clear: () => {
      wipes += 1
    },
    focus: () => {
      pollCount += 1
      return 1
    },
  })
  speech.partial('click Export file')
  t.mock.timers.tick(100)
  await new Promise(setImmediate)
  const pollsAtFailure = pollCount
  t.mock.timers.tick(500)
  assert.strictEqual(pollCount, pollsAtFailure)
  speech.cancel()
  assert.strictEqual(wipes, 0)
})

const silentPhrases = [
  'click the',
  'click "Export',
  'click 310 80',
  'click Export file if possible',
  'click Export file or Share',
  'click Export file and type goodbye',
  'mark Export file then',
  'click Export file?',
  'type "click Export file"',
  'do not click Export file',
]
test('speech that is withdrawn, hedged, typed, numeric or ambiguous never starts OCR', async (t) => {
  const { speech, seen, pump } = rigUp(t)
  for (const said of silentPhrases) {
    speech.partial(said)
    await pump()
    assert.strictEqual(seen.abortSignals.length, 0, said)
  }
})

test('no ring for duplicate, partial, failed or out-of-range matches', async (t) => {
  const scanResults = [
    [fileBox, { ...fileBox, text: 'EXPORT  FILE' }],
    [{ ...fileBox, text: 'Export file now' }],
    [{ ...fileBox, y: 1040 }],
    null,
    twoBoxes,
  ]
  const { speech, seen, pump } = rigUp(t, async () => {
    const upcoming = scanResults.shift()
    if (!upcoming) throw Error('OCR unavailable')
    return upcoming
  })
  for (let round = 0; round < 4; round++) {
    speech.partial('mark Export file')
    await pump()
    speech.cancel()
    assert.strictEqual(seen.rings.length, 0)
  }
  speech.partial('click Export file')
  await pump()
  assert.strictEqual(seen.rings.length, 1)
  speech.cancel()
  assert.strictEqual(seen.wipes, 1)
})

test('a newer phrase wins while an older scan is still pending', async (t) => {
  const stalled = Promise.withResolvers()
  let primed = true
  const { speech, seen, pump } = rigUp(t, () => {
    if (!primed) return twoBoxes
    primed = false
    return stalled.promise
  })
  speech.partial('click Share')
  await pump()
  speech.partial('click Export')
  assert.ok(seen.abortSignals[0].aborted)
  await pump()
  speech.partial('mark Export file')
  await pump()
  assert.strictEqual(seen.abortSignals.length, 1)
  stalled.resolve(twoBoxes)
  await pump(0)
  assert.strictEqual(seen.abortSignals.length, 2)
  assert.deepStrictEqual(
    seen.rings.map((a) => a.x),
    [fileBox.x],
  )
  speech.partial('circle Share')
  assert.strictEqual(seen.wipes, 1)
  speech.cancel()
  await pump()
  assert.strictEqual(seen.abortSignals.length, 2)
})

test('late scan results are dropped after cancel, expiry or a focus change', async (t) => {
  const gates = []
  const { speech, seen, pump } = rigUp(t, () => {
    const latch = Promise.withResolvers()
    gates.push(latch)
    return latch.promise
  })
  seen.focus = null
  speech.partial('click Share')
  await pump()
  seen.focus = 1
  speech.partial('click Share')
  seen.focus = 2
  await pump()
  assert.strictEqual(gates.length, 0)

  const interruptions = {
    cancel: () => speech.cancel(),
    expire: () => pump(1200),
    switch: () => {
      seen.focus = 'other'
    },
    'switch back': async () => {
      seen.focus = 'third'
      await pump(150)
      seen.focus = 'other'
    },
  }
  for (const [name, interrupt] of Object.entries(interruptions)) {
    speech.partial('click Share')
    await pump()
    await interrupt()
    if (name !== 'switch') assert.ok(seen.abortSignals.at(-1).aborted, name)
    gates.shift().resolve(twoBoxes)
    await pump(0)
    assert.strictEqual(seen.rings.length, 0, name)
  }
  speech.partial('click Share')
  await pump()
  gates.shift().resolve(twoBoxes)
  await pump(0)
  assert.strictEqual(seen.rings.length, 1)
  seen.focus = null
  await pump(150)
  assert.strictEqual(seen.wipes, 1)
})
