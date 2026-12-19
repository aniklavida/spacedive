// Decides which files make up a distributable build and copies them into a staging folder.
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

export const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
export const manifest = readJson(join(root, 'package.json'))
const lockPackages = readJson(join(root, 'package-lock.json')).packages
const modulesDir = join(root, 'node_modules')

// Words per folder, expanded below into relative paths. Order is not significant.
const APP_FILES = {
  desktop: `plan-stream.mjs claude.mjs app-link.mjs installed-apps.mjs same-place.mjs claude-code.mjs
    programs.mjs agent-programs.mjs app-links.mjs mcp-server.mjs mcp-bridge.mjs screen-capture.mjs
    compatible-model.mjs image-scale.mjs model-config.mjs desktop-control.mjs target-index.mjs
    deepseek.mjs judge-answer.mjs judge-services.mjs health.mjs click-judge.mjs speaker.mjs
    speech-turns.mjs speech-preview.mjs outcome-check.mjs early-plan.mjs input-macos.mjs main.mjs
    table-compare.mjs screen-text.mjs marks-preload.cjs area-preload.cjs app-preload.cjs plan-watch.mjs
    connection-test.mjs planner-route.mjs jev.mjs control-numbers.mjs connections.mjs
    transcriber-thread.mjs transcriber-pool.mjs transcriber.mjs whisper.mjs mac-speech.mjs
    mac-speech.swift screen-settle.mjs text-planner.mjs valen.mjs responses-model.mjs
    spoken-command.mjs spoken-steps.mjs frame-stream.mjs input-windows.mjs input-x11.mjs`,
  core: `actions.mjs trip-recorder.mjs flight-state.mjs shortcut-plan.mjs offline-plan.mjs plan-turn.mjs
    task-session.mjs area-view.mjs`,
  ui: `app.mjs icons.mjs index.html marks.css marks.mjs microphone.mjs voice-out.mjs overlay.html
    overlay.mjs pcm-worklet.js test-drive.mjs select.html select.mjs sky.mjs space.mjs planets.mjs
    flight.mjs ground.mjs atmosphere.mjs brand-marks.mjs space-car.mjs providers.mjs speech-choice.mjs
    theme.css trip-log.mjs welcome.mjs`,
  tools: 'fetch-speech.mjs',
  skills: 'spacedive/SKILL.md',
  assets: 'icon.png',
}

const appFilePaths = Object.entries(APP_FILES).flatMap(([folder, words]) =>
  words
    .split(/\s+/)
    .filter(Boolean)
    .map((file) => join(folder, file)),
)

// Native libraries that must sit beside the sherpa addon, by platform family.
const SHARED_LIB = { darwin: /^[\w.-]+\.dylib$/i, win32: /^[\w.-]+\.dll$/i, other: /^[\w.-]+\.so(?:\.\d+)*$/ }

export async function sha256(file) {
  const digest = createHash('sha256')
  for await (const piece of createReadStream(file)) digest.update(piece)
  return digest.digest('hex')
}

export async function checkElectron(target, zip) {
  const version = manifest.devDependencies.electron
  const known = readJson(join(modulesDir, 'electron/checksums.json'))
  const expected = known[`electron-v${version}-${target}.zip`]
  const locked = lockPackages['node_modules/electron']?.version
  if (!expected || version !== locked || (await sha256(zip)) !== expected)
    throw Error('Electron does not match the pinned ZIP checksum for ' + target)
}

// With a destination the files are copied; without one this only validates every input.
export function stagePackage(target, destination) {
  const { name, productName, version, license, type, main } = manifest
  const metadataOk =
    /^\d+\.\d+\.\d+$/.test(version) && lockPackages[''].version === version && main === 'desktop/main.mjs'
  if (!metadataOk) throw Error('Unexpected package metadata or stale lockfile')

  const nativeRoot = realpathSync(process.env.SPACEDIVE_NATIVE_MODULES || modulesDir)
  const koffiNative = `@koromix/koffi-${target}`
  const sherpaNative = `sherpa-onnx-${target.replace('win32-', 'win-')}`
  const family = target.startsWith('darwin-') ? 'darwin' : target.startsWith('win32-') ? 'win32' : 'other'
  const sharedLib = SHARED_LIB[family]

  const staged = []
  const stage = (from, rel) => {
    if (!lstatSync(from).isFile() || realpathSync(from) !== from)
      throw Error('Expected a regular file: ' + from)
    if (destination) {
      const to = join(destination, rel)
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
      chmodSync(to, 0o644)
    }
    staged.push(rel)
  }

  for (const rel of appFilePaths) stage(join(root, rel), rel)

  for (const pkg of ['koffi', 'sherpa-onnx-node', koffiNative, sherpaNative]) {
    const isNative = pkg === koffiNative || pkg === sherpaNative
    const srcDir = join(isNative ? nativeRoot : modulesDir, pkg)
    const dstDir = join('node_modules', pkg)
    const pinned = lockPackages['node_modules/' + pkg]
    const installed = readJson(join(srcDir, 'package.json'))
    if (!pinned || pinned.dev || installed.name !== pkg || installed.version !== pinned.version)
      throw Error('Missing or wrong version for ' + pkg)

    const stageMatching = (sub, pattern) => {
      for (const entry of readdirSync(join(srcDir, sub)))
        if (pattern.test(entry)) stage(join(srcDir, sub, entry), join(dstDir, sub, entry))
    }
    stageMatching('', /^(?:package\.json|[\w.-]+\.[cm]?js|(?:license|notice|copying)(?:\.[\w-]+)?)$/i)

    if (pkg === 'koffi') {
      stageMatching('src/koffi', /^(?:index|indirect)\.c?js$/)
      stageMatching('src/koffi/src', /^static\.c?js$/)
    } else if (pkg === koffiNative) {
      const candidates = readdirSync(srcDir).filter(
        (dir) =>
          /^[\w-]+$/.test(dir) && !dir.startsWith('musl') && existsSync(join(srcDir, dir, 'koffi.node')),
      )
      if (candidates.length !== 1) throw Error('Expected one Koffi binary for ' + target)
      const addon = join(candidates[0], 'koffi.node')
      stage(join(srcDir, addon), join(dstDir, addon))
      stage(join(modulesDir, 'koffi/LICENSE.txt'), join(dstDir, 'LICENSE.txt'))
    } else if (pkg === sherpaNative) {
      stage(join(srcDir, 'sherpa-onnx.node'), join(dstDir, 'sherpa-onnx.node'))
      stageMatching('', sharedLib)
      const hasRuntime = staged.some((rel) => {
        if (!rel.startsWith(dstDir + sep)) return false
        const base = rel.slice(dstDir.length + 1)
        return /^(?:lib)?onnxruntime\./i.test(base) && sharedLib.test(base)
      })
      if (!hasRuntime) throw Error('Missing ONNX runtime for ' + target)
    }
  }

  stage(join(root, 'LICENSE'), 'LICENSE')
  stage(join(root, 'NOTICE'), 'NOTICE')
  stage(join(root, 'docs/licenses/onnxruntime.txt'), 'LICENSE-onnxruntime.txt')
  stage(join(root, 'tools/licenses/Apache-2.0.txt'), 'LICENSE-sherpa-onnx.txt')

  if (destination) {
    const slim = { name, productName, version, license, type, main }
    writeFileSync(join(destination, 'package.json'), JSON.stringify(slim) + '\n')
  }
  return staged
}
