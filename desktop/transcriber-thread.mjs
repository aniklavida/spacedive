import * as threads from 'node:worker_threads'
import { Transcriber } from './transcriber.mjs'
import { WhisperTranscriber } from './whisper.mjs'

// Worker-side loop: owns one decoder and answers messages from the pool. `active` is a shared
// counter holding the run id the pool currently wants.
export function runTranscriber(
  port,
  { path, pace, active, kind, language },
  Decoder = kind === 'many' ? WhisperTranscriber : Transcriber,
) {
  let live = 0
  const wanted = () => Atomics.load(active, 0)
  const decoder = new Decoder(
    path,
    (text, final) => {
      // Output from a run the pool already abandoned is dropped here.
      if (live !== 0 && live === wanted()) port.postMessage({ generation: live, text, final })
    },
    pace,
    language,
  )

  const handlers = {
    // Closing politely lets any native call finish; killing a thread mid-init can crash Node.
    close() {
      live = 0
      port.close()
    },
    // Resets are ordered with starts on this port, so compare with our own run only.
    reset({ generation }) {
      if (generation !== live) return
      live = 0
      decoder.reset()
    },
    start({ generation, lookahead }) {
      live = generation
      decoder.useLookahead?.(lookahead)
      port.postMessage({ generation, ready: true })
    },
    pcm({ generation, samples }) {
      if (generation === live) decoder.push(samples)
    },
  }

  port.on('message', (message) => {
    const { type, generation } = message
    const handler = handlers[type]
    if (!handler) return
    // Everything except close/reset is ignored unless it belongs to the run the pool wants.
    if (type !== 'close' && type !== 'reset' && (!generation || generation !== wanted())) return
    handler(message)
  })
}

if (threads.parentPort) runTranscriber(threads.parentPort, threads.workerData)
