// First run in three steps: pick an AI, allow access, choose where to talk.
// Every step can be left and picked up again, because macOS restarts the app
// when screen recording is allowed. Nothing here opens the microphone or shares
// the screen before the last button is pressed.
import { brandMarks } from './brand-marks.mjs'
import { findWay, providers, wayLabel } from './providers.mjs'
import { createSpace } from './space.mjs'
import { macHelp, speechPacks } from './speech-choice.mjs'

const el = (id) => document.getElementById(id)
const modelNames = {
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-fable-5-2': 'Claude Fable 5.2',
}
const access = {
  screen: ['Screen', 'To see what you see'],
  accessibility: ['Mouse and keyboard', 'To click and type for you'],
  microphone: ['Microphone', 'To hear you. You can also type'],
}
const steps = ['connect', 'allow', 'talk']
const freedoms = {
  free: 'What you ask for is done, also sending a message. A misheard word can then send the wrong text. Deleting, paying, installing and account changes you did not ask for still need your Approve.',
  careful:
    'It clicks and types on its own. It asks before it sends, deletes, submits, installs or changes an account.',
  strict: 'You approve every click, key press and text entry.',
}
const probeProblems = {
  access: 'The service did not accept this key, or the key cannot use this model.',
  quota: 'The service says the balance or limit is used up. Check your account there.',
  service: 'The service is not available right now. Try again later.',
  model: 'The service did not accept this model or address. Check both.',
  invalid: 'The answer could not be read. Check the model and address.',
  timeout: 'The service did not answer in time. Try again.',
  network: 'No connection. Check your network and the address.',
  busy: 'One moment, the last check is still running.',
}
const plainHttp = ' This connection uses unencrypted HTTP.'

export const friendlyModel = (id) => modelNames[id] ?? id

export function savedCheckMode() {
  return localStorage.getItem('checkMode') === 'dual' ? 'dual' : 'single'
}

export function checkNotice(service) {
  if (!service)
    return 'The same model checks each click again in a second request. One key, possible extra cost.'
  const name = [service.name, service.model].filter(Boolean).join(' · ')
  const notice = `${name} (${service.endpoint}) also receives screenshots and speech transcripts to check actions.`
  return service.endpoint?.startsWith('http:') ? notice + plainHttp : notice
}

function moonWithMark(id) {
  const box = document.createElement('span')
  box.className = 'orb'
  box.innerHTML = brandMarks[id]
    ? `<canvas></canvas><svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor" fill-rule="evenodd"><path d="${brandMarks[id]}"/></svg>`
    : '<canvas></canvas><b aria-hidden="true">+</b>'
  return box
}

// The provider names that the app uses, from the slot that plans a task.
const providerOfSlot = {
  claudeCode: 'claude-code',
  anthropic: 'anthropic',
  codex: 'codex',
  opencode: 'opencode',
  deepseek: 'deepseek',
}

export function createWelcome({ call, onConnected, onSettings, onSandbox }) {
  let abilities
  let step = 'connect'
  let picked = null
  let way = null
  let account = null
  let apps = []
  let allowed = {}
  let checks = []
  let walking = false
  let walkTimer = 0
  let freedom = 'careful'
  let busy = false
  let place = 'there'

  // In an app's own chat no model is planning here. That app sends the steps.
  const talkApp = () => localStorage.getItem('talkApp') || ''
  const spoken = (name) => (name === 'Claude app' ? 'the Claude app' : name)
  const appName = (id) => spoken(apps.find((app) => app.id === id)?.name ?? 'your AI app')
  const plannerSlot = () => abilities.defaultPlanner
  const profile = () => (plannerSlot() === 'primary' ? abilities : abilities[plannerSlot()])
  const isLocked = () => abilities.connection.source === 'locked'
  const hasPlanner = () => !!plannerSlot() && !isLocked() && !abilities.connection.cannotRead
  const usesApp = () => !!talkApp() && abilities.claudeLink
  const isConnected = () => usesApp() || hasPlanner()
  // Agreement is tied to who receives the screen. A new receiver asks again.
  const receiverKey = () =>
    usesApp()
      ? 'app ' + talkApp()
      : `${plannerSlot()} ${profile()?.model} ${profile()?.endpoint ?? abilities.endpoint}`

  const nodes = providers.map(({ id, name, tint, land }) => {
    const element = document.createElement('button')
    element.className = 'satellite'
    element.dataset.provider = id
    element.style.setProperty('--tint', tint)
    const label = document.createElement('span')
    label.className = 'satelliteName'
    label.textContent = name
    element.append(moonWithMark(id), label)
    element.onclick = () => pick(id)
    return { id, tint, land, element }
  })
  el('orbits').replaceChildren(...nodes.map(({ element }) => element))
  const space = createSpace(el('space'), nodes)
  el('orbits').addEventListener('pointerover', () => space.hold(true))
  el('orbits').addEventListener('pointerleave', () => space.hold(false))
  el('orbits').addEventListener('focusin', ({ target }) => space.hold(target.matches(':focus-visible')))
  el('orbits').addEventListener('focusout', () => space.hold(false))

  function connectedProvider() {
    if (usesApp())
      return providers.find(({ ways }) => ways.some(({ apps: ids }) => ids?.includes(talkApp()))) ?? null
    if (!hasPlanner()) return null
    const slot = plannerSlot()
    if (providerOfSlot[slot]) return findWay(providerOfSlot[slot])?.provider ?? null
    const address = profile()?.endpoint ?? abilities.endpoint ?? ''
    const known = { 'openrouter.ai': 'openrouter', 'generativelanguage.googleapis.com': 'gemini' }
    if (slot === 'chat')
      return providers.find(({ id }) => id === (profile().local ? 'ollama' : known[hostOf(address)]))
    return providers.find(({ id }) => id === (hostOf(address) === 'api.openai.com' ? 'openai' : 'other'))
  }
  function hostOf(address) {
    try {
      return new URL(address).hostname
    } catch {
      return ''
    }
  }

  function showError(error) {
    el('welcomeError').textContent = error?.message ?? ''
    el('welcomeError').hidden = !error
  }

  function goTo(name) {
    step = steps.includes(name) ? name : 'connect'
    if (step !== 'connect' && !isConnected()) step = 'connect'
    localStorage.setItem('setupStep', step)
    clearTimeout(walkTimer)
    walking = false
    showError()
    const provider = picked ?? connectedProvider()
    if (step !== 'connect') {
      space.go(step, provider?.id)
      space.link('done')
    } else if (picked) space.go('pick', picked.id)
    else space.go('choose')
    update()
    if (step === 'allow') checkAccess()
    loadApps()
  }

  async function loadApps() {
    apps = (await call('describeApps').catch(() => null)) ?? []
    await adoptLinkedApp()
    update()
  }

  // Someone whose AI app installed Spacedive has it connected already. Skip
  // choosing an AI and start at Allow. A setup that was agreed to stays as it is.
  async function adoptLinkedApp() {
    if (talkApp() || hasPlanner() || !abilities?.claudeLink || localStorage.getItem('agreedReceiver')) return
    const linked = apps.filter(({ installed, linked }) => installed && linked)
    const chosen = linked.find(({ id }) => id === 'claude') ?? linked[0]
    if (!chosen) return
    localStorage.setItem('talkApp', chosen.id)
    adopt(await call('describeApp'))
    if (step === 'connect') goTo('allow')
  }

  function pick(id) {
    picked = providers.find((provider) => provider.id === id)
    showError()
    chooseWay(
      picked.ways.find(({ provider }) => provider && provider === currentProvider()) ?? picked.ways[0],
    )
    space.go('pick', id)
    el('ways').querySelector('[aria-pressed=true]')?.focus({ preventScroll: true })
  }
  const currentProvider = () => (usesApp() || !hasPlanner() ? null : providerOfSlot[plannerSlot()])

  function home() {
    const from = picked?.id ?? connectedProvider()?.id
    step = 'connect'
    localStorage.setItem('setupStep', step)
    clearTimeout(walkTimer)
    walking = false
    picked = null
    way = null
    clearSecret()
    showError()
    space.go('choose')
    space.link('none')
    update()
    nodes.find(({ id }) => id === from)?.element.focus({ preventScroll: true })
    space.hold(false)
  }

  function chooseWay(next) {
    way = next
    account = null
    clearSecret()
    showError()
    space.link('waiting')
    const usesList = Array.isArray(way.models)
    el('modelPick').replaceChildren(...(usesList ? way.models.map(([id, name]) => new Option(name, id)) : []))
    const current = profile()?.model
    if (usesList && way.models.some(([id]) => id === current)) el('modelPick').value = current
    el('modelText').value = way.model ?? ''
    el('serviceAddress').value = way.address ?? ''
    el('serviceKey').placeholder = way.hint ?? ''
    update()
    if (way.kind === 'account') checkAccount()
    if (way.kind === 'app') loadApps()
  }

  function clearSecret() {
    el('serviceKey').value = ''
  }

  async function checkAccount() {
    const asked = way
    const status = await call('accountStatus', way.provider).catch(() => null)
    if (way !== asked) return
    account = status ?? { installed: false, signedIn: false }
    if (way.models === 'listed') {
      const chosen = el('modelPick').value
      el('modelPick').replaceChildren(...(account.models ?? []).map(({ id, name }) => new Option(name, id)))
      if (account.models?.some(({ id }) => id === chosen)) el('modelPick').value = chosen
    }
    update()
  }

  const foundApps = () => apps.filter(({ id, installed }) => installed && way?.apps?.includes(id))

  function canConnect() {
    if (!way) return false
    if (way.kind === 'account') return !!account?.signedIn && !!el('modelPick').value
    if (way.kind === 'app') return foundApps().length > 0
    if (way.kind === 'key' && !el('serviceKey').value.trim()) return false
    if (way.address !== undefined && !el('serviceAddress').value.trim()) return false
    return Array.isArray(way.models) || !!el('modelText').value.trim()
  }

  function adopt(next) {
    clearSecret()
    onConnected(next)
  }

  const connect = () =>
    whileBusy(async () => {
      space.link('busy')
      try {
        if (way.kind === 'app') {
          const found = foundApps()
          for (const { id } of found) {
            const state = await call('linkApp', id)
            if (!state?.linked) throw Error(`${appName(id)} was not connected. Try again.`)
          }
          localStorage.setItem('talkApp', found[0].id)
          adopt(await call('describeApp'))
        } else {
          const draft = {
            provider: way.provider,
            token: way.kind === 'key' || way.kind === 'local' ? el('serviceKey').value.trim() : '',
            model:
              Array.isArray(way.models) || way.models === 'listed'
                ? el('modelPick').value
                : el('modelText').value.trim(),
            ...(way.address !== undefined && { baseUrl: el('serviceAddress').value.trim() }),
          }
          // A wrong key or model shows here and not in the middle of a first task.
          if (way.kind !== 'account') {
            const result = await call('probeModel', draft)
            if (result !== 'text') throw Error(probeProblems[result] ?? probeProblems.network)
          }
          const next = await call('linkModel', {
            ...draft,
            persist: way.kind === 'account' || (abilities.connection.mayRemember && el('keepSecret').checked),
          })
          localStorage.removeItem('talkApp')
          adopt(next)
        }
      } catch (error) {
        space.link('waiting')
        throw error
      }
      space.link('done')
      await space.jump()
      goTo('allow')
    })

  async function checkAccess() {
    if (abilities?.platform !== 'darwin') return
    const health = await call('checkHealth').catch(() => null)
    if (!health) return
    checks = Object.keys(access)
      // Talking happens in the AI app, so the microphone is asked for only
      // when the person chooses to speak to Spacedive itself.
      .filter((id) => id !== 'microphone' || !usesApp())
      .map((id) => health.checks.find((check) => check.id === id))
      .filter(Boolean)
    allowed = Object.fromEntries(checks.map(({ id, status }) => [id, status === 'ok']))
    update()
  }
  const missingAccess = () => checks.filter(({ id }) => !allowed[id])
  const canWork = () => missingAccess().every(({ id }) => id === 'microphone')

  // One press opens every request in turn. macOS keeps each switch to itself,
  // so the person turns it on there and the next one opens by itself.
  async function walkAccess() {
    if (walking) return
    walking = true
    const asked = new Set()
    const look = async () => {
      await checkAccess()
      const next = missingAccess().find(({ id }) => !asked.has(id))
      const open = missingAccess().find(({ id }) => asked.has(id))
      if (!walking || step !== 'allow') return
      if (!next && !open) {
        walking = false
        return update()
      }
      if (!open) {
        asked.add(next.id)
        await call('openAccess', next.settingsUrl).catch(showError)
      }
      update()
      walkTimer = setTimeout(look, 1100)
    }
    await look()
  }

  function showAccess() {
    el('accessList').replaceChildren(
      ...checks.map(({ id, settingsUrl }) => {
        const row = document.createElement('div')
        const text = document.createElement('div')
        const [name, reason] = access[id]
        text.append(
          Object.assign(document.createElement('strong'), { textContent: name }),
          Object.assign(document.createElement('p'), { textContent: reason }),
        )
        const state = document.createElement(allowed[id] ? 'span' : 'button')
        state.className = allowed[id] ? 'chip good' : 'outline'
        state.textContent = allowed[id] ? 'Allowed' : 'Open'
        if (!allowed[id]) {
          state.setAttribute('aria-label', `Open the ${name.toLowerCase()} setting`)
          state.onclick = () => call('openAccess', settingsUrl).catch(showError)
        }
        row.append(text, state)
        return row
      }),
    )
    const missing = missingAccess().length
    el('accessBox').hidden = abilities.platform !== 'darwin'
    el('allowAll').hidden = step !== 'allow' || !missing || abilities.platform !== 'darwin'
    el('allowAll').textContent = walking
      ? 'Waiting…'
      : checks.length > 1 && missing === 1
        ? `Allow ${access[missingAccess()[0].id][0].toLowerCase()}`
        : 'Allow everything'
    el('allowAll').className = canWork() ? 'outline' : 'solid'
    el('allowAll').disabled = busy || walking
    el('accessHint').textContent = missing
      ? `${walking ? 'In the window that opened, turn' : 'One button opens each switch for you. Turn'} on ${abilities.listedAs ?? 'Spacedive'}. If macOS reopens the app, setup continues right here.`
      : 'All set. It looks at your screen only while it works for you, and Esc stops it at once.'
  }

  function setFreedom(next) {
    freedom = next
    for (const button of el('freedom').querySelectorAll('button'))
      button.setAttribute('aria-pressed', String(button.dataset.freedom === next))
    el('freedomNote').textContent = freedoms[next]
  }

  function showConnect() {
    const choosing = !picked
    el('hail').hidden = !(step === 'connect' && choosing)
    el('console').hidden = step === 'connect' && choosing
    for (const { id, element } of nodes) {
      element.inert = step !== 'connect' || !choosing || busy
      element.classList.toggle(
        'connected',
        !choosing && step !== 'connect' ? false : connectedProvider()?.id === id,
      )
      const found = providers
        .find((provider) => provider.id === id)
        .ways.some(({ apps: ids }) => apps.some(({ id: app, installed }) => installed && ids?.includes(app)))
      element.title = found ? 'Found on this computer' : ''
      element.classList.toggle('found', found)
    }
    const linked = isConnected()
    el('resumeLinked').hidden = step !== 'connect' || !choosing || (!linked && !isLocked())
    el('resumeLinked').textContent = isLocked()
      ? 'Unlock saved connection'
      : `Continue with ${connectedProvider()?.name ?? friendlyModel(profile()?.model)}`
    if (!picked) return
    el('pickTitle').textContent = `Connect ${picked.name}`
    el('ways').hidden = picked.ways.length < 2
    el('ways').replaceChildren(
      ...picked.ways.map((option) => {
        const button = document.createElement('button')
        button.textContent = wayLabel(option)
        button.dataset.way = option.provider ?? 'app'
        button.setAttribute('aria-pressed', String(option === way))
        button.disabled = busy
        button.onclick = () => {
          chooseWay(option)
          el('ways').querySelector('[aria-pressed=true]')?.focus()
        }
        return button
      }),
    )
    el('ways').style.setProperty('--count', picked.ways.length)
    const { kind } = way
    showPath()
    el('accountBox').hidden = kind !== 'account'
    el('appBox').hidden = kind !== 'app'
    el('keyBox').hidden = kind !== 'key' && kind !== 'local'
    el('serviceKeyRow').hidden = kind !== 'key'
    el('getKey').hidden = !way.keyPage
    el('addressRow').hidden = way.address === undefined
    el('keepRow').hidden = kind !== 'key' || !abilities.connection.mayRemember
    el('modelRow').hidden = kind === 'app' || (way.models === 'listed' && !account?.signedIn)
    el('modelPick').hidden = !way.models
    el('modelText').hidden = !!way.models
    el('accountState').textContent = !account
      ? 'Checking…'
      : account.signedIn
        ? 'Signed in'
        : account.installed
          ? 'Signed out'
          : 'Not installed'
    el('accountState').dataset.ready = String(!!account?.signedIn)
    el('accountName').textContent = way.program ?? ''
    el('accountAction').hidden = !account || account.signedIn
    el('accountAction').textContent = account?.installed ? 'Sign in' : `Get ${way.program}`
    const found = foundApps()
    el('appList').replaceChildren(
      ...apps
        .filter(({ id }) => way.apps?.includes(id))
        .map(({ name, installed, linked: ready }) => {
          const row = document.createElement('div')
          row.className = 'cardRow'
          const state = document.createElement('span')
          state.className = ready ? 'chip good' : 'chip'
          state.textContent = ready ? 'Connected' : installed ? 'Found' : 'Not found'
          row.append(Object.assign(document.createElement('strong'), { textContent: name }), state)
          return row
        }),
    )
    el('wayNote').textContent =
      way.note ??
      (kind === 'app'
        ? found.length
          ? `Open a new chat there and start with “Use Spacedive to …”. Type it or use the app's own voice input, in any language it knows.`
          : `Install ${picked.name} first, then come back. Spacedive looks again when you return.`
        : kind === 'local'
          ? `Start ${way.program} with a model that reads images. Nothing leaves this computer.`
          : 'The key is checked once with a short text and stays on this computer. The service bills you for use.')
    if (kind === 'account' && account && !account.signedIn && account.installed)
      el('wayNote').textContent =
        'Sign-in opens in Terminal and your browser. Come back here when it is done.'
    el('connectNow').disabled = busy || !canConnect()
    el('connectNow').textContent = busy ? 'Connecting…' : 'Connect'
  }

  // Three plain parts, so it is clear who does what before anything is connected.
  function showPath() {
    const inApp = way.kind === 'app'
    const app = foundApps()[0] ?? apps.find(({ id }) => way.apps?.includes(id))
    const thinker = { account: way.program, local: way.program }[way.kind] ?? picked.name
    const parts = [
      ['You', inApp ? `talk in ${app ? spoken(app.name) : picked.name}` : 'talk to Spacedive'],
      [picked.id === 'other' ? 'Your AI' : thinker, 'looks and decides'],
      ['Spacedive', 'clicks and types'],
    ]
    el('path').replaceChildren(
      ...parts.map(([who, does]) => {
        const part = document.createElement('li')
        part.append(
          Object.assign(document.createElement('strong'), { textContent: who }),
          Object.assign(document.createElement('span'), { textContent: does }),
        )
        return part
      }),
    )
  }

  function showTalk(speechState) {
    const inApp = usesApp()
    const name = appName(talkApp())
    const offered = !inApp && !!talkOffer()
    el('talkPlaces').hidden = !offered
    for (const button of el('talkPlaces').children) {
      if (button.dataset.place === 'there' && offered) button.textContent = `In ${spoken(talkOffer().name)}`
      button.setAttribute('aria-pressed', String(button.dataset.place === place))
    }
    el('talkHere').hidden = inApp || (offered && place === 'there')
    el('talkThere').hidden = !inApp && (!offered || place === 'here')
    el('talkState').hidden = !inApp && !talkOffer()?.linked
    if (inApp) {
      const app = apps.find(({ id }) => id === talkApp())
      el('talkTitle').textContent = `Talk in ${name}`
      const fresh = app?.restart
        ? `Press Start, then quit and reopen ${name} once.`
        : `Press Start, then open a new chat in ${name}.`
      const ask = app?.id === 'claude' ? ' When Claude asks to use Spacedive, choose Always allow.' : ''
      el('talkText').textContent = `${fresh}${ask} Then say or type, in any language:`
      el('talkExample').hidden = false
      el('talkLink').hidden = true
    } else if (talkOffer()) {
      const { linked, restart } = talkOffer()
      const offer = spoken(talkOffer().name)
      el('talkTitle').textContent = 'The best way to talk'
      el('talkText').textContent = linked
        ? `${restart ? `Quit and reopen ${offer} once. ` : 'Start a new chat there. '}Then just tell it to use Spacedive, in any language:`
        : `Its own voice input usually understands you best, in many languages. Connect it once, then just tell it to use Spacedive:`
      el('talkLink').hidden = linked
      el('talkLink').textContent = 'Connect'
    }
    const pack = speechPacks[abilities.speech?.pack ?? 'quick']
    const { speech } = abilities
    el('speechHelp').textContent = speech?.mac && speech.pack === 'quick' ? macHelp : pack.help
    const loading = speechState === 'loading'
    const hasFailed = speechState === 'failed'
    el('getSpeech').hidden = abilities.voice || loading || !abilities.canFetchSpeech
    el('getSpeech').textContent = hasFailed ? 'Retry download' : `Download ${pack.size} MB`
    el('speechState').hidden = !el('getSpeech').hidden && !hasFailed
    el('speechState').dataset.ready = String(!!abilities.voice)
    el('speechState').textContent = abilities.voice
      ? 'Ready'
      : loading
        ? 'Downloading…'
        : hasFailed
          ? 'Download failed'
          : 'Check the speech pack path'
    el('earlyScanRow').hidden = inApp || plannerSlot() !== 'deepseek'
    const endpoint = ['primary', 'alternate'].includes(plannerSlot())
      ? abilities.endpoint
      : profile()?.endpoint
    const receiver =
      { claudeCode: 'Anthropic', anthropic: 'Anthropic', deepseek: 'DeepSeek', codex: 'OpenAI' }[
        plannerSlot()
      ] ?? endpoint
    const cost = ['claudeCode', 'codex', 'opencode'].includes(plannerSlot())
      ? 'This uses your own plan or key.'
      : profile()?.local
        ? ''
        : 'API fees may apply.'
    el('sharingNote').textContent = inApp
      ? `When you ask it to, ${name} receives images of your main screen and sends the steps. Its own plan and terms apply.`
      : `While a task runs, ${receiver} receives images of your main screen, your request and recent steps. Your voice stays on this computer. ${cost}` +
        (endpoint?.startsWith('http:') ? plainHttp : '')
  }

  // The app of the same AI, for people who would rather talk there.
  function talkOffer() {
    const ids = connectedProvider()?.ways.find(({ kind }) => kind === 'app')?.apps ?? []
    return apps.find(({ id, installed }) => installed && ids.includes(id)) ?? null
  }

  let lastSpeech
  function update(speechState = lastSpeech) {
    if (!abilities) return
    lastSpeech = speechState
    for (const item of el('setupSteps').children) {
      const name = item.dataset.step
      item.firstElementChild.disabled = busy || (name !== 'connect' && !isConnected())
      item.toggleAttribute('data-done', steps.indexOf(name) < steps.indexOf(step))
      if (name === step) item.setAttribute('aria-current', 'step')
      else item.removeAttribute('aria-current')
    }
    for (const page of document.querySelectorAll('[data-page]')) page.hidden = page.dataset.page !== step
    showConnect()
    showAccess()
    if (isConnected()) showTalk(speechState)
    el('connectNow').hidden = step !== 'connect'
    el('setupNext').hidden = step !== 'allow'
    el('setupNext').textContent = canWork() ? 'Continue' : 'Not now'
    el('setupNext').className = canWork() ? 'solid' : 'quiet'
    el('setupBack').textContent = step === 'connect' ? 'All AIs' : 'Back'
    el('allServices').hidden = el('welcome').hidden || (step === 'connect' && !picked)
    el('allServices').disabled = busy
    el('beginControl').hidden = step !== 'talk'
    el('beginControl').textContent = usesApp() ? 'Start' : 'Share my screen and start'
    for (const id of [
      'serviceKey',
      'serviceAddress',
      'modelPick',
      'modelText',
      'keepSecret',
      'accountAction',
    ])
      el(id).disabled = busy
    for (const id of [
      'setupBack',
      'setupNext',
      'beginControl',
      'welcomeSettings',
      'openSandbox',
      'resumeLinked',
    ])
      el(id).disabled = busy
  }

  async function whileBusy(work) {
    if (busy) return
    busy = true
    showError()
    update()
    try {
      await work()
    } catch (error) {
      showError(error)
    } finally {
      busy = false
      update()
    }
  }

  const begin = () =>
    whileBusy(async () => {
      if (!isConnected()) return goTo('connect')
      const asksFirst = freedom === 'strict'
      const inApp = usesApp()
      const native = !['claudeCode', 'codex', 'opencode'].includes(plannerSlot())
      await call('setChatApproves', freedom === 'free')
      await call('applySettings', {
        desktop: true,
        mode: inApp ? 'local' : 'vision',
        plannerSlot: inApp ? 'primary' : plannerSlot(),
        clickCheck: asksFirst && !inApp ? savedCheckMode() : 'single',
        areaBounds: null,
        pace: 'fast',
        earlyPlan: !inApp,
        // Steps that run while you speak always need each click approved.
        stepwise: !inApp && asksFirst && native,
        scanAhead: !inApp && asksFirst && plannerSlot() === 'deepseek' && el('earlyScan').checked,
        shortcuts: true,
        skipReview: !asksFirst,
        autoApprove: false,
      })
      localStorage.setItem('agreedReceiver', receiverKey())
      localStorage.setItem('freedom', freedom)
    })

  function savedFreedom() {
    const saved = localStorage.getItem('freedom')
    if (saved in freedoms) return saved
    if (localStorage.getItem('asksEachStep') === 'true') return 'strict'
    return abilities?.chatApproves ? 'free' : 'careful'
  }

  function show(visible, at = localStorage.getItem('setupStep')) {
    document.body.classList.toggle('starting', visible)
    el('welcomeSettings').hidden = el('welcome').hidden = !visible
    el('backHome').hidden = visible
    if (!visible) el('allServices').hidden = true
    clearSecret()
    el('earlyScan').checked = false
    if (!visible) {
      walking = false
      clearTimeout(walkTimer)
      return space.stop()
    }
    picked = null
    way = null
    setFreedom(savedFreedom())
    goTo(at)
    space.start()
  }

  el('accountAction').onclick = () => call('accountSignIn', way.provider).catch(showError)
  el('getKey').onclick = () => call('openLink', way.keyPage).catch(showError)
  for (const id of ['serviceKey', 'serviceAddress', 'modelText', 'modelPick'])
    el(id).oninput = () => {
      showError()
      update()
    }
  el('consoleForm').onsubmit = (event) => {
    event.preventDefault()
    if (step === 'connect' && canConnect()) connect()
  }
  // Unlocking can reveal a different service, so it never skips the last step.
  el('resumeLinked').onclick = () =>
    isLocked() ? whileBusy(async () => adopt(await call('unlockModel'))) : goTo('allow')
  el('setupBack').onclick = () => {
    if (step === 'talk') goTo('allow')
    else home()
  }
  el('allServices').onclick = home
  for (const item of el('setupSteps').children)
    item.firstElementChild.onclick = () =>
      item.dataset.step === 'connect' ? home() : goTo(item.dataset.step)
  for (const button of el('talkPlaces').children)
    button.onclick = () => {
      place = button.dataset.place
      update()
    }
  el('setupNext').onclick = () => goTo('talk')
  el('allowAll').onclick = walkAccess
  for (const button of el('freedom').querySelectorAll('button'))
    button.onclick = () => setFreedom(button.dataset.freedom)
  el('talkLink').onclick = () =>
    whileBusy(async () => {
      await call('linkApp', talkOffer().id)
      adopt(await call('describeApp'))
      await loadApps()
    })
  el('beginControl').onclick = begin
  el('openSandbox').onclick = () => {
    show(false)
    onSandbox()
  }
  el('welcomeSettings').onclick = () => {
    clearSecret()
    el('earlyScan').checked = false
    update()
    onSettings(hasPlanner() ? plannerSlot() : null, savedCheckMode())
  }
  // Coming back from Terminal or System Settings is when something has changed.
  window.addEventListener('focus', () => {
    if (el('welcome').hidden) return
    if (step === 'connect' && way?.kind === 'account') checkAccount()
    if (step === 'connect' && way?.kind === 'app') loadApps()
    if (step === 'allow') checkAccess()
  })
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || el('welcome').hidden || el('welcome').inert || busy) return
    if (step !== 'connect' || picked) home()
  })

  return {
    show,
    // Open straight into the bar when this exact receiver was agreed to before.
    async resume() {
      if (!isConnected() || localStorage.getItem('agreedReceiver') !== receiverKey()) return false
      await checkAccess()
      // Show what is missing at once, instead of the start.
      if (missingAccess().some(({ id }) => id !== 'microphone')) {
        localStorage.setItem('setupStep', 'allow')
        return false
      }
      setFreedom(savedFreedom())
      await begin()
      return el('welcomeError').hidden
    },
    refresh(next, speechState) {
      if (abilities !== next) el('earlyScan').checked = false
      abilities = next
      update(speechState)
    },
  }
}
