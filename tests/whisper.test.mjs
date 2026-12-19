import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UtteranceBuffer, WhisperTranscriber } from '../desktop/whisper.mjs'

const rate = 16000
const sound = (seconds, level = 0.1) =>
  Float32Array.from({ length: rate * seconds }, (_, i) => Math.sin(i / 7) * level)
const feed = (buffer, samples) => {
  const done = []
  for (let at = 0; at < samples.length; at += 1600) {
    const whole = buffer.take(samples.subarray(at, at + 1600))
    if (whole) done.push(whole)
  }
  return done
}

test('a sentence ends with a real pause, and a short gap stays inside it', () => {
  const buffer = new UtteranceBuffer(0.7)
  assert.deepEqual(feed(buffer, new Float32Array(rate * 3)), [])
  assert.deepEqual(feed(buffer, sound(1)), [])
  assert.deepEqual(feed(buffer, new Float32Array(rate * 0.4)), [])
  assert.deepEqual(feed(buffer, sound(1)), [])
  const [whole, ...more] = feed(buffer, new Float32Array(rate))
  assert.equal(more.length, 0)
  assert(whole.length > rate * 3 && whole.length < rate * 3.4)
})

test('a click of the mouse is not a sentence, and endless sound is cut before 30 seconds', () => {
  const buffer = new UtteranceBuffer(0.7)
  feed(buffer, sound(0.1))
  assert.deepEqual(feed(buffer, new Float32Array(rate * 2)), [])
  const [first] = feed(buffer, sound(40))
  assert(first.length <= rate * 28.2)
})

test('whole sentences are written once, with the chosen language, and breathing is ignored', () => {
  const heard = []
  let answer = ' ক্রোম খোলো '
  let setup
  class Recognizer {
    constructor(options) {
      setup = options
    }
    createStream() {
      return { acceptWaveform() {} }
    }
    decode() {}
    getResult() {
      return { text: answer }
    }
  }
  const speech = new WhisperTranscriber('', (...words) => heard.push(words), 'fast', 'bn', Recognizer)
  const say = () => {
    for (const part of [sound(1), new Float32Array(rate)])
      for (let at = 0; at < part.length; at += 1600) speech.push(part.subarray(at, at + 1600))
  }
  say()
  assert.deepEqual(heard, [['ক্রোম খোলো', true]])
  assert.equal(setup.modelConfig.whisper.language, 'bn')
  for (answer of [' Thank you.', '...', 'you']) say()
  assert.equal(heard.length, 1)
})
