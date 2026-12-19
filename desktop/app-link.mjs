// Lets the MCP server on this computer find the running app. The file holds a
// loopback port and a random token that is new for every run. It exists only
// while the person allows the link, and only their account can read it.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const linkFile = (env = process.env) =>
  env.SPACEDIVE_LINK_FILE || join(homedir(), '.spacedive', 'link.json')

export function writeLink({ port, token }, file = linkFile()) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  rmSync(file, { force: true })
  writeFileSync(file, JSON.stringify({ port, token }), { mode: 0o600, flag: 'wx' })
  chmodSync(file, 0o600)
}

export function readLink(file = linkFile()) {
  try {
    const { port, token } = JSON.parse(readFileSync(file, 'utf8'))
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || token.length < 32)
      return null
    return { url: `http://127.0.0.1:${port}`, token }
  } catch {
    return null
  }
}

// Another copy of the app may have written a newer link. Leave that one alone.
export function removeLink(token, file = linkFile()) {
  if (readLink(file)?.token === token) rmSync(file, { force: true })
}
