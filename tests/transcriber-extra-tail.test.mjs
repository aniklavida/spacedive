import assert from 'node:assert/strict'
import test from 'node:test'
import { Transcriber } from '../desktop/transcriber.mjs'

// A fake streaming decoder: after a long padded chunk it yields the final
// words; mic packets are always 10 ms (160 samples at 16 kHz).
function makeRig({ hint = 'Click Lava', primary = 'Click Lava', fast = true, lookahead = true } = {}) {
  const decoders = []
  const emitted = []
  const backend = {
    createStream() {
      const d = {
        pending: [],
        padded: false,
        acceptWaveform({ sampleRate, samples }) {
          assert.strictEqual(sampleRate, 16000)
          if (samples.length > 16000) {
            d.padded = true
            const words = d === decoders[0] ? primary : hint
            d.pending.push({ text: words }, { text: words }, { text: words, end: true })
          } else if (samples[0] > 0 && !d.current) {
            d.pending.push({ text: 'Click' })
          }
        },
      }
      decoders.push(d)
      return d
    },
    isReady: (d) => d.pending.length > 0,
    decode(d) {
      d.current = d.pending.shift()
    },
    getResult: (d) => d.current,
    isEndpoint: (d) => Boolean(d.current.end),
  }
  const transcriber = Object.assign(Object.create(Transcriber.prototype), {
    recognizer: backend,
    fast,
    onText: (text, isFinal) => emitted.push([text, isFinal]),
  })
  transcriber.reset()
  transcriber.useLookahead(lookahead)
  const talk = (ms) => feed(ms, 0.1)
  const hush = (ms) => feed(ms, 0)
  function feed(ms, level) {
    for (let t = 0; t < ms; t += 10) transcriber.push(new Float32Array(160).fill(level))
  }
  const finals = () => emitted.filter(([, isFinal]) => isFinal)
  return { decoders, emitted, talk, hush, finals, transcriber }
}

test('the throwaway decoder can propose a target; only the main one commits after real quiet', () => {
  const { decoders, emitted, talk, hush, finals } = makeRig()
  talk(360)
  hush(170)
  assert.deepStrictEqual(emitted, [['Click', false]])
  hush(10)
  assert.ok(decoders[1].padded)
  assert.deepStrictEqual(emitted.at(-1), ['Click Lava', false])
  hush(210)
  assert.ok(!decoders[0].padded)
  assert.strictEqual(finals().length, 0)
  hush(10)
  assert.ok(decoders[0].padded)
  assert.deepStrictEqual(emitted.at(-1), ['Click Lava', true])
  assert.strictEqual(finals().length, 1)
})

test('when the main decoder disagrees with the hint, its text is what gets finalized', () => {
  const { talk, hush, emitted, finals } = makeRig({ primary: 'Click Jungle' })
  talk(300)
  hush(420)
  assert.deepStrictEqual(emitted.slice(-2), [
    ['Click Jungle', false],
    ['Click Jungle', true],
  ])
  assert.deepStrictEqual(finals(), [['Click Jungle', true]])
})

test('more speech withdraws the proposed target and never pads the main decoder', () => {
  const { talk, hush, emitted, decoders, finals } = makeRig()
  talk(320)
  hush(240)
  assert.strictEqual(emitted.at(-1)[0], 'Click Lava')
  talk(10)
  assert.deepStrictEqual(emitted.at(-1), ['Click', false])
  hush(500)
  assert.ok(!decoders[0].padded)
  assert.strictEqual(finals().length, 0)
})

const noEarlyFinal = [
  ['fast mode off', { fast: false }, 400],
  ['lookahead off', { lookahead: false }, 400],
  ['blip too short', {}, 100],
  ['utterance too long', {}, 2700],
  ['free-form label', { hint: 'Click New folder' }, 400],
  ['conditional label', { hint: 'Click Help if available' }, 400],
  ['non-click verb', { hint: 'Circle Save' }, 400],
]
for (const [why, opts, speechMs] of noEarlyFinal) {
  test(`no early final: ${why}`, () => {
    const { talk, hush, emitted, decoders } = makeRig(opts)
    talk(speechMs)
    hush(450)
    assert.deepStrictEqual(emitted, [['Click', false]])
    assert.ok(!decoders[0].padded)
    if (opts.lookahead === false || opts.fast === false) assert.strictEqual(decoders.length, 1)
  })
}

test('reset discards the hint and buffered words without committing them', () => {
  const { talk, hush, emitted, finals, transcriber } = makeRig()
  talk(600)
  hush(240)
  transcriber.reset()
  hush(460)
  assert.strictEqual(finals().length, 0)
  assert.strictEqual(transcriber.last, '')
  assert.ok(emitted.length > 0)
})
