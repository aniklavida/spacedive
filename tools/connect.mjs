// npm run connect                  lists the AI apps found on this computer
// npm run connect -- claude codex  adds the Spacedive tools to those apps
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeApps, linkApp, linkableApps } from '../desktop/app-links.mjs'
import { linkFile, readLink } from '../desktop/app-link.mjs'

// Where the app keeps its choices. The marker is the same one as the switch
// "Use from your AI app" in Settings.
function choiceFolder() {
  if (process.platform === 'darwin') return join(homedir(), 'Library/Application Support/Spacedive')
  if (process.platform === 'win32')
    return join(process.env.APPDATA || join(homedir(), 'AppData/Roaming'), 'Spacedive')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Spacedive')
}

const root = fileURLToPath(new URL('../', import.meta.url))
const wanted = process.argv.slice(2)
const unknown = wanted.filter((id) => !linkableApps.includes(id))
if (unknown.length) {
  console.error(`Unknown: ${unknown.join(', ')}. Choose from: ${linkableApps.join(', ')}.`)
  process.exit(1)
}

if (!wanted.length) {
  for (const { id, name, installed, linked } of describeApps())
    console.log(
      `${id.padEnd(12)} ${name.padEnd(12)} ${linked ? 'connected' : installed ? 'found, not connected' : 'not found'}`,
    )
  console.log('\nConnect one with: npm run connect -- <name>')
} else {
  let failed = false
  for (const id of wanted) {
    try {
      const { name, restart } = await linkApp(id)
      console.log(
        `${name}: connected.${restart ? ` Quit and reopen ${name} once.` : ' New sessions can use it.'}`,
      )
    } catch (error) {
      failed = true
      console.error(error.message)
    }
  }
  // The Claude app takes a skill only as an upload, so it gets a file for that.
  if (wanted.includes('claude') && process.platform === 'darwin') {
    const zip = join(root, 'dist', 'spacedive-skill.zip')
    mkdirSync(dirname(zip), { recursive: true })
    rmSync(zip, { force: true })
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', join(root, 'skills', 'spacedive'), zip])
    console.log(`For chats in the Claude app, you can also upload ${zip} under Skills in its settings.`)
  }
  if (!failed) {
    const folder = choiceFolder()
    mkdirSync(folder, { recursive: true })
    if (!existsSync(join(folder, 'claude-link'))) writeFileSync(join(folder, 'claude-link'), '')
    console.log(
      readLink(linkFile())
        ? 'Spacedive is open and ready for it.'
        : 'Open Spacedive to finish. If it is open already, quit and reopen it.',
    )
  }
  process.exitCode = failed ? 1 : 0
}
