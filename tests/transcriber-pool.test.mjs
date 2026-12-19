import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { TranscriberPool } from '../desktop/transcriber-pool.mjs'
import { runTranscriber } from '../desktop/transcriber-thread.mjs'

// An in-process stand-in for a worker thread. Both halves of the real
// message protocol run, but delivery is manual: `pump()` moves queued
// messages each way, so tests can create in-flight audio and transcripts.
function makeHarness() {
  const spawned = []
  const log = []

  class FakeWorker extends EventEmitter {
    toThread = []
    toHost = []
    channel = new EventEmitter()
    resetCount = 0
    decodedCount = 0
    terminated = false

    constructor(_url, { workerData }) {
      super()
      spawned.push(this)
      const self = this
      this.channel.postMessage = (msg) => this.toHost.push(msg)
      this.channel.close = () => {
        this.terminated = true
      }
      class StubDecoder {
        text = ''
        constructor(modelPath, publish, pace) {
          self.path = modelPath
          self.pace = pace
          this.publish = publish
        }
        reset() {
          self.resetCount += 1
          this.text = ''
        }
        push(chunk) {
          self.decodedCount += 1
          this.text += chunk[0]
          this.publish(this.text, chunk[0] > 1)
        }
      }
      runTranscriber(this.channel, workerData, StubDecoder)
    }
    postMessage(msg) {
      this.toThread.push(msg)
    }
    // Deliver host -> thread only.
    decode() {
      for (const msg of this.toThread.splice(0)) this.channel.emit('message', msg)
    }
    // Deliver both directions.
    pump() {
      this.decode()
      for (const msg of this.toHost.splice(0)) this.emit('message', msg)
    }
    terminate() {
      this.terminated = true
    }
  }

  const pool = new TranscriberPool(FakeWorker)
  const begin = (tag, pace = 'normal', path = 'model') =>
    pool.start({
      pace,
      path,
      onReady: () => log.push([tag, 'ready']),
      onText: (text, isFinal) => log.push([tag, text, isFinal]),
      onError: () => log.push([tag, 'error']),
    })
  const feed = (value) => pool.push(Float32Array.of(value))
  return { pool, begin, feed, spawned, log }
}

test('worker loads on first start, stays warm 45s after mute, and ends on close', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, begin, feed, log, spawned } = makeHarness()
  pool.stop()
  feed(1)
  assert.strictEqual(spawned.length, 0)

  begin('a')
  const [w] = spawned
  feed(1)
  w.pump()
  pool.stop()
  w.pump()
  assert.strictEqual(w.resetCount, 1)
  feed(8)
  assert.strictEqual(w.toThread.length, 0)

  t.mock.timers.tick(44999)
  begin('b')
  t.mock.timers.tick(45000)
  feed(2)
  w.pump()
  assert.strictEqual(spawned.length, 1)
  assert.strictEqual(w.terminated, false)
  assert.deepStrictEqual(log, [
    ['a', 'ready'],
    ['a', '1', false],
    ['b', 'ready'],
    ['b', '2', true],
  ])

  pool.stop()
  t.mock.timers.tick(44999)
  pool.stop()
  assert.strictEqual(w.terminated, false)
  t.mock.timers.tick(1)
  w.pump()
  assert.strictEqual(w.terminated, true)

  begin('c')
  assert.strictEqual(spawned.length, 2)
  pool.close()
  pool.close()
  spawned[1].pump()
  assert.strictEqual(spawned[1].terminated, true)
})

test('mute throws away queued audio and stale ready/partial/final messages, even across a restart', () => {
  const { pool, begin, feed, log, spawned } = makeHarness()
  begin('stale')
  const [w] = spawned
  feed(1)
  feed(2)
  w.decode()
  feed(3)
  pool.stop()
  begin('fresh')
  feed(4)
  w.pump()
  assert.strictEqual(w.decodedCount, 3)
  assert.strictEqual(w.resetCount, 1)
  assert.deepStrictEqual(log, [
    ['fresh', 'ready'],
    ['fresh', '4', true],
  ])
  feed(5)
  w.decode()
  pool.stop()
  w.pump()
  assert.strictEqual(log.length, 2)
  pool.close()
})

test('changing pace or model swaps the worker; late exits from old ones are ignored', () => {
  const { pool, begin, feed, log, spawned } = makeHarness()
  begin('one')
  begin('two', 'fast')
  pool.stop()
  begin('three', 'fast', 'other-model')
  const [w1, w2, w3] = spawned
  w1.pump()
  w2.pump()
  assert.ok(w1.terminated && w2.terminated)
  assert.deepStrictEqual([w2.pace, w3.path], ['fast', 'other-model'])

  w1.emit('exit', 1)
  w2.emit('error', Error('late'))
  feed(2)
  w3.pump()
  assert.deepStrictEqual(log, [
    ['three', 'ready'],
    ['three', '2', true],
  ])

  w3.emit('error', Error('engine crashed'))
  w3.emit('exit', 1)
  w3.pump()
  assert.ok(w3.terminated)
  assert.deepStrictEqual(log.slice(2), [['three', 'error']])

  begin('four', 'fast', 'other-model')
  spawned[3].emit('exit', 0)
  assert.deepStrictEqual(log.at(-1), ['four', 'error'])
  pool.close()
})

test('a genuine worker pointed at a missing model reports an error and frees the pool', async () => {
  const pool = new TranscriberPool()
  const missing = new URL('./missing-voice-fixture/', import.meta.url).pathname
  try {
    const failure = await new Promise((resolve, reject) => {
      pool.start({
        path: missing,
        onReady: () => reject(Error('Wrong speech model')),
        onError: resolve,
      })
    })
    assert.match(failure.message, /speech pack is missing/)
  } finally {
    pool.close()
  }
})

test('closing while the model is still loading drops queued audio before shutdown', () => {
  const { pool, begin, feed, spawned, log } = makeHarness()
  begin('warming')
  feed(1)
  pool.close()
  const [w] = spawned
  assert.strictEqual(w.terminated, false)
  w.pump()
  assert.strictEqual(w.terminated, true)
  assert.strictEqual(w.decodedCount, 0)
  assert.deepStrictEqual(log, [])
})
