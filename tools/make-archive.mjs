// Builds the Linux x64 tarball. Expects a clean `npm ci` tree with the pinned Electron installed.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { speechPackName } from '../desktop/transcriber.mjs'
import { manifest, root, sha256, stagePackage } from './stage-package.mjs'

if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('Build on Linux x64')

const ELECTRON_DIR = 'node_modules/electron/dist'
const FOLDER_NAME = 'spacedive-linux-x64'
const TARBALL = `${FOLDER_NAME}.tar.gz`

// Files taken verbatim from the Electron distribution (the launcher binaries are handled apart).
const DIST_FILES = `LICENSE LICENSES.chromium.html chrome_100_percent.pak chrome_200_percent.pak icudtl.dat
  libffmpeg.so libvk_swiftshader.so libvulkan.so.1 resources.pak snapshot_blob.bin v8_context_snapshot.bin
  version vk_swiftshader_icd.json`.split(/\s+/)
const OPTIONAL_GL_LIBS = ['libEGL.so', 'libGLESv2.so']

// The pinned Electron in node_modules must match package.json and the lockfile.
function requirePinnedElectron() {
  const lockedElectron = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages[
    'node_modules/electron'
  ]
  const installed = readFileSync(join(root, ELECTRON_DIR, 'version'), 'utf8')
    .trim()
    .replace(/^v/, '')
  if (installed !== manifest.devDependencies.electron || installed !== lockedElectron.version)
    throw Error('Install the pinned Electron distribution first')
}

// Copies one regular, non-symlinked file out of the checkout.
function take(rel, to, executable = false) {
  const from = join(root, rel)
  if (realpathSync(from) !== from || !lstatSync(from).isFile()) throw Error('Unexpected file: ' + rel)
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(from, to)
  chmodSync(to, executable ? 0o755 : 0o644)
}

function gatherElectron(bundleDir) {
  take(`${ELECTRON_DIR}/electron`, join(bundleDir, 'spacedive'), true)
  for (const helper of ['chrome-sandbox', 'chrome_crashpad_handler'])
    take(`${ELECTRON_DIR}/${helper}`, join(bundleDir, helper), true)
  for (const name of DIST_FILES) take(`${ELECTRON_DIR}/${name}`, join(bundleDir, name))
  const present = new Set(readdirSync(join(root, ELECTRON_DIR)))
  for (const lib of OPTIONAL_GL_LIBS)
    if (present.has(lib)) take(`${ELECTRON_DIR}/${lib}`, join(bundleDir, lib))
  for (const pak of readdirSync(join(root, ELECTRON_DIR, 'locales')))
    if (/^[\w-]+\.pak$/.test(pak)) take(`${ELECTRON_DIR}/locales/${pak}`, join(bundleDir, 'locales', pak))
}

const VOICE_LAUNCHER = `#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
export ELECTRON_RUN_AS_NODE=1
exec "$here/spacedive" "$here/resources/app/tools/fetch-speech.mjs" "$@"
`

// Confirms the staged runtime loads its native modules, then runs the voice launcher against a fake
// home that already holds an empty model so nothing is downloaded.
function selfTest(workDir, bundleDir, appDir) {
  const probe = [
    "import koffi from 'koffi'",
    "import { createRequire } from 'node:module'",
    "const sherpa = createRequire(import.meta.url)('sherpa-onnx-node')",
    "for (const fn of [sherpa.OnlineRecognizer, koffi.load]) if (typeof fn !== 'function') throw Error('Missing runtime dependency')",
  ].join('\n')
  execFileSync(join(bundleDir, 'spacedive'), ['--input-type=module', '-e', probe], {
    cwd: appDir,
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      ELECTRON_RUN_AS_NODE: '1',
    },
  })

  const fakeHome = join(workDir, 'mock home')
  const modelDir = join(fakeHome, '.cache/spacedive', speechPackName)
  mkdirSync(modelDir, { recursive: true })
  for (const name of ['tokens.txt', 'encoder.onnx', 'decoder.onnx', 'joiner.onnx'])
    writeFileSync(join(modelDir, name), '')
  execFileSync(join(bundleDir, 'install-voice'), [join(fakeHome, 'unused.tar.bz2')], {
    cwd: fakeHome,
    env: { HOME: fakeHome, PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH },
  })
}

// Reproducible tar (sorted, fixed mtime and owners) written to out/ together with its checksum.
async function pack(workDir) {
  const outDir = join(root, 'out')
  mkdirSync(outDir, { recursive: true })
  const holding = mkdtempSync(join(outDir, '.pack-'))
  try {
    const tarPath = join(holding, TARBALL)
    const tarFlags = [
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '--mode=u+rw,go+r,a+X,go-w,a-s',
    ]
    execFileSync('tar', [...tarFlags, '-czf', tarPath, '-C', workDir, FOLDER_NAME], {
      env: { PATH: process.env.PATH, LC_ALL: 'C' },
    })
    const line = `${await sha256(tarPath)}  ${TARBALL}\n`
    writeFileSync(tarPath + '.sha256', line)
    for (const suffix of ['', '.sha256']) renameSync(tarPath + suffix, join(outDir, TARBALL + suffix))
    console.log(line.trim())
  } finally {
    rmSync(holding, { recursive: true, force: true })
  }
}

requirePinnedElectron()
const workDir = mkdtempSync(join(tmpdir(), 'spacedive-package-'))
const bundleDir = join(workDir, FOLDER_NAME)
const appDir = join(bundleDir, 'resources/app')
try {
  gatherElectron(bundleDir)
  stagePackage('linux-x64', appDir)
  writeFileSync(join(bundleDir, 'install-voice'), VOICE_LAUNCHER, { mode: 0o755 })
  selfTest(workDir, bundleDir, appDir)
  await pack(workDir)
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
