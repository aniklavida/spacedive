// Tiny static server for trying the interface in an ordinary browser ("npm run practice").
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const repoDir = fileURLToPath(new URL('../', import.meta.url))

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
}

const uiModules = `app icons marks microphone test-drive sky space planets flight ground atmosphere
  brand-marks space-car providers speech-choice trip-log voice-out welcome`.split(/\s+/)
const coreModules = `actions trip-recorder flight-state shortcut-plan offline-plan plan-turn
  task-session area-view`.split(/\s+/)

// Only these paths are ever served: no checkout root, desktop code, .env or dotfiles.
const servable = new Set([
  '/ui/index.html',
  '/ui/theme.css',
  '/ui/marks.css',
  ...uiModules.map((n) => `/ui/${n}.mjs`),
  ...coreModules.map((n) => `/core/${n}.mjs`),
])

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
}

async function handle(req, res) {
  const path = (req.url || '').split('?')[0]
  if (path === '/') return res.writeHead(302, { Location: '/ui/index.html' }).end()
  if (path === '/favicon.ico') return res.writeHead(204).end()
  if (!(req.method === 'GET' || req.method === 'HEAD') || !servable.has(path)) return res.writeHead(404).end()
  let body
  try {
    body = await readFile(join(repoDir, path))
  } catch {
    return res.writeHead(404).end()
  }
  const extension = path.slice(path.lastIndexOf('.'))
  res.writeHead(200, { ...HEADERS, 'Content-Type': `${MIME[extension]}; charset=utf-8` })
  res.end(body)
}

export function start(port = 4173) {
  return createServer(handle).listen(port, '127.0.0.1')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = start(Number(process.env.PORT || 4173))
  server.once('listening', () => {
    console.log(`Spacedive · http://127.0.0.1:${server.address().port}/ui/index.html`)
  })
}
