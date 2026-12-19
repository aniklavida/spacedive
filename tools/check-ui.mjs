// Browser-only check of the interface: static-server safety plus the practice sandbox at three sizes.
import { chromium } from 'playwright-core'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { start } from './serve-ui.mjs'
import { checkVoiceUI } from './check-voice-ui.mjs'

const VIEWPORTS = [
  { width: 1120, height: 820 },
  { width: 760, height: 900 },
  { width: 390, height: 844 },
]
const FORBIDDEN_PATHS = [
  '/.env',
  '/desktop/model-config.mjs',
  '/.git/config',
  '/package.json',
  '/%2e%2e/.env',
]

const server = start(0)
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
const problems = []

async function sandboxPass({ width, height }) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 })
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(m.text().slice(0, 150))
  })
  page.on('pageerror', (error) => problems.push(error.message))

  const q = (sel) => page.locator(sel)
  const phaseIs = (name) =>
    page.waitForFunction((n) => document.querySelector('#report').dataset.phase === n, name, {
      timeout: 4000,
    })
  const typeCommand = async (text) => {
    await q('#command').fill(text)
    await q('#command').press('Enter')
  }
  const worldIs = async (name) => assert.equal(await q('#sandbox').getAttribute('data-world'), name)
  const inkCount = (sel) => q(`#inkLayer ${sel}`).count()

  await page.goto(`${origin}/ui/index.html`)
  await page.waitForSelector('body[data-ready=yes]', { timeout: 5000 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  for (const hidden of ['#welcome', '#backHome', '#welcomeSettings']) assert(await q(hidden).isHidden())
  if (process.env.SPACEDIVE_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.SPACEDIVE_SCREENSHOTS}/ui-${width}.png` })

  // The demo must not disturb text the user has typed.
  await q('#command').fill('draft')
  await q('#playDemo').click()
  await phaseIs('done')
  assert.equal(await q('#shipName').inputValue(), 'Comet')
  assert.equal(await inkCount('ellipse'), 1)
  assert.equal(await q('#command').inputValue(), 'draft')
  await q('#command').fill('')
  await q('#hideReport').click()
  await q('#resetFlight').click()
  assert.equal(await inkCount('ellipse'), 0)

  // Suggestion chips, in order.
  await q('#suggestions button').first().click()
  await phaseIs('done')
  await worldIs('lava')
  await q('#tripSummary').click()
  assert.equal(await q('#tripSteps').isVisible(), true)
  assert.equal((await q('#tripSummary').innerText()).includes('tokens'), false)
  await q('#hideReport').click()
  await q('#suggestions button').nth(1).click()
  await phaseIs('done')
  assert.equal(await q('#shipName').inputValue(), 'Comet')
  await q('#hideReport').click()

  // Marks: drawing, dismissing, clearing.
  await q('#suggestions button').last().click()
  await q('#inkLayer ellipse').waitFor({ timeout: 2000 })
  await typeCommand('draw green arrow 200,450 720,280')
  await q('#inkLayer polyline').waitFor({ timeout: 2000 })
  await q('#sandbox').hover()
  assert.equal(await inkCount('.dismiss'), 2)
  await q('#inkLayer .annotation .dismiss').first().click()
  assert.equal(await inkCount('ellipse'), 0)
  assert.equal(await inkCount('polyline'), 1)
  await q('#clearInk').click()
  assert.equal(await inkCount('.annotation'), 0)

  // A click planned after a mark must never land on the mark's own close button.
  await typeCommand('arrow 500,500 to 700,700 then click 500,500')
  await page.waitForFunction(() =>
    ['error', 'done'].includes(document.querySelector('#report').dataset.phase),
  )
  assert.equal(await inkCount('polyline'), 1)
  await q('#clearInk').click()

  const buttonsInPreview = await page.evaluate(async () => {
    const { drawMark } = await import('/ui/marks.mjs')
    const layer = document.createElement('div')
    const mark = { name: 'mark', shape: 'circle', width: 100, height: 100, x: 500, y: 500 }
    drawMark(layer, mark)
    layer.setAttribute('data-dismissible', '')
    drawMark(layer, { ...mark, preview: true })
    return layer.querySelectorAll('button').length
  })
  assert.equal(buttonsInPreview, 0)

  // Escape clears a draft.
  await q('#command').fill('draft text')
  await q('#command').press('Escape')
  assert.equal(await q('#command').inputValue(), '')

  // Interrupting a running task: click-to-pause, resume, and stop.
  await typeCommand('wait 1200; use jungle')
  await phaseIs('running')
  await page.mouse.click(width * 0.6, height * 0.56)
  await phaseIs('paused')
  await q('#command').focus()
  await q('#command').press('Enter')
  await phaseIs('done')
  await worldIs('jungle')
  await typeCommand('wait 1200; use lava')
  await phaseIs('running')
  await q('#stop').click()
  await phaseIs('idle')
  await worldIs('jungle')

  // Marks-only mode refuses ordinary actions.
  await q('#openSettings').click()
  await q('#marksOnly').check()
  await q('#applySettings').click()
  await typeCommand('use lava')
  await phaseIs('error')
  await worldIs('jungle')
  console.log(width, 'sandbox OK')
  await page.close()
}

try {
  for (const path of FORBIDDEN_PATHS) assert.equal((await fetch(origin + path)).status, 404)
  for (const size of VIEWPORTS) await sandboxPass(size)
  await checkVoiceUI(browser, origin)
  assert.deepEqual(problems, [])
} finally {
  await browser.close()
  server.close()
}
