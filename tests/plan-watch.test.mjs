import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { measureFrame } from '../desktop/screen-capture.mjs'
import { watchScreen } from '../desktop/plan-watch.mjs'
import { PlanTurn } from '../core/plan-turn.mjs'
import { defaultSettings, TaskSession } from '../core/task-session.mjs'

const HEIGHT = 100

// Synthetic grayscale screen: a small dark cross in the middle plus optional extras.
function shot(variant = 'base', width = 160) {
  const px = Buffer.alloc(width * HEIGHT * 4, 255)
  const dark = {
    base: (x, y) => Math.abs(x - 80) <= 4 && Math.abs(y - 50) <= 2,
    clock: (x, y) => (Math.abs(x - 80) <= 4 && Math.abs(y - 50) <= 2) || (x < 8 && y < 5),
    modal: (x, y) =>
      (Math.abs(x - 80) <= 4 && Math.abs(y - 50) <= 2) || (x > 20 && x < 140 && y > 22 && y < 80),
    covered: () => false,
    preview: (x, y) =>
      (Math.abs(x - 80) <= 4 && Math.abs(y - 50) <= 2) || Math.abs(Math.hypot(x - 80, y - 50) - 5) < 1,
  }[variant]
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4
      px.fill(dark(x, y) ? 24 : 240, off, off + 3)
    }
  }
  const fake = { getSize: () => ({ width, height: HEIGHT }), toBitmap: () => px, isEmpty: () => false }
  return measureFrame({ createFromDataURL: () => fake }, 'frame')
}

const clickAt = { name: 'click', x: 500, y: 500 }
const reference = shot()
const common = {
  focusAtStart: 'window',
  focus: () => 'window',
  baseline: reference,
  action: () => clickAt,
  signal: new AbortController().signal,
  evidence: (f) => f,
  intervalMs: 15,
}

const staleCases = [
  ['new dialog', () => shot('modal'), 'body'],
  ['target hidden', () => shot('covered'), 'target'],
  ['display resized', () => shot('base', 200), 'display'],
  ['capture lost', () => null, 'capture'],
]
for (const [label, make, reason] of staleCases) {
  test(`edge noise passes, then ${label} reports "${reason}" exactly once`, async () => {
    const reported = []
    let current = shot('clock')
    const w = watchScreen({ ...common, read: async () => current, markStale: (r) => reported.push(r) })
    await w.check()
    assert.strictEqual(reported.length, 0)
    current = make()
    await w.check()
    await w.check()
    assert.deepStrictEqual(reported, [reason])
  })
}

test('the last check waits for a sample already running and uses the target known by then', async () => {
  let known
  let reads = 0
  let reading = false
  const reported = []
  const firstRead = Promise.withResolvers()
  const w = watchScreen({
    ...common,
    action: () => known,
    markStale: (r) => reported.push(r),
    async read() {
      assert.ok(!reading)
      reading = true
      reads += 1
      const out = reads === 1 ? await firstRead.promise : shot('covered')
      reading = false
      return out
    },
  })
  const early = w.check()
  known = clickAt
  const last = w.check()
  firstRead.resolve(reference)
  await Promise.all([early, last])
  assert.strictEqual(reads, 2)
  assert.deepStrictEqual(reported, ['target'])
})

test('after abort, a capture that ignores the signal still cannot mark anything stale', async () => {
  const gate = Promise.withResolvers()
  const reported = []
  const stopper = new AbortController()
  let readSignal
  const w = watchScreen({
    ...common,
    signal: stopper.signal,
    markStale: (r) => reported.push(r),
    read(sig) {
      readSignal = sig
      return gate.promise
    },
  })
  const inFlight = w.check()
  stopper.abort()
  assert.ok(readSignal.aborted)
  gate.resolve(shot('modal'))
  await inFlight
  assert.strictEqual(reported.length, 0)
})

test(
  'during slow planning the sampler spots a change and the stale reply is discarded',
  { timeout: 2000 },
  async () => {
    let screen = reference
    let grabs = 0
    let planCalls = 0
    const blocker = Promise.withResolvers()
    const performed = []
    const session = new TaskSession(
      {
        currentFocusId: common.focus,
        watchPlanning: (opts) =>
          watchScreen({
            ...common,
            ...opts,
            baseline: screen,
            read: async () => {
              grabs += 1
              return screen
            },
          }),
        async plan(task, signal) {
          task.followFrame('screen')
          planCalls += 1
          if (planCalls > 1) return [{ name: 'done', text: 'Dialog visible' }]
          const late = await blocker.promise
          signal.throwIfAborted()
          return late
        },
        carryOut: (a) => performed.push(a),
      },
      () => {},
    )
    session.config = { ...defaultSettings, desktop: true, mode: 'vision', shortcuts: false }
    const run = session.startTask('Describe the current page')
    await sleep(35)
    assert.ok(grabs > 0)
    screen = shot('modal')
    await sleep(55)
    assert.strictEqual(planCalls, 2)
    blocker.resolve([clickAt])
    await run
    assert.strictEqual(session.state.text, 'Dialog visible')
    assert.strictEqual(performed.length, 0)
    const grabsAtEnd = grabs
    await sleep(32)
    assert.strictEqual(grabs, grabsAtEnd)
  },
)

for (const alreadyAway of [false, true]) {
  test(`focus moved ${alreadyAway ? 'before' : 'during'} capture pauses the turn without reading pixels`, async () => {
    const reported = []
    let focusNow = alreadyAway ? 'elsewhere' : 'window'
    let reads = 0
    const w = watchScreen({
      ...common,
      focus: () => focusNow,
      markStale: (r) => reported.push(r),
      async read() {
        reads += 1
        focusNow = 'elsewhere'
        return reference
      },
      evidence() {
        throw Error('unexpected pixels')
      },
    })
    await w.check()
    assert.strictEqual(reads, alreadyAway ? 0 : 1)
    assert.deepStrictEqual(reported, ['focus'])
  })
}

for (const [reason, expectedWhen] of [
  ['target', 'its own mark leaves the target alone, then a click on it is revoked'],
  ['body', 'a changed body after the mark is revoked'],
]) {
  test(`stream of a mark: ${expectedWhen}`, async () => {
    const turn = new PlanTurn(new AbortController().signal)
    const mark = { name: 'mark', x: 500, y: 500 }
    let screen = reference
    turn.watch((opts) => watchScreen({ ...common, ...opts, read: async () => screen }))
    try {
      const plan = await turn.stream(
        async (notify) => {
          notify(mark, 0)
          await turn.watcher.check()
          turn.signal.throwIfAborted()
          return [mark]
        },
        turn.signal,
        false,
        {
          draw() {
            screen = shot('preview')
          },
          clear() {},
        },
      )
      turn.select(plan)
      await turn.check(mark)
      if (reason === 'body') screen = shot('modal')
      const checked = reason === 'body' ? mark : clickAt
      await assert.rejects(turn.check(checked), (err) => err.reason === reason)
    } finally {
      turn.abort()
    }
  })
}

const calmCases = [
  ['covered target is stale', 'covered', {}, 'target'],
  ['trusting mode tolerates it', 'covered', { trusting: true }, undefined],
  ['no target means a side change is ignored', 'modal', { action: () => undefined }, undefined],
]
for (const [label, variant, extra, expected] of calmCases) {
  test(`calm watcher: ${label}`, async () => {
    const reported = []
    const w = watchScreen({
      ...common,
      calm: true,
      ...extra,
      read: async () => shot(variant),
      markStale: (r) => reported.push(r),
    })
    await w.check()
    w.stop()
    assert.strictEqual(reported[0], expected)
  })
}
