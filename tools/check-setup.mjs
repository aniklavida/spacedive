// End-to-end check of the settings and connection flow in a throwaway profile.
// No real key, microphone, screen capture or model request is involved.
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { openSandbox } from './open-sandbox.mjs'

const FAKE_SECRET = 'local-test-value-000'
const builtBinary = process.env.SPACEDIVE_TEST_EXECUTABLE

function launchFlags(profileDir) {
  const list = [
    `--user-data-dir=${profileDir}`,
    '--disable-gpu',
    '--mute-audio',
    '--disable-dev-shm-usage',
    '--use-fake-device-for-media-stream',
    '--practice',
  ]
  if (process.platform === 'darwin') list.push('--use-mock-keychain') // never touch the real Keychain
  if (process.env.SPACEDIVE_TEST_NO_SANDBOX === '1') list.push('--no-sandbox')
  return list
}

// Wraps the page with the few accessors the steps need.
function makeDriver(app, page) {
  const el = (id) => page.locator('#' + id)
  return {
    app,
    page,
    el,
    snapshot: () => page.evaluate(() => window.spacedive.call('describeApp')),
    openConnection: async () => {
      await el('openSettings').click()
      await el('connectionPanel').locator('summary').click()
    },
    waitPlanner: (value) =>
      page.waitForFunction((v) => document.getElementById('planner').value === v, value),
  }
}

async function checkWelcome(d) {
  assert(await d.el('welcome').isVisible())
  assert.equal(await d.page.locator('[data-freedom=careful]').getAttribute('aria-pressed'), 'true')
  assert.equal(await d.el('earlyScan').isChecked(), false)
  if (builtBinary || (await d.snapshot()).defaultPlanner) return
  assert.equal(await d.page.locator('.satellite').count(), 9)
  assert(await d.el('beginControl').isHidden())
  await d.page.locator('[data-provider=claude]').focus()
  await d.page.keyboard.press('Enter')
  await d.page.locator('[data-way=anthropic]').click()
  assert(await d.el('connectNow').isDisabled())
  await d.page.keyboard.press('Escape')
}

async function checkDemoAndPresets(d, initial) {
  const { el, page } = d
  // The real pointer stays still: a synthetic move can look like a user takeover on macOS.
  await page.bringToFront()
  await el('playDemo').press('Enter')
  await page.waitForFunction(() => document.querySelector('#report').dataset.phase === 'done')
  assert.equal(await el('shipName').inputValue(), 'Comet')
  assert.equal(await el('inkLayer').locator('ellipse').count(), 1)
  await el('tryMarks').click()
  assert.equal(await el('planner').inputValue(), 'local')
  assert.equal(await el('marksOnly').isChecked(), true)
  assert.equal(await el('targetScope').inputValue(), 'desktop')
  assert.equal((await d.snapshot()).settings.desktop, false)
  await el('hideSettings').click()

  if (!initial.voice) {
    assert(await el('addSpeech').isVisible())
    await el('addSpeech').click()
    assert(await el('speechBox').isVisible())
    if (initial.canFetchSpeech) {
      assert(await el('fetchSpeech').isEnabled())
      assert.match(await el('speechNote').innerText(), /134 MB/)
    }
    await el('hideSettings').click()
  }

  await el('modelChip').click()
  assert.equal(await el('connectionPanel').evaluate((node) => node.open), true)
  await el('hideSettings').click()
  assert.equal(initial.connection.source, 'default')
}

async function checkRejectedEndpoint(d) {
  const { el } = d
  await d.openConnection()
  await el('provider').selectOption('proxy')
  await el('endpointUrl').fill('http://not-local.invalid')
  await el('apiKey').fill(FAKE_SECRET)
  await el('probeButton').click()
  await el('connectionError').waitFor()
  assert.equal((await d.snapshot()).connection.source, 'default')
  assert.equal(await el('apiKey').inputValue(), FAKE_SECRET)
  await el('useConnection').click()
  await el('connectionError').waitFor()
  assert.equal((await d.snapshot()).connection.source, 'default')
  assert.equal(await el('apiKey').inputValue(), '')
}

// Replaces fetch inside the main process so the probe never leaves the machine.
async function checkProbeWithStubbedTransport(d) {
  const { el, page, app } = d
  await app.evaluate(() => {
    globalThis.savedFetch = globalThis.fetch
    globalThis.fetch = async () =>
      Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'OK' } }] })
  })
  try {
    await el('endpointUrl').fill('http://127.0.0.1:1/v1')
    await el('apiKey').fill(FAKE_SECRET)
    await el('probeButton').click()
    await page.waitForFunction(() => !document.querySelector('#probeButton').disabled)
    assert(await el('probeResult').isVisible())
    assert.match(await el('probeResult').innerText(), /primary model replied/)
    assert.equal(await el('apiKey').inputValue(), FAKE_SECRET)
    const state = await d.snapshot()
    assert.equal(state.connection.source, 'default')
    assert.equal(state.mode, 'local')
    await el('endpointUrl').fill('https://example.invalid/v1')
    assert.equal(await el('apiKey').inputValue(), '')
    assert(await el('probeResult').isHidden())
  } finally {
    await app.evaluate(() => {
      globalThis.fetch = globalThis.savedFetch
      delete globalThis.savedFetch
    })
  }
}

async function checkSessionConnection(d, initial) {
  const { el, page } = d
  await el('backupModel').fill('example-vision')
  const shots = process.env.SPACEDIVE_SCREENSHOTS
  if (shots) await el('settings').screenshot({ path: join(shots, 'setup.png') })
  await el('apiKey').fill(FAKE_SECRET)
  await el('useConnection').click()
  await d.waitPlanner('alternate')

  const state = await d.snapshot()
  assert.equal(state.connection.source, 'session')
  assert.equal(state.mode, 'local')
  assert(!JSON.stringify(state).includes(FAKE_SECRET))
  assert.equal(state.alternate.model, 'example-vision')
  assert.equal(state.defaultPlanner, 'alternate')
  assert.equal(await el('apiKey').inputValue(), '')
  assert(!(await readdir(d.profileDir)).includes('connection.json'))

  await el('planner').selectOption('alternate')
  assert((await el('sharingSummary').innerText()).includes('example.invalid'))
  await el('applySettings').click()
  await page.waitForFunction(() => document.querySelector('#modelName').innerText === 'example-vision')

  await d.openConnection()
  await el('removeConnection').click()
  await d.waitPlanner('local')
  const restored = await d.snapshot()
  assert.equal(restored.connection.source, 'default')
  assert.equal(restored.mode, 'local')
  assert.equal(initial.model, restored.model)
  assert.equal(initial.vision, restored.vision)
}

async function checkBuiltInProvider(d) {
  const { el, page } = d
  const slot = 'deepseek'
  const modelId = 'deepseek-flash'
  await el('connectionPanel').locator('summary').click()
  await el('provider').selectOption(slot)
  assert.equal(await el('modelId').inputValue(), modelId)
  assert.equal(await el('modelId').isEditable(), false)
  assert.equal(await el('endpointUrl').isVisible(), false)
  await el('apiKey').fill(FAKE_SECRET)
  await el('useConnection').click()
  await d.waitPlanner(slot)

  const state = await d.snapshot()
  assert.equal(state.mode, 'local')
  assert.equal(state[slot].model, modelId)
  assert(!JSON.stringify(state).includes(FAKE_SECRET))
  assert.equal(await el('apiKey').inputValue(), '')
  assert((await el('sharingSummary').innerText()).includes('api.deepseek.com'))
  assert.equal(await el('pace').inputValue(), 'fast')
  assert(await el('earlyPlan').isChecked())
  assert(await el('stepwise').isChecked())

  await el('checkMode').selectOption('dual')
  await el('applySettings').click()
  await page.waitForFunction(() => document.getElementById('modelName').textContent === 'deepseek-flash')
  const { settings } = await d.snapshot()
  assert.equal(settings.plannerSlot, 'deepseek')
  assert.equal(settings.clickCheck, 'dual')
  assert.equal(settings.stepwise, true)

  await d.openConnection()
  await el('removeConnection').click()
  await d.waitPlanner('local')
}

const profileDir = await mkdtemp(join(tmpdir(), 'spacedive-connect-'))
let app
try {
  const flags = launchFlags(profileDir)
  app = await _electron.launch({
    executablePath: builtBinary || createRequire(import.meta.url)('electron'),
    args: builtBinary ? flags : [...flags, '.'],
    timeout: 30000,
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(6500)
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.waitForSelector('body[data-ready=yes]')

  const d = { ...makeDriver(app, page), profileDir }
  await checkWelcome(d)
  await openSandbox(page)
  const initial = await d.snapshot()
  await checkDemoAndPresets(d, initial)
  await checkRejectedEndpoint(d)
  await checkProbeWithStubbedTransport(d)
  await checkSessionConnection(d, initial)
  await checkBuiltInProvider(d)

  assert.deepEqual(pageErrors, [])
  console.log(
    'Setup flow ok: session-only keys, URL validation, consent text, no secret leaks, clean removal',
  )
} finally {
  await app?.close()
  await rm(profileDir, { force: true, recursive: true })
}
