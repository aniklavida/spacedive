// Usage: node tools/make-installers.mjs darwin-arm64|win32-x64|linux-x64 electron.zip [--check]
// Builds the installer for one platform from the official Electron ZIP plus the staged app files.
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { root, manifest, sha256, stagePackage, checkElectron } from './stage-package.mjs'

const BUNDLE_ID = 'io.github.aniklavida.spacedive'
const outDir = join(root, 'out')
const { version } = manifest
const stem = `Spacedive-${version}`

// ---- what are we building? ----------------------------------------------------------------
const PLATFORMS = {
  'darwin-arm64': { host: 'darwin', icon: 'icon.icns', tools: ['ditto', 'plutil', 'codesign', 'pkgbuild'] },
  'win32-x64': { host: 'linux', icon: 'icon.ico', tools: ['unzip', 'makensis'] },
  'linux-x64': { host: 'linux', icon: 'icon.png', tools: ['unzip', 'dpkg-deb'] },
}

const [target, zipArg, option] = process.argv.slice(2)
const platform = PLATFORMS[target]
if (!platform || !zipArg || (option && option !== '--check'))
  throw Error('Expected darwin-arm64, win32-x64 or linux-x64 and a path to the official Electron ZIP')
if (process.platform !== platform.host)
  throw Error('Run Mac builds on macOS and Windows/Linux builds on Linux')

const zipPath = resolve(zipArg)
const iconPath = join(root, 'assets', platform.icon)

// ---- small helpers ------------------------------------------------------------------------
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts })

function put(path, text, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
}

function duplicate(from, to) {
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(from, to)
}

function onPath(tool) {
  return process.env.PATH.split(':').some((dir) => {
    try {
      accessSync(join(dir, tool), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

// A shell launcher that runs the speech-pack downloader with the bundled Electron as plain Node.
function voiceLauncher(runnerExpr, appRel) {
  const lines = [
    '#!/bin/sh',
    'set -eu',
    'here=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)',
    'export ELECTRON_RUN_AS_NODE=1',
    `exec "$here/${runnerExpr}" "$here/${appRel}/tools/fetch-speech.mjs" "$@"`,
  ]
  return lines.join('\n') + '\n'
}

// Smoke test: the staged app must be able to load its native modules.
function loadsNativeModules(electronBinary, appDir) {
  const probe = `
import koffi from 'koffi'
import { createRequire } from 'node:module'
const sherpa = createRequire(import.meta.url)('sherpa-onnx-node')
for (const fn of [sherpa.OnlineRecognizer, koffi.load])
  if (typeof fn !== 'function') throw Error('Incomplete app runtime')
`
  run(electronBinary, ['--input-type=module', '-e', probe], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      ELECTRON_RUN_AS_NODE: '1',
    },
  })
}

// Writes a finished installer plus its checksum into out/, swapping both in only once complete.
async function release(builtPath, finalName) {
  const digest = await sha256(builtPath)
  mkdirSync(outDir, { recursive: true })
  const holding = mkdtempSync(join(outDir, '.deliver-'))
  try {
    copyFileSync(builtPath, join(holding, finalName))
    put(join(holding, finalName + '.sha256'), `${digest}  ${finalName}\n`)
    for (const suffix of ['', '.sha256'])
      renameSync(join(holding, finalName + suffix), join(outDir, finalName + suffix))
  } finally {
    rmSync(holding, { recursive: true, force: true })
  }
  console.log(`${digest}  ${finalName}`)
}

// Windows/Linux share this: unzip Electron and drop the app in resources/app.
function unzipElectronInto(dir) {
  mkdirSync(dir, { recursive: true })
  run('unzip', ['-q', zipPath, '-d', dir])
  unlinkSync(join(dir, 'resources/default_app.asar'))
  const appDir = join(dir, 'resources/app')
  stagePackage(target, appDir)
  return appDir
}

// ---- preflight ----------------------------------------------------------------------------
const absent = platform.tools.find((tool) => !onPath(tool))
if (absent) throw Error('Missing tool: ' + absent)
await checkElectron(target, zipPath)
accessSync(iconPath)
if (target === 'win32-x64') accessSync(join(root, 'tools/windows.nsi'))
stagePackage(target)
console.log('Verified runtime ZIP and checked build inputs for ' + target)

// ---- macOS: .pkg and optional .dmg --------------------------------------------------------
const INFO_PLIST_SET = {
  CFBundleName: 'Spacedive',
  CFBundleDisplayName: 'Spacedive',
  CFBundleIdentifier: BUNDLE_ID,
  CFBundleShortVersionString: version,
  CFBundleVersion: version,
  NSMicrophoneUsageDescription: 'Transcribe your spoken instructions when you turn on the microphone.',
}
const INFO_PLIST_DROP = [
  'NSCameraUsageDescription',
  'NSBluetoothAlwaysUsageDescription',
  'NSBluetoothPeripheralUsageDescription',
  'NSAudioCaptureUsageDescription',
]

async function buildMac(work) {
  const unpacked = join(work, 'electron')
  const payload = join(work, 'payload')
  const appBundle = join(payload, 'Spacedive.app')
  const resources = join(appBundle, 'Contents/Resources')
  const appDir = join(resources, 'app')
  const plist = join(appBundle, 'Contents/Info.plist')

  mkdirSync(payload)
  run('ditto', ['-x', '-k', zipPath, unpacked])
  renameSync(join(unpacked, 'Electron.app'), appBundle)
  for (const name of ['LICENSE', 'LICENSES.chromium.html'])
    duplicate(join(unpacked, name), join(resources, name))
  unlinkSync(join(resources, 'default_app.asar'))
  const staged = stagePackage(target, appDir)
  duplicate(iconPath, join(resources, 'electron.icns'))

  for (const [key, value] of Object.entries(INFO_PLIST_SET))
    run('plutil', ['-replace', key, '-string', value, plist])
  for (const key of INFO_PLIST_DROP) run('plutil', ['-remove', key, plist])
  put(join(resources, 'install-voice.command'), voiceLauncher('../MacOS/Electron', 'app'), 0o755)

  // Ad-hoc signing, inner binaries first; no developer identity or notarization is assumed.
  const adhoc = ['--force', '--timestamp=none', '--sign', '-']
  for (const rel of staged.filter((f) => /\.(?:node|dylib)$/.test(f)))
    run('codesign', [...adhoc, join(appDir, rel)])
  run('codesign', [...adhoc, '--deep', appBundle])
  run('codesign', ['--verify', '--strict', '--deep', appBundle])
  loadsNativeModules(join(appBundle, 'Contents/MacOS/Electron'), appDir)

  const pkgName = `${stem}-mac-arm64.pkg`
  const componentPlist = join(work, 'components.plist')
  run('pkgbuild', ['--analyze', '--root', payload, componentPlist])
  run('plutil', ['-replace', '0.BundleIsRelocatable', '-bool', 'NO', componentPlist])
  run('pkgbuild', [
    ...['--root', payload],
    ...['--component-plist', componentPlist],
    ...['--identifier', BUNDLE_ID],
    ...['--version', version],
    ...['--install-location', '/Applications'],
    join(work, pkgName),
  ])
  await release(join(work, pkgName), pkgName)

  if (process.env.SPACEDIVE_SKIP_DMG === '1') return
  const dmgName = `${stem}-mac-arm64.dmg`
  symlinkSync('/Applications', join(payload, 'Applications'))
  try {
    run('hdiutil', [
      'create',
      '-volname',
      'Spacedive',
      '-srcfolder',
      payload,
      '-fs',
      'HFS+',
      '-format',
      'UDZO',
      join(work, dmgName),
    ])
    run('hdiutil', ['verify', join(work, dmgName)])
  } catch (error) {
    console.warn('PKG built. Optional DMG unavailable: ' + error.message)
    return
  }
  await release(join(work, dmgName), dmgName)
}

// ---- Windows: NSIS setup exe --------------------------------------------------------------
// Lists RMDir/Delete lines for exactly the files shipped, so uninstalling leaves user files alone.
function uninstallScript(payload) {
  const lines = []
  const visit = (rel) => {
    for (const entry of readdirSync(join(payload, rel), { withFileTypes: true })) {
      if (!/^[\w .@+-]+$/.test(entry.name)) throw Error('Unexpected payload name: ' + entry.name)
      const entryRel = join(rel, entry.name)
      if (entry.isDirectory()) visit(entryRel)
      else if (!entry.isFile()) throw Error('Unexpected payload entry: ' + entryRel)
      const verb = entry.isDirectory() ? 'RMDir' : 'Delete'
      lines.push(`${verb} "$INSTDIR\\${entryRel.replaceAll('/', '\\')}"`)
    }
  }
  visit('')
  return lines.join('\n') + '\n'
}

async function buildWindows(work) {
  const payload = join(work, 'payload')
  unzipElectronInto(payload)
  renameSync(join(payload, 'electron.exe'), join(payload, 'Spacedive.exe'))
  duplicate(iconPath, join(work, 'icon.ico'))
  duplicate(iconPath, join(payload, 'icon.ico'))
  const cmdLines = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    '"%~dp0Spacedive.exe" "%~dp0resources\\app\\tools\\fetch-speech.mjs" %*',
    'if errorlevel 1 (pause & exit /b 1)',
    'echo Voice model ready. Restart Spacedive.',
    'pause',
    '',
  ]
  put(join(payload, 'install-voice.cmd'), cmdLines.join('\r\n'))
  put(join(work, 'uninstall-files.nsh'), uninstallScript(payload))
  duplicate(join(root, 'tools/windows.nsi'), join(work, 'windows.nsi'))
  run('makensis', ['-V2', `-DVERSION=${version}`, 'windows.nsi'], { cwd: work })
  await release(join(work, 'Spacedive-x64.exe'), `${stem}-windows-x64.exe`)
}

// ---- Linux: .deb --------------------------------------------------------------------------
const DEB_DEPENDS = [
  'libc6',
  'libgtk-3-0 | libgtk-3-0t64',
  'libnss3',
  'libx11-6',
  'libxtst6',
  'libxss1',
  'libgbm1',
  'libasound2 | libasound2t64',
  'libatk-bridge2.0-0 | libatk-bridge2.0-0t64',
  'libdrm2',
  'libxkbcommon0',
  'libxcomposite1',
  'libxdamage1',
  'libxfixes3',
  'libxrandr2',
  'libdbus-1-3',
  'libnspr4',
]

async function buildLinux(work) {
  const tree = join(work, 'deb')
  const installDir = join(tree, 'opt/spacedive')
  const appDir = unzipElectronInto(installDir)
  const launcher = join(installDir, 'spacedive')
  renameSync(join(installDir, 'electron'), launcher)
  for (const bin of [
    launcher,
    join(installDir, 'chrome-sandbox'),
    join(installDir, 'chrome_crashpad_handler'),
  ])
    chmodSync(bin, 0o755)
  loadsNativeModules(launcher, appDir)
  put(join(installDir, 'install-voice'), voiceLauncher('spacedive', 'resources/app'), 0o755)

  mkdirSync(join(tree, 'usr/bin'), { recursive: true })
  symlinkSync('/opt/spacedive/spacedive', join(tree, 'usr/bin/spacedive'))
  duplicate(iconPath, join(tree, 'usr/share/icons/hicolor/512x512/apps/spacedive.png'))

  const desktopEntry = {
    Version: '1.0',
    Type: 'Application',
    Name: 'Spacedive',
    Comment: 'Control your desktop with text and voice',
    Exec: '/usr/bin/spacedive',
    Icon: 'spacedive',
    Terminal: 'false',
    Categories: 'Utility;Accessibility;',
    StartupWMClass: 'spacedive',
  }
  const desktopText = [
    '[Desktop Entry]',
    ...Object.entries(desktopEntry).map(([k, v]) => `${k}=${v}`),
    '',
  ].join('\n')
  put(join(tree, 'usr/share/applications/spacedive.desktop'), desktopText)

  const control = [
    'Package: spacedive',
    `Version: ${version}`,
    'Architecture: amd64',
    'Section: utils',
    'Priority: optional',
    'Maintainer: Md Habibur Rahman <42869623+aniklavida@users.noreply.github.com>',
    'Homepage: https://github.com/aniklavida/spacedive',
    `Depends: ${DEB_DEPENDS.join(', ')}`,
    'Recommends: tesseract-ocr, tesseract-ocr-eng, curl, bzip2, tar',
    'Description: Desktop control with local voice and optional model assistance',
    ' Spacedive supports practice, screen annotation, local speech and',
    ' reviewed desktop actions. Desktop control on Linux requires X11.',
    '',
  ]
  put(join(tree, 'DEBIAN/control'), control.join('\n'))

  const debName = `spacedive_${version}_amd64.deb`
  run('dpkg-deb', ['--root-owner-group', '-Zgzip', '-z6', '--build', tree, join(work, debName)])
  run('dpkg-deb', ['--info', join(work, debName)])
  await release(join(work, debName), debName)
}

// ---- go -----------------------------------------------------------------------------------
if (option !== '--check') {
  const builders = { 'darwin-arm64': buildMac, 'win32-x64': buildWindows, 'linux-x64': buildLinux }
  const work = mkdtempSync(join(tmpdir(), 'spacedive-build-'))
  try {
    await builders[target](work)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
