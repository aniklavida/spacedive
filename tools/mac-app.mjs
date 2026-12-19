// Makes Spacedive.app on this Mac, so the Dock, the app switcher and the privacy
// settings show Spacedive with its own icon and not the runtime it is built on.
// The app only points at this checkout. Pulling a new version leaves it as it
// is, so macOS keeps the permissions that were given once.
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { X509Certificate, createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
export const macApp = join(
  process.env.SPACEDIVE_APP_FOLDER || join(homedir(), 'Applications'),
  'Spacedive.app',
)
const exec = (program, args) => execFileSync(program, args, { stdio: ['ignore', 'ignore', 'pipe'] })

const loader = `// Opens the Spacedive checkout that made this app.
import { app, dialog } from 'electron'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const main = ${JSON.stringify(join(root, 'desktop/main.mjs'))}
const give = (title, text) =>
  app.whenReady().then(() => {
    dialog.showErrorBox(title, text)
    app.quit()
  })
if (existsSync(main))
  await import(pathToFileURL(main)).catch((error) =>
    give('Spacedive could not start', 'Run “npm run setup” in its folder, then open it again.\\n\\n' + error.message),
  )
else
  give(
    'Spacedive has moved',
    'Its folder is no longer at ' + main.slice(0, -'/desktop/main.mjs'.length) + '. Run “npm run setup” in the new place.',
  )
`

// Raise this when the steps below change. A new app needs its permissions again.
const recipe = '2'

// macOS ties Screen Recording and Accessibility to the signature of the app.
// Without a certificate that signature changes whenever the app is made again,
// and the switches in System Settings stop counting although they look on. A
// certificate made once on this Mac keeps it the same. Its key never leaves the
// Mac and sits in a keychain of its own, not in the login keychain.
export const signingFolder = join(homedir(), 'Library/Application Support/Spacedive/signing')
const certificateName = 'Spacedive on this Mac'
const read = (program, args) =>
  execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

export function signingIdentity(folder = signingFolder) {
  const keychain = join(folder, 'spacedive.keychain-db')
  const certificate = join(folder, 'certificate.pem')
  const passwordFile = join(folder, 'password')
  if (!existsSync(keychain) || !existsSync(certificate) || !existsSync(passwordFile)) {
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const password = randomBytes(24).toString('hex')
    const work = mkdtempSync(join(folder, 'make-'))
    try {
      const file = (name) => join(work, name)
      writeFileSync(
        file('request.cnf'),
        `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=${certificateName}\n` +
          '[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\n' +
          'extendedKeyUsage=critical,codeSigning\n',
      )
      // The openssl of macOS writes a bundle that the keychain can import.
      const openssl = '/usr/bin/openssl'
      exec(
        openssl,
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '7300'].concat([
          '-config',
          file('request.cnf'),
          '-keyout',
          file('key.pem'),
          '-out',
          file('certificate.pem'),
        ]),
      )
      exec(
        openssl,
        ['pkcs12', '-export', '-inkey', file('key.pem'), '-in', file('certificate.pem')].concat([
          '-out',
          file('bundle.p12'),
          '-passout',
          'pass:' + password,
        ]),
      )
      exec('/usr/bin/security', ['create-keychain', '-p', password, keychain])
      // No automatic lock, so signing never shows a password window.
      exec('/usr/bin/security', ['set-keychain-settings', keychain])
      exec('/usr/bin/security', ['unlock-keychain', '-p', password, keychain])
      exec('/usr/bin/security', [
        'import',
        file('bundle.p12'),
        '-k',
        keychain,
        '-P',
        password,
        '-T',
        '/usr/bin/codesign',
      ])
      exec('/usr/bin/security', [
        'set-key-partition-list',
        '-S',
        'apple-tool:,apple:',
        '-s',
        '-k',
        password,
        keychain,
      ])
      renameSync(file('certificate.pem'), certificate)
      writeFileSync(passwordFile, password, { mode: 0o600 })
    } catch (error) {
      rmSync(folder, { recursive: true, force: true })
      throw error
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }
  chmodSync(passwordFile, 0o600)
  const hash = new X509Certificate(readFileSync(certificate)).fingerprint.replaceAll(':', '')
  return { keychain, hash, password: readFileSync(passwordFile, 'utf8') }
}

// codesign finds a certificate only in the keychains macOS searches, so the
// keychain joins that list for the moment of signing. The list is put back.
function signWith(identity, app) {
  exec('/usr/bin/security', ['unlock-keychain', '-p', identity.password, identity.keychain])
  const searched = [
    ...read('/usr/bin/security', ['list-keychains', '-d', 'user']).matchAll(/"([^"]+)"/g),
  ].map((match) => match[1])
  exec('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...searched, identity.keychain])
  try {
    exec('/usr/bin/codesign', ['--force', '--deep', '--timestamp=none', '--sign', identity.hash, app])
  } finally {
    exec('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...searched])
  }
}

function findIdentity() {
  try {
    return signingIdentity()
  } catch (error) {
    console.warn('Signing on this Mac failed, so permissions may need to be given again after updates.')
    console.warn(error.message)
    return null
  }
}

function stamp(electron, identity) {
  const hash = createHash('sha256')
    .update(loader)
    .update(readFileSync(join(electron, 'dist/version')))
  return hash
    .update(readFileSync(join(root, 'assets/icon.icns')))
    .update(recipe)
    .update(identity?.hash ?? 'unsigned')
    .digest('hex')
}

export function ensureMacApp(target = macApp) {
  const electron = join(root, 'node_modules/electron')
  const source = join(electron, 'dist/Electron.app')
  if (!existsSync(source)) throw Error('Electron is missing. Run “npm run setup”.')
  const identity = findIdentity()
  const wanted = stamp(electron, identity)
  const stampFile = join(target, 'Contents/Resources/app/made-from')
  if (existsSync(stampFile) && readFileSync(stampFile, 'utf8') === wanted) return { app: target, made: false }
  // Never replace an app that this tool did not make, such as an installed release.
  if (existsSync(target) && !existsSync(stampFile))
    throw Error('Another Spacedive.app is already at ' + target + '. Move it away and try again.')

  const work = join(dirname(target), '.Spacedive-' + process.pid + '.app')
  mkdirSync(dirname(target), { recursive: true })
  rmSync(work, { recursive: true, force: true })
  try {
    // A clone shares its blocks with the original, so the copy takes no space.
    try {
      exec('/bin/cp', ['-Rc', source, work])
    } catch {
      rmSync(work, { recursive: true, force: true })
      exec('/usr/bin/ditto', [source, work])
    }
    const contents = join(work, 'Contents')
    const resources = join(contents, 'Resources')
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const set = (plist, values) => {
      for (const [key, value] of Object.entries(values))
        exec('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
    }
    renameSync(join(contents, 'MacOS/Electron'), join(contents, 'MacOS/Spacedive'))
    set(join(contents, 'Info.plist'), {
      CFBundleExecutable: 'Spacedive',
      CFBundleName: 'Spacedive',
      CFBundleDisplayName: 'Spacedive',
      CFBundleIdentifier: 'io.github.aniklavida.spacedive',
      CFBundleIconFile: 'spacedive.icns',
      CFBundleShortVersionString: version,
      CFBundleVersion: version,
      NSMicrophoneUsageDescription:
        'Spacedive turns what you say into text on this Mac when you turn on the microphone.',
    })
    for (const key of [
      'CFBundleIconName',
      'NSCameraUsageDescription',
      'NSBluetoothAlwaysUsageDescription',
      'NSBluetoothPeripheralUsageDescription',
      'NSAudioCaptureUsageDescription',
    ]) {
      try {
        exec('/usr/bin/plutil', ['-remove', key, join(contents, 'Info.plist')])
      } catch {
        // Not every version of the runtime has every key.
      }
    }
    // The runtime looks for helpers that carry the name of the app.
    const frameworks = join(contents, 'Frameworks')
    for (const helper of readdirSync(frameworks).filter((name) => /^Electron Helper.*\.app$/.test(name))) {
      const before = helper.slice(0, -4)
      const shown = before.replace('Electron', 'Spacedive')
      const folder = join(frameworks, shown + '.app')
      renameSync(join(frameworks, helper), folder)
      renameSync(join(folder, 'Contents/MacOS', before), join(folder, 'Contents/MacOS', shown))
      const kind = /\((.+)\)/.exec(shown)?.[1]
      set(join(folder, 'Contents/Info.plist'), {
        CFBundleExecutable: shown,
        CFBundleName: shown,
        CFBundleDisplayName: shown,
        CFBundleIdentifier: 'io.github.aniklavida.spacedive.helper' + (kind ? '.' + kind : ''),
      })
    }
    exec('/bin/cp', [join(root, 'assets/icon.icns'), join(resources, 'spacedive.icns')])
    for (const name of ['default_app.asar', 'electron.icns']) rmSync(join(resources, name), { force: true })
    const app = join(resources, 'app')
    mkdirSync(app)
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({
        name: 'spacedive',
        productName: 'Spacedive',
        version,
        type: 'module',
        main: 'main.mjs',
      }) + '\n',
    )
    writeFileSync(join(app, 'main.mjs'), loader)
    writeFileSync(join(app, 'made-from'), wanted)
    // Signed on this Mac for this Mac. It is not a release and has no developer identity.
    const adHoc = () =>
      exec('/usr/bin/codesign', ['--force', '--deep', '--timestamp=none', '--sign', '-', work])
    if (!identity) adHoc()
    else
      try {
        signWith(identity, work)
      } catch (error) {
        // Never stop setup for this. The app still works; macOS may ask again after an update.
        console.warn(
          'Signing with the certificate of this Mac failed, so permissions may need to be given again after updates.',
        )
        console.warn(String(error.stderr ?? error.message).trim())
        // Remember it as unsigned, so the next setup tries the certificate again.
        writeFileSync(join(app, 'made-from'), stamp(electron, null))
        adHoc()
      }
    exec('/usr/bin/codesign', ['--verify', '--strict', '--deep', work])
    rmSync(target, { recursive: true, force: true })
    renameSync(work, target)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return { app: target, made: true }
}
