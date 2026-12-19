// Fetches an offline speech pack, only when asked. A pack is unpacked only after its SHA-256 matches.
import { createReadStream, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  defaultSpeechPack,
  findSpeechPack,
  speechPackName,
  speechPackHash,
  speechCache,
} from '../desktop/transcriber.mjs'
import { defaultWhisperPack, findWhisperPack, whisperPackHash, whisperPackName } from '../desktop/whisper.mjs'

const RELEASE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/'

const args = process.argv.slice(2)
const wantMultilingual = args.includes('--many')
const localArchive = args.find((a) => a !== '--many')

const target = wantMultilingual
  ? {
      archive: whisperPackName,
      sha256: whisperPackHash,
      dest: defaultWhisperPack,
      isPresent: findWhisperPack,
    }
  : { archive: speechPackName, sha256: speechPackHash, dest: defaultSpeechPack, isPresent: findSpeechPack }

async function sha256Of(path) {
  const hash = createHash('sha256')
  for await (const piece of createReadStream(path)) hash.update(piece)
  return hash.digest('hex')
}

function download(url, outPath) {
  execFileSync(
    'curl',
    ['-fL', '--retry', '3', '--proto', '=https', '--proto-redir', '=https', url, '-o', outPath],
    {
      stdio: 'inherit',
    },
  )
}

if (target.isPresent()) {
  console.log('Speech pack ready:', target.dest)
} else {
  mkdirSync(speechCache, { recursive: true })
  const scratch = mkdtempSync(join(speechCache, 'download-'))
  try {
    let archivePath
    if (localArchive) archivePath = resolve(localArchive)
    else {
      archivePath = join(scratch, 'speech.tar.bz2')
      download(`${RELEASE_URL}${target.archive}.tar.bz2`, archivePath)
    }
    if ((await sha256Of(archivePath)) !== target.sha256) throw Error('The speech pack failed its checksum.')
    execFileSync('tar', ['-xjf', archivePath, '-C', scratch])
    const unpacked = join(scratch, target.archive)
    if (!target.isPresent(unpacked)) throw Error('The speech pack is missing files.')
    renameSync(unpacked, target.dest)
    console.log('Speech pack installed:', target.dest)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
