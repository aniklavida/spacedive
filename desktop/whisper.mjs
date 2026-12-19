// Speech in almost any language. Whisper needs the whole sentence, so it listens
// for a pause and then writes everything at once. Nothing leaves the computer.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { LeadBuffer, speechCache } from './transcriber.mjs'

export const whisperPackName = 'sherpa-onnx-whisper-turbo'
// Offered in the interface only once a verified checksum is filled in here.
export const whisperPackHash = ''
export const defaultWhisperPack = join(speechCache, whisperPackName)

export function findWhisperPack(folder = defaultWhisperPack) {
  const files = {
    encoder: join(folder, 'turbo-encoder.int8.onnx'),
    decoder: join(folder, 'turbo-decoder.int8.onnx'),
    tokens: join(folder, 'turbo-tokens.txt'),
  }
  if (Object.values(files).every((file) => existsSync(file))) return files
}

const sampleRate = 16000
const longest = sampleRate * 28
// What the model writes for breathing and room noise.
const noise =
  /^[\s\p{P}]*(?:thank you(?: for watching| so much)?|thanks for watching|bye|you|\p{P}*)[\s\p{P}]*$/iu

// Finds one utterance in the stream: from just before the first sound to a pause.
export class UtteranceBuffer {
  constructor(pause = 0.7) {
    this.pause = pause * sampleRate
    this.clear()
  }

  clear() {
    this.lead = new LeadBuffer()
    this.parts = []
    this.length = this.quiet = this.voiced = 0
  }

  // Returns the samples of a finished utterance, or null while it goes on.
  take(samples) {
    const part = this.lead ? this.lead.take(samples) : samples
    if (!part) return null
    this.lead = null
    this.parts.push(part.slice())
    this.length += part.length
    let loudness = 0
    for (const value of part) loudness += value * value
    if (loudness >= part.length * 0.008 ** 2) {
      this.quiet = 0
      this.voiced += part.length
    } else this.quiet += part.length
    if (this.quiet < this.pause && this.length < longest) return null
    const heard = this.voiced >= sampleRate * 0.25
    const whole = heard ? new Float32Array(this.length) : null
    let at = 0
    if (heard)
      for (const piece of this.parts) {
        whole.set(piece, at)
        at += piece.length
      }
    this.clear()
    return whole
  }
}

export class WhisperTranscriber {
  constructor(folder, onText, pace = 'normal', language = '', Recognizer) {
    const files = findWhisperPack(folder)
    if (!files && !Recognizer) throw Error('The speech model for many languages is missing.')
    Recognizer ??= createRequire(import.meta.url)('sherpa-onnx-node').OfflineRecognizer
    const { tokens, ...whisper } = files ?? {}
    this.recognizer = new Recognizer({
      featConfig: { sampleRate, featureDim: 80 },
      modelConfig: {
        whisper: { ...whisper, language, task: 'transcribe', tailPaddings: -1 },
        tokens,
        numThreads: 4,
        provider: 'cpu',
        debug: 0,
      },
    })
    this.onText = onText
    this.heard = new UtteranceBuffer(pace === 'fast' ? 0.6 : 0.8)
  }

  reset() {
    this.heard.clear()
  }

  push(samples) {
    if (!samples.length) return
    const utterance = this.heard.take(samples)
    if (!utterance) return
    const stream = this.recognizer.createStream()
    stream.acceptWaveform({ sampleRate, samples: utterance })
    this.recognizer.decode(stream)
    const text = this.recognizer.getResult(stream).text.trim()
    if (text && !noise.test(text)) this.onText(text, true)
  }
}
