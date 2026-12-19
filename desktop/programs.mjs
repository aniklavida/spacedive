// Finds programs that the person installed, such as claude, codex or opencode.
import { accessSync, constants, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

// Apps opened from the Dock get a short PATH, so look in the usual places too.
export function searchFolders(env = process.env, home = homedir()) {
  return [
    ...(env.PATH || '').split(delimiter).filter(Boolean),
    join(home, '.local/bin'),
    join(home, '.claude/local'),
    join(home, '.opencode/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.npm-global/bin'),
  ]
}

export function findProgram(
  name,
  { env = process.env, platform = process.platform, home = homedir(), path = '' } = {},
) {
  const file = platform === 'win32' ? name + '.exe' : name
  const places = path ? [path] : searchFolders(env, home).map((folder) => join(folder, file))
  return (
    places.find((place) => {
      try {
        accessSync(place, constants.X_OK)
        return true
      } catch {
        return false
      }
    }) ?? null
  )
}

// Marks left by a coding agent that started this app. They would make a new
// process act as a part of that agent's session.
const sessionMarks =
  /^(CLAUDECODE$|CLAUDE_CODE_(ENTRYPOINT|SESSION|SSE|REMOTE|CHILD)|CODEX_(SANDBOX|THREAD|INTERNAL)|OPENCODE$|OPENCODE_(SERVER|CLIENT|PID|SESSION))/

export function programEnvironment(program, env = process.env) {
  const kept = Object.entries(env).filter(([name]) => !sessionMarks.test(name))
  return {
    ...Object.fromEntries(kept),
    PATH: [dirname(program), ...searchFolders(env)].join(delimiter),
  }
}

// Sign-in happens in Terminal and the browser, in the program's own flow.
export function writeSignInScript(
  program,
  {
    name = 'Claude',
    command = ['auth', 'login'],
    folder = mkdtempSync(join(tmpdir(), 'spacedive-signin-')),
  } = {},
) {
  const file = join(folder, `Sign in to ${name}.command`)
  const quoted = "'" + program.replaceAll("'", "'\\''") + "'"
  writeFileSync(file, `#!/bin/sh\nclear\nexec ${quoted} ${command.join(' ')}\n`, { mode: 0o700, flag: 'wx' })
  return file
}
