// "npm start": on macOS open the Spacedive.app wrapper (own name, icon and privacy entries);
// on other systems run Electron straight from the checkout.
import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const repoDir = fileURLToPath(new URL('../', import.meta.url))

async function openMacApp() {
  const { ensureMacApp } = await import('./mac-app.mjs')
  try {
    const { app, made } = ensureMacApp()
    if (made) console.log(`Created ${app}. Spacedive can now be launched from Launchpad or Spotlight.`)
    execFileSync('/usr/bin/open', [app])
    console.log('Spacedive is open.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

function runElectron() {
  const electronBinary = createRequire(import.meta.url)('electron')
  spawn(electronBinary, ['.'], { cwd: repoDir, stdio: 'inherit' }).on('exit', (code) => {
    process.exitCode = code ?? 0
  })
}

if (process.platform === 'darwin') await openMacApp()
else runElectron()
