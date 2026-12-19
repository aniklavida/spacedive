// Says short answers aloud with the voices that come with macOS. Nothing is
// uploaded. The page plays the sound, so its echo cancellation covers it.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// English: the two Siri voices of macOS, or Daniel. Bangla always uses Piya.
export const englishVoices = {
  siri: 'Aman (English (India))',
  siriFemale: 'Tara (English (India))',
  daniel: 'Daniel',
}
const banglaVoice = 'Piya'
const greetings = {
  english: ['Right away.', 'On it.', 'Certainly.'],
  bangla: ['এখনই করছি।', 'ঠিক আছে, করছি।', 'অবশ্যই।'],
}
const longest = 260
const languageOf = (text) => (/\p{Script=Bengali}/u.test(text) ? 'bangla' : 'english')

// What is written for the eye is not always good to hear.
export function forSpeech(text) {
  const plain = String(text ?? '')
    .replace(/https?:\/\/\S+/g, 'the link')
    .replace(/\[\[|\]\]|[*_`#>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= longest) return plain
  const sentences = plain.slice(0, longest).match(/^.*[.!?।](?=\s)/su)
  return sentences ? sentences[0] : plain.slice(0, longest).replace(/\s+\S*$/, '')
}

const words = (text) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []

export class Speaker {
  constructor({ play, hush, render = renderWithMac, now = () => performance.now() }) {
    Object.assign(this, { play, hush, render, now })
    this.enabled = false
    this.voice = 'siri'
    this.run = 0
    this.turns = 0
    this.task = null
    this.recent = { words: new Set(), until: -Infinity }
    this.ready = new Map()
  }

  setEnabled(on) {
    this.enabled = on === true
    if (!this.enabled) this.stop()
    return this.enabled
  }

  setVoice(name) {
    if (Object.hasOwn(englishVoices, name)) this.voice = name
    return this.voice
  }

  stop() {
    this.run++
    this.recent.until = this.now() + 400
    this.hush()
  }

  // task identifies one request, so it is greeted once however often it plans.
  onState({ phase, text, review }, task) {
    if (!this.enabled) return
    if (phase === 'thinking') {
      if (!task || task === this.task || task.external) return
      this.task = task
      const list = greetings[languageOf(task.goal)]
      return this.say(list[this.turns++ % list.length], { keep: true })
    }
    if (phase === 'review') return this.say(`I need your approval. ${review || text}`)
    // Claude says the result of its own steps itself, in the person's language.
    if (task?.external && (phase === 'done' || phase === 'error')) return
    if (phase === 'done') return this.say(text || 'Done.')
    if (phase === 'error') return this.say(text || 'That did not work.')
    if (phase === 'idle' || phase === 'paused') this.stop()
  }

  async say(text, { keep = false } = {}) {
    const line = forSpeech(text)
    if (!this.enabled || !line) return false
    const run = ++this.run
    try {
      const voice = languageOf(line) === 'bangla' ? banglaVoice : englishVoices[this.voice]
      const key = voice + '\n' + line
      // A Mac without the Siri voices still speaks, with Daniel.
      const sound =
        this.ready.get(key) ??
        (await this.render(line, voice).catch((error) =>
          voice === englishVoices.daniel || voice === banglaVoice
            ? Promise.reject(error)
            : this.render(line, englishVoices.daniel),
        ))
      if (keep) this.ready.set(key, sound)
      if (run !== this.run) return false
      // 16-bit mono at 22050 Hz, plus time for the room and the recogniser.
      const ms = (sound.length / 2 / 22050) * 1000
      this.recent = { words: new Set(words(line)), until: this.now() + ms + 1500 }
      this.play(sound)
      return true
    } catch (error) {
      console.error('[spacedive] Could not speak:', error?.message || error)
      return false
    }
  }

  // The microphone can pick up this voice. Other words still get through, so
  // "stop" works while it talks.
  isEcho(text) {
    if (this.now() > this.recent.until) return false
    const heard = words(text)
    return heard.length > 0 && heard.filter((w) => this.recent.words.has(w)).length / heard.length >= 0.6
  }
}

export async function renderWithMac(text, voice) {
  const folder = await mkdtemp(join(tmpdir(), 'spacedive-say-'))
  try {
    const file = join(folder, 'line.wav')
    await new Promise((resolve, reject) => {
      const child = execFile(
        '/usr/bin/say',
        ['-v', voice, '-f', '-', '-o', file, '--data-format=LEI16@22050'],
        { timeout: 15_000 },
        (error) => (error ? reject(error) : resolve()),
      )
      child.stdin.on('error', () => {})
      child.stdin.end(text)
    })
    return await readFile(file)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
