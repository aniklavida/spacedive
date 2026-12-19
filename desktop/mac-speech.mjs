// The speech recognizer of macOS itself. It needs no download, but only a small
// native program can reach it, so that is compiled once on this Mac.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { speechCache } from './transcriber.mjs'

const run = promisify(execFile)
const source = fileURLToPath(new URL('./mac-speech.swift', import.meta.url))

// Returns the program when this Mac can use it, or null. Never asks for anything.
export async function prepareMacSpeech(folder = speechCache) {
  // Darwin 25 is macOS 26, the first version with this recognizer.
  if (process.platform !== 'darwin' || Number.parseInt(release(), 10) < 25) return null
  const name = 'mac-speech-' + createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12)
  const program = join(folder, name)
  const work = program + '-' + process.pid
  try {
    if (!existsSync(program)) {
      // Without this check macOS would open a window that offers developer tools.
      await run('/usr/bin/xcode-select', ['-p'])
      mkdirSync(folder, { recursive: true })
      await run('/usr/bin/xcrun', ['swiftc', '-O', source, '-o', work], {
        timeout: 180000,
      })
      renameSync(work, program)
    }
    await run(program, ['check'], { timeout: 20000 })
    return program
  } catch {
    return null
  } finally {
    rmSync(work, { force: true })
  }
}

// Same methods as TranscriberPool. One short-lived program for each time the
// microphone is on, so closing the microphone ends everything it heard.
export class MacSpeech {
  constructor(program, start = spawn) {
    this.program = program
    this.spawn = start
  }

  start({ onText, onReady, onError }) {
    this.stop()
    const child = (this.child = this.spawn(this.program, ['listen'], { stdio: ['pipe', 'pipe', 'ignore'] }))
    const fail = (error) => {
      if (child !== this.child) return
      this.stop()
      onError?.(error)
    }
    let rest = ''
    child.on('error', fail)
    child.on('exit', (code) => fail(Error('Mac speech ended: ' + code)))
    child.stdin.on('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (data) => {
      const lines = (rest + data).split('\n')
      rest = lines.pop()
      for (const line of lines) {
        if (child !== this.child) return
        let said
        try {
          said = JSON.parse(line)
        } catch {
          continue
        }
        if (said.ready) onReady?.()
        else if (said.text) onText(said.text, said.final === true)
      }
    })
  }

  push(samples) {
    this.child?.stdin.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength))
  }

  stop() {
    const child = this.child
    this.child = null
    child?.stdin.end()
    child?.kill()
  }

  close() {
    this.stop()
  }
}
