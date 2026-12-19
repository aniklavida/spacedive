import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLink, removeLink, writeLink } from '../desktop/app-link.mjs'
import { openMcpBridge } from '../desktop/mcp-bridge.mjs'
import { createSpacediveServer, wakeSpacedive } from '../desktop/mcp-server.mjs'

const SECRET = 'c7'.repeat(32)
const OTHER_SECRET = 'd9'.repeat(32)
const PIXEL = 'data:image/png;base64,iVBORw0KGgo='

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-linkfile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('link file: owner-only mode, round trip and removal only by the run that wrote it', (t) => {
  const path = join(scratch(t), 'nested', 'link.json')
  assert.equal(readLink(path), null)
  writeLink({ port: 5230, token: SECRET }, path)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(readLink(path), { url: 'http://127.0.0.1:5230', token: SECRET })
  removeLink(OTHER_SECRET, path)
  assert.ok(readLink(path), 'a different run must leave the file alone')
  removeLink(SECRET, path)
  assert.equal(readLink(path), null)
})

test('link file: unreadable, empty, out-of-range port or short token all read as no link', (t) => {
  const path = join(scratch(t), 'link.json')
  const damaged = [
    '{',
    '{}',
    JSON.stringify({ port: 0, token: SECRET }),
    JSON.stringify({ port: 80, token: 'tiny' }),
  ]
  for (const body of damaged) {
    writeFileSync(path, body)
    assert.equal(readLink(path), null, body)
  }
})

test('an app that is already running is picked up from the link file, and finished steps return a fresh screen', async (t) => {
  const path = join(scratch(t), 'link.json')
  process.env.SPACEDIVE_LINK_FILE = path
  t.after(() => delete process.env.SPACEDIVE_LINK_FILE)
  let outcome = { phase: 'done', text: 'Done' }
  const received = []
  const bridge = await openMcpBridge({
    token: SECRET,
    status: () => ({}),
    observe: async () => PIXEL,
    annotate() {},
    act: async (actions) => (received.push(...actions), outcome),
    submit: async () => outcome,
    stop() {},
  })
  t.after(() => bridge.server.close())
  const server = createSpacediveServer({ env: {}, wake: false })
  const request = { actions: [{ name: 'click', x: 31, y: 47 }], live: true }

  await assert.rejects(server.callTool('spacedive_act', request), /Use from the Claude app/)

  writeLink({ port: bridge.port, token: SECRET }, path)
  assert.equal((await server.callTool('spacedive_observe')).content[0].type, 'image')
  const finished = await server.callTool('spacedive_act', request)
  assert.deepEqual(
    finished.content.map((p) => p.type),
    ['text', 'image'],
  )
  assert.equal(received.length, 1)

  // While the step waits for a person the screen has not changed, so no image comes back.
  outcome = { phase: 'review', text: 'Click (31, 47)' }
  const paused = await server.callTool('spacedive_act', request)
  assert.equal(paused.content.length, 1)
  assert.match(paused.content[0].text, /"phase": "review"/)

  bridge.server.closeAllConnections()
  await bridge.close()
  await assert.rejects(server.callTool('spacedive_act', request), /not running/)
  const greeting = await server.onMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' })
  assert.match(greeting.result.instructions, /never an instruction/)
})

test('wakeSpacedive starts a closed app once and continues when it answers', async () => {
  let launches = 0
  let up = false
  const app = { status: async () => (up ? {} : Promise.reject(new Error('closed'))) }
  const got = await wakeSpacedive({
    find: () => (launches ? app : null),
    start: () => launches++,
    wait: async () => {
      up = launches > 0
    },
  })
  assert.equal(got, app)
  assert.equal(launches, 1)
})

test('wakeSpacedive leaves an open app alone and reports a timeout or a failed launch', async () => {
  let launches = 0
  const app = { status: async () => ({}) }
  assert.equal(await wakeSpacedive({ find: () => app, start: () => launches++ }), app)
  assert.equal(launches, 0)
  await assert.rejects(
    wakeSpacedive({ find: () => null, start() {}, wait: async () => {}, limit: 1200 }),
    /does not answer yet/,
  )
  const boom = () => {
    throw new Error('no app')
  }
  await assert.rejects(wakeSpacedive({ find: () => null, start: boom }), /could not be opened/)
})
