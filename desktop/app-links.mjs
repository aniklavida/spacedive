// Adds the Spacedive tools to an AI app that the person already uses, so they
// can talk there and let it act here. Runs only when the person asks for it.
// An app's own command does the work where there is one. Otherwise its settings
// file is extended, after a copy of it is kept next to it.
import { execFile } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findProgram, programEnvironment } from './programs.mjs'

const serverFile = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const skillFile = fileURLToPath(new URL('../skills/spacedive/SKILL.md', import.meta.url))
const claudeSkills = ({ home }) => join(home, '.claude/skills')

function claudeFolder(home, env, platform) {
  if (platform === 'darwin') return join(home, 'Library/Application Support/Claude')
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData/Roaming'), 'Claude')
  return join(home, '.config/Claude')
}

const apps = {
  claude: {
    name: 'Claude app',
    settings: (place) =>
      join(claudeFolder(place.home, place.env, place.platform), 'claude_desktop_config.json'),
    found: (place) =>
      existsSync(claudeFolder(place.home, place.env, place.platform)) ||
      existsSync('/Applications/Claude.app'),
    restart: true,
    skills: claudeSkills,
  },
  'claude-code': {
    name: 'Claude Code',
    program: 'claude',
    add: (command) => ['mcp', 'add', '--scope', 'user', 'spacedive', '--', ...command],
    kept: ({ home }) => [join(home, '.claude.json')],
    skills: claudeSkills,
  },
  codex: {
    name: 'Codex',
    program: 'codex',
    add: (command) => ['mcp', 'add', 'spacedive', '--', ...command],
    kept: ({ home, env }) => [join(env.CODEX_HOME || join(home, '.codex'), 'config.toml')],
    skills: ({ home, env }) => join(env.CODEX_HOME || join(home, '.codex'), 'skills'),
  },
  opencode: {
    name: 'OpenCode',
    program: 'opencode',
    add: (command) => ['mcp', 'add', '--global', 'spacedive', '--', ...command],
    kept: ({ home, env }) =>
      ['opencode.jsonc', 'opencode.json', 'config.json'].map((file) =>
        join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', file),
      ),
  },
  cursor: {
    name: 'Cursor',
    settings: ({ home }) => join(home, '.cursor/mcp.json'),
    found: ({ home }) => existsSync(join(home, '.cursor')) || existsSync('/Applications/Cursor.app'),
    restart: true,
  },
  antigravity: {
    name: 'Antigravity',
    program: 'agy',
    add: (command) => ['mcp', 'add', 'spacedive', '--', ...command],
    kept: ({ home }) => [join(home, '.gemini/config/mcp_config.json')],
  },
  gemini: {
    name: 'Gemini CLI',
    program: 'gemini',
    add: ([program, ...rest]) => ['mcp', 'add', '--scope', 'user', 'spacedive', program, ...rest],
    kept: ({ home }) => [join(home, '.gemini/settings.json')],
  },
}

export const linkableApps = Object.freeze(Object.keys(apps))

// The packaged app carries its own Node, so nobody has to install one for this.
export function serverCommand({
  versions = process.versions,
  execPath = process.execPath,
  find = findProgram,
} = {}) {
  if (!versions.electron) return [execPath, serverFile]
  const node = find('node')
  if (node) return [node, serverFile]
  if (process.platform === 'win32') throw Error('Install Node.js, then try again.')
  return ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', execPath, serverFile]
}

const here = () => ({ home: homedir(), env: process.env, platform: process.platform })
const read = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
// Windows paths are escaped inside these files.
const names = (text) =>
  [serverFile, JSON.stringify(serverFile).slice(1, -1)].some((path) => text.includes(path))

export function describeApps({ place = here(), find = findProgram } = {}) {
  return Object.entries(apps).map(([id, { name, program, found, settings, kept, restart }]) => ({
    id,
    name,
    installed: program ? !!find(program, { env: place.env, home: place.home }) : found(place),
    linked: (settings ? [settings(place)] : kept(place)).some((file) => names(read(file))),
    restart: !!restart,
  }))
}

function extendSettings(file, [command, ...args]) {
  const before = read(file)
  let settings = {}
  if (before.trim()) {
    try {
      settings = JSON.parse(before)
    } catch {
      settings = null
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings))
      throw Error(
        'The settings file of that app could not be read, so it was left alone. Add the server by hand.',
      )
  }
  const servers = settings.mcpServers ?? {}
  if (typeof servers !== 'object' || Array.isArray(servers))
    throw Error('The settings file of that app has an unexpected form, so it was left alone.')
  settings.mcpServers = { ...servers, spacedive: { command, args } }
  mkdirSync(dirname(file), { recursive: true })
  const mode = before ? statSync(file).mode & 0o777 : 0o600
  if (before && !existsSync(file + '.before-spacedive')) copyFileSync(file, file + '.before-spacedive')
  const temp = file + '.spacedive-' + process.pid
  writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', { mode, flag: 'wx' })
  chmodSync(temp, mode)
  renameSync(temp, file)
}

// The skill tells the app when and how to use the tools. A folder named
// spacedive that Spacedive did not write is left alone.
export function addSkill(folder, source = skillFile) {
  const target = join(folder, 'spacedive', 'SKILL.md')
  const wanted = readFileSync(source, 'utf8')
  const there = read(target)
  if (there === wanted) return target
  if (existsSync(dirname(target)) && !/^name: spacedive$/m.test(there)) return null
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, wanted)
  return target
}

export async function linkApp(
  id,
  { place = here(), find = findProgram, run = execFile, command = serverCommand() } = {},
) {
  const app = Object.hasOwn(apps, id) && apps[id]
  if (!app) throw Error('Choose an app from the list.')
  const state = () => describeApps({ place, find }).find((entry) => entry.id === id)
  if (!state().installed) throw Error(`${app.name} was not found on this computer.`)
  if (app.skills && existsSync(skillFile)) addSkill(app.skills(place))
  if (state().linked) return state()
  if (app.settings) extendSettings(app.settings(place), command)
  else {
    const program = find(app.program, { env: place.env, home: place.home })
    await new Promise((resolve, reject) =>
      run(
        program,
        app.add(command),
        { timeout: 30_000, windowsHide: true, cwd: place.home, env: programEnvironment(program, place.env) },
        (problem) =>
          problem
            ? reject(
                Error(
                  `${app.name} did not accept the Spacedive tools. Add them by hand, as docs/mcp.md shows.`,
                ),
              )
            : resolve(),
      ),
    )
  }
  return state()
}
