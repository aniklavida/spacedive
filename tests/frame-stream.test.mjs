import test from 'node:test'
import assert from 'node:assert/strict'
import { FrameStream } from '../desktop/frame-stream.mjs'

const settle = () => new Promise((resolve) => setImmediate(resolve))
const fresh = () => new AbortController().signal
const gate = () => Promise.withResolvers()

// Builds a stream on a fake clock. `produce(world)` returns (or promises) the next frame.
function rig(t, produce) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const world = { now: 0, focus: 1, open: true, grabs: [], running: 0, maxRunning: 0 }
  const stream = new FrameStream({
    now: () => world.now,
    wants: () => world.open,
    focus: () => world.focus,
    digest: (frame) => `h:${frame}`,
    async capture(signal, small) {
      world.grabs.push({ signal, small, at: world.now })
      world.maxRunning = Math.max(world.maxRunning, ++world.running)
      try {
        return await produce(world)
      } finally {
        world.running -= 1
      }
    },
  })
  t.after(() => stream.stop())
  const tick = async (ms) => {
    world.now += ms
    t.mock.timers.tick(ms)
    await settle()
  }
  return { world, stream, tick }
}

// The first capture waits on `hold`; later ones return `later`.
const firstHeld = (hold, later) => (w) => (w.grabs.length === 1 ? hold.promise : later)

test('a single capture slot slows down on a still screen and speeds up after a change', async (t) => {
  const { world, stream, tick } = rig(t, (w) => (w.grabs.length < 6 ? 'old' : 'new'))
  stream.start('owner', true)
  stream.start('owner', true)
  await settle()
  assert.equal(stream.active, true)
  assert.deepEqual(stream.latest(), {
    frame: 'old',
    hash: 'h:old',
    startedAt: 0,
    completedAt: 0,
    focus: 1,
    generation: 1,
  })
  for (const wait of [100, 200, 400, 800, 800, 100]) {
    const seen = world.grabs.length
    await tick(wait - 1)
    assert.equal(world.grabs.length, seen, `no capture before ${wait} ms`)
    await tick(1)
    assert.equal(world.grabs.length, seen + 1, `one capture at ${wait} ms`)
  }
  assert.equal(stream.latest().frame, 'new')
  assert.ok(world.grabs.every((g) => g.small))
  assert.equal(world.maxRunning, 1)
})

test('reads asked for after a time ignore older frames, even one already being captured', async (t) => {
  const hold = gate()
  const { world, stream } = rig(t, firstHeld(hold, 'post'))
  stream.start('owner')
  world.now = 10
  const both = [stream.read(fresh(), { after: 10 }), stream.read(fresh(), { after: 10 })]
  world.now = 45
  hold.resolve('pre')
  assert.deepEqual(await Promise.all(both), ['post', 'post'])
  assert.equal(world.maxRunning, 1)
  assert.equal(world.grabs.length, 2)
  const kept = stream.latest()
  assert.deepEqual([kept.startedAt, kept.completedAt], [45, 45])
  world.now += 121
  assert.equal(stream.latest(), null, 'frames expire')
  assert.equal(await stream.read(fresh()), 'post')
  assert.equal(world.grabs.length, 3)
})

test('one reader can leave without hurting another, and markStale restarts capture serially', async (t) => {
  const hold = gate()
  const { world, stream } = rig(t, firstHeld(hold, 'again'))
  stream.start('owner')
  const quitter = new AbortController()
  const leaving = stream.read(quitter.signal)
  const staying = stream.read(fresh())
  quitter.abort()
  await assert.rejects(leaving, { name: 'AbortError' })
  assert.equal(world.grabs[0].signal.aborted, false)
  stream.markStale()
  assert.equal(world.grabs[0].signal.aborted, true)
  assert.equal(stream.latest(), null)
  hold.resolve('obsolete')
  assert.equal(await staying, 'again')
  assert.equal(stream.latest().generation, 2)
  assert.equal(world.grabs.length, 2)
  assert.equal(world.maxRunning, 1)
})

test('when approval is pending, nothing is kept and a late capture result is thrown away', async (t) => {
  const hold = gate()
  const { world, stream, tick } = rig(t, firstHeld(hold, 'later'))
  stream.start('owner')
  const waiting = stream.read(fresh())
  world.open = false
  assert.equal(stream.latest(), null)
  assert.equal(stream.active, false)
  await assert.rejects(waiting, { name: 'AbortError' })
  hold.resolve('sensitive')
  await tick(5000)
  assert.equal(world.grabs.length, 1)
  world.open = true
  await assert.rejects(stream.read(fresh()), { name: 'AbortError' })
  stream.start('owner')
  assert.equal(await stream.read(fresh()), 'later')
  stream.stop()
  assert.equal(stream.latest(), null)
  await tick(5000)
  assert.equal(world.grabs.length, 2)
})

test('starting for a new owner drops the previous owner’s reader and frame', async (t) => {
  const hold = gate()
  const { world, stream } = rig(t, firstHeld(hold, 'fresh'))
  stream.start('one')
  const inherited = stream.read(fresh())
  stream.start('two', true)
  await assert.rejects(inherited, { name: 'AbortError' })
  assert.equal(world.grabs.length, 1)
  hold.resolve('leftover')
  assert.equal(await stream.read(fresh()), 'fresh')
  assert.equal(world.maxRunning, 1)
  assert.equal(world.grabs[1].small, true)
})

test('a focus change while capturing voids that frame; a seen focus change evicts the stored one', async (t) => {
  const hold = gate()
  const { world, stream } = rig(t, firstHeld(hold, 'second app'))
  stream.start('owner')
  const reading = stream.read(fresh())
  world.focus = 2
  hold.resolve('first app')
  assert.equal(await reading, 'second app')
  assert.equal(stream.latest().focus, 2)
  world.focus = 3
  assert.equal(stream.latest(), null)
  world.focus = 2
  assert.equal(stream.latest(), null, 'it does not come back when focus returns')
})

test('a slow capture cannot make an expired frame look new', async (t) => {
  const { world, stream } = rig(t, (w) => {
    w.now += 300
    return 'slow'
  })
  stream.start('owner')
  await assert.rejects(stream.read(fresh()), /out of date/)
  assert.equal(stream.latest(), null)
  assert.equal(world.grabs.length, 2)
})

test('an eager capture before the barrier costs one extra grab, a lazy one does not', async (t) => {
  // The compositor takes 36 ms; the session stamps its barrier 1 ms after the input.
  let finish = null
  const { world, stream } = rig(t, (w) => {
    if (w.grabs.length === 1) return 'seed'
    const stamp = w.now
    return new Promise((resolve) => {
      finish = () => resolve(String(stamp))
    })
  })
  stream.start('owner')
  await settle()
  const trial = async (eager) => {
    const before = world.grabs.length
    stream.markStale()
    assert.equal(stream.latest(), null)
    if (eager) stream.captureNow()
    const barrier = ++world.now
    let result
    const done = stream.read(fresh(), { after: barrier, maxAge: 360 }).then((frame) => {
      assert.ok(Number(frame) >= barrier)
      result = { captures: world.grabs.length - before, elapsed: world.now - barrier }
    })
    for (let round = 0; round < 2 && finish; round++) {
      world.now = world.grabs.at(-1).at + 36
      finish()
      finish = null
      await settle()
    }
    assert.ok(result)
    await done
    return result
  }
  assert.deepEqual(await trial(true), { captures: 2, elapsed: 71 })
  assert.deepEqual(await trial(false), { captures: 1, elapsed: 36 })
  assert.equal(world.maxRunning, 1)
})

test('stale input refreshes on the next tick, unless a review has switched capture off', async (t) => {
  const { world, stream, tick } = rig(t, (w) => String(w.now))
  stream.start('owner')
  await settle()
  stream.markStale()
  assert.equal(world.grabs.length, 1)
  await tick(1)
  assert.equal(world.grabs.length, 2)
  assert.equal(stream.latest().startedAt, 1)
  stream.markStale()
  world.open = false
  await tick(1)
  stream.captureNow()
  assert.equal(stream.active, false)
  assert.equal(world.grabs.length, 2)
})

test('a captureNow hint wakes the idle backoff, and hints plus readers share a single frame', async (t) => {
  const slow = gate()
  const { world, stream, tick } = rig(t, (w) => (w.grabs.length <= 4 ? 'flat' : slow.promise))
  stream.start('owner')
  await settle()
  for (const ms of [100, 200, 400, 111]) await tick(ms)
  assert.equal(world.grabs.length, 4)
  stream.captureNow()
  stream.captureNow()
  assert.equal(world.grabs.length, 5)
  const reading = stream.read(fresh(), { maxAge: 110 })
  await tick(35)
  slow.resolve('changed')
  assert.equal(await reading, 'changed')
  stream.captureNow()
  assert.equal(world.grabs.length, 5)
  assert.equal(world.maxRunning, 1)
  await tick(100)
  assert.equal(world.grabs.length, 6)
})
