import { defaultSettings, TaskSession } from '../core/task-session.mjs'
import { drawIcons } from './icons.mjs'
import { drawMark } from './marks.mjs'
import { closeMicrophone, openMicrophone } from './microphone.mjs'
import { hushVoice, playVoice } from './voice-out.mjs'
import {
  actInSandbox,
  hidePointer,
  readAnchors,
  readSandbox,
  sandboxBounds,
  startSandbox,
} from './test-drive.mjs'
import { keepSky } from './sky.mjs'
import { fillLanguages, speechPacks } from './speech-choice.mjs'
import { showTrip } from './trip-log.mjs'
import { checkNotice, createWelcome, friendlyModel, savedCheckMode } from './welcome.mjs'

const $ = (id) => document.getElementById(id)
const commandField = $('command')
// Installed programs that plan with their own sign-in.
const programNames = { claudeCode: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }
const plannerSlots = [
  'claudeCode',
  'codex',
  'opencode',
  'alternate',
  'deepseek',
  'valen',
  'anthropic',
  'chat',
]
const desktopApp = window.spacedive
const sandboxHint = $('sandboxHint').textContent
let appInfo = {},
  settings = { ...defaultSettings },
  phase = 'idle',
  pendingReview,
  pickedArea = null,
  panelOpen = false
let sandboxAction,
  listening = false,
  quietBar = false,
  welcome,
  startedFromWelcome = false,
  probeRun = 0,
  speechPackState = 'idle',
  fadeTimer,
  approveTimer
const browserSession = desktopApp
  ? null
  : new TaskSession(
      {
        anchors: readAnchors,
        carryOut: actInSandbox,
        cancel: hidePointer,
        exit: () => {
          micClosed()
          $('inkLayer').replaceChildren()
          commandField.blur()
        },
      },
      showState,
    )

async function request(op, data) {
  if (desktopApp) {
    const outcome = await desktopApp.call(op, data)
    if (outcome?.error) throw Error(outcome.error)
    return outcome
  }
  switch (op) {
    case 'runCommand':
      return browserSession.startTask(data)
    case 'pauseTask':
      browserSession.handOver()
      break
    case 'continueTask':
      return browserSession.continueTask()
    case 'forgetHistory':
      browserSession.forgetHistory()
      break
    case 'stopTask':
      browserSession.stopTask()
      $('inkLayer').replaceChildren()
      break
    case 'pressEscape':
      browserSession.pressEscape()
      break
    case 'applySettings':
      browserSession.forgetHistory()
      browserSession.config = { ...data, desktop: false, mode: 'local' }
      adoptSettings(browserSession.config)
      break
  }
}

// The practice page is for checks and development. People go from setup to the bar.
const hasPractice = () => !desktopApp || !!appInfo.practice

let barFolded = localStorage.getItem('barFolded') === 'yes'

function foldBar(on) {
  barFolded = on
  localStorage.setItem('barFolded', on ? 'yes' : 'no')
  if (on) document.activeElement?.blur()
  refreshBar()
}

// The window fits the bar. Folded, it is only as wide as the planet and its grip.
function sizeBar() {
  if (!desktopApp || !settings.desktop) return
  const folded = document.body.classList.contains('folded')
  request('barSize', {
    height: $('dock').offsetHeight,
    small: document.body.classList.contains('small'),
    ...(folded && { width: Math.ceil($('capsule').getBoundingClientRect().width) + 32 }),
  })
}

function refreshBar() {
  const active = ['running', 'thinking', 'paused', 'review'].includes(phase)
  const demo = settings.mode === 'local' && !settings.desktop && !settings.marksOnly
  $('playDemo').hidden = !demo
  $('playDemo').disabled = active || listening
  $('connectHint').hidden = !desktopApp || settings.mode !== 'local'
  $('tryMarks').hidden = !desktopApp || settings.desktop
  $('addSpeech').hidden = !desktopApp || settings.desktop || !!appInfo.voice
  $('sandboxHint').textContent = demo
    ? sandboxHint
    : settings.marksOnly
      ? 'Marks only is on. Try “Circle the beacon”.'
      : settings.earlyPlan && appInfo.voice
        ? settings.stepwise
          ? 'Try “Fly to Lava, then click Beacon.” The first step can run while you finish speaking.'
          : 'Try “Fly to Lava”. A ring shows the target. Actions wait until you finish speaking.'
        : 'Say it or type it. Nothing outside this window changes.'
  $('backHome').disabled = active || listening || $('mic').disabled
  $('pause').hidden = !settings.desktop || !['running', 'thinking'].includes(phase)
  $('stop').hidden = !active
  // At rest the bar is a small capsule. It opens when you use it or it works.
  const inUse =
    commandField.value ||
    listening ||
    panelOpen ||
    $('mic').disabled ||
    !$('report').hidden ||
    active ||
    quietBar ||
    (document.hasFocus() && $('capsule').contains(document.activeElement))
  const before = document.body.className
  document.body.classList.toggle('small', settings.desktop && !inUse)
  // Folded, the bar is only the planet. It opens by itself to listen, to show what
  // is typed or set, and for a step that waits for the person: review, pause, error.
  const waits = !$('report').hidden && ['review', 'paused', 'error'].includes($('report').dataset.phase)
  const folded =
    settings.desktop &&
    barFolded &&
    !waits &&
    !listening &&
    !panelOpen &&
    !commandField.value &&
    !$('mic').disabled
  document.body.classList.toggle('folded', folded)
  $('openSettings').title = folded ? 'Open the bar' : $('openSettings').dataset.title || 'Settings'
  $('openSettings').ariaLabel = folded ? 'Open the bar' : 'Settings'
  if (document.body.className !== before) requestAnimationFrame(sizeBar)
  // The bar stays a single quiet line until there is something to send.
  $('submit').hidden = (active || settings.desktop) && !commandField.value.trim()
  $('capsule').dataset.busy = ['running', 'thinking', 'review'].includes(phase) ? 'yes' : 'no'
  $('submit').disabled = !commandField.value.trim()
  $('mic').setAttribute('aria-pressed', String(listening))
  $('mic').title = listening ? 'Stop listening' : 'Start listening'
  $('mic').querySelector('i').hidden = listening
  $('mic').querySelector('.wave').hidden = !listening
  if (quietBar) {
    $('voiceHint').textContent = 'Planning…'
    $('voiceHint').hidden = !!commandField.value
  } else if (commandField.value) $('voiceHint').hidden = true
  commandField.placeholder = listening
    ? 'Listening…'
    : active
      ? 'Type to steer…'
      : settings.desktop && settings.mode === 'local' && settings.marksOnly
        ? 'Try “mark 500,500 Center”'
        : settings.desktop
          ? settings.marksOnly
            ? 'Ask where something is'
            : 'Ask Spacedive'
          : desktopApp && appInfo.voice
            ? 'Talk or type a request'
            : 'Type a command'
}

function showState(state) {
  clearTimeout(fadeTimer)
  clearInterval(approveTimer)
  approveTimer = null
  phase = state.phase
  // While a drafted plan awaits its first desktop frame, the panel must keep the same
  // size, so the dock holds its current height until the old report is swapped out.
  const holdsStill =
    state.quietVoice === true && phase === 'thinking' && settings.desktop && settings.earlyPlan && !panelOpen
  if (holdsStill) {
    if (!quietBar) $('dock').style.minHeight = `${$('dock').offsetHeight}px`
    quietBar = true
  } else if (quietBar) hideVoiceHints()
  showTrip(state.report)
  const review = phase === 'review'
  if (review || phase === 'error') hideVoiceHints()
  $('report').dataset.phase = phase
  $('report').hidden = quietBar || !state.text
  if (state.text) {
    const labels = {
      done: state.report?.requests.length ? 'Model reply' : '',
      thinking: 'Observing',
      review: 'Review',
      running: 'Acting',
    }
    const label = labels[phase]
    $('status').textContent = label ? `${label}  ·  ${state.text}` : state.text
    $('status').title = state.text
  }
  pendingReview = state.id
  $('review').hidden = !review
  $('continueRun').hidden = phase !== 'paused'
  $('hideReport').hidden = review || ['paused', 'running', 'thinking'].includes(phase)
  if (review) {
    const ms = state.approveInMs > 0 ? state.approveInMs : 0
    $('approveStep').textContent = ms ? 'Run now' : 'Approve'
    if (ms) {
      const giveUpAt = performance.now() + ms
      const tick = () => {
        const left = Math.max(0.1, (giveUpAt - performance.now()) / 1000).toFixed(1)
        $('reviewReason').textContent =
          `Runs in ${left} s. Move the mouse to decide yourself, or press Esc to cancel.`
      }
      tick()
      approveTimer = setInterval(tick, 100)
    } else {
      $('reviewReason').textContent = state.review || 'Press Approve to run this step.'
    }
  }
  // A finished reply stays long enough to read, then the bar returns to rest.
  if (['done', 'idle'].includes(phase) && state.text) {
    const plainNote = !state.report?.requests.length && state.text.length < 28
    if (plainNote || settings.desktop)
      fadeTimer = setTimeout(
        function fade() {
          if ($('trip').open || $('report').matches(':hover')) return (fadeTimer = setTimeout(fade, 2000))
          $('report').hidden = true
          refreshBar()
        },
        plainNote ? 5000 : Math.min(30_000, 8000 + state.text.length * 50),
      )
  }
  refreshBar()
}

function showError(error) {
  showState({ phase: 'error', text: error.message || String(error) })
}

function plannerChoice({ mode, plannerSlot }) {
  if (mode === 'vision' && plannerSlots.includes(plannerSlot)) return plannerSlot
  return mode
}

function plannerProfile(picked) {
  if (picked === 'vision') return appInfo
  if (plannerSlots.includes(picked)) return appInfo[picked]
}

function refreshQuickVoice() {
  $('quickVoice').hidden =
    $('earlyPlanBox').hidden || $('checkRow').hidden || ($('pace').value === 'fast' && $('earlyPlan').checked)
}

function mayRunStepwise() {
  const model = plannerProfile($('planner').value)
  return (
    !$('earlyPlanBox').hidden &&
    $('earlyPlan').checked &&
    $('pace').value === 'fast' &&
    !!model &&
    !model.withoutImages &&
    !$('customInstructions').value
  )
}

function mayScanAhead() {
  return (
    $('planner').value === 'deepseek' &&
    $('stepwise').checked &&
    $('targetScope').value === 'desktop' &&
    !$('marksOnly').checked &&
    ($('readTextBox').hidden || !$('readText').checked)
  )
}

function refreshEarlyPlan(model, desktop) {
  const isSupported = !!model
  $('checkRow').hidden = !desktopApp || !isSupported || model.withoutImages
  const confirming = !$('confirmGoalBox').hidden && $('confirmGoal').checked
  $('earlyPlanBox').hidden = !desktopApp || !isSupported || confirming
  $('stepwiseBox').hidden = !mayRunStepwise()
  if ($('stepwiseBox').hidden) $('stepwise').checked = false
  // Sending an image before any speech needs fresh consent for this exact
  // configuration. Never inherit it from a preset or a prior settings draft.
  $('scanAheadBox').hidden = !mayScanAhead()
  $('scanAhead').checked = false
  refreshQuickVoice()
  $('paceLabel').textContent = isSupported ? 'Speed' : 'Pointer speed'
  if ($('earlyPlanBox').hidden) {
    $('earlyPlan').checked = false
    return
  }
  const data = !model?.withoutImages
    ? 'a screenshot'
    : desktop
      ? 'current OCR text and positions'
      : 'current test drive controls and text'
  const info = `If enabled, the same model may receive stable transcript fragments and ${data} before you finish speaking. Extra API charges may apply.`
  $('earlyPlanNote').textContent =
    info +
    ($('stepwise').checked
      ? ''
      : ' An early plan must match your final instruction and pass the usual approval checks before it can run.')
}

function adoptSettings(next) {
  if (!settings.desktop && next.desktop) startedFromWelcome = !$('welcome').hidden
  const leavingDesktop = settings.desktop && !next.desktop
  settings = next
  hideVoiceHints()
  document.body.classList.toggle('desktop', settings.desktop)
  const picked = plannerChoice(settings)
  const model = plannerProfile(picked)
  $('modelName').textContent = model ? friendlyModel(model.model) : 'Local'
  $('checkBadge').hidden = !model || model.withoutImages || settings.clickCheck !== 'dual'
  $('checkBadge').textContent = 'Double check'
  if (desktopApp && model && !model.withoutImages)
    localStorage.setItem('checkMode', settings.clickCheck || 'single')
  $('modelName').title = $('modelName').textContent
  // Only say something when the bar is not working on the whole main screen.
  $('scopeChip').textContent = [
    settings.marksOnly && 'Marks only',
    settings.areaBounds && settings.areaBounds.width + ' × ' + settings.areaBounds.height,
  ]
    .filter(Boolean)
    .join(' · ')
  $('scopeChip').hidden = !$('scopeChip').textContent
  $('openSettings').dataset.title = settings.desktop ? 'Settings · ' + $('modelName').textContent : 'Settings'
  $('command').value = ''
  $('inkLayer').replaceChildren()
  hideSettings()
  showState({ phase: 'idle' })
  if (settings.desktop || leavingDesktop)
    welcome?.show(
      leavingDesktop && (!hasPractice() || (startedFromWelcome && settings.mode === 'local')),
      'talk',
    )
  if ($('welcome').hidden) commandField.focus({ preventScroll: true })
}

function refreshSettings() {
  const desktop = $('targetScope').value === 'desktop'
  const mode = $('planner').value
  const model = plannerProfile(mode)
  const area = desktop ? (pickedArea ? 'the selected area' : 'the entire display') : 'the test drive'
  $('shortcutsBox').hidden = !desktop
  $('speechBox').hidden = !desktopApp
  $('speechNote').hidden = $('speechBox').hidden || (appInfo.voice && speechPackState !== 'ready')
  $('readTextBox').hidden = !desktop || mode !== 'local'
  $('areaRow').hidden = !desktop
  $('wholeScreen').hidden = !pickedArea
  $('areaLabel').textContent = pickedArea ? pickedArea.width + ' × ' + pickedArea.height : 'Entire display'
  $('instructionsRow').hidden = mode === 'local'
  $('confirmGoalBox').hidden =
    !desktopApp || !model?.withoutImages || !appInfo.outcomeService || $('marksOnly').checked
  refreshEarlyPlan(model, desktop)
  $('optionsMode').textContent = $('stepwise').checked ? 'Act as you speak' : ''
  const dual = !$('checkRow').hidden && $('checkMode').value === 'dual'
  $('skipReview').disabled = dual || $('stepwise').checked
  if ($('skipReview').disabled) $('skipReview').checked = false
  $('skipReviewBox').hidden = !desktop || $('marksOnly').checked || $('skipReview').disabled
  const parts = []
  if (dual && !$('marksOnly').checked) parts.push(checkNotice(mode !== 'valen' && appInfo.judgeInfo))
  if (desktop && $('stepwise').checked && !$('marksOnly').checked)
    parts.push('Steps can run as you speak. Clicks need approval.')
  if (desktop && $('marksOnly').checked)
    parts.push('Only draw on your screen. No clicking or typing. Press Esc twice to put the bar away.')
  else if (desktop)
    parts.push(
      (appInfo.platform === 'darwin'
        ? 'Keep using your mouse. Spacedive has its own pointer.'
        : 'Move the mouse to take over.') + ' Press Esc to stop, twice to put the bar away.',
    )
  if (model) {
    const endpoint = mode !== 'vision' && mode !== 'alternate' ? model.endpoint : appInfo.endpoint
    const vendorOf = {
      deepseek: 'DeepSeek',
      anthropic: 'Anthropic',
      claudeCode: 'Anthropic',
      codex: 'OpenAI',
      valen: 'Valen-Decision',
    }
    const receiver = vendorOf[mode] ? `${vendorOf[mode]} (${endpoint})` : endpoint
    if (model.withoutImages) {
      const data = desktop
        ? 'text and positions from local OCR of ' + area + ' (requires Tesseract)'
        : 'test drive controls and text'
      parts.push('Sends ' + data + ', instructions and recent actions to ' + endpoint + '. No images.')
    } else {
      parts.push(
        'Each step sends a screenshot of ' +
          area +
          ', instructions and recent actions to ' +
          receiver +
          '. Speech is transcribed locally.',
      )
    }
    const outcomeVerifier =
      !$('confirmGoalBox').hidden && $('confirmGoal').checked ? appInfo.outcomeService : null
    if (outcomeVerifier)
      parts.push(
        'When model verification is needed, ' +
          outcomeVerifier.name +
          ' (' +
          outcomeVerifier.endpoint +
          ') receives your goal and current ' +
          (desktop ? 'OCR text' : 'test drive state') +
          ' to check completion.',
      )
    if (endpoint?.startsWith('http:') || outcomeVerifier?.endpoint.startsWith('http:'))
      parts.push('Unencrypted HTTP. Only test non-sensitive data on a trusted network.')
  } else if (desktop) {
    parts.push('Local mode works offline. Coordinates run from 0 to 1000. Try “mark 500,500 Center”.')
  } else {
    parts.push('Try “Fly to Jungle then name the ship Firefly”. Local mode works offline.')
  }
  if (mode === 'valen')
    parts.push(
      'No API key required on the default endpoint. High-risk clicks (send, delete, pay, credentials) always require approval.',
    )
  if (programNames[mode]) parts.push(`Uses the plan or key that ${programNames[mode]} is signed in with.`)
  if (mode === 'deepseek' || mode === 'anthropic' || (mode === 'chat' && !model?.local))
    parts.push('API charges may apply. A failed connection never switches to another provider.')
  if (mode === 'chat' && model?.local) parts.push('Runs against your local server with no API key required.')
  if (!$('skipReviewBox').hidden && $('skipReview').checked)
    parts.push(
      'The AI clicks and types on its own and asks before it sends, deletes or submits something. It can misjudge a step.',
    )
  if (!$('readTextBox').hidden && $('readText').checked)
    parts.push('Tesseract reads a local screen capture to find one exact text match. Try “circle Save note”.')
  if (model && desktop && $('shortcuts').checked)
    parts.push('Exact shortcuts such as “scroll down” run locally without a model call.')
  if (desktop && pickedArea)
    parts.push('Pointer targets stay in the selection. Keyboard input still goes to the focused window.')
  $('sharingSummary').textContent = parts.join(' ')
  $('applySettings').textContent =
    model && !model.withoutImages
      ? desktop
        ? 'Allow and start'
        : 'Allow test drive screenshots'
      : desktop
        ? 'Enable desktop'
        : mode === 'local'
          ? 'Apply'
          : 'Agree and enable'
  if (desktop && mode === 'local' && $('marksOnly').checked) $('applySettings').textContent = 'Enable marks'
}

function revealSettings(desktop = settings.desktop) {
  if (panelOpen) return hideSettings()
  request('pauseTask')
  if (listening || $('mic').disabled) request('setMic', false)
  hideVoiceHints()
  panelOpen = true
  $('welcome').inert = true
  $('moreOptions').open = $('welcome').hidden && !settings.desktop
  $('settings').hidden = false
  $('openStudio').hidden = !settings.desktop
  $('claudeLinkBox').hidden = !desktopApp
  $('claudeLink').checked = !!appInfo.claudeLink
  $('chatApproves').checked = !!appInfo.chatApproves
  $('stayAwake').checked = !!appInfo.stayAwake
  $('speaks').checked = !!appInfo.speaks
  $('speaks').disabled = !appInfo.canSpeak
  $('voiceName').value = appInfo.voice || 'siri'
  $('voiceRow').hidden = !appInfo.speaks
  $('targetScope').value = desktop || !hasPractice() ? 'desktop' : 'lab'
  $('targetScope').parentElement.hidden = !hasPractice()
  pickedArea = settings.areaBounds ?? null
  $('planner').value = plannerChoice(settings)
  const profile = plannerProfile($('planner').value)
  const usesVision = !!profile && !profile.withoutImages
  $('checkMode').value = usesVision ? settings.clickCheck || 'single' : savedCheckMode()
  $('pace').value = settings.pace
  $('customInstructions').value = settings.instructions ?? ''
  $('marksOnly').checked = settings.marksOnly
  $('readText').checked = !!settings.readText
  $('shortcuts').checked = settings.shortcuts !== false
  $('connectionPanel').hidden = !desktopApp || settings.desktop
  $('settings').scrollTop = 0
  $('skipReview').checked = settings.skipReview
  $('confirmGoal').checked = settings.confirmGoal === true
  $('earlyPlan').checked = settings.earlyPlan === true && (usesVision || desktop === settings.desktop)
  $('stepwise').checked = settings.stepwise === true && usesVision
  refreshSettings()
}
function hideSettings() {
  panelOpen = false
  $('welcome').inert = false
  clearProbe()
  $('connectionPanel').open = false
  $('apiKey').value = ''
  $('connectionError').hidden = true
  $('settings').hidden = true
}
function sendCommand(value) {
  if (!value.trim()) return
  commandField.value = ''
  hideSettings()
  refreshBar()
  request('runCommand', value).catch(showError)
}

function hideVoiceHints() {
  if (quietBar) {
    quietBar = false
    $('dock').style.minHeight = ''
  }
  $('voiceHint').hidden = true
  $('voiceHint').textContent = ''
  drawMark($('inkLayer'), { name: 'removePreview' })
}

function wantsVoiceHints() {
  return listening && settings.earlyPlan === true && !panelOpen && phase !== 'review'
}

function micClosed() {
  closeMicrophone()
  listening = false
  hideVoiceHints()
  $('mic').disabled = false
  refreshBar()
}

function goToSpeech() {
  if (!panelOpen) revealSettings()
  $('speechBox').scrollIntoView({ block: 'center' })
  if (!$('fetchSpeech').hidden) $('fetchSpeech').focus()
}

async function toggleMic() {
  if (panelOpen || !$('welcome').hidden || $('mic').disabled) return
  if (!desktopApp)
    return showError('The browser page accepts typed text only. The desktop app supports local speech.')
  if (listening) return request('setMic', false)
  if (!appInfo.voice) {
    return goToSpeech()
  }
  $('mic').disabled = true
  $('backHome').disabled = true
  try {
    const rate = await request('setMic', true)
    if (panelOpen) return request('setMic', false)
    if (rate && (await openMicrophone(rate))) {
      if (panelOpen) {
        closeMicrophone()
        return request('setMic', false)
      }
      listening = true
      refreshBar()
    }
  } catch (error) {
    await request('setMic', false)
    showError(error.name === 'NotAllowedError' ? 'Allow microphone access and try again.' : error.message)
  } finally {
    $('mic').disabled = false
    refreshBar()
  }
}

async function answerRequest({ id, op, value }) {
  try {
    let outcome
    if (op === 'bounds') outcome = sandboxBounds()
    else if (op === 'controls') outcome = readSandbox()
    else if (op === 'perform') {
      sandboxAction = new AbortController()
      await actInSandbox(value.action, value, sandboxAction.signal)
    }
    desktopApp.reply(id, outcome)
  } catch (error) {
    desktopApp.reply(id, { error: error.message })
  }
}

const VOICE_STAGE_TEXT = {
  preparing: 'Locating…',
  located: 'Target found',
  planning: 'Planning…',
  following: 'Listening for the next step',
  revising: 'Instruction updated',
  checking: 'Checking results',
}

function showVoiceStage(data) {
  if (quietBar && !['following', 'revising', 'checking'].includes(data)) {
    $('voiceHint').textContent = 'Planning…'
    return
  }
  const stage = VOICE_STAGE_TEXT[data]
  $('voiceHint').hidden = !wantsVoiceHints() || !!commandField.value || !stage
  $('voiceHint').textContent = stage || ''
}

// Ink drops its oldest mark when full, so a preview is only drawn while there is room.
function showVoicePreview(data) {
  const layer = $('inkLayer')
  if (data?.name === 'removePreview') return drawMark(layer, data)
  const eligible = !settings.desktop && wantsVoiceHints() && data?.name === 'mark' && data.preview === true
  if (!eligible) return
  drawMark(layer, { name: 'removePreview' })
  if (layer.childElementCount < 32) drawMark(layer, data)
}

// What the main process may tell the page, by event name.
const appEvents = {
  state: showState,
  configured: adoptSettings,
  error: showError,
  request: answerRequest,
  cancel() {
    hideVoiceHints()
    sandboxAction?.abort()
    hidePointer()
  },
  speechChanged(data) {
    Object.assign(appInfo, data)
    refreshSpeech()
    refreshBar()
  },
  endMic: micClosed,
  transcript(data) {
    if (data.final) hideVoiceHints()
    if (listening) commandField.placeholder = data.final ? 'Listening…' : data.text
  },
  voiceStage: showVoiceStage,
  voicePreview: showVoicePreview,
  barUp: (data) => document.body.classList.toggle('upward', data === true),
  speak: (data) => void playVoice(data).catch((error) => console.error(error)),
  hush: hushVoice,
  voiceToggle() {
    if (!desktopApp || !$('welcome').hidden || $('mic').disabled) return
    if (panelOpen) hideSettings()
    toggleMic()
  },
}
const onAppEvent = (op, data) => appEvents[op]?.(data)

drawIcons()
keepSky($('sky'))
if (desktopApp) {
  document.body.classList.add('native', 'starting')
  document.querySelector('.traffic').hidden = false
  desktopApp.listen(onAppEvent)
  appInfo = await request('describeApp')
  $('openSandbox').hidden = !hasPractice()
  const prettyKey = (key) =>
    appInfo.platform === 'darwin'
      ? key.replaceAll('Alt+', '⌥ ').replaceAll('Control+', '⌃ ').replaceAll('Shift+', '⇧ ')
      : key.replaceAll('+', ' + ')
  const keyHints = []
  if (appInfo.openKey) keyHints.push(prettyKey(appInfo.openKey) + ' to open or close')
  if (appInfo.speakKey) {
    keyHints.push(prettyKey(appInfo.speakKey) + ' to speak')
    $('mic').title = 'Start listening' + ' (' + prettyKey(appInfo.speakKey) + ')'
  }
  keyHints.push('Esc to stop')
  $('keyHints').textContent = keyHints.join('   ·   ')
  $('openKey').parentElement.hidden = !appInfo.openKey
  $('openKey').textContent = prettyKey(appInfo.openKey || '')
  $('speakKey').parentElement.hidden = !appInfo.speakKey
  $('speakKey').textContent = prettyKey(appInfo.speakKey || '')
  const barWatch = new ResizeObserver(sizeBar)
  barWatch.observe($('dock'))
  barWatch.observe($('capsule'))
  // Focus moves before a click lands. Wait, so the pressed button stays in place.
  let focusTimer
  const refreshSoon = () => {
    clearTimeout(focusTimer)
    focusTimer = setTimeout(refreshBar, 160)
  }
  for (const name of ['focus', 'blur']) window.addEventListener(name, refreshSoon)
  $('capsule').addEventListener('focusin', refreshBar)
  $('capsule').addEventListener('focusout', refreshSoon)
} else {
  $('controlDesktop').hidden = true
  $('mic').hidden = true
  $('targetScope').disabled = true
}
document.addEventListener('keydown', (e) => {
  if ((!$('welcome').hidden && !panelOpen) || e.defaultPrevented || e.repeat || e.isComposing) return
  const inCommand = document.activeElement === commandField || document.activeElement === document.body
  const primary = appInfo.platform === 'darwin' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  if (desktopApp && primary && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
    if (panelOpen || (!inCommand && document.activeElement !== $('mic')) || $('mic').disabled) return
    e.preventDefault()
    const wasListening = listening
    toggleMic()
    if (wasListening) commandField.focus({ preventScroll: true })
    return
  }
  if (e.key === 'Escape') {
    if (panelOpen) {
      e.preventDefault()
      hideSettings()
      return
    }
    // The desktop driver owns the emergency stop, even while the panel has focus.
    if (settings.desktop) return
    e.preventDefault()
    if (document.activeElement === commandField && commandField.value.length) {
      commandField.value = ''
      refreshBar()
    } else request('pressEscape').catch(showError)
    return
  }
  if (
    e.key === 'Enter' &&
    !e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !panelOpen &&
    phase === 'paused' &&
    !commandField.value.trim() &&
    inCommand
  ) {
    e.preventDefault()
    request('continueTask').catch(showError)
  }
})

function clearProbe() {
  probeRun++
  $('probeResult').hidden = true
  $('probeResult').textContent = ''
}

function refreshSpeech() {
  welcome?.refresh(appInfo, speechPackState)
  const busy = speechPackState === 'loading'
  const choice = appInfo.speech ?? { pack: 'quick', language: '' }
  for (const end of ['', 'Too']) {
    $('speechPack' + end).value = choice.pack
    $('speechLanguage' + end).value = choice.language
    $('speechPack' + end).disabled = $('speechLanguage' + end).disabled = busy || !appInfo.canFetchSpeech
    $('languageRow' + end).hidden = choice.pack !== 'many'
    $('speechPack' + end).hidden = !choice.offersMany
  }
  $('speechPack').parentElement.hidden = !choice.offersMany
  const { size } = speechPacks[choice.pack]
  $('fetchSpeech').hidden = appInfo.voice || !appInfo.canFetchSpeech
  $('fetchSpeech').disabled = busy
  $('fetchSpeech').textContent = speechPackState === 'failed' ? 'Retry download' : `Download ${size} MB`
  const note = $('speechNote')
  note.dataset.error = speechPackState === 'failed' ? 'yes' : 'no'
  note.hidden = $('speechBox').hidden || (appInfo.voice && speechPackState !== 'ready')
  if (appInfo.voice)
    note.textContent =
      'Close Settings and click the microphone to speak. Click the waveform to stop listening.'
  else if (busy) note.textContent = 'Downloading and verifying the speech pack…'
  else if (speechPackState === 'failed') note.textContent = 'Check your connection, curl and tar, then retry.'
  else if (!appInfo.canFetchSpeech) note.textContent = 'Check the speech pack path.'
  else
    note.textContent = `Download ${size} MB from GitHub to recognize speech on this computer. Typing works without it.`
}

// Text shown for one provider in the planner drop-down.
function plannerOptionText(provider) {
  const info = appInfo[provider]
  if (provider === 'valen') return `Valen · ${info.model}`
  if (programNames[provider]) return `${programNames[provider]} · ${friendlyModel(info.model)}`
  if (provider === 'anthropic') return `Claude · ${info.model}`
  if (provider === 'chat') return `${info.local ? 'Local' : 'Chat'} · ${info.model}`
  return `DeepSeek Vision · ${info.model}`
}

// One short word describing where the API key comes from.
function connectionLabel(source, cannotRead) {
  if (source === 'locked') return 'Locked'
  if (cannotRead) return 'Key unavailable'
  if (source === 'saved') return programNames[appInfo.defaultPlanner] ?? 'Encrypted'
  if (source === 'session') return 'This session'
  const fromEnv = appInfo.vision || appInfo.deepseek || appInfo.anthropic || appInfo.chat
  return fromEnv ? 'From environment' : 'Optional'
}

function refreshPlanners() {
  const primary = $('planner').querySelector('[value=vision]')
  $('planner').querySelector('[value=alternate]')?.remove()
  primary.disabled = !appInfo.vision
  if (!desktopApp) return
  const label = (profile) => (profile.withoutImages ? 'OCR · ' : 'Vision · ') + profile.model
  primary.textContent = appInfo.vision ? label(appInfo) : 'Vision'
  if (appInfo.vision && appInfo.alternate) primary.after(new Option(label(appInfo.alternate), 'alternate'))
  for (const provider of [...Object.keys(programNames), 'valen', 'anthropic', 'chat', 'deepseek']) {
    const option = $('planner').querySelector('[value=' + provider + ']')
    option.hidden = option.disabled = !appInfo[provider]
    if (appInfo[provider]) option.textContent = plannerOptionText(provider)
  }
  const { source, mayRemember: canRemember, cannotRead: cannotRead } = appInfo.connection
  $('unlockKey').hidden = source !== 'locked'
  $('connectionStatus').textContent = connectionLabel(source, cannotRead)
  $('keepKey').checked = false
  $('keepKey').disabled = !canRemember
  $('removeConnection').hidden = source === 'default' && !cannotRead
  $('storageNote').textContent = canRemember
    ? 'Unless remembered, the key lasts until you quit. Applying replaces any saved connection.'
    : 'No secure storage available. Keys last until you quit. Applying replaces any saved connection.'
  if (appInfo.platform === 'darwin')
    $('storageNote').textContent += ' Saving or unlocking may ask for Keychain access.'
  refreshSpeech()
}
if (desktopApp) {
  welcome = createWelcome({
    call: request,
    onConnected(next) {
      appInfo = next
      refreshPlanners()
    },
    onSettings(plannerSlot, clickCheck) {
      if (panelOpen) return hideSettings()
      revealSettings(true)
      $('checkMode').value = clickCheck
      if (plannerSlot) {
        $('planner').value = plannerSlot === 'primary' ? 'vision' : plannerSlot
        plannerChanged()
        $('checkMode').focus()
      } else {
        $('connectionPanel').open = true
        $('provider').focus()
      }
    },
    onSandbox: () => commandField.focus({ preventScroll: true }),
  })
  $('backHome').onclick = async () => {
    if (panelOpen) hideSettings()
    if (settings.mode !== 'local' || settings.marksOnly)
      await request('applySettings', { ...defaultSettings })
    welcome.show(true)
  }
}
refreshPlanners()
if (desktopApp) {
  if (appInfo.settings.desktop || !(await welcome.resume())) welcome.show(!appInfo.settings.desktop)
  if (appInfo.settings.mode !== 'local' || appInfo.settings.desktop) adoptSettings(appInfo.settings)
  $('provider').onchange = () => {
    const provider = $('provider').value
    clearProbe()
    $('connectionError').hidden = true
    const localServer = provider === 'ollama' || provider === 'lmstudio'
    const needsUrl = provider === 'proxy' || localServer
    const program = {
      'claude-code': 'claude auth login',
      codex: 'codex login',
      opencode: 'opencode auth login',
    }[provider]
    const usesCode = !!program
    for (const id of ['apiKeyLabel', 'apiKey', 'keepKeyRow', 'storageNote', 'probeButton'])
      $(id).hidden = usesCode
    const onlyModel = provider === 'deepseek' ? 'deepseek-flash' : null
    const suggestedModels = {
      openai: 'gpt-6-luna',
      codex: 'default',
      opencode: 'deepseek/deepseek-flash#none',
      gemini: 'gemini-3.8-flash',
      anthropic: 'claude-opus-5-5',
      'claude-code': 'claude-opus-5-5',
      openrouter: 'anthropic/claude-opus-5.5',
      ollama: 'qwen2.5vl',
      lmstudio: 'qwen2.5-vl-7b-instruct',
      proxy: 'deepseek-v4.1-flash',
    }
    const suggestedUrls = {
      ollama: 'http://127.0.0.1:11434/v1',
      lmstudio: 'http://127.0.0.1:1234/v1',
    }
    $('endpointLabel').hidden = $('endpointUrl').hidden = $('endpointUrl').disabled = !needsUrl
    $('endpointUrl').required = needsUrl
    $('endpointUrl').value = suggestedUrls[provider] || ''
    $('modelId').value = onlyModel || suggestedModels[provider] || 'gpt-5-mini'
    $('modelId').readOnly = !!onlyModel
    $('backupLabel').hidden =
      $('backupModel').hidden =
      $('backupModel').disabled =
        !['openai', 'proxy'].includes(provider)
    $('backupModel').value = $('apiKey').value = ''
    $('apiKey').required = !localServer && !usesCode
    $('apiKey').placeholder = localServer ? 'Optional (no key needed locally)' : 'Enter a new key'
    $('probeNote').textContent = localServer
      ? 'Sends a short text probe to your local server with no API key.'
      : 'Sends a fixed text prompt to the primary model without images or audio. Charges may apply.' +
        (provider === 'proxy'
          ? ' ' + 'Verify the base URL first. The test sends your key to that service.'
          : '')
    if (usesCode)
      $('probeNote').textContent =
        `Runs the program on this computer with its own sign-in. If it is signed out, run “${program}” in a terminal.`
    if (onlyModel) $('probeNote').textContent += ' ' + 'After connecting, review which images to share.'
  }
  $('provider').onchange()
  $('connectionForm').oninput = () => {
    $('scanAhead').checked = false
    clearProbe()
    $('connectionError').hidden = true
  }
  $('endpointUrl').oninput = () => {
    $('apiKey').value = ''
  }
  $('connectionPanel').ontoggle = () => {
    if (!$('connectionPanel').open) {
      $('apiKey').value = ''
      clearProbe()
    }
  }
  function draft() {
    return {
      provider: $('provider').value,
      baseUrl: $('endpointUrl').value,
      token: $('apiKey').value,
      model: $('modelId').value,
      alternate: $('backupModel').value,
    }
  }
  function holdForm(disabled) {
    for (const id of ['unlockKey', 'useConnection', 'removeConnection', 'probeButton'])
      $(id).disabled = disabled
  }
  async function sendConnection(op) {
    holdForm(true)
    const version = ++probeRun
    $('connectionError').hidden = true
    const desktop = $('targetScope').value === 'desktop'
    const pickedSelection = pickedArea
    const clickCheck = $('checkMode').value
    try {
      if (op === 'probeModel') {
        const outcome = $('probeResult')
        outcome.dataset.error = 'no'
        outcome.hidden = false
        outcome.textContent = 'Testing connection…'
        outcome.scrollIntoView({ block: 'nearest' })
        const code = await request(op, draft())
        if (version !== probeRun) return
        const status = {
          text: 'The primary model replied. Select Use connection to continue.',
          access: 'Check your API key and model access.',
          quota: 'Check your balance, quota and rate limits. Try again later.',
          service: 'Service unavailable. Try again later.',
          model: 'Request rejected. Check the model ID and endpoint.',
          invalid: 'No valid reply. Check the API format and model.',
          timeout: 'Connection timed out. Check your network and try again.',
          network: 'Could not connect. Check your network and endpoint.',
          busy: 'Wait for the previous test to finish.',
        }
        outcome.dataset.error = code === 'text' ? 'no' : 'yes'
        outcome.textContent = status[code] ?? status.network
        outcome.scrollIntoView({ block: 'nearest' })
        return
      }
      appInfo =
        op !== 'linkModel'
          ? await request(op)
          : await request('linkModel', {
              ...draft(),
              persist:
                $('keepKey').checked || ['claude-code', 'codex', 'opencode'].includes($('provider').value),
            })
      $('connectionForm').reset()
      $('provider').onchange()
      refreshPlanners()
      // Connection swaps return their new state in the same reply. A separate
      // configured event may race the reply and close this model picker.
      adoptSettings(appInfo.settings)
      revealSettings(desktop)
      pickedArea = pickedSelection
      $('checkMode').value = clickCheck
      // A saved connection exposes one provider only. Keep the session local until explicit consent.
      $('planner').value =
        op === 'unlinkModel'
          ? 'local'
          : plannerChoice({ mode: 'vision', plannerSlot: appInfo.defaultPlanner })
      plannerChanged()
      $('planner').focus()
    } catch (error) {
      if (version !== probeRun) return
      clearProbe()
      $('connectionError').hidden = false
      $('connectionError').textContent = error.message
      $('connectionError').scrollIntoView({ block: 'nearest' })
    } finally {
      if (op !== 'probeModel') $('apiKey').value = ''
      holdForm(false)
    }
  }
  $('connectionForm').onsubmit = (e) => {
    e.preventDefault()
    if (!$('useConnection').disabled) sendConnection('linkModel')
  }
  $('probeButton').onclick = () => {
    if ($('connectionForm').reportValidity()) sendConnection('probeModel')
  }
  $('removeConnection').onclick = () => sendConnection('unlinkModel')
  $('unlockKey').onclick = () => sendConnection('unlockModel')
  $('healthBox').hidden = false
  async function loadHealth() {
    const list = $('healthList')
    list.textContent = 'Checking environment…'
    try {
      const data = await request('checkHealth')
      list.replaceChildren()
      for (const item of data.checks) {
        const row = document.createElement('div')
        row.className = 'healthItem'
        const name = document.createElement('span')
        name.textContent = item.label + ': ' + item.detail
        row.append(name)
        if (item.status === 'ok') {
          const state = document.createElement('span')
          state.className = 'chip good'
          state.textContent = 'OK'
          row.append(state)
        }
        if (item.status !== 'ok' && item.settingsUrl) {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'outline'
          button.textContent = 'Open settings'
          button.onclick = () => request('openAccess', item.settingsUrl).catch(showError)
          row.append(button)
        }
        list.append(row)
      }
    } catch (error) {
      list.textContent = error.message || String(error)
    }
  }
  $('healthBox').ontoggle = () => {
    if ($('healthBox').open) loadHealth()
  }
  $('recheckHealth').onclick = loadHealth
  $('addSpeech').onclick = goToSpeech
  for (const end of ['', 'Too']) {
    fillLanguages($('speechLanguage' + end))
    $('speechPack' + end).onchange = $('speechLanguage' + end).onchange = async () => {
      const data = { pack: $('speechPack' + end).value, language: $('speechLanguage' + end).value }
      try {
        const info = await request('setSpeech', data)
        Object.assign(appInfo, { voice: info.voice, speech: info.speech })
        speechPackState = 'idle'
      } catch (error) {
        showError(error)
      }
      refreshSpeech()
      refreshBar()
    }
  }
  $('getSpeech').onclick = $('fetchSpeech').onclick = async () => {
    speechPackState = 'loading'
    refreshSpeech()
    $('speechNote').scrollIntoView({ block: 'nearest' })
    try {
      const info = await request('fetchSpeech')
      appInfo.voice = info.voice
      speechPackState = info.voice ? 'ready' : 'failed'
    } catch {
      speechPackState = 'failed'
    } finally {
      refreshSpeech()
      refreshBar()
      if (panelOpen && !$('speechNote').hidden) $('speechNote').scrollIntoView({ block: 'nearest' })
    }
  }
}
startSandbox(
  () => {
    if (['running', 'thinking'].includes(phase)) request('pauseTask')
  },
  (action) => {
    if (desktopApp && action) request('sandboxMoved', action)
  },
)
$('commandForm').onsubmit = (e) => {
  e.preventDefault()
  sendCommand(commandField.value)
}
commandField.oninput = refreshBar
$('applySettings').onclick = async () => {
  $('applySettings').disabled = true
  try {
    const picked = $('planner').value
    const confirmGoal = !$('confirmGoalBox').hidden && $('confirmGoal').checked
    const stepwise = !confirmGoal && mayRunStepwise() && $('stepwise').checked
    await request('applySettings', {
      areaBounds: pickedArea,
      readText: !$('readTextBox').hidden && $('readText').checked,
      shortcuts: $('shortcuts').checked,
      desktop: $('targetScope').value === 'desktop',
      mode: plannerProfile(picked) ? 'vision' : picked,
      plannerSlot: plannerSlots.includes(picked) ? picked : 'primary',
      clickCheck: $('checkRow').hidden ? 'single' : $('checkMode').value,
      pace: $('pace').value,
      instructions: $('customInstructions').value,
      marksOnly: $('marksOnly').checked,
      skipReview: !$('skipReviewBox').hidden && $('skipReview').checked,
      stepwise: stepwise,
      scanAhead: stepwise && mayScanAhead() && $('scanAhead').checked,
      ...(stepwise && { autoApprove: false }),
      confirmGoal,
      earlyPlan: !confirmGoal && !$('earlyPlanBox').hidden && $('earlyPlan').checked,
    })
    if (hasPractice() && !$('welcome').hidden && !settings.desktop) welcome.show(false)
  } catch (error) {
    hideSettings()
    if ($('welcome').hidden) showError(error)
    else {
      $('welcomeError').textContent = error.message
      $('welcomeError').hidden = false
    }
  } finally {
    $('applySettings').disabled = false
  }
}

function plannerChanged() {
  const model = plannerProfile($('planner').value)
  const usesVision = !!model && !model.withoutImages
  if (usesVision) $('pace').value = 'fast'
  $('earlyPlan').checked = $('stepwise').checked = usesVision
  refreshSettings()
}

$('quickVoice').onclick = () => {
  if ($('quickVoice').hidden) return
  $('pace').value = 'fast'
  $('earlyPlan').checked = true
  refreshSettings()
  $('earlyPlan').focus({ preventScroll: true })
  $('earlyPlanBox').scrollIntoView({ block: 'nearest' })
}
for (const id of ['earlyPlan', 'stepwise', 'pace']) $(id).onchange = refreshSettings
function scopeChanged() {
  if (plannerProfile($('planner').value)?.withoutImages) $('earlyPlan').checked = false
  refreshSettings()
}
$('planner').onchange = plannerChanged
for (const id of ['targetScope', 'readText']) $(id).onchange = scopeChanged
for (const id of ['checkMode', 'skipReview', 'confirmGoal', 'shortcuts']) $(id).onchange = refreshSettings
$('customInstructions').oninput = refreshSettings
$('marksOnly').onchange = () => {
  $('stepwise').checked = false
  refreshSettings()
}
$('footerSettings').onclick = () => revealSettings()
$('openSettings').onclick = () =>
  document.body.classList.contains('folded') ? foldBar(false) : revealSettings()
$('foldBar').onclick = () => foldBar(true)
$('modelChip').onclick = () => {
  if (!desktopApp || settings.desktop) return revealSettings()
  if (!panelOpen) revealSettings()
  $('connectionPanel').open = true
  const control = $('unlockKey').hidden ? $('provider') : $('unlockKey')
  control.focus()
  $('connectionPanel').scrollIntoView({ block: 'nearest' })
}
$('tryMarks').onclick = () => {
  if (!desktopApp || settings.desktop) return
  if (!panelOpen) revealSettings(true)
  $('targetScope').value = 'desktop'
  $('planner').value = 'local'
  $('marksOnly').checked = true
  $('readText').checked = $('skipReview').checked = false
  $('connectionPanel').open = false
  $('moreOptions').open = true
  refreshSettings()
  $('marksOnly').focus()
  $('applySettings').scrollIntoView({ block: 'nearest' })
}
$('playDemo').onclick = () => {
  if ($('playDemo').hidden || $('playDemo').disabled || settings.desktop || settings.mode !== 'local') return
  hideSettings()
  const onLava = document.getElementById('sandbox').dataset.world === 'lava'
  const promptText = onLava
    ? 'Fly to Jungle then name the ship Firefly then circle the beacon'
    : 'Fly to Lava then name the ship Comet then circle the beacon'
  // Use the ordinary local planner and practice cursor. Leave any draft in the input intact.
  request('runCommand', promptText).catch(showError)
}
$('leaveDrive').onclick = () => $('backHome').click()
$('controlDesktop').onclick = () => revealSettings(true)
$('pickArea').onclick = async () => {
  $('pickArea').disabled = true
  try {
    const selected = await request('pickArea')
    if (selected) {
      pickedArea = selected
      scopeChanged()
    }
  } catch (error) {
    showError(error)
  } finally {
    $('pickArea').disabled = false
  }
}
$('wholeScreen').onclick = () => {
  pickedArea = null
  scopeChanged()
}
$('hideSettings').onclick = hideSettings
$('forgetHistory').onclick = () => {
  hideSettings()
  request('forgetHistory')
}
$('hideReport').onclick = () => {
  $('report').hidden = true
  refreshBar()
}
$('approveStep').onclick = () => request('answerReview', { id: pendingReview, accept: true })
$('rejectStep').onclick = () => request('answerReview', { id: pendingReview, accept: false })
$('pause').onclick = () => request('pauseTask')
$('checkBadge').onclick = () => {
  if (!panelOpen) revealSettings()
  $('checkMode').focus()
}
$('stop').onclick = () => request('stopTask')
$('wipeInk').onclick = () => request('clearMarks')
$('continueRun').onclick = () => request('continueTask')
$('mic').onclick = toggleMic
$('speaks').onchange = async () => {
  const box = $('speaks')
  const on = await desktopApp.call('setSpeaks', box.checked).catch((error) => {
    $('speaksNote').textContent = error.message
    return !!appInfo.speaks
  })
  box.checked = appInfo.speaks = on === true
  $('voiceRow').hidden = !appInfo.speaks
}
$('voiceName').onchange = async () => {
  const pick = $('voiceName')
  appInfo.voice = await desktopApp.call('setVoice', pick.value).catch(() => appInfo.voice)
  pick.value = appInfo.voice || 'siri'
}
$('stayAwake').onchange = async () => {
  const box = $('stayAwake')
  const on = await desktopApp.call('setStayAwake', box.checked).catch((error) => {
    $('stayAwakeNote').textContent = error.message
    return !!appInfo.stayAwake
  })
  box.checked = appInfo.stayAwake = on === true
}
$('chatApproves').onchange = async () => {
  const box = $('chatApproves')
  const on = await desktopApp.call('setChatApproves', box.checked).catch((error) => {
    $('chatApprovesNote').textContent = error.message
    return !!appInfo.chatApproves
  })
  box.checked = appInfo.chatApproves = on === true
}
$('claudeLink').onchange = async () => {
  const box = $('claudeLink')
  box.disabled = true
  const on = await desktopApp.call('setClaudeLink', box.checked).catch((error) => {
    $('claudeLinkNote').textContent = error.message
    return !!appInfo.claudeLink
  })
  box.checked = appInfo.claudeLink = on === true
  box.disabled = false
}
$('exitControl').onclick = () => request('hideBar')
for (const link of document.querySelectorAll('[data-link]'))
  link.onclick = () => request('openLink', link.dataset.link)
if (appInfo.version) $('aboutVersion').textContent = 'Version ' + appInfo.version
$('openStudio').onclick = () => request('leaveDesktop')
$('windowClose').onclick = () => request('quitApp')
$('windowHide').onclick = () => request('hideWindow')
$('windowZoom').onclick = () => request('zoomWindow')
for (const b of $('suggestions').children) b.onclick = () => sendCommand(b.dataset.prompt)
document.addEventListener('pointerdown', (e) => {
  if (
    panelOpen &&
    !e.target.closest(
      '#settings,#openSettings,#modelChip,#controlDesktop,#footerSettings,#welcomeSettings,#checkBadge',
    )
  )
    hideSettings()
})
refreshBar()
document.body.dataset.ready = 'yes'
