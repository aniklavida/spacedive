import assert from 'node:assert/strict'
import { openSandbox } from './open-sandbox.mjs'

// Browser-side stand-in for the Electron bridge. It is injected before any page script runs, so
// the check never asks for a real microphone, screen or account.
function installBridge() {
  const query = new URLSearchParams(location.search)
  const baseline = {
    settings: { mode: 'local', desktop: false, pace: 'normal' },
    connection: { source: 'default', mayRemember: true },
    canFetchSpeech: true,
    speech: { pack: 'quick', language: '', offersMany: true },
    practice: !query.has('noPractice'),
    openKey: 'Control+Space',
    speakKey: 'Alt+Space',
    platform: 'darwin',
    defaultPlanner: null,
  }
  const endpoints = {
    claudeCode: { model: 'claude-opus-5-5', endpoint: 'https://api.anthropic.com' },
    anthropic: { model: 'claude-opus-5-5', endpoint: 'https://api.anthropic.com' },
    deepseek: { model: 'deepseek-flash', endpoint: 'https://vision.invalid' },
    chat: { model: 'local-vision', endpoint: 'http://127.0.0.1:8080', local: true },
  }
  const appCatalog = () =>
    ['claude', 'claude-code', 'codex', 'opencode', 'cursor'].map((id) => ({
      id,
      name: { claude: 'Claude app', opencode: 'OpenCode' }[id] ?? id,
      installed: id !== 'cursor',
      linked: id === window.linkedApp,
      restart: id === 'claude',
    }))
  const describe = () => {
    if (window.linkedApp) return { ...baseline, claudeLink: true }
    if (query.has('fresh')) return baseline
    if (location.search.includes('locked')) return { ...baseline, connection: { source: 'locked' } }
    return {
      ...baseline,
      voice: true,
      vision: true,
      defaultPlanner: 'deepseek',
      endpoint: 'https://planner.invalid',
      model: 'deepseek-v4.1-flash',
      withoutImages: true,
      alternate: { model: 'deepseek-reasoner', withoutImages: true },
      ...endpoints,
      outcomeService: { name: 'Valen', endpoint: 'https://verifier.invalid' },
    }
  }
  const permissionReport = () => ({
    checks: ['accessibility', 'screen', 'microphone'].map((id) => {
      const url = 'x-apple.systempreferences:' + id
      const granted = id === 'screen' || window.opened?.includes(url)
      return { id, status: granted ? 'ok' : 'missing', settingsUrl: url }
    }),
  })
  const ops = {
    describeApp: describe,
    describeApps: appCatalog,
    linkApp: (id) => ({ id: (window.linkedApp = id), linked: true }),
    accountStatus: () => window.account ?? { installed: true, signedIn: false, plan: '' },
    probeModel: () => window.probe ?? 'text',
    openAccess(target) {
      window.opened = [...(window.opened ?? []), target]
    },
    checkHealth: permissionReport,
    leaveDesktop: () => window.receive('configured', baseline.settings),
    hideBar: () => window.receive('configured', baseline.settings),
    fetchSpeech: () => ({ voice: true }),
    setSpeech: (choice) => ({ voice: false, speech: { ...(window.speech = choice), offersMany: true } }),
    unlockModel: () => ({
      ...baseline,
      chat: endpoints.chat,
      defaultPlanner: 'chat',
      connection: { source: 'saved' },
    }),
    linkModel(req) {
      window.saved = { provider: req.provider, persist: req.persist, model: req.model }
      const slot = req.provider === 'claude-code' ? 'claudeCode' : req.provider
      return {
        ...baseline,
        [slot]: endpoints[slot],
        defaultPlanner: slot,
        connection: { source: req.persist ? 'saved' : 'session' },
      }
    },
    applySettings(next) {
      window.applied = next
      window.receive('configured', next)
    },
    setMic: (on) => (on ? 16000 : window.receive('endMic')),
    pickArea: () => ({ width: 640, height: 480 }),
  }
  window.calls = []
  window.spacedive = {
    listen(fn) {
      window.receive = fn
    },
    reply() {},
    async call(op, payload) {
      window.calls.push(op)
      return ops[op]?.(payload)
    },
  }
}

export async function checkVoiceUI(browser, origin) {
  const page = await browser.newPage({ deviceScaleFactor: 2 })
  page.setDefaultTimeout(5000)
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.route('**/ui/microphone.mjs', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: 'export async function openMicrophone(){return true} export function closeMicrophone(){}',
    }),
  )
  await page.addInitScript(installBridge)

  // ---- tiny vocabulary so each scenario reads as a list of facts ----
  const el = (id) => page.locator('#' + id)
  const q = (selector) => page.locator(selector)
  const send = (op, payload) => page.evaluate(([o, p]) => window.receive(o, p), [op, payload])
  const inPage = (fn, arg) => page.evaluate(fn, arg)
  const size = (width, height) => page.setViewportSize({ width, height })
  const wide = () => size(1120, 820)
  const shown = async (id) => assert(await el(id).isVisible(), `${id} should be visible`)
  const gone = async (id) => assert(await el(id).isHidden(), `${id} should be hidden`)
  const textOf = (id) => el(id).innerText()
  const valueOf = (id) => el(id).inputValue()
  const isChecked = (id) => el(id).isChecked()
  const expectChecked = async (id, want) => assert.equal(await isChecked(id), want, `${id} checked`)
  const expectText = async (id, want) => assert.equal(await textOf(id), want)
  const expectValue = async (id, want) => assert.equal(await valueOf(id), want)
  const callSeen = (op) => inPage((o) => window.calls.includes(o), op)
  const appliedNow = () => inPage(() => window.applied)
  const shot = async (name) => {
    const dir = process.env.SPACEDIVE_SCREENSHOTS
    if (dir) await page.screenshot({ path: `${dir}/${name}.png` })
  }
  const wizardPage = (name) => q(`[data-page=${name}]`)
  const base = origin + '/ui/index.html?'

  // Satellites drift; hover a few times so the pointer settles on the orb like a person would.
  async function choosePlanet(provider) {
    const orb = q(`[data-provider=${provider}] .orb`)
    await page.waitForFunction((p) => !document.querySelector(`[data-provider=${p}]`).inert, provider)
    for (let round = 0; round < 4; round++) {
      const b = await orb.boundingBox()
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
      await page.waitForTimeout(250)
    }
    await page.mouse.down()
    await page.mouse.up()
    await el('pickTitle').waitFor()
  }
  async function pressConnect() {
    await page.waitForFunction(() => !document.querySelector('#connectNow').disabled)
    await el('connectNow').click()
    await wizardPage('allow').waitFor()
  }
  const clickKeyboard = async (selector) => {
    await q(selector).focus()
    await page.keyboard.press('Enter')
  }
  const savedLink = () => inPage(() => window.saved)

  // ---------------------------------------------------------------------------------------
  async function firstRunWizard() {
    await wide()
    await page.goto(base + '&fresh')
    await page.waitForSelector('body[data-ready=yes]')
    assert.deepEqual(pageErrors, [])
    assert.equal(await q('.satellite').count(), 9)
    await shot('setup-connect')

    // Keyboard only: reach a planet, read its path, return, and see an uninstalled app flagged.
    await clickKeyboard('[data-provider=cursor]')
    await expectText('pickTitle', 'Connect Cursor')
    assert.match(await textOf('path'), /talk in Cursor[\s\S]*looks and decides[\s\S]*clicks and types/i)
    await el('allServices').click()
    await gone('allServices')
    await shown('welcomeTitle')
    await clickKeyboard('[data-provider=cursor]')
    await page.waitForFunction(() => document.querySelector('#appList').innerText.includes('Not found'))
    assert(await el('connectNow').isDisabled())
    await page.keyboard.press('Escape')
    assert.equal(await inPage(() => document.activeElement.dataset.provider), 'cursor')

    // Claude account route needs a signed-in account first.
    await choosePlanet('claude')
    await page.waitForFunction(() => document.querySelector('#accountState').textContent === 'Signed out')
    assert(await el('connectNow').isDisabled())
    await shot('setup-account')
    await el('accountAction').click()
    assert(await callSeen('accountSignIn'))
    await inPage(() => {
      window.account = { installed: true, signedIn: true, plan: 'max' }
      window.dispatchEvent(new Event('focus'))
    })
    await page.waitForFunction(() => !document.querySelector('#connectNow').disabled)

    // API-key route: a rejected key changes nothing, an accepted one is saved and cleared from the form.
    await q('[data-way=anthropic]').click()
    assert(await el('connectNow').isDisabled())
    await size(390, 844)
    assert(await el('console').evaluate((node) => node.scrollWidth <= node.clientWidth))
    await shot('setup-narrow')
    await wide()
    await el('serviceKey').fill('dummy-local-fixture')
    await inPage(() => (window.probe = 'access'))
    await el('connectNow').click()
    await el('welcomeError').waitFor()
    assert.match(await textOf('welcomeError'), /did not accept this key/)
    assert(await inPage(() => !window.saved))
    await inPage(() => (window.probe = 'text'))
    await pressConnect()
    assert.deepEqual(await savedLink(), { provider: 'anthropic', persist: true, model: 'claude-opus-5-5' })
    await expectValue('serviceKey', '')
    assert(!(await inPage(() => JSON.stringify(localStorage).includes('dummy-local-fixture'))))

    // Permissions: two missing, one granted already; "allow all" walks through the missing ones.
    await page.waitForSelector('#accessList button')
    assert.equal(await el('accessList').locator('button').count(), 2)
    assert.equal(await el('accessList').locator('.chip').count(), 1)
    await shot('setup-access')
    await el('allowAll').click()
    await el('allowAll').waitFor({ state: 'hidden', timeout: 15000 })
    assert.deepEqual(await inPage(() => window.opened), [
      'x-apple.systempreferences:accessibility',
      'x-apple.systempreferences:microphone',
    ])
    await expectText('setupNext', 'Continue')

    // Switching to the account route replaces the key.
    await el('setupBack').click()
    await choosePlanet('claude')
    await q('[data-way=claude-code]').click()
    await page.waitForFunction(() => !document.querySelector('#connectNow').disabled)
    await el('modelPick').selectOption('claude-sonnet-5-5')
    await pressConnect()
    assert.deepEqual(await savedLink(), {
      provider: 'claude-code',
      persist: true,
      model: 'claude-sonnet-5-5',
    })

    // A chat-only app: no model of our own, that app is the receiver.
    await el('setupBack').click()
    await choosePlanet('opencode')
    await pressConnect()
    await el('setupNext').click()
    await wizardPage('talk').waitFor()
    await gone('talkHere')
    await expectText('talkTitle', 'Talk in OpenCode')
    assert.match(await textOf('sharingNote'), /OpenCode receives images/)
    await shot('setup-talk-app')
    await el('beginControl').click()
    await page.waitForSelector('body.desktop')
    const first = await appliedNow()
    assert(first.desktop && first.mode === 'local' && first.skipReview && !first.earlyPlan)
    await el('exitControl').click()
    await inPage(() => (window.applied = null))

    // Back to Claude via the account: speech choices and the final handoff.
    await el('setupBack').click()
    await el('setupBack').click()
    await choosePlanet('claude')
    await q('[data-way=claude-code]').click()
    await pressConnect()
    await el('setupNext').click()
    await wizardPage('talk').waitFor()
    assert.equal(await q('[data-place=there]').getAttribute('aria-pressed'), 'true')
    await q('[data-place=here]').click()
    await gone('languageRow')
    await el('speechPack').selectOption('many')
    await el('languageRow').waitFor()
    await el('speechLanguage').selectOption('bn')
    assert.deepEqual(await inPage(() => window.speech), { pack: 'many', language: 'bn' })
    await expectText('getSpeech', 'Download 564 MB')
    await el('getSpeech').click()
    await el('getSpeech').waitFor({ state: 'hidden' })
    assert.match(await textOf('sharingNote'), /Anthropic receives images.*voice stays/)
    await shot('setup-talk')
    await send('voiceToggle')
    assert(await inPage(() => !window.calls.includes('setMic') && !window.applied))
    assert.equal(await q('[data-freedom=careful]').getAttribute('aria-pressed'), 'true')
    await el('beginControl').click()
    await page.waitForSelector('body.desktop')
    const second = await appliedNow()
    assert(second.desktop && second.earlyPlan && second.skipReview && !second.autoApprove)
    assert.deepEqual(
      [second.plannerSlot, second.mode, second.pace, second.scanAhead],
      ['claudeCode', 'vision', 'fast', false],
    )
    assert.equal(await el('mic').getAttribute('aria-pressed'), 'false')
  }

  async function floatingBar() {
    // Collapsed when idle, expands for typing.
    await size(300, 76)
    await el('command').blur()
    await page.waitForSelector('body.small')
    await shot('bar-rest')
    await el('command').focus()
    await page.waitForSelector('body:not(.small)')
    await size(600, 720)
    await el('openSettings').click()
    await expectValue('planner', 'claudeCode')
    for (const [choice, badge] of [
      ['dual', false],
      ['single', true],
    ]) {
      if (badge) await el('checkBadge').click()
      await el('checkMode').selectOption(choice)
      await el('applySettings').click()
      assert.equal(await inPage(() => window.applied.clickCheck), choice)
    }
    await size(600, 190)
    await send('state', { phase: 'review', id: 3, text: 'Click “Send”', review: 'This sends a message.' })
    await shot('bar-review')
    await send('state', { phase: 'idle' })
    await el('exitControl').click()
    assert(await callSeen('hideBar'))
    await wide()
  }

  async function lockedConnection() {
    await page.goto(base + '&locked')
    await el('resumeLinked').click()
    await page.waitForFunction(() =>
      document.querySelector('#resumeLinked').textContent.startsWith('Continue'),
    )
    await el('resumeLinked').click()
    await q('[data-freedom=careful]').click()
    assert.match(await textOf('freedomNote'), /asks before it sends/)
    await el('setupNext').click()
    await gone('earlyScan')
    assert.match(await textOf('sharingNote'), /127\.0\.0\.1:8080/)
    assert(await inPage(() => !window.applied && !window.calls.includes('setMic')))
    await el('beginControl').click()
    await page.waitForFunction(() => window.applied)
    const result = await appliedNow()
    assert.equal(result.plannerSlot, 'chat')
    assert(result.skipReview && !result.stepwise)
    await inPage(() => localStorage.setItem('freedom', 'strict'))
  }

  async function returningUser() {
    // A receiver other than the one agreed earlier never starts on its own.
    await page.goto(base)
    await page.waitForSelector('body[data-ready=yes]')
    assert(await inPage(() => !window.applied))
    await el('earlyScan').check()
    await el('welcomeSettings').click()
    await expectValue('planner', 'deepseek')
    assert.equal(await el('moreOptions').evaluate((node) => node.open), false)
    await shot('launch-settings')
    await expectChecked('scanAhead', false)
    await el('hideSettings').click()
    await expectChecked('earlyScan', false)
    await el('earlyScan').check()
    await el('beginControl').click()
    assert(await inPage(() => window.applied.scanAhead))
    await size(600, 100)
    await shot('bar-open')
    await el('exitControl').click()
    await wide()
    await shown('beginControl')
    await expectChecked('earlyScan', false)
    await openSandbox(page)
    await el('controlDesktop').click()
    await el('applySettings').click()
    await el('exitControl').click()
    await shown('controlDesktop')
    await el('backHome').click()
    await shown('welcome')
  }

  async function settingsInterplay() {
    await page.goto(base)
    await openSandbox(page)
    await el('openSettings').click()
    for (const hiddenId of ['earlyPlan', 'stepwise', 'quickVoice']) await gone(hiddenId)
    await el('planner').selectOption('deepseek')
    await expectChecked('earlyPlan', true)
    await expectChecked('stepwise', true)
    await expectValue('pace', 'fast')
    const note = await textOf('stepwiseNote')
    for (const part of [/Desktop clicks still need your approval/, /not undone automatically/, /then/])
      assert.match(note, part)

    await el('stepwise').check()
    await el('customInstructions').fill('Local test only')
    await gone('stepwise')
    await el('customInstructions').fill('')
    await expectChecked('stepwise', false)
    await el('stepwise').check()
    await el('earlyPlan').uncheck()
    await gone('stepwise')
    await el('earlyPlan').check()
    await expectChecked('stepwise', false)
    await el('stepwise').check()
    await el('pace').selectOption('normal')
    await expectChecked('earlyPlan', true)
    await gone('stepwise')
    await expectChecked('stepwise', false)
    await shown('quickVoice')
    await el('quickVoice').click()
    await expectChecked('earlyPlan', true)
    await expectChecked('stepwise', false)
    await el('planner').selectOption('local')
    await gone('earlyPlan')
    await gone('quickVoice')

    const hosted = new Set(['deepseek', 'chat'])
    for (const choice of ['vision', 'alternate', 'deepseek', 'chat', 'vision']) {
      const nativeRoute = hosted.has(choice)
      await el('planner').selectOption(choice)
      await shown('earlyPlan')
      await gone('quickVoice')
      await expectChecked('earlyPlan', nativeRoute)
      await expectChecked('stepwise', nativeRoute)
      assert.equal(await el('checkMode').isVisible(), nativeRoute)
      const hint = await textOf('earlyPlanNote')
      if (!nativeRoute) assert.match(hint, /approval/)
      assert.match(hint, /charges/)
      assert.match(hint, nativeRoute ? /screenshot/ : /test drive/)
      await el('earlyPlan').check()
    }
    await el('pace').selectOption('fast')
    await gone('stepwise')
    await el('confirmGoal').check()
    await gone('earlyPlan')
    await el('confirmGoal').uncheck()
    await expectChecked('earlyPlan', false)
    await el('earlyPlan').check()
    await el('targetScope').selectOption('desktop')
    await expectChecked('earlyPlan', false)
    assert.match(await textOf('earlyPlanNote'), /OCR/)
    await el('earlyPlan').check()
    await el('pickArea').click()
    await expectChecked('earlyPlan', false)
    await el('targetScope').selectOption('lab')
    await el('earlyPlan').check()
    await el('applySettings').click()
    assert(await inPage(() => window.applied.earlyPlan && !window.applied.confirmGoal))
  }

  async function voiceHintsAndPreviews() {
    const circle = { name: 'mark', x: 300, y: 400, width: 100, height: 40, shape: 'circle', color: 'blue' }
    const ghost = { ...circle, preview: true }
    const ghosts = q('#inkLayer .preview')
    const finals = q('#inkLayer .annotation:not(.preview)')
    const hintTexts = {
      following: 'Listening for the next step',
      revising: 'Instruction updated',
      checking: 'Checking results',
    }
    await send('request', { op: 'perform', id: 1, value: { action: circle } })
    await send('voicePreview', ghost)
    assert.equal(await ghosts.count(), 0)
    await el('mic').click()
    await page.waitForSelector('#mic[aria-pressed="true"]')
    await send('transcript', { text: 'click Save', final: false })
    for (const stage of ['preparing', 'planning', 'located', ...Object.keys(hintTexts)]) {
      await send('voiceStage', stage)
      await shown('voiceHint')
      if (hintTexts[stage]) await expectText('voiceHint', hintTexts[stage])
      assert.equal(await el('command').getAttribute('placeholder'), 'click Save')
    }
    await send('voiceStage', '')
    await gone('voiceHint')
    for (const message of [{ name: 'clear' }, circle, ghost, { ...ghost, x: 360 }])
      await send('voicePreview', message)
    assert.equal(await ghosts.count(), 1)
    await send('voicePreview', { name: 'removePreview' })
    assert.equal(await ghosts.count(), 0)
    assert.equal(await finals.count(), 1)

    // Typing hides the hint without touching the typed text.
    await el('command').fill('draft')
    await send('voiceStage', 'planning')
    await gone('voiceHint')
    await expectValue('command', 'draft')
    await el('command').fill('')

    // A review in progress suppresses previews.
    await send('voicePreview', ghost)
    await send('state', { phase: 'review', id: 5, text: 'Check action', review: 'Confirm?' })
    await send('voiceStage', 'located')
    await send('voicePreview', ghost)
    await gone('voiceHint')
    await shown('review')
    assert.equal(await el('reviewReason').textContent(), 'Confirm?')
    assert.equal(await ghosts.count(), 0)
    await send('state', { phase: 'idle' })
    await send('voicePreview', ghost)
    await send('endMic')
    assert.equal(await ghosts.count(), 0)
    assert.equal(await finals.count(), 1)

    const config = await appliedNow()
    await size(510, 720)
    for (const patch of [{ desktop: true, plannerSlot: 'deepseek' }, { earlyPlan: false }]) {
      await send('configured', { ...config, ...patch })
      await el('mic').click()
      await page.waitForSelector('#mic[aria-pressed="true"]')
      await send('voicePreview', ghost)
      assert.equal(await ghosts.count(), 0)
      if (patch.desktop) await dockBehaviour(hintTexts)
      await send('endMic')
    }
    await send('state', { phase: 'error', text: 'The screen changed. Try again.' })
    await expectText('status', 'The screen changed. Try again.')
  }

  // The dock must not change height while hints come and go, but grows for a real result.
  async function dockBehaviour(hintTexts) {
    const dockHeight = () => el('dock').evaluate((node) => node.offsetHeight)
    const resting = await dockHeight()
    await send('state', { phase: 'running', text: 'test' })
    await el('pause').click()
    assert(await callSeen('pauseTask'))
    await send('state', { phase: 'paused', text: 'test' })
    await shown('continueRun')
    await send('state', { phase: 'idle' })
    for (const stage of ['preparing', 'planning', 'located', ...Object.keys(hintTexts), '']) {
      await send('voiceStage', stage)
      assert.equal(await dockHeight(), resting)
    }
    const quiet = { phase: 'thinking', text: 'Click Lava. '.repeat(12), quietVoice: true }
    for (const phase of ['running', 'review', 'done']) {
      await send('state', { phase: 'idle' })
      await send('state', quiet)
      await send('voiceStage', 'checking')
      await expectText('voiceHint', hintTexts.checking)
      await send('voiceStage', '')
      assert.equal(await dockHeight(), resting)
      assert.equal(await el('report').getAttribute('data-phase'), 'thinking')
      await gone('report')
      await shown('stop')
      await shown('voiceHint')
      assert.match(await textOf('voiceHint'), /Planning/)
      await send('state', { phase, text: 'Next', quietVoice: true })
      await gone('voiceHint')
      await shown('report')
      assert.equal(await el('review').isVisible(), phase === 'review')
    }
    // An earlier result can still take up part of the captured screen.
    const grown = await dockHeight()
    assert(grown > resting)
    await send('state', quiet)
    assert.equal(await dockHeight(), grown)
    await el('stop').click()
    assert(await callSeen('stopTask'))
    await send('cancel')
    await gone('voiceHint')
    assert.equal(await dockHeight(), resting)
    await send('state', { phase: 'thinking', text: 'Regular request' })
    await shown('report')
    await gone('voiceHint')
  }

  async function prelocateConsent() {
    // The fast visual preset turns on spoken steps; locating controls ahead of speech needs its own consent.
    await page.goto(base)
    await openSandbox(page)
    await el('openSettings').click()
    await el('planner').selectOption('chat')
    await expectChecked('stepwise', true)
    await el('planner').selectOption('deepseek')
    await expectChecked('stepwise', true)
    await gone('scanAhead')
    await el('targetScope').selectOption('desktop')
    await expectChecked('stepwise', true)
    await shown('scanAhead')
    const warning = await textOf('scanAheadNote')
    assert.match(warning, /microphone sends one screenshot/)
    assert.match(warning, /same model.*charges.*30 seconds.*approval/)
    await expectChecked('scanAhead', false)
    await el('scanAhead').check()
    await el('shortcuts').uncheck()
    await expectChecked('scanAhead', false)
    await el('scanAhead').check()
    await el('pickArea').click()
    await expectChecked('scanAhead', false)
    await expectChecked('stepwise', true)
    await el('scanAhead').check()
    await el('stepwise').uncheck()
    await el('wholeScreen').click()
    await expectChecked('scanAhead', false)
    await expectChecked('stepwise', false)
    await el('stepwise').check()
    await el('marksOnly').check()
    await el('stepwise').check()
    await gone('scanAhead')
    await el('marksOnly').uncheck()
    await expectChecked('stepwise', false)
    await el('stepwise').check()
    await el('scanAhead').check()
    await el('planner').selectOption('chat')
    await gone('scanAhead')
    await expectChecked('scanAhead', false)
    await el('planner').selectOption('deepseek')
    await el('stepwise').uncheck()
    await el('checkMode').selectOption('dual')
    await gone('skipReview')
    await el('checkMode').selectOption('single')
    await el('skipReview').check()
    await el('stepwise').check()
    await gone('skipReview')
    await expectChecked('skipReview', false)
    await el('scanAhead').check()
    await el('stepwise').uncheck()
    await gone('scanAhead')
    await el('stepwise').check()
    await expectChecked('scanAhead', false)
    await el('scanAhead').check()
    await el('applySettings').click()

    const agreed = await appliedNow()
    assert(agreed.stepwise && agreed.earlyPlan && agreed.desktop)
    assert(agreed.scanAhead && !agreed.readText)
    assert.equal(agreed.skipReview, false)
    assert.equal(agreed.autoApprove, false)
    assert.equal(agreed.plannerSlot, 'deepseek')
    assert.equal(agreed.pace, 'fast')

    await el('openSettings').click()
    await el('moreOptions').locator('summary').click()
    await expectChecked('stepwise', true)
    await expectChecked('scanAhead', false)
    await el('stepwise').uncheck()
    await el('applySettings').click()
    const final = await appliedNow()
    assert(!final.scanAhead && !final.stepwise && final.earlyPlan)
  }

  await firstRunWizard()
  await floatingBar()
  await lockedConnection()
  await returningUser()
  await settingsInterplay()
  await voiceHintsAndPreviews()
  await prelocateConsent()
  assert.deepEqual(pageErrors, [])
  await page.close()
  console.log('incremental speech consent, hints and canvas isolation OK')
}
