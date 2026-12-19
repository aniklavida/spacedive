// Drives the packaged-style app inside its practice canvas. It never gains desktop control and
// never opens a real microphone (a WAV fixture stands in when SPACEDIVE_TEST_WAV is set).
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { openSandbox } from './open-sandbox.mjs'

const env = process.env
const builtBinary = env.SPACEDIVE_TEST_EXECUTABLE
const wavFixture = env.SPACEDIVE_TEST_WAV
const shotDir = env.SPACEDIVE_SCREENSHOTS

function buildFlags(profile) {
  const flags = [
    `--user-data-dir=${profile}`,
    '--disable-gpu',
    '--mute-audio',
    '--disable-dev-shm-usage',
    '--use-fake-device-for-media-stream',
    '--practice',
  ]
  if (wavFixture) flags.push(`--use-file-for-fake-audio-capture=${resolve(wavFixture)}%noloop`)
  if (process.platform === 'darwin') flags.push('--use-mock-keychain') // keep the real Keychain out of tests
  if (env.SPACEDIVE_TEST_NO_SANDBOX === '1') flags.push('--no-sandbox')
  return flags
}

const profile = await mkdtemp(join(tmpdir(), 'spacedive-test-'))
const flags = buildFlags(profile)
const app = await _electron.launch({
  executablePath: builtBinary || createRequire(import.meta.url)('electron'),
  args: builtBinary ? flags : [...flags, '.'],
  timeout: 30000,
})
app.on('console', (msg) => {
  const line = msg.text()
  if (/^timing [a-zA-Z]+ [0-9]+$/.test(line)) console.log(line)
})

// Builds the small toolkit each scenario uses.
function toolkit(page) {
  const q = (selector) => page.locator(selector)
  return {
    q,
    shot: async (name) => {
      if (shotDir) await page.screenshot({ path: join(shotDir, `${name}.png`) })
    },
    // Resolves when the report reaches `goal`; a report in the error phase aborts with its status text.
    until: async (goal, timeout = 6500) => {
      await page.waitForFunction(
        (want) => {
          const phase = document.querySelector('#report').dataset.phase
          if (phase === 'error') return true
          return want === 'theme'
            ? document.querySelector('#sandbox').dataset.world === 'lava'
            : phase === want
        },
        goal,
        { timeout },
      )
      if ((await q('#report').getAttribute('data-phase')) === 'error')
        throw Error(await q('#status').textContent())
    },
    send: async (text) => {
      await q('#command').fill(text)
      await q('#command').press('Enter')
    },
  }
}

async function micRoundTrip(t) {
  await t.q('#mic').click()
  await t.until('theme', 18000)
  await t.q('#mic').click()
  await t.until('done')
  assert.equal(await t.q('#mic').getAttribute('aria-pressed'), 'false')
}

async function scenarioAudioFixture(t) {
  await micRoundTrip(t)
  await t.shot('voice-result')
  console.log('Fixture audio went through the worklet and local ASR and switched the theme')
  await t.q('#resetFlight').click()
  await micRoundTrip(t)
  await t.q('#resetFlight').click()
  console.log('A second spoken command worked after reopening the recognizer')
}

async function scenarioModelSwitch(t) {
  const { q } = t
  await q('#openSettings').click()
  await q('#planner').selectOption('alternate')
  assert.match(await q('#sharingSummary').innerText(), /screenshot/)
  await q('#applySettings').click()
  assert.equal(await q('#modelName').innerText(), env.SPACEDIVE_BACKUP_MODEL)
  await q('#openSettings').click()
  assert.equal(await q('#planner').inputValue(), 'alternate')
  await q('#planner').selectOption('vision')
  assert.match(await q('#sharingSummary').innerText(), /No images/)
  await q('#applySettings').click()
  assert.equal(await q('#modelName').innerText(), 'deepseek-v4.1-flash')
  console.log('Planner switching and the per-mode screen-sharing notes behaved')
}

async function scenarioLiveModel(page, t) {
  const { q } = t
  await q('#openSettings').click()
  await q('#planner').selectOption('vision')
  await q('#applySettings').click()
  await page.waitForFunction(() => document.querySelector('#modelName').textContent !== 'Local')
  assert.equal(await page.evaluate(() => document.body.classList.contains('desktop')), false)
  const began = Date.now()
  await t.send('Fly to Lava. Finish once the ship is there.')
  await t.until('theme', 60000)
  console.log('Model → selected lava in', Date.now() - began, 'ms')
  await t.until('done', 60000)
  await t.shot('model-result')
  console.log('Visual verification complete in', Date.now() - began, 'ms')
}

const pageErrors = []
try {
  const page = await app.firstWindow()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const t = toolkit(page)
  const { q } = t

  await page.waitForSelector('body[data-ready=yes]')
  await t.shot('launch')
  await openSandbox(page)
  // Leave the real pointer alone: a synthetic one can jump back and look like a user takeover.
  await page.bringToFront()
  assert.equal(await page.evaluate(() => window.process?.env), undefined)
  await t.shot('sandbox')

  await q('#suggestions button').last().press('Enter')
  await q('#inkLayer .annotation').waitFor()
  await t.shot('annotation')
  await q('#clearInk').press('Enter')
  await t.send('name the ship Blue Horizon')
  await page.waitForFunction(() => document.querySelector('#shipName').value === 'Blue Horizon')
  await t.until('done')
  await q('#resetFlight').click()
  console.log('Sandbox: naming the ship and marks passed')

  if (wavFixture) await scenarioAudioFixture(t)
  if (env.SPACEDIVE_TEST_SWITCH === '1') await scenarioModelSwitch(t)
  if (env.SPACEDIVE_TEST_MODEL === '1') await scenarioLiveModel(page, t)
  assert.deepEqual(pageErrors, [])
} catch (error) {
  const open = app.windows()[0]
  if (open) {
    const snapshot = await open.evaluate(() => ({
      phase: document.querySelector('#report')?.dataset.phase,
      status: document.querySelector('#status')?.textContent?.slice(0, 120),
      mic: document.querySelector('#mic')?.title,
    }))
    console.error('Last state:', snapshot)
  }
  throw error
} finally {
  await app.close()
  await rm(profile, { recursive: true, force: true })
}
