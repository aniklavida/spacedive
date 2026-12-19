// Plays a spoken answer in the practice canvas (output muted) and checks the on/off switch.
import { _electron } from 'playwright-core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'
import { connectLiveApp, createSpacediveServer } from '../desktop/mcp-server.mjs'

if (process.platform !== 'darwin') {
  console.log('Spoken answers use macOS voices. Skipped.')
  process.exit(0)
}

// Asks the OS for a currently unused loopback port.
function freePort() {
  return new Promise((done) => {
    const listener = createServer()
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address()
      listener.close(() => done(port))
    })
  })
}

const profile = await mkdtemp(join(tmpdir(), 'spacedive-voice-test-'))
const bridgePort = await freePort()
const bridgeToken = 'voice-check-' + 'x'.repeat(32)
const app = await _electron.launch({
  env: { ...process.env, SPACEDIVE_MCP_PORT: String(bridgePort), SPACEDIVE_MCP_TOKEN: bridgeToken },
  executablePath: createRequire(import.meta.url)('electron'),
  args: [`--user-data-dir=${profile}`, '--disable-gpu', '--mute-audio', '--use-mock-keychain', '.'],
  timeout: 30000,
})

try {
  const page = await app.firstWindow()
  // Record the length of every audio buffer the page starts playing.
  await page.evaluate(() => {
    window.played = []
    const original = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...rest) {
      window.played.push(this.buffer.duration)
      return original.apply(this, rest)
    }
  })
  const callApp = (op, arg) => page.evaluate(([name, value]) => window.spacedive.call(name, value), [op, arg])
  const waitForClips = (n) =>
    page.waitForFunction((want) => window.played.length >= want, n, { timeout: 15000 })

  assert.equal((await callApp('describeApp')).speaks, true)
  assert.equal(await callApp('setSpeaks', true), true)
  await waitForClips(1)

  const mcp = createSpacediveServer({
    env: {},
    bridge: connectLiveApp({ url: `http://127.0.0.1:${bridgePort}`, token: bridgeToken }),
  })
  async function say(text) {
    const response = await mcp.onMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'spacedive_say', arguments: { text } },
    })
    return JSON.parse(response.result.content[0].text).spoken
  }

  const t0 = performance.now()
  assert.equal(await say('ফেসবুক খুলে দিয়েছি।'), true)
  await waitForClips(2)
  console.log('Claude to sound:', Math.round(performance.now() - t0), 'ms')

  assert.equal(await callApp('setSpeaks', false), false)
  assert.equal(await say('This stays silent.'), false)
  assert.equal((await callApp('describeApp')).speaks, false)

  const lengths = await page.evaluate(() => window.played)
  assert.ok(lengths[0] > 0.5 && lengths[0] < 15)
  console.log('Spoken answer played, then turned off OK', lengths.map((s) => s.toFixed(1) + ' s').join(', '))
} finally {
  await app.close()
  await rm(profile, { recursive: true, force: true })
}
