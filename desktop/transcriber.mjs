import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { spokenDraft } from './spoken-command.mjs'

export const speechPackName =
  'sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05'
export const speechPackHash = '8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399'
export const speechCache = join(homedir(), '.cache', 'spacedive')
export const defaultSpeechPack = join(speechCache, speechPackName)

const RATE = 16000
const PAD = new Float32Array(Math.round(RATE * 1.2))

// Locate the model parts inside a pack folder; undefined when anything is missing.
export function findSpeechPack(folder = defaultSpeechPack) {
  if (!existsSync(folder)) return undefined
  const listing = readdirSync(folder)
  const tokens = join(folder, 'tokens.txt')
  const parts = {}
  for (const role of ['encoder', 'decoder', 'joiner']) {
    const file = listing.find((name) => name.startsWith(role) && name.endsWith('.onnx'))
    if (!file) return undefined
    parts[role] = join(folder, file)
  }
  return existsSync(tokens) ? { tokens, ...parts } : undefined
}

// Seconds of trailing silence that end an utterance.
export function silenceBeforeEnd(pace) {
  return pace === 'fast' ? 0.4 : 0.55
}

// When the last word is a spoken correction cue ("actually", "correction"), the replacement is
// probably coming. Hold the endpoint a few strides unless the silence is already a real pause.
export function repairTrailingWord(text, silentSamples, waitingText) {
  const shortGap = silentSamples < RATE * silenceBeforeEnd('fast')
  const cueAtEnd = /(?:\bactually|\bcorrection)[,，。.!！]?$/iu.test(text)
  return shortGap && waitingText < 5 && cueAtEnd
}

// Remembers a little quiet audio before the first loud sample, so the start of the first word is
// not clipped. Returns null while nothing audible has arrived yet.
export class LeadBuffer {
  #quiet = new Float32Array(Math.round(RATE * 0.16))
  #filled = 0

  take(samples) {
    let firstLoud = -1
    for (let i = 0; i < samples.length; i++) {
      if (Math.abs(samples[i]) >= 0.003) {
        firstLoud = i
        break
      }
    }
    const silent = firstLoud === -1 ? samples : samples.subarray(0, firstLoud)
    const keep = Math.min(silent.length, this.#quiet.length)
    if (keep > 0) {
      this.#quiet.copyWithin(0, keep)
      this.#quiet.set(silent.subarray(silent.length - keep), this.#quiet.length - keep)
      this.#filled = Math.min(this.#quiet.length, this.#filled + keep)
    }
    if (firstLoud === -1) return null
    const out = new Float32Array(this.#filled + samples.length - firstLoud)
    out.set(this.#quiet.subarray(this.#quiet.length - this.#filled))
    out.set(samples.subarray(firstLoud), this.#filled)
    this.#quiet.fill(0)
    this.#filled = 0
    return out
  }
}

// Runs a throwaway second stream over the same audio to guess what a short command would read
// like if the speaker stopped now. It stores no audio history. Only the main stream emits finals.
class QuickProbe {
  voicedSamples = 0
  quietSamples = 0
  exhausted = false
  guess = ''
  side = null
  released = false

  feed(recognizer, samples, lastText, publish, stepwise) {
    let energy = 0
    for (const v of samples) energy += v * v
    const loud = energy >= samples.length * 1e-4

    if (loud) {
      if (this.guess) {
        this.guess = ''
        publish(lastText, false)
      }
      this.quietSamples = 0
      this.voicedSamples += samples.length
      if (this.voicedSamples > RATE * 2.5) this.exhausted = true
    } else {
      this.quietSamples += samples.length
    }
    if (this.voicedSamples === 0) return false

    if (!this.exhausted) this.#probe(recognizer, samples, lastText, publish)
    if (this.exhausted) this.side = null

    // Only a genuine pause of fast-mode length may flush the main decoder's lookahead.
    const longPhrase = stepwise && lastText && this.voicedSamples >= RATE * 0.24
    const pausedLongEnough = this.quietSamples >= RATE * silenceBeforeEnd('fast')
    if ((this.guess || longPhrase) && !this.released && pausedLongEnough) {
      this.released = true
      return true
    }
    return false
  }

  #probe(recognizer, samples, lastText, publish) {
    if (!this.side) {
      this.side = recognizer.createStream()
      this.side.acceptWaveform({ sampleRate: RATE, samples: PAD.subarray(0, Math.round(RATE * 0.16)) })
    }
    const side = this.side
    side.acceptWaveform({ sampleRate: RATE, samples })
    const pause =
      lastText && this.quietSamples >= RATE * 0.18 && this.voicedSamples >= RATE * 0.24 ? lastText : ''
    if (pause) side.acceptWaveform({ sampleRate: RATE, samples: PAD })

    let earlier = null
    while (recognizer.isReady(side)) {
      recognizer.decode(side)
      const endpoint = recognizer.isEndpoint(side)
      if (!pause && !endpoint) continue
      const text = recognizer.getResult(side).text.trim()
      const plausible = pause && spokenDraft(text) && text.toLowerCase().startsWith(pause.toLowerCase())
      if (plausible && (endpoint || earlier === text)) {
        this.guess = text
        if (pause !== text) publish(text, false)
      } else if (!endpoint) {
        earlier = text
        continue
      }
      this.exhausted = true
      break
    }
    if (pause) this.exhausted = true
  }
}

function resetHelpers(owner) {
  owner.lead = owner.lookahead === 'stepwise' ? new LeadBuffer() : null
  owner.probe = owner.lookahead ? new QuickProbe() : null
}

export class Transcriber {
  constructor(folder, onText, pace = 'normal') {
    const pack = findSpeechPack(folder)
    if (!pack) throw new Error('The local speech pack is missing. Run npm run speech.')
    const { tokens, ...transducer } = pack
    const { OnlineRecognizer } = createRequire(import.meta.url)('sherpa-onnx-node')
    this.recognizer = new OnlineRecognizer({
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: { transducer, tokens, numThreads: 2, provider: 'cpu', debug: 0 },
      decodingMethod: 'greedy_search',
      enableEndpoint: true,
      rule1MinTrailingSilence: 1.5,
      rule2MinTrailingSilence: silenceBeforeEnd(pace),
      rule3MinUtteranceLength: 18,
    })
    this.onText = onText
    this.fast = pace === 'fast'
    this.reset()
  }

  useLookahead(enabled) {
    this.lookahead = this.fast && enabled
    resetHelpers(this)
  }

  reset() {
    this.stream = this.recognizer.createStream()
    this.last = ''
    this.deferred = 0
    resetHelpers(this)
  }

  push(samples) {
    if (!samples.length) return
    const { recognizer, stream, probe } = this
    const audio = this.lead ? this.lead.take(samples) : samples
    if (!audio) return
    this.lead = null
    stream.acceptWaveform({ sampleRate: RATE, samples: audio })
    if (probe?.feed(recognizer, samples, this.last, this.onText, this.lookahead === 'stepwise')) {
      stream.acceptWaveform({ sampleRate: RATE, samples: PAD })
    }

    while (recognizer.isReady(stream)) {
      recognizer.decode(stream)
      const text = recognizer.getResult(stream).text.trim()
      if (text && text !== this.last) {
        this.last = text
        const covered = probe?.guess.toLowerCase().startsWith(text.toLowerCase())
        if (!covered) {
          if (probe) probe.guess = ''
          this.onText(text, false)
        }
      }
      if (!recognizer.isEndpoint(stream)) continue

      if (this.lookahead === 'stepwise' && repairTrailingWord(this.last, probe.quietSamples, this.deferred)) {
        this.deferred++
        continue
      }
      if (this.last) this.onText(this.last, true)
      if (probe) {
        this.reset()
        return
      }
      recognizer.reset(stream)
      this.last = ''
    }
  }
}
