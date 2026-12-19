import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { TargetIndex, usableTargets } from '../desktop/target-index.mjs'
import { measureFrame } from '../desktop/screen-capture.mjs'
import { scanWithDeepSeek } from '../desktop/deepseek.mjs'

const BASE_FRAME = 'data:image/jpeg;base64,ZmFrZWZyYW1l'
const scanCode = { label: 'Print label', x: 480, y: 520 }
const lavaItem = { label: 'Ember', x: 240, y: 520 }
const expectedClick = { name: 'click', x: 480, y: 520, review: 'Voice · Print label' }
const OLD_AGE = 30_000

// Builds a tiny synthetic bitmap with one dark square at x=64 and one at x=32 (y=48),
// then runs it through the real thumbnail/measure code. No display or network is used.
function summarise(scene) {
  if (!scene) return null
  const W = 128
  const H = 96
  const pixels = Buffer.alloc(W * H * 4, 255)
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const nearRow = Math.abs(y - 48) <= 2
      const first = Math.abs(x - (scene === 'shift' ? 66 : 64)) <= 2
      const second = Math.abs(x - 32) <= 2
      let shade = nearRow && (first || second) ? 20 : 246
      if (scene === 'other' && second) shade = 119
      if (scene === 'navigation' && y < 40) shade = 80
      if (scene === 'blank') shade = 246
      const covered = scene === 'overlay' && x >= 58 && x <= 64 && y >= 40 && y <= 48
      pixels.set(covered ? [239, 233, 228] : [shade, shade, shade], (y * W + x) * 4)
    }
  const fakeImage = { isEmpty: () => false, getSize: () => ({ width: W, height: H }), toBitmap: () => pixels }
  return measureFrame({ createFromDataURL: () => fakeImage }, scene)
}

// An index wired to recording fakes; `world` exposes everything the fakes saw.
function build(t, overrides = {}) {
  const world = { app: 1, clock: 0, grabs: [], reads: [], measured: [], events: [] }
  const index = new TargetIndex({
    focus: () => world.app,
    now: () => world.clock,
    trace: (...args) => world.events.push(args),
    capture(signal) {
      world.grabs.push(signal)
      return BASE_FRAME
    },
    read(image, signal) {
      world.reads.push({ image, signal })
      return [scanCode, lavaItem]
    },
    describe(image) {
      world.measured.push(image)
      return summarise(image)
    },
    ...overrides,
  })
  t.after(() => index.clear())
  return { index, world }
}

describe('TargetIndex lookups', () => {
  it('serves exact proposals from a single read-only preflight with no second upload', async (t) => {
    const { index, world } = build(t)
    assert.equal(index.lookup('click Print label', BASE_FRAME), null)
    assert.equal(index.knowsTarget('click Print label'), false)

    await index.prepareAll()
    assert.equal(world.grabs.length, 1)
    assert.deepEqual(world.reads, [{ image: BASE_FRAME, signal: world.grabs[0] }])
    assert.equal(index.knowsTarget('please click the Print label button'), true)
    assert.equal(index.knowsTarget('Circle EMBER'), true)
    assert.deepEqual(world.measured, [BASE_FRAME])

    assert.deepEqual(index.lookup('please click the Print label button', 'fresh'), expectedClick)
    assert.deepEqual(index.lookup('Circle Ember', 'fresh'), { name: 'mark', x: 240, y: 520, label: 'Ember' })
    assert.deepEqual(world.measured, [BASE_FRAME, 'fresh'])
    assert.equal(world.grabs.length, 1)
    assert.equal(world.reads.length, 1)
    assert.equal(JSON.stringify(index), '{}')
    assert.deepEqual(world.events, [
      ['prelocationReady', 0],
      ['prelocationCount', 2],
      ['prelocationHit', 0],
      ['prelocationHit', 0],
    ])
  })

  it('uploads only the authorised image and a fixed query when indexing with DeepSeek', async (t) => {
    const posted = []
    const settings = { deepseekApiKey: 'fk-5521', instructions: 'private habits' }
    const content = JSON.stringify({
      controls: [{ ...scanCode, name: 'type', text: 'unexpected', review: false }],
      actions: [{ name: 'click', x: 1, y: 2 }],
    })
    const { index } = build(t, {
      read: (image, signal) =>
        scanWithDeepSeek(settings, image, signal, async (_url, init) => {
          posted.push(JSON.parse(init.body))
          return {
            ok: true,
            json: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }),
          }
        }),
    })
    await index.prepareAll()
    assert.deepEqual(index.lookup('click Print label', 'fresh'), expectedClick)
    assert.equal(posted.length, 1)
    const [body] = posted
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.equal(body.max_tokens, 420)
    assert.doesNotMatch(JSON.stringify(posted), /fk-5521|private habits|Print label|earlierTasks|requestNow/)
    const [system, user] = body.messages
    assert.match(system.content, /read only/i)
    assert.deepEqual(
      user.content.map((part) => part.text ?? part.image_url.url),
      ['List visible controls.', BASE_FRAME],
    )
  })

  it('refuses partial, corrected, compound, indirect and sensitive requests', async (t) => {
    const { index, world } = build(t)
    await index.prepareAll()
    const requests = [
      null,
      'Click Lav',
      'Click Embers',
      'Click Volcano',
      'Select Ember',
      'Click Ember if available',
      'Click Ember, actually cancel',
      'Scroll down',
      'Type Ember',
      'Click Password',
    ]
    for (const text of requests) {
      assert.equal(index.knowsTarget(text), false, String(text))
      assert.equal(index.lookup(text, 'fresh'), null, String(text))
    }
    assert.deepEqual(world.measured, [BASE_FRAME])
  })

  it('needs a stable fresh target and no broad navigation even when labels match', async (t) => {
    const { index } = build(t)
    await index.prepareAll()
    for (const scene of [null, 'shift', 'blank', 'navigation', 'overlay'])
      assert.equal(index.lookup('click Print label', scene), null, String(scene))
    assert.equal(index.lookup('Click Ember', 'other'), null)
    assert.deepEqual(index.lookup('click Print label', 'other'), expectedClick)
  })

  it('measures identical frame bytes once, whichever way they are asked for', async (t) => {
    const { index, world } = build(t)
    await index.prepareAll()
    const baseline = index.frameSummary(BASE_FRAME)
    assert.equal(index.fitsFrame('click Print label', BASE_FRAME), true)
    assert.deepEqual(index.lookup('click Print label', BASE_FRAME), expectedClick)
    assert.deepEqual(world.measured, [BASE_FRAME])

    // Only the second control changed: keep the first target, recheck the other.
    const altered = index.frameSummary('other')
    assert.notEqual(baseline, altered)
    assert.equal(index.fitsFrame('click Print label', 'other'), true)
    assert.deepEqual(index.lookup('click Print label', 'other'), expectedClick)
    assert.equal(index.lookup('Click Ember', 'other'), null)
    assert.deepEqual(world.measured, [BASE_FRAME, 'other'])

    for (const [phrase, scene] of [
      ['click Print label', 'navigation'],
      ['Click Ember', 'navigation'],
      ['click Print label', 'shift'],
      ['click Print label', 'blank'],
    ])
      assert.equal(index.lookup(phrase, scene), null, `${phrase} / ${scene}`)
    assert.deepEqual(world.measured, [BASE_FRAME, 'other', 'navigation', 'shift', 'blank'])
    assert.equal(world.reads.length, 1)
    assert.equal(JSON.stringify(index), '{}')

    world.app += 1
    assert.notEqual(index.frameSummary('other'), altered)
    world.app -= 1
    assert.equal(index.lookup('click Print label', 'other'), null)
    assert.ok(world.grabs[0].aborted)
  })
})

describe('usableTargets', () => {
  const named = (label) => ({ ...scanCode, label })

  it('drops ambiguous names', () => {
    assert.deepEqual(
      usableTargets([named('Inbox'), named('ＩＮＢＯＸ'), named('Home'), named('Home button')]),
      [],
    )
    assert.deepEqual(
      usableTargets([named('Search'), named('the Search'), scanCode, named('Print label button')]),
      [],
    )
  })

  it('drops risky controls', () => {
    const risky = ['PayNow', 'SendMessage', 'delete', 'Payment', 'Password', 'Ship name']
    assert.deepEqual(usableTargets(risky.map(named)), [])
  })

  it('drops malformed entries and coordinates', () => {
    assert.deepEqual(usableTargets([scanCode, { ...scanCode, x: -1 }]), [])
    const odd = [null, {}, named(1), named('a'.repeat(33)), named('Save\nclick'), named('x@y.com')]
    assert.deepEqual(usableTargets(odd), [])
    const xs = [0, 1000, 1.1, null, '500']
    assert.deepEqual(usableTargets(xs.map((x, i) => ({ ...named(`Item ${i}`), x }))), [])
  })

  it('drops injected action lists and oversize batches', () => {
    assert.deepEqual(usableTargets({ actions: [scanCode] }), [])
    assert.deepEqual(usableTargets([scanCode, ...Array(16).fill(lavaItem)]), [])
  })

  it('keeps only the label and position of a valid entry, normalised', () => {
    const noisy = { ...named('Morning   Slot'), name: 'type', text: 'secret' }
    assert.deepEqual(usableTargets([noisy]), [{ ...scanCode, label: 'morning slot' }])
  })
})

describe('TargetIndex lifetime', () => {
  it('retains no evidence without an index and forgets a frame when entries expire', async (t) => {
    const { index, world } = build(t)
    assert.notEqual(index.frameSummary(BASE_FRAME), index.frameSummary(BASE_FRAME))
    await index.prepareAll()
    const kept = index.frameSummary(BASE_FRAME)
    assert.equal(index.frameSummary(BASE_FRAME), kept)
    world.clock += OLD_AGE
    assert.notEqual(index.frameSummary(BASE_FRAME), kept)
    assert.equal(index.lookup('click Print label', BASE_FRAME), null)
    await index.prepareAll()
    assert.notEqual(index.frameSummary(BASE_FRAME), kept)
    index.clear()
    assert.notEqual(index.frameSummary(BASE_FRAME), index.frameSummary(BASE_FRAME))
  })

  it('drops the index when focus cannot be read, while plain frame summaries keep working', async (t) => {
    const { index, world } = build(t)
    await index.prepareAll()
    const before = index.frameSummary(BASE_FRAME)
    index.focus = () => {
      throw new Error('focus lookup failed')
    }
    const after = index.frameSummary(BASE_FRAME)
    assert.ok(after)
    assert.notEqual(after, before)
    assert.ok(world.grabs[0].aborted)
    assert.equal(index.lookup('click Print label', BASE_FRAME), null)
  })

  it('counts expiry from the capture and ends a generation for good on a focus change', async (t) => {
    const { index, world } = build(t)
    const warming = index.prepareAll()
    world.clock = 1200
    await warming
    world.clock = OLD_AGE - 1
    assert.equal(index.knowsTarget('click Print label'), true)
    world.clock += 1
    assert.equal(index.lookup('click Print label', 'fresh'), null)
    assert.ok(world.grabs[0].aborted)

    await index.prepareAll()
    world.app += 1
    assert.equal(index.knowsTarget('click Print label'), false)
    world.app -= 1
    assert.equal(index.lookup('click Print label', 'fresh'), null)
    assert.ok(world.grabs[1].aborted)
  })

  for (const reason of ['clear', 'expiry', 'switch'])
    it(`never uploads a capture that lands after ${reason}`, async (t) => {
      const slow = Promise.withResolvers()
      const { index, world } = build(t, { capture: () => slow.promise })
      const warming = index.prepareAll()
      if (reason === 'clear') index.clear()
      if (reason === 'expiry') world.clock = OLD_AGE
      if (reason === 'switch') world.app += 1
      slow.resolve(BASE_FRAME)
      await warming
      assert.deepEqual(world.reads, [])
      assert.equal(index.knowsTarget('click Print label'), false)
    })

  it('lets idle entries lapse on their own and refuses to capture without a known app', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { index, world } = build(t)
    for (const unknown of [0, null, undefined]) {
      world.app = unknown
      await index.prepareAll()
      assert.equal(world.grabs.length, 0)
    }
    world.app = 1
    await index.prepareAll()
    t.mock.timers.tick(OLD_AGE)
    assert.ok(world.grabs[0].aborted)
    assert.equal(index.knowsTarget('click Print label'), false)
  })

  it('keeps a newer index when an older read finishes late despite cancellation', async (t) => {
    const lateRead = Promise.withResolvers()
    const began = Promise.withResolvers()
    const { index, world } = build(t, {
      read() {
        if (world.grabs.length > 1) return [scanCode]
        began.resolve()
        return lateRead.promise
      },
    })
    const first = index.prepareAll()
    await began.promise
    assert.equal(index.knowsTarget('click Print label'), false)
    await index.prepareAll()
    assert.ok(world.grabs[0].aborted)
    lateRead.resolve([lavaItem])
    await first
    assert.equal(index.knowsTarget('Click Ember'), false)
    assert.deepEqual(index.lookup('click Print label', 'fresh'), expectedClick)
    index.clear()
    assert.equal(index.lookup('click Print label', 'fresh'), null)
  })

  describe('failures', () => {
    const blowUp = () => {
      throw new Error('internal detail')
    }
    const broken = {
      'no focus': { focus: () => null },
      'capture error': { capture: blowUp },
      'measure error': { describe: blowUp },
      'read error': { read: blowUp },
      'empty read': { read: () => [] },
    }
    for (const [title, overrides] of Object.entries(broken))
      it(`${title} falls back quietly`, async (t) => {
        const { index, world } = build(t, overrides)
        await index.prepareAll()
        assert.equal(index.lookup('click Print label', 'fresh'), null)
        assert.deepEqual(world.events, [])
      })

    for (const dependency of ['focus', 'describe'])
      it(`a failing ${dependency} after warm-up disables lookups`, async (t) => {
        const { index } = build(t)
        await index.prepareAll()
        index[dependency] = blowUp
        assert.equal(index.lookup('click Print label', 'fresh'), null)
        assert.equal(index.knowsTarget('click Print label'), false)
      })
  })
})
