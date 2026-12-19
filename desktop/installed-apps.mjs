// Finds an installed Mac app by the name a person says, so "open WhatsApp"
// needs no screenshot and no model. Only names leave this file, never paths.
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const places = () => [
  '/Applications',
  '/System/Applications',
  '/System/Applications/Utilities',
  join(homedir(), 'Applications'),
]
const rememberMs = 60_000
let known = { at: -Infinity, names: [] }

function list(folder, depth = 1) {
  let entries
  try {
    entries = readdirSync(folder, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    if (entry.name.endsWith('.app')) return [entry.name.slice(0, -4)]
    return depth && entry.isDirectory() ? list(join(folder, entry.name), depth - 1) : []
  })
}

function installedApps(now = performance.now()) {
  if (now - known.at > rememberMs)
    known = { at: now, names: [...new Set(places().flatMap((folder) => list(folder)))] }
  return [...known.names, 'Finder']
}

const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

// The full name, or its last words when only one app ends with them: "chrome"
// is Google Chrome. Anything less certain is left to the model.
export function findApp(said, names = installedApps()) {
  const wanted = plain(said)
  if (wanted.length < 2) return null
  const exact = names.find((name) => plain(name) === wanted)
  if (exact) return exact
  const endings = names.filter((name) => {
    const words = name.split(/\s+/)
    return words.some((_, i) => i > 0 && plain(words.slice(i).join('')) === wanted)
  })
  return endings.length === 1 ? endings[0] : null
}
