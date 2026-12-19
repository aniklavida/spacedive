// npm run setup: everything a new checkout needs, then opens the app.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(
    `Spacedive needs Node.js 22.12 or newer. This is ${process.version}. Get it from https://nodejs.org`,
  )
  process.exit(1)
}
const windows = process.platform === 'win32'
const run = (program, args) => execFileSync(program, args, { cwd: root, stdio: 'inherit', shell: windows })
const electron = join(root, 'node_modules/electron')

// --claude connects every Claude app on this computer, --connect a,b the apps named.
const named = process.argv.includes('--connect')
  ? (process.argv[process.argv.indexOf('--connect') + 1] ?? '').split(',').filter(Boolean)
  : []
const forClaude = process.argv.includes('--claude')
const total = named.length || forClaude ? 4 : 3

console.log(`1 of ${total}  Getting the parts`)
run('npm', ['install', '--no-audit', '--no-fund'])
console.log(`2 of ${total}  Getting the app runtime`)
if (!existsSync(join(electron, 'dist/version'))) run(process.execPath, [join(electron, 'install.js')])
if (process.platform === 'darwin') (await import('./mac-app.mjs')).ensureMacApp()
if (total === 4) {
  const { describeApps } = await import('../desktop/app-links.mjs')
  const apps = forClaude
    ? describeApps()
        .filter(({ id, installed }) => installed && ['claude', 'claude-code'].includes(id))
        .map(({ id }) => id)
    : named
  console.log(`3 of ${total}  Connecting ${apps.length ? apps.join(' and ') : 'your AI app'}`)
  if (!apps.length) {
    console.error('No Claude app was found. Install the Claude app or Claude Code, then run: npm run connect')
    process.exit(1)
  }
  run(process.execPath, [join(root, 'tools/connect.mjs'), ...apps])
}
console.log(`${total} of ${total}  Opening Spacedive`)
if (process.argv.includes('--no-open')) console.log('Ready. Open it with: npm start')
else await import('./start.mjs')
