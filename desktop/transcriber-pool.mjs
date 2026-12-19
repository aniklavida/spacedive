import { Worker } from 'node:worker_threads'

const IDLE_RELEASE_MS = 45_000

// Owns at most one speech worker. The worker is created on demand, put to sleep between
// recordings, and released after a quiet period. Audio is never kept on this side.
export class TranscriberPool {
  #Spawn
  #counter = 0
  #signature = null
  #flag = null
  #thread = null
  #active = null
  #sleepTimer = null

  constructor(WorkerType = Worker) {
    this.#Spawn = WorkerType
  }

  start(options) {
    const { path, kind = 'quick', language = '', pace = 'normal' } = options
    const signature = JSON.stringify([path, kind, language, pace])
    // Same model setup: just end the previous recording. Different setup: start a new worker.
    if (signature === this.#signature) this.stop()
    else this.close()
    clearTimeout(this.#sleepTimer)

    this.#counter = (this.#counter + 1) >>> 0 || 1
    const id = this.#counter
    this.#active = { id, onText: options.onText, onReady: options.onReady, onError: options.onError }
    try {
      this.#thread ??= this.#spawn(signature, { path, kind, language, pace })
      Atomics.store(this.#flag, 0, id)
      const lookahead = pace === 'fast' && Boolean(options.lookahead)
      this.#thread.postMessage({ type: 'start', generation: id, lookahead })
    } catch (error) {
      this.#abort(this.#thread, error)
    }
  }

  #spawn(signature, config) {
    this.#signature = signature
    this.#flag = new Uint32Array(new SharedArrayBuffer(4))
    const thread = new this.#Spawn(new URL('./transcriber-thread.mjs', import.meta.url), {
      workerData: { ...config, active: this.#flag },
    })
    thread.on('error', (error) => this.#abort(thread, error))
    thread.on('exit', (code) => this.#abort(thread, new Error(`Speech worker exited: ${code}`)))
    thread.on('message', ({ generation, ready, text, final }) => {
      const run = this.#active
      if (thread !== this.#thread || run?.id !== generation) return
      if (ready) run.onReady?.()
      else run.onText(text, final)
    })
    return thread
  }

  push(samples) {
    const run = this.#active
    if (!run) return
    try {
      this.#thread.postMessage({ type: 'pcm', generation: run.id, samples })
    } catch (error) {
      this.#abort(this.#thread, error)
    }
  }

  stop() {
    const run = this.#active
    if (!run) return
    this.#active = null
    // Zero the shared flag so the worker discards audio that is already queued.
    Atomics.store(this.#flag, 0, 0)
    try {
      this.#thread.postMessage({ type: 'reset', generation: run.id })
    } catch {
      this.close()
      return
    }
    this.#sleepTimer = setTimeout(() => this.close(), IDLE_RELEASE_MS)
    this.#sleepTimer.unref?.()
  }

  #abort(thread, error) {
    if (thread !== this.#thread) return
    const run = this.#active
    this.close()
    run?.onError?.(error)
  }

  close() {
    clearTimeout(this.#sleepTimer)
    this.#active = null
    const thread = this.#thread
    this.#thread = null
    if (!thread) return
    Atomics.store(this.#flag, 0, 0)
    try {
      thread.postMessage({ type: 'close' })
    } catch {
      void thread.terminate()
    }
  }
}
