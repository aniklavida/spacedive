// X11 desktop-control check on a private, empty Xvfb display. It operates a throwaway notes window,
// so no remote model, account, installed app, real display or login is involved.
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { openSandbox } from './open-sandbox.mjs'

const env = process.env
const display = env.DISPLAY
if (!/^:\d+$/.test(display) || display !== env.SPACEDIVE_PRIVATE_XVFB) {
  throw Error('Only run on a private Xvfb instance. Set SPACEDIVE_PRIVATE_XVFB to its DISPLAY.')
}

const xdo = (...args) => execFileSync('xdotool', args.map(String)).toString().trim()
const builtBinary = env.SPACEDIVE_TEST_EXECUTABLE
const shotDir = env.SPACEDIVE_SCREENSHOTS

const NOTES_STYLE = `
*{box-sizing:border-box}
body{margin:0;display:grid;place-content:center;min-height:100vh;background:linear-gradient(135deg,#d6eaf9,#e4deff);font:18px Arial;color:#334}
main{width:600px;text-align:left;border-radius:22px;background:#fff;padding:32px;box-shadow:0 15px 55px #37437522}
h1{margin-top:0}
p{font-size:14px;color:#616b85}
input{width:100%;padding:16px;font:24px Arial;border:2px solid #c7cdec;border-radius:14px}
button{margin-top:20px;border:0;background:#205de8;color:#fff;font:18px Arial;border-radius:12px;padding:14px 35px}`
const NOTES_PAGE = `<!doctype html><meta charset="utf-8"><title>Practice pad</title><style>${NOTES_STYLE}</style>
<main><h1>Field notes</h1><p>Title</p><input placeholder="Give your note a name">
<button onclick="this.textContent='Saved locally'">Save note</button></main>`

const profile = await mkdtemp(join(tmpdir(), 'spacedive-x11-'))
const launchFlags = ['--disable-dev-shm-usage', '--disable-gpu', '--practice', `--user-data-dir=${profile}`]
if (env.SPACEDIVE_TEST_NO_SANDBOX === '1') launchFlags.push('--no-sandbox')
const app = await _electron.launch({
  executablePath: builtBinary || createRequire(import.meta.url)('electron'),
  args: builtBinary ? launchFlags : [...launchFlags, '.'],
})

// Opens the fixture window full-screen on the Xvfb display and returns its id and bounds.
function openNotesWindow() {
  return app.evaluate(async ({ BrowserWindow, screen }, pageHtml) => {
    const { bounds } = screen.getPrimaryDisplay()
    const win = new BrowserWindow({
      ...bounds,
      frame: false,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    globalThis.fixture = win
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(pageHtml))
    win.showInactive()
    return { id: win.getNativeWindowHandle().readUInt32LE(0), bounds }
  }, NOTES_PAGE)
}

async function snapDisplay(name) {
  if (!shotDir) return
  const b64 = await app.evaluate(async ({ desktopCapturer, screen }) => {
    const { size } = screen.getPrimaryDisplay()
    const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size })
    return src.thumbnail.toPNG().toString('base64')
  })
  await writeFile(join(shotDir, `${name}.png`), Buffer.from(b64, 'base64'))
}

// Everything a scenario needs, bundled once the windows exist.
function makeWorld({ page, notes, fixture, barId }) {
  const ui = (sel) => page.locator(sel)
  return {
    page,
    notes,
    ui,
    pause: (ms) => page.waitForTimeout(ms),
    focusBar() {
      xdo('windowraise', barId)
      xdo('windowfocus', '--sync', barId)
    },
    focusNotes: () => xdo('windowfocus', '--sync', fixture.id),
    // The centre of an element in the notes window, as 0-1000 coordinates of the screen.
    async centreOf(selector) {
      const { x, y, width, height } = await notes.locator(selector).boundingBox()
      const px = Math.round(((x + width / 2) * 1000) / fixture.bounds.width)
      const py = Math.round(((y + height / 2) * 1000) / fixture.bounds.height)
      return `${px},${py}`
    },
    async command(text) {
      await ui('#command').fill(text)
      await ui('#command').press('Enter')
    },
    // Waits for the report phase (an error phase also ends the wait, then fails the assertion).
    async expectPhase(phase) {
      await page.waitForFunction(
        (want) => [want, 'error'].includes(document.querySelector('#report').dataset.phase),
        phase,
        { timeout: 8000 },
      )
      const status = await ui('#status').textContent()
      assert.equal(await ui('#report').getAttribute('data-phase'), phase, status)
    },
    async tap(key) {
      xdo('keydown', key)
      await page.waitForTimeout(100)
      xdo('keyup', key)
      await page.waitForTimeout(100)
    },
  }
}

async function enterDesktopMode(w, extra) {
  await w.ui('#controlDesktop').click()
  await w.ui('#planner').selectOption('local')
  if (extra) await extra()
  await w.ui('#applySettings').click()
  await w.page.waitForSelector('body.desktop', { timeout: 5000 })
}

async function scenarioPointerAndTyping(w) {
  await enterDesktopMode(w)
  await w.pause(350)
  w.focusNotes()
  await w.pause(100)
  w.focusBar()
  const inputSpot = await w.centreOf('input')
  await snapDisplay('notes-fixture')
  await w.command(`click ${inputSpot}`)
  await w.expectPhase('review')
  await w.pause(240)
  await snapDisplay('review-desktop')
  await w.ui('#approveStep').click()
  await w.expectPhase('done')
  assert.equal(await w.notes.evaluate(() => document.activeElement.tagName), 'INPUT')
  console.log('x11: the approved click landed in the notes window')

  w.focusNotes()
  await w.pause(100)
  w.focusBar()
  await w.command('type Alpine journal')
  await w.expectPhase('review')
  await w.ui('#approveStep').click()
  await w.expectPhase('done')
  assert.equal(await w.notes.locator('input').inputValue(), 'Alpine journal')
  console.log('x11: focus came back and the text was typed into the notes field')
}

async function scenarioMarkAndTakeover(w) {
  w.focusBar()
  await w.command(`circle ${await w.centreOf('button')} Save here`)
  await w.expectPhase('done')
  await w.pause(240)
  await snapDisplay('marked-desktop')

  await w.command('move 700,800; wait 2500; click 200,400')
  await w.expectPhase('running')
  await w.pause(130)
  xdo('mousemove', '--sync', '28', '48')
  await w.expectPhase('paused')
  console.log('x11: moving the real pointer paused the run')

  await w.tap('Escape')
  await w.tap('Escape')
  await w.page.waitForSelector('body:not(.desktop)', { timeout: 4000 })
  console.log('x11: pressing Escape twice left desktop mode')
}

// Adds a decoy label outside the chosen workspace, selects the workspace, and checks that a click
// planned from text recognition is rejected when the page changes during review.
async function scenarioScopedOcr(w, app) {
  const { page, notes } = w
  await notes.evaluate(() => {
    const lookalike = Object.assign(document.createElement('button'), { textContent: 'Save note' })
    Object.assign(lookalike.style, { position: 'absolute', left: '35px', bottom: '68px' })
    document.body.append(lookalike)
  })
  await w.ui('#controlDesktop').click()
  await w.ui('#planner').selectOption('local')
  await w.ui('#readText').check()
  const pickerOpened = app.waitForEvent('window', { predicate: (win) => win !== page && win !== notes })
  await w.ui('#pickArea').click()
  const picker = await pickerOpened
  await picker.waitForSelector('p')
  const main = await notes.locator('main').boundingBox()
  const left = Math.round(main.x) - 32
  const top = Math.round(main.y) - 35
  const right = left + Math.round(main.width) + 64
  const bottom = top + Math.round(main.height) + 70
  await picker.mouse.move(right, bottom)
  await picker.mouse.down()
  await picker.mouse.move(left, top, { steps: 12 })
  await picker.mouse.up()
  await page.waitForSelector('#wholeScreen', { timeout: 5000 })
  await w.ui('#applySettings').click()
  await page.waitForSelector('body.desktop')
  await w.pause(450)
  w.focusBar()

  await w.command('click "Save note"')
  await w.expectPhase('review')
  // Shuffle the page under the open review: a decoy takes the old spot, the real button slides away.
  await notes.evaluate(() => {
    const real = document.querySelector('main button')
    const fake = real.cloneNode()
    fake.id = 'decoy'
    fake.textContent = 'Archive'
    fake.removeAttribute('onclick')
    const r = real.getBoundingClientRect()
    Object.assign(fake.style, {
      position: 'fixed',
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
      margin: 0,
      background: '#e0e8fb',
      color: '#1a2a47',
    })
    real.style.background = '#d1ebfe'
    real.style.color = '#133051'
    real.before(fake)
    real.style.transform = 'translateX(240px)'
    if (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== fake)
      throw Error('Decoy misplaced')
    window.clicked = []
    document.addEventListener('click', (evt) => window.clicked.push(evt.target.textContent))
  })
  await w.ui('#approveStep').click()
  await w.expectPhase('error')
  assert.match(await w.ui('#status').innerText(), /moved/i)
  assert.deepEqual(await notes.evaluate(() => window.clicked), [])
  console.log('x11: the target shifted during review, so no click was sent')

  await notes.evaluate(() => {
    document.querySelector('#decoy').remove()
    document.querySelector('main button').removeAttribute('style')
  })
  w.focusBar()
  await w.command('click "Save note"')
  await w.expectPhase('review')
  await w.ui('#approveStep').click()
  await w.expectPhase('done')
  assert.equal(await notes.locator('main button').textContent(), 'Saved locally')
  assert.equal(await notes.locator('body>button').textContent(), 'Save note')
  await snapDisplay('scoped-ocr')
  console.log('x11: area selection plus local OCR ignored the lookalike and the approved click worked')

  await w.ui('#exitControl').click()
  await page.waitForSelector('body:not(.desktop)')
  await notes.evaluate(() => {
    document.querySelector('body>button').remove()
    document.querySelector('main button').textContent = 'Save note'
  })
}

// Opt-in: the private display must hold nothing but the fixture.
async function scenarioVisionMark(w, app) {
  await w.ui('#controlDesktop').click()
  await w.ui('#planner').selectOption('vision')
  await w.ui('#marksOnly').check()
  await w.ui('#applySettings').click()
  await w.page.waitForSelector('body.desktop', { timeout: 5000 })
  w.focusBar()
  await w.command('Circle the Save note button and label it Save.')
  await w.page.waitForFunction(
    () => ['error', 'done'].includes(document.querySelector('#report').dataset.phase),
    null,
    { timeout: 55000 },
  )
  await w.pause(300)
  await snapDisplay('vision-desktop')
  await w.expectPhase('done')
  const overlay = app.windows().find((win) => win.url().includes('overlay.html'))
  const mark = await overlay.locator('ellipse, rect').first().boundingBox({ timeout: 3000 })
  const button = await w.notes.locator('button').boundingBox()
  const offX = Math.abs(mark.x + mark.width / 2 - (button.x + button.width / 2))
  const offY = Math.abs(mark.y + mark.height / 2 - (button.y + button.height / 2))
  assert.ok(offX < button.width / 2)
  assert.ok(offY < button.height / 2)
  console.log('x11: the model-drawn mark sits on the Save button')
}

try {
  const page = await app.firstWindow()
  await openSandbox(page)
  const fixture = await openNotesWindow()
  const notes = app.windows().find((win) => win !== page)
  await notes.waitForSelector('input')
  const barId = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => win !== globalThis.fixture)
      .getNativeWindowHandle()
      .readUInt32LE(0),
  )
  const world = makeWorld({ page, notes, fixture, barId })

  await scenarioPointerAndTyping(world)
  await scenarioMarkAndTakeover(world)
  if (env.SPACEDIVE_TEST_OCR === '1') await scenarioScopedOcr(world, app)
  if (env.SPACEDIVE_TEST_MODEL === '1') await scenarioVisionMark(world, app)
} finally {
  await app.close()
  await rm(profile, { recursive: true, force: true })
}
