import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MacSpeech } from '../desktop/mac-speech.mjs'

function fakeProgram() {
  const child = new EventEmitter()
  child.written = []
  child.stdin = Object.assign(new EventEmitter(), { write: (b) => child.written.push(b), end() {} })
  child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
  child.kill = () => (child.killed = true)
  return child
}

test('words arrive whole, however the output is cut, and nothing after the microphone closes', () => {
  const children = []
  const speech = new MacSpeech('program', () => (children.push(fakeProgram()), children.at(-1)))
  const heard = []
  let ready = 0
  const failed = []
  const hooks = {
    onText: (...a) => heard.push(a),
    onReady: () => ready++,
    onError: (e) => failed.push(e),
  }
  speech.start(hooks)
  const [first] = children
  first.stdout.emit('data', '{"ready":true}\n{"text":"Open","fin')
  first.stdout.emit('data', 'al":false}\nnot json\n{"text":"Open Chrome.","final":true}\n')
  assert.equal(ready, 1)
  assert.deepEqual(heard, [
    ['Open', false],
    ['Open Chrome.', true],
  ])
  speech.push(new Float32Array([0.5, -0.5]).subarray(1))
  assert.equal(first.written[0].readFloatLE(0), -0.5)
  assert.equal(first.written[0].length, 4)
  speech.stop()
  assert(first.killed)
  first.stdout.emit('data', '{"text":"late","final":true}\n')
  first.emit('exit', null)
  speech.push(new Float32Array(1))
  assert.equal(heard.length, 2)
  assert.equal(failed.length, 0)
  speech.start(hooks)
  children[1].emit('exit', 5)
  assert.equal(failed.length, 1)
  assert(children[1].killed)
})
