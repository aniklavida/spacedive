import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { pause, screenOnly, textTarget } from '../core/actions.mjs'
import {
  judgeReplan,
  judgeRisk,
  listSelectionHolds,
  describeStep,
  createJudge,
  judgeSpeech,
  createClickReviewer,
  effectOf,
  judgeRoute,
} from './click-judge.mjs'
import { selectJudge } from './judge-services.mjs'
import { SpeechPreview } from './speech-preview.mjs'
import { describeSpeech, SpeechTurns } from './speech-turns.mjs'
import { EarlyPlan, routeForSpeech, VoiceDetector } from './early-plan.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createConnectionStore } from './connections.mjs'
import { testConnection } from './connection-test.mjs'
import { TranscriberPool } from './transcriber-pool.mjs'
import electron from 'electron'
import { Speaker } from './speaker.mjs'
import { cropToArea } from '../core/area-view.mjs'
import { flightGoal, flightGoalMet, worldNames } from '../core/flight-state.mjs'
import { TaskSession, defaultSettings } from '../core/task-session.mjs'
import { OutdatedPlan } from '../core/plan-turn.mjs'
import {
  captureScreen,
  measureFrame,
  compareFrames,
  describeTarget,
  findSelectedPanels,
  targetStillThere,
} from './screen-capture.mjs'
import { FrameStream } from './frame-stream.mjs'
import { watchScreen } from './plan-watch.mjs'
import { SpokenSteps, namedClicks } from './spoken-steps.mjs'
import { negated, trailingOff, spokenLabel } from './spoken-command.mjs'
import { findApp } from './installed-apps.mjs'
import { cutLine, sameLine } from './same-place.mjs'
import { DesktopControl } from './desktop-control.mjs'
import { settleWait } from './screen-settle.mjs'
import { firstVisionSlot, readModelConfig, describePlanners, resolvePlanner } from './model-config.mjs'
import { createTextReader, chooseLabel } from './screen-text.mjs'
import { groupRows, planFromText } from './text-planner.mjs'
import { resolveSettings, planWithVision, createVisualReviewer } from './planner-route.mjs'
import { numberControls } from './control-numbers.mjs'
import { scanWithDeepSeek } from './deepseek.mjs'
import { TargetIndex } from './target-index.mjs'
import {
  createOutcomeVerifier,
  judgeOutcomeVerifier,
  planWithOutcomeCheck,
  mustSave,
} from './outcome-check.mjs'
import { MAC_ACCESS_URLS, checkHealth } from './health.mjs'
import { removeLink, writeLink } from './app-link.mjs'
import { claudeCode, claudeCodeStatus, findClaudeCode } from './claude-code.mjs'
import { agentPrograms, agentStatus, describeProgram } from './agent-programs.mjs'
import { describeApps, linkApp } from './app-links.mjs'
import { findProgram, writeSignInScript } from './programs.mjs'
import { findSpeechPack } from './transcriber.mjs'
import { MacSpeech, prepareMacSpeech } from './mac-speech.mjs'
import { findWhisperPack, whisperPackHash } from './whisper.mjs'
import { openMcpBridge } from './mcp-bridge.mjs'

const { app, BrowserWindow, Menu, globalShortcut, ipcMain, powerMonitor, powerSaveBlocker, screen } = electron
const { shell, systemPreferences } = electron
const appRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const startupConfig = readModelConfig(join(appRoot, '.env'))
const outcomeVerifier = createOutcomeVerifier(startupConfig)
const judgeProvider = selectJudge(startupConfig)
const judge = judgeProvider && createJudge(judgeProvider, fetch, logTiming)
const judgeVerifier = judgeProvider && judgeOutcomeVerifier(judgeProvider)
let modelConfig = startupConfig,
  connections,
  fetchingSpeech = false
const pageFile = join(appRoot, 'ui/index.html')
const pageUrl = pathToFileURL(pageFile).href
const secureWebPreferences = (file) => ({
  preload: join(appRoot, 'desktop', file),
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webSecurity: true,
  backgroundThrottling: false,
  spellcheck: false,
})
let areaPicker = null
let lastDesktop = null
let mainWindow,
  markWindow,
  desktopControl,
  mcpBridge,
  sandboxAnchors,
  openShortcut = '',
  speakShortcut = ''
const packTranscriber = new TranscriberPool()
let transcriber = packTranscriber
// Set once macOS is known to have its own recognizer ready.
let macSpeech = null
const textReader = createTextReader()
let micOpen = false,
  micOpenedAt = -Infinity,
  speechId = 0,
  voiceDetector,
  replyId = 0,
  micSession = 0
const pendingReplies = new Map()
const sandboxStarts = new WeakMap()
const judgedScenes = new WeakMap()
const completedActions = new WeakMap()
const notifyPage = (op, value) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('event', op, value)
}
const speaker = new Speaker({
  play: (sound) => notifyPage('speak', sound),
  hush: () => notifyPage('hush'),
})
// A frameless, see-through window that stays out of the task bar.
const ghostWindow = (options) =>
  new BrowserWindow({
    frame: false,
    transparent: true,
    hasShadow: false,
    skipTaskbar: true,
    enableLargerThanScreen: true,
    ...options,
  })

function lockNavigation(w) {
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (event) => event.preventDefault())
  w.webContents.on('will-attach-webview', (event) => event.preventDefault())
}

const ensureLive = (signal) => signal?.throwIfAborted()
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const timingsOn = () => process.env.SPACEDIVE_TIMINGS === '1'

// Ask the page something and wait for its answer, a timeout or an abort.
function askPage(op, value, signal) {
  ensureLive(signal)
  return new Promise((resolve, reject) => {
    const id = ++replyId
    const release = () => {
      clearTimeout(timer)
      pendingReplies.delete(id)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (reason) => {
      release()
      reject(reason)
    }
    const onAbort = () => fail(signal.reason)
    const timer = setTimeout(() => fail(Error('The app interface timed out.')), 12000)
    pendingReplies.set(id, (answer) => {
      release()
      if (answer?.error) reject(Error(answer.error))
      else resolve(answer)
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    notifyPage('request', { op, value, id })
  })
}

async function encodeFrame(signal, condensed = false) {
  if (desktopControl) {
    desktopControl.requireSameDisplay()
    return captureScreen(electron, desktopControl, mainWindow, session.config.areaBounds, signal, condensed)
  }
  const box = await askPage('bounds', null, signal)
  const shot = await mainWindow.webContents.capturePage(box)
  if (shot.isEmpty()) throw Error('The practice canvas is not ready yet.')
  const scaled = shot.getSize().width > 900 ? shot.resize({ width: 900 }) : shot
  return `data:image/jpeg;base64,${scaled.toJPEG(76).toString('base64')}`
}

function logTiming(stage, start) {
  if (timingsOn()) console.info('timing', stage, Math.round(performance.now() - start))
}

// Frames are compared by digest only; an older frame is never passed off as fresh evidence.
const frameDigest = (value) => createHash('sha256').update(value).digest('hex')

// Decide which spoken-click label (if any) may be confirmed by the list changing.
function labelToConfirm(task, literal, earlier, facts) {
  const { flow } = task
  const ack = completedActions.get(task.activity)
  let done = null
  if (flow?.ended && flow.sequence && !flow.tail && flow.index === flow.units.length) {
    done = flow.completed.at(-1)
  } else if (
    literal &&
    literal.length === task.history.length &&
    ack?.scene?.literalIndex === literal.length - 1
  ) {
    done = literal.at(-1)
  }
  const eligible =
    task.config.usesJudge &&
    ack?.action === earlier &&
    done?.label &&
    done.gesture === 'click' &&
    !done.desired &&
    !mustSave(task.goal) &&
    compareFrames(task.earlierEvidence, facts, earlier, { listMayChange: true }).relevant
  if (!eligible) throw Error('Could not confirm a change at the target. Check the screen.')
  return done.label
}

async function observeDesktop(task, signal, condensed) {
  const earlier = task.history.at(-1)
  const verifying = Boolean(
    task.earlierEvidence &&
    earlier?.name === 'click' &&
    !task.config.readText &&
    (task.flow || task.config.clickCheck === 'dual'),
  )
  const literal = verifying && !task.flow && !mustSave(task.goal) && namedClicks(task)
  const seen = { facts: undefined, relevant: !verifying, since: task.actedAt ?? -Infinity }

  const grab = async () => {
    const shot = await recentFrame(signal, condensed, seen.since)
    seen.facts = undefined
    seen.relevant = !verifying
    task.targetUpdated = false
    seen.since = performance.now()
    // The overlay preview may linger one compositor frame; re-read only when the digests differ.
    const early = !desktopControl && usableDraft(task)
    const stale = early?.route === 'vision' && early.job?.target && early.job.scene !== frameDigest(shot)
    return stale ? encodeFrame(signal, condensed) : shot
  }
  const accept = (sample) => {
    if (!verifying) return true
    seen.facts = targetIndex.frameSummary(sample)
    const flow = task.flow
    const listMayChange = flow
      ? !flow.tail && flow.index < flow.units.length
      : task.history.length < (literal?.length ?? 0)
    const change = compareFrames(task.earlierEvidence, seen.facts, earlier, { listMayChange })
    seen.relevant = change.relevant
    task.targetUpdated = change.target
    // A button caught mid-press over the old page is not evidence yet; ask for one more frame.
    const tooSoon =
      task.config.usesJudge &&
      (literal || flow?.sequence || flow?.started) &&
      performance.now() - task.actedAt < 100
    return tooSoon ? false : seen.relevant
  }
  const screenFrame = await task.observeChange(grab, frameDigest, accept)

  if (verifying && !seen.relevant) task.verifySelection = labelToConfirm(task, literal, earlier, seen.facts)
  if (desktopControl && !task.config.marksOnly) {
    const summary = seen.facts || targetIndex.frameSummary(screenFrame)
    if (!summary) throw Error('The screen capture is out of date. Give the instruction again.')
    task.saveEvidence(summary)
    task.observedEvidence = summary
  }
  return screenFrame
}

const currentFocus = () =>
  desktopControl && (mainWindow.isFocused() ? desktopControl.target : desktopControl.driver.foreground())
const targetIndex = new TargetIndex({
  focus: currentFocus,
  capture: (signal) => encodeFrame(signal, true),
  describe: (shot) => measureFrame(electron.nativeImage, shot),
  read: (shot, signal) =>
    scanWithDeepSeek(
      resolvePlanner(modelConfig, 'deepseek'),
      shot,
      signal,
      fetch,
      numberControls(electron.nativeImage, shot),
    ),
  trace(name, value) {
    if (timingsOn()) console.info('timing', name, Math.round(value))
  },
})

// The sampler only runs while a spoken, stepwise request is being followed on the desktop.
function streamIsWanted() {
  if (!desktopControl || !session.config.stepwise || session.state.phase === 'review') return false
  const followingSteps = Boolean(session.controller && session.task?.flow)
  const turn = speechTurns.current
  const hearingTurn = micOpen && turn && !turn.committed
  return followingSteps || Boolean(hearingTurn)
}
const frameStream = new FrameStream({
  capture: encodeFrame,
  digest: frameDigest,
  focus: currentFocus,
  wants: streamIsWanted,
})

function recentFrame(signal, condensed = false, after = -Infinity) {
  if (!frameStream.active) return encodeFrame(signal, condensed)
  const maxAge = after === -Infinity ? 110 : 360
  return frameStream.read(signal, { after, maxAge })
}
function startFrameStream(spokenTurn) {
  if (!desktopControl || !session.config.stepwise) return
  frameStream.start(spokenTurn, !session.config.readText)
}
const planFingerprint = (value) => frameDigest(JSON.stringify(value))

// A speech turn may hand over its early proposal only to the task it started:
// typed commands, resumed tasks and later rounds never get it.
function usableDraft(task, round = 1) {
  const draft = speechTurns.current?.draft
  const mine = task.voice && task.rounds === round && draft?.activity === task.activity
  return mine ? draft : null
}

async function readTextScene(signal, task) {
  if (desktopControl) {
    const shot = task ? await observeDesktop(task, signal, false) : await encodeFrame(signal)
    task?.followFrame(shot, false)
    const labels = await textReader.scan(shot, signal, modelConfig.textLanguage)
    return { labels, id: frameDigest(shot) }
  }
  const fetchControls = () => askPage('controls', null, signal)
  const controls = task ? await task.observeChange(fetchControls, planFingerprint) : await fetchControls()
  return { controls, id: planFingerprint(controls) }
}

// The task-like record a speech-time proposal is planned against.
const voiceDraft = (config, goal, activity, extra) => ({
  ...extra,
  goal,
  config,
  activity,
  history: [],
  rounds: 1,
  voice: true,
})

function planDuringSpeech(spokenTurn) {
  const settings = session.config
  if (!settings.earlyPlan) return
  const provider = resolvePlanner(modelConfig, settings.plannerSlot)
  const route = routeForSpeech(settings, provider)
  if (!route) return
  const memory = session.memory.slice()
  // A task that is still running will pause when this one is submitted, so its
  // history is about to change. Only pre-locate then; never plan on stale history.
  const mayOnlyLocate = !!session.task

  // Cheap path: the spoken target is already known from an earlier scan.
  const readFromIndex = async (signal, intent) => {
    if (!settings.scanAhead || !intent || intent.desired) return null
    const goal = (intent.gesture === 'mark' ? 'Mark ' : 'Click ') + intent.label
    if (!targetIndex.knowsTarget(goal)) return null
    const shot = await recentFrame(signal, true)
    const indexed = targetIndex.fitsFrame(goal, shot)
    return indexed || route === 'vision' ? { indexed, frame: shot, id: frameDigest(shot) } : null
  }
  const readScene = async (signal, intent) => {
    const known = await readFromIndex(signal, intent)
    if (known) return known
    if (route !== 'vision') return readTextScene(signal)
    const [shot, controls] = await Promise.all([
      recentFrame(signal, settings.pace === 'fast'),
      desktopControl ? undefined : askPage('controls', null, signal),
    ])
    return { frame: shot, id: frameDigest(shot), controls }
  }
  const propose = (goal, scene, signal, activity) => {
    if (mayOnlyLocate) return null
    const draft = voiceDraft(settings, goal, activity, { memory, controls: scene.controls })
    return route === 'text'
      ? planFromText(provider, draft, scene.labels, signal)
      : planWithVision(settings.plannerSlot, provider)(draft, scene.frame, signal)
  }

  return new EarlyPlan({
    route,
    settings,
    timing: logTiming,
    focus: () => (desktopControl ? currentFocus() : 'canvas'),
    stage: (stage) => notifyPage('voiceStage', stage),
    preview: (action) => (desktopControl ? showMark(action) : notifyPage('voicePreview', action)),
    read: readScene,
    plan: propose,
  })
}

// Wire up the second opinion on a click (a visual re-check, plus the judge when one is set).
function attachReview(task, shot, draftSignal, plannerShot = shot) {
  const { config } = task
  if (config.clickCheck !== 'dual' || config.marksOnly) return
  const planner = planWithVision(config.plannerSlot, resolvePlanner(modelConfig, config.plannerSlot))
  const view = { ...task, controls: desktopControl ? undefined : (task.controls ?? sandboxAnchors) }
  const visual = createVisualReviewer(
    planner,
    view,
    plannerShot,
    config.usesJudge ? undefined : draftSignal,
    logTiming,
  )
  if (!config.usesJudge) return task.setClickReviewer(visual)
  const scene = judgedScenes.get(task.activity)
  const controls = task.controls ?? scene?.controls ?? (desktopControl ? undefined : sandboxAnchors)
  const labels = scene?.frame === shot ? scene.labels : null
  task.setClickReviewer(
    createClickReviewer(judge, view, shot, controls, visual, labels, draftSignal, logTiming),
  )
}

// For the DeepSeek planner, draw numbers on the controls so a click can name one.
function labelStep(step, unit, shot) {
  const skip = step.config.plannerSlot !== 'deepseek' || unit.desired || /(?: icon)$/i.test(unit.label)
  if (skip) return shot
  const numbered = numberControls(electron.nativeImage, shot, !!step.streamLabel)
  if (!numbered) return shot
  step.landmarks = numbered.points
  step.label = unit.label
  return numbered.image
}

// Practice canvas: the page itself names the control for a spoken step.
async function planPracticeUnit(step, unit, shot, flow, signal) {
  const controls = await askPage('controls', null, signal)
  const target = controls[unit.target]
  const alreadySet = unit.desired && controls.selected === unit.target
  if (!target || alreadySet) throw Error('Could not verify the next steps. Give the instruction again.')
  attachReview({ ...step, controls }, shot)
  const { x, y, width, height } = target
  return flow.issueSoon(unit, [{ name: unit.gesture, x, y, width, height }], signal, controls)
}

// Take a new frame and re-bind the sampler, watcher and reviewer to it together,
// so that a lookup which timed out cannot pass its evidence on to the next one.
async function rebindToFreshFrame(task, signal, after) {
  const probe = { ...task, actedAt: after }
  const fresh = await observeDesktop(probe, signal, true)
  ensureLive(signal)
  task.followFrame(fresh, true)
  if (task.config.usesJudge) {
    const scene = await judgeScene(probe, fresh, signal)
    ensureLive(signal)
    judgedScenes.set(task.activity, scene)
  }
  return fresh
}

// Each spoken step is read against the screen as it is now. Coordinates from an
// earlier click are never replayed, since the window or display may have changed.
async function planSpokenUnit(task, shot, signal) {
  const { flow } = task
  const unit = flow.units[flow.index]
  if (!unit) return [{ name: 'done', text: 'Done' }]
  if (unit.gesture === 'other') {
    if (timingsOn()) console.info('timing', 'voiceTailStep', flow.index + 1)
    flow.tail = { goal: unit.goal, offset: task.history.length }
    return null
  }
  if (unit.gesture === 'scroll') return flow.issueSoon(unit, [{ name: 'scroll', dy: unit.dy }], signal)
  const step = { ...task, goal: unit.goal, rounds: 1, history: [], unit: true }
  if (!desktopControl) return planPracticeUnit(step, unit, shot, flow, signal)

  const speculative = flow.takeStep(unit, frameDigest(shot))
  if (speculative) {
    const { actions, error } = await speculative.proposal
    ensureLive(signal)
    if (flow.hold) await flow.wait(signal, true)
    ensureLive(signal)
    ensureLive(speculative.signal)
    if (currentFocus() !== flow.origin) throw Error('Could not confirm the target window. Input cancelled.')
    const usable = !error && performance.now() - speculative.start <= 2200
    if (usable) {
      if (speculative.reviewer) step.setClickReviewer(speculative.reviewer)
      logTiming('clauseMatch', speculative.start)
      if (flow.index) logTiming('rollingMatch', speculative.start)
      return flow.issueSoon(unit, actions, signal)
    }
    // The early request failed or was late: drop its reviewer and start over on a fresh frame.
    speculative.controller.abort()
    logTiming('clauseMiss', speculative.start)
    if (error && !flow.index) throw error
    shot = await rebindToFreshFrame(task, signal, performance.now())
  }

  const scanAhead = task.config.scanAhead
  let hit = scanAhead && targetIndex.lookup(unit.goal, shot)
  if (!hit && flow.index && scanAhead && targetIndex.knowsTarget(unit.goal)) {
    // The previous review marker may still be painted; look once more on a later frame.
    const mark = performance.now()
    await pause(105, signal)
    shot = await rebindToFreshFrame(task, signal, mark)
    hit = targetIndex.lookup(unit.goal, shot)
    if (hit) logTiming('targetRecovered', mark)
  }
  if (unit.gesture === 'click') {
    const unmarked = shot
    if (!hit || task.config.clickCheck === 'dual') shot = labelStep(step, unit, shot)
    attachReview(step, task.config.usesJudge ? unmarked : shot, signal, shot)
  }
  if (hit) return flow.issueSoon(unit, [hit], signal)
  const planner = planWithVision(
    task.config.plannerSlot,
    resolvePlanner(modelConfig, task.config.plannerSlot),
  )
  const actions = await planner(step, shot, signal)
  ensureLive(signal)
  return flow.issueSoon(unit, actions, signal)
}

// Gather what the judge needs to know about the screen right now.
async function judgeScene(task, shot, signal, tagged = false) {
  const controls = desktopControl ? null : await askPage('controls', null, signal)
  // Only a task that must save needs on-screen text for the receipt guard; without it
  // the planner has to check such a goal itself.
  const save = mustSave(task.goal)
  // A spoken sequence has a fresh screenshot per step, so only a first plain click is scanned.
  const flow = task.flow
  const wantsText =
    desktopControl && !tagged && (save || (!flow?.sequence && !flow?.started && spokenLabel(task.goal)))
  const scanLimit = wantsText && AbortSignal.any([signal, AbortSignal.timeout(700)])
  const labels = wantsText
    ? await textReader.scan(shot, scanLimit, modelConfig.textLanguage).catch(() => null)
    : null
  ensureLive(signal)
  const rows = () => (labels?.length ? groupRows(labels).map((row) => row.map(([, text]) => text)) : [])
  let state
  if (controls) {
    const { shipName, beaconOn, hasMarks, targetInFocus } = controls
    state = { world: worldNames[controls.selected], shipName, beaconOn, hasMarks, targetInFocus }
  } else {
    state = save ? { screenRows: rows() } : {}
  }
  return {
    frame: shot,
    state,
    controls,
    labels,
    evidence: task.observedEvidence ?? measureFrame(electron.nativeImage, shot),
  }
}

async function planWithReview(task, scene, run, signal, hasRetried = false) {
  const prior = completedActions.get(task.activity)
  const expected = prior && effectOf(prior.action)
  const observation =
    expected && describeStep({ action: prior.action, effect: expected, before: prior.scene, current: scene })
  const plan = (callSignal, note) => run(note ? { ...task, stepNote: note } : task, scene.frame, callSignal)
  const visible = {
    ...scene.state,
    ...(prior && { latestAction: prior.action.name }),
    ...(desktopControl && { screenAttached: true }),
  }
  const quick = task.config.pace === 'fast' && !task.config.readText
  // A late UI update may settle a contradiction. Re-read the screen and, if it changed,
  // plan again on the new frame with a reviewer and risk check bound to it.
  const retry = async (callSignal, note) => {
    const next = { ...task, actedAt: performance.now(), stepNote: note }
    const shot = await observeDesktop(next, callSignal, quick)
    ensureLive(callSignal)
    if (shot === scene.frame) return
    next.followFrame(shot, quick)
    const updated = await judgeScene(next, shot, callSignal)
    judgedScenes.set(task.activity, updated)
    next.controls = updated.controls ?? undefined
    attachReview(next, shot)
    return planWithReview(next, updated, run, callSignal, true)
  }
  return planWithOutcomeCheck({
    verifier: judgeVerifier,
    task,
    visibleState: visible,
    image: scene.frame,
    plan,
    signal,
    outcome: prior && { observation, effect: expected, retry, retried: hasRetried },
  })
}

// Spoken request: settle the previous step, then wait for the speaker to finish a clause.
async function followSpeech(task, signal) {
  const { flow } = task
  let sample
  if (flow.issued) {
    const controls = desktopControl ? null : await askPage('controls', null, signal)
    flow.stepDone(task.history.at(-1), controls)
  }
  const lastWasClick = task.history.at(-1)?.name === 'click'
  const checkWhileSpeaking = lastWasClick && task.earlierEvidence && !flow.ended && flow.index >= flow.ready
  if (checkWhileSpeaking) {
    // Verify the last click while the next clause is still being said. After a long
    // pause the next proposal needs a frame of its own anyway.
    const began = performance.now()
    const looking = observeDesktop(task, signal, true).then((frame) => {
      ensureLive(signal)
      flow.noteFrame(task.actedAt, signal)
      return frame
    })
    const [frame] = await Promise.all([looking, flow.wait(signal)])
    ensureLive(signal)
    if (performance.now() - began <= 110) sample = frame
  } else {
    await flow.wait(signal)
  }
  if (flow.closingText) task.adoptGoal(flow.closingText)
  if (flow.tail) {
    const { goal, offset } = flow.tail
    task = { ...task, goal, rounds: task.rounds - offset, history: task.history.slice(offset) }
  }
  return { task, sample }
}

// What the outcome check may be told when only text (controls or screen rows) is known.
function textState(controls, labels) {
  if (controls) {
    const { shipName, beaconOn, hasMarks } = controls
    return { world: worldNames[controls.selected], shipName, beaconOn, hasMarks }
  }
  if (!labels?.length) return null
  return { screenRows: groupRows(labels).map((row) => row.map(([, text]) => text)) }
}

// Planning from text alone (no screenshot goes to the model).
async function planByText(task, signal, provider, early, began) {
  const scene = await readTextScene(signal, task)
  const { controls, labels } = scene
  ensureLive(signal)
  const confirmed = early?.confirm(task.goal, controls)
  if (confirmed) return confirmed
  const prepared = await usableDraft(task)?.match(task.goal, scene, signal)
  ensureLive(signal)
  if (prepared) return prepared
  let completion
  if (controls && !task.config.marksOnly && typeof task.goal === 'string') {
    if (!sandboxStarts.has(task.activity)) sandboxStarts.set(task.activity, controls)
    completion = flightGoal(task.goal, sandboxStarts.get(task.activity))
  }
  logTiming(desktopControl ? 'screenAndOcr' : 'controls', began)
  const inferStart = performance.now()
  const plan = (callSignal) => planFromText(provider, { ...task, controls, completion }, labels, callSignal)
  const checked = task.config.confirmGoal && outcomeVerifier
  const actions = checked
    ? await planWithOutcomeCheck({
        verifier: outcomeVerifier,
        task,
        visibleState: textState(controls, labels),
        localDone: completion ? flightGoalMet(completion, controls) : undefined,
        plan,
        signal,
      })
    : await plan(signal)
  logTiming('inference', inferStart)
  return actions
}

// True when the screen at `current` shows the clicked spot changed, and did not change in
// the frame before it either (so the change is settled, not mid-repaint).
function settledChange(task, current, action, options) {
  return (
    Boolean(current) &&
    compareFrames(task.earlierEvidence, current, action, options).relevant &&
    !compareFrames(task.observedEvidence, current, action, options).relevant
  )
}

// A chosen list entry was verified by the judge; also require the list to have changed.
async function finishSelectionCheck(task, shot, signal) {
  const action = task.history.at(-1)
  const holds = await listSelectionHolds(judge, {
    label: task.verifySelection,
    action,
    signal,
    activity: task.activity,
    frame: findSelectedPanels(
      electron.nativeImage,
      completedActions.get(task.activity)?.scene?.frame,
      shot,
      action,
    ),
  })
  if (!holds) throw Error('Could not confirm a change at the target. Check the screen.')
  const current = targetIndex.frameSummary(await recentFrame(signal, true, performance.now()))
  ensureLive(signal)
  if (!settledChange(task, current, action, { listMayChange: true })) throw new OutdatedPlan('settling')
  return [{ name: 'done', text: 'Checked the selection and the list change.' }]
}

// Literal "click N times" requests have no business outcome to check: wait for a
// driver receipt and two matching observations, never ask for yet another click.
async function finishLiteralClicks(task, count, signal) {
  const began = performance.now()
  await pause(56, signal)
  const newest = targetIndex.frameSummary(await recentFrame(signal, true, began))
  ensureLive(signal)
  if (!settledChange(task, newest, task.history.at(-1))) throw new OutdatedPlan('settling')
  return [{ name: 'done', text: `Clicked ${count} times as requested. The screen updated.` }]
}

// A single spoken click can be acknowledged on its own once the driver has dispatched it and
// the area around it kept its new look. A repaint alone never implies "sent" or "saved".
async function acknowledgeSingleClick(task, shot, signal) {
  const began = performance.now()
  await pause(54, signal)
  const stable = await recentFrame(signal, true, began + 36)
  ensureLive(signal)
  const point = task.history[0]
  const later = measureFrame(electron.nativeImage, stable)
  const changedNow = compareFrames(task.earlierEvidence, later, point).target
  const changedBefore = compareFrames(measureFrame(electron.nativeImage, shot), later, point).target
  if (!changedNow || changedBefore) return null
  logTiming('targetConfirmed', began)
  return [{ name: 'done', text: 'Clicked. The target area changed.' }]
}

async function planStep(task, signal) {
  const { flow } = task
  let feedback
  if (flow) {
    const followed = await followSpeech(task, signal)
    task = followed.task
    feedback = followed.sample
  }
  const started = performance.now()
  const early =
    !desktopControl && task.history.length === 1 && task.history[0].name === 'click'
      ? usableDraft(task, 2)
      : null
  const provider = resolvePlanner(modelConfig, task.config.plannerSlot)
  if (task.config.mode === 'vision' && provider.withoutImages) {
    return planByText(task, signal, provider, early, started)
  }
  const quick = task.config.pace === 'fast' && !task.config.readText
  const shot = feedback ?? (await observeDesktop(task, signal, quick))
  logTiming('capture', started)
  ensureLive(signal)
  task.followFrame(shot, quick)
  const index = task.history.length
  if (task.verifySelection) return finishSelectionCheck(task, shot, signal)

  const previous = completedActions.get(task.activity)?.scene?.literalIndex
  const units =
    desktopControl && (!index || previous === index - 1) && !mustSave(task.goal) && namedClicks(task)
  if (units && index === units.length && task.earlierEvidence) return finishLiteralClicks(task, index, signal)

  const unit = units?.[index]
  const step = unit && { ...task, goal: unit.goal, unit: true, streamLabel: true, rounds: 1, history: [] }
  const marked = step && labelStep(step, unit, shot)
  const scene = task.config.usesJudge ? await judgeScene(task, shot, signal, !!step?.landmarks) : null
  if (scene) judgedScenes.set(task.activity, scene)
  if (step?.landmarks) {
    scene.literalIndex = index
    // Two readers: the planner gets the numbered picture, the judge the untouched screenshot.
    const limit = AbortSignal.any([signal, AbortSignal.timeout(700)])
    step.tagLabels = textReader.scan(shot, limit, modelConfig.textLanguage).catch(() => null)
    attachReview(step, shot, signal, marked)
    const run = planWithVision(task.config.plannerSlot, provider)
    logTiming('numberedStep', started)
    return task.useEarlyActions(
      (onEarlyAction, round) => run({ ...step, onEarlyAction }, marked, round),
      signal,
    )
  }
  const spoken = spokenLabel(task.goal)
  const singleClick =
    flow?.isSingleStep &&
    task.targetUpdated &&
    task.history.length === 1 &&
    task.history[0].name === 'click' &&
    spoken?.gesture === 'click' &&
    !spoken.desired &&
    !task.config.instructions
  if (singleClick) {
    const done = await acknowledgeSingleClick(task, shot, signal)
    if (done) return done
  }
  if (flow && !flow.tail && (!flow.ended || flow.sequence)) {
    const actions = await planSpokenUnit(task, shot, signal)
    if (actions) return actions
    task = { ...task, goal: flow.tail.goal, history: [], rounds: 1 }
  }
  if (early?.expected) {
    const confirmed = early.confirm(task.goal, await askPage('controls', null, signal))
    ensureLive(signal)
    if (confirmed) return confirmed
  }
  const explicitClick = task.config.usesJudge && spokenLabel(task.goal)?.gesture === 'click'
  attachReview(
    { ...task, controls: scene?.controls },
    shot,
    explicitClick && !task.history.length ? signal : undefined,
  )
  const draft = usableDraft(task)
  if (flow && task.rounds === 1 && task.config.scanAhead) {
    const hit = targetIndex.lookup(task.goal, shot)
    if (hit) {
      draft?.cancel()
      return hit.name === 'mark' ? [hit, { name: 'done', text: 'Marked' }] : [hit]
    }
  }
  if (draft?.route === 'vision') {
    const controls = desktopControl ? undefined : await askPage('controls', null, signal)
    const prepared = await draft.match(task.goal, { id: frameDigest(shot), controls }, signal)
    ensureLive(signal)
    if (prepared) return prepared
  }
  const inferStart = performance.now()
  const native = planWithVision(task.config.plannerSlot, provider)
  const plan = (request, snapshot, callSignal) =>
    request.useEarlyActions(
      (onEarlyAction, round) => native({ ...request, onEarlyAction }, snapshot, round),
      callSignal,
      !!scene && completedActions.has(task.activity),
    )
  const view = { ...task, controls: desktopControl ? undefined : (scene?.controls ?? sandboxAnchors) }
  const actions = scene ? await planWithReview(view, scene, plan, signal) : await plan(view, shot, signal)
  logTiming('inference', inferStart)
  return actions
}
const clearPreview = () => showMark({ name: 'removePreview' })

// Local watcher for the planning wait. It reuses the speech sampler when that is running,
// and each grab must start after the check, so no second video feed is opened.
function watchPlanning({ frame, compact, focusAtStart, ...rest }) {
  const first = rest.baseline ?? targetIndex.frameSummary(frame)
  return watchScreen({
    ...rest,
    focusAtStart: focusAtStart === undefined ? currentFocus() : focusAtStart,
    focus: currentFocus,
    baseline: first,
    evidence: (sample) => (sample === frame ? first : targetIndex.frameSummary(sample)),
    read: (signal) => recentFrame(signal, compact, performance.now()),
  })
}

function dropPlan(task) {
  usableDraft(task)?.cancel()
  task.flow?.dropProposal()
  judgedScenes.delete(task.activity)
  if (frameStream.active) frameStream.markStale()
  clearPreview()
}

// After an approval (which can take minutes) grab a new frame with our own marker gone and
// require the target to still be there. No video feed is started under the approval marker.
async function lookAgain(before, action, signal, condensed) {
  clearPreview()
  session.setState('thinking', 'Checking the target…', { verifyingTarget: true })
  for (const delay of [36, 115, 160]) {
    await pause(delay, signal)
    const shot = await encodeFrame(signal, condensed)
    ensureLive(signal)
    const now = measureFrame(electron.nativeImage, shot)
    if (describeTarget(before, now, action)) return
    if (timingsOn()) {
      const code =
        Number(describeTarget(before, before, action)) * 10 + Number(describeTarget(now, now, action))
      console.info('timing', 'targetCheck', code)
    }
  }
  throw new OutdatedPlan('target')
}

// Attach the text of the one on-screen label under a click point (when it is unambiguous),
// then ask the judge how risky the action is.
async function judgeAction(action, task, signal) {
  const scene = judgedScenes.get(task.activity)
  if (!scene) throw Error('No active screen. Action cancelled.')
  if (action.name === 'click' && scene.labels?.length) {
    const under = scene.labels.filter(
      (box) => Math.abs(action.x - box.x) <= box.width / 2 && Math.abs(action.y - box.y) <= box.height / 2,
    )
    if (under.length === 1) action[textTarget] = under[0].text
  }
  const risk = await (task.reviewer?.preparedRisk?.(action, scene) ??
    judgeRisk(judge, { action, scene, signal, activity: task.activity }))
  ensureLive(signal)
  if (risk !== 'low' && !action.review) {
    const note = risk === 'needs_review' ? ' · Needs approval' : ' · Risk needs review'
    action.review = judgeProvider.name + note
  }
  return action
}

// Just before acting, check that the screen still matches what was planned on.
async function recheckPlan(action, task, signal) {
  const planned = judgedScenes.get(task.activity)
  if (!planned?.evidence) return false
  const pointing = !!desktopControl && ['click', 'doubleClick', 'rightClick'].includes(action.name)
  clearPreview()
  const capture = async (ms = 0) => {
    if (ms) await pause(ms, signal)
    const shot = await encodeFrame(signal, true)
    ensureLive(signal)
    return {
      frame: shot,
      evidence: measureFrame(electron.nativeImage, shot),
      state: { screenAttached: true },
    }
  }
  return targetStillThere({
    planned,
    action,
    signal,
    confirmTarget: pointing,
    settle: pointing ? [40, 115, 160] : [0],
    capture,
    review: (current) =>
      judgeReplan(judge, { goal: task.goal, action, planned, current, signal, activity: task.activity }),
  })
}

const sessionHost = {
  timing: logTiming,
  currentFocusId: currentFocus,
  requestApproves: () => chatApproves(),
  findApp: process.platform === 'darwin' ? findApp : undefined,
  rememberPlace: async (point, signal) => cutLine(electron.nativeImage, await encodeFrame(signal), point),
  samePlace: sameLine,
  keepsGoing: () => !!desktopControl?.ownPointer,
  regainFocus: (target, signal) => desktopControl.bringBack(target, signal),
  watchPlanning,
  dropPlan,
  forget: () => textReader.clear(),
  anchors: () => (desktopControl ? null : sandboxAnchors),
  async locate(command, signal) {
    const labels = await textReader.scan(await encodeFrame(signal), signal, modelConfig.textLanguage)
    return chooseLabel(command, labels)
  },
  previewMark: (mark) => desktopControl && showMark(mark),
  removePreview: clearPreview,
  lookAgain,
  judgeAction,
  recheckPlan,
  logAction: (action, task) =>
    completedActions.set(task.activity, { action, scene: judgedScenes.get(task.activity) }),
  plan: planStep,
  focusedApp: () => desktopControl?.focusedApp() ?? '',
  // A wait ends early once the screen has changed and then stopped changing.
  async waitForScreen(ms, signal) {
    if (!desktopControl || ms < 250) return pause(ms, signal)
    const began = performance.now()
    const { early } = await settleWait({ ms, sample: () => smallFrame(signal), sleep: pause, signal })
    logTiming(early ? 'wait (settled)' : 'wait', began)
  },
  async carryOut(action, settings, signal, requireSameWindow, beforeClick) {
    const began = performance.now()
    if (!settings.desktop) {
      await askPage('perform', { action, pace: settings.pace }, signal)
    } else {
      if (!desktopControl) throw Error('Desktop control has ended.')
      clearPreview()
      await desktopControl.carryOut(action, settings, signal, requireSameWindow, beforeClick)
      if (frameStream.active) frameStream.markStale()
    }
    logTiming(action.name, began)
  },
  preview(action) {
    if (action.x == null) return
    const { x, y } = action
    showMark({
      name: 'mark',
      x,
      y,
      shape: 'circle',
      width: 42,
      height: 60,
      color: 'amber',
      label: 'Review',
      preview: true,
    })
  },
  cancel() {
    const { task } = session
    task?.flow?.cancel()
    const draft = speechTurns.current?.draft
    if (draft && task?.activity === draft.activity) draft.cancel()
    desktopControl?.release()
    clearPreview()
    notifyPage('cancel')
  },
  exit: hideBar,
}

const RUNNING_PHASES = ['thinking', 'running']
const session = new TaskSession(sessionHost, (state) => {
  speaker.onState(state, session.task)
  const busy = state.phase === 'review' || RUNNING_PHASES.includes(state.phase)
  showMark(
    busy ? { name: 'pointerState', phase: state.phase, text: state.text } : { name: 'pointer', away: true },
  )
  if (state.verifyingTarget || !RUNNING_PHASES.includes(state.phase)) frameStream.stop()
  else if (state.phase === 'thinking' && session.task?.flow) startFrameStream(speechTurns.current)
  // While a drafted proposal is waiting for its screenshot, the panel must not grow: that would
  // change the mask and discard the draft. Only the first planning status stays inline.
  const draft = desktopControl && state.phase === 'thinking' && session.task && usableDraft(session.task)
  const keepQuiet = draft?.route === 'vision' && (draft.job?.scene || session.task.flow?.lookup)
  notifyPage('state', keepQuiet ? { ...state, quietVoice: true } : state)
})

// A tiny picture of the screen, used only to notice that something changed. The bar's own
// area is marked as skipped, since it shows the progress of the steps being waited on.
async function smallFrame(signal) {
  const display = desktopControl?.display
  if (!display) return null
  const width = 320
  const height = Math.max(1, Math.round((width * display.size.height) / display.size.width))
  const sources = await electron.desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  })
  ensureLive(signal)
  const ownScreen = sources.find((s) => s.display_id === String(display.id))
  const source = ownScreen ?? (sources.length === 1 ? sources[0] : null)
  const thumb = source?.thumbnail
  if (!thumb || thumb.isEmpty()) return null
  const { width: w, height: h } = thumb.getSize()
  const ratio = w / display.bounds.width
  const bar = mainWindow.getBounds()
  // The bitmap is BGRA; the colour order is irrelevant when only comparing.
  return {
    data: thumb.toBitmap(),
    width: w,
    height: h,
    skip: {
      x: Math.floor((bar.x - display.bounds.x) * ratio) - 2,
      y: Math.floor((bar.y - display.bounds.y) * ratio) - 2,
      width: Math.ceil(bar.width * ratio) + 4,
      height: Math.ceil(bar.height * ratio) + 4,
    },
  }
}

function showMark(action) {
  if (markWindow && !markWindow.isDestroyed()) markWindow.webContents.send('mark', action)
}

// Partial speech may borrow a screen scan only when OCR was switched on. The partial
// words and their positions are never handed to a planner or to the input driver.
const speechPreview = new SpeechPreview({
  focus: () =>
    micOpen && session.config.readText && session.state.phase !== 'review' ? currentFocus() : null,
  scan: async (signal) => textReader.scan(await encodeFrame(signal), signal, modelConfig.textLanguage),
  mark: showMark,
  clear: clearPreview,
})

const sayAgain = () =>
  notifyPage('transcript', { text: 'Please say that again, or type the full request.', final: true })

// Turn what the judge heard into a route, dropping routes that make no sense right now.
function routeFromJudgement(outcome, text, final, heardTask, sinceOpened) {
  const route = judgeRoute(outcome, {
    justOpenedMic: sinceOpened <= 8000,
    saidCorrection: final && !!heardTask && /^(?:revise\s*[:：]\s*\S)/i.test(text),
  })
  const needsTask = ['revise', 'pause', 'stop', 'resume'].includes(route)
  if (needsTask && (!heardTask || heardTask !== session.task)) return 'unknown'
  if (route === 'resume' && session.state.phase !== 'paused') return 'unknown'
  return route
}

function classifyUtterance() {
  if (!session.config.usesJudge) return null
  const id = `utterance-${++speechId}`
  const began = performance.now()
  const heardTask = session.task
  const sinceOpened = Math.round(began - micOpenedAt)
  micOpenedAt = -Infinity
  return async (text, final, signal, activity, hearDraft) => {
    const captured = Math.round(performance.now() - began)
    if (!final) {
      // Partials still change; give them a moment. Local previews and stop words must keep
      // working without the remote service.
      if (trailingOff(text) || negated(text)) return 'unknown'
      await pause(120, signal)
    }
    const input = describeSpeech({
      id,
      text,
      final,
      captured,
      sinceOpened,
      wholeText: hearDraft?.(),
      decision: Math.round(performance.now() - began),
      task: heardTask === session.task ? heardTask : null,
      phase: session.state.phase,
    })
    const outcome = await judgeSpeech(judge, input, signal, activity)
    return routeFromJudgement(outcome, text, final, heardTask, sinceOpened)
  }
}

// While the person is still speaking, plan the next clause of a stepwise request on a frame
// that was already captured. Returns { hash, proposal, reviewer } or nothing.
async function proposeClauseEarly(spokenTurn, step, signal, after) {
  const settings = session.config
  if (!desktopControl || settings.marksOnly || settings.plannerSlot !== 'deepseek' || step.desired) return
  const rolling = after !== undefined
  if (rolling) {
    if (!frameStream.active || session.task?.flow !== spokenTurn.flow) return
    await frameStream.read(signal, { after, maxAge: 110 })
    ensureLive(signal)
    const flow = session.task?.flow
    if (flow !== spokenTurn.flow || spokenTurn.flow.closed || spokenTurn.flow.hold) return
  } else if (spokenTurn.draft.spent || session.task) {
    return
  }
  const latest = frameStream.latest({ after, maxAge: rolling ? 110 : 800 })
  if (!latest || latest.focus !== spokenTurn.flow.origin) return
  if (settings.scanAhead && targetIndex.fitsFrame(step.goal, latest.frame)) return
  const draft = voiceDraft(settings, step.goal, spokenTurn.draft.activity, { memory: [], unit: true })
  const shot = labelStep(draft, step, latest.frame)
  if (!draft.landmarks) return
  if (rolling) {
    logTiming('rollingStart', spokenTurn.start)
    spokenTurn.flow.stage('preparing')
  } else {
    spokenTurn.draft.spent = true
  }
  const plan = planWithVision(settings.plannerSlot, resolvePlanner(modelConfig, settings.plannerSlot))
  let reviewer = false
  if (settings.clickCheck === 'dual') {
    const visual = createVisualReviewer(plan, draft, shot, settings.usesJudge ? undefined : signal, logTiming)
    reviewer = settings.usesJudge
      ? createClickReviewer(judge, draft, latest.frame, undefined, visual, undefined, signal, logTiming)
      : visual
  }
  const limit = rolling ? AbortSignal.any([signal, AbortSignal.timeout(2200)]) : signal
  const proposal = plan(draft, shot, limit).then(
    (actions) => ({ actions }),
    (error) => ({ error }),
  )
  return { hash: latest.hash, proposal, reviewer }
}

function createSteps(spokenTurn) {
  const settings = session.config
  if (!settings.stepwise || !spokenTurn.draft || (settings.usesJudge && session.task)) return
  startFrameStream(spokenTurn)
  return new SpokenSteps({
    config: settings,
    focus: () => (desktopControl ? currentFocus() : 'canvas'),
    mayLocate: (step) => {
      const latest = frameStream.latest({ maxAge: 900 })
      return latest && targetIndex.fitsFrame(step.goal, latest.frame)
    },
    timing: logTiming,
    captureNow: (after) => frameStream.captureNow({ after, maxAge: 110 }),
    prepare: (step, signal, after) => proposeClauseEarly(spokenTurn, step, signal, after),
    start(text) {
      if (spokenTurn !== speechTurns.current || !micOpen || spokenTurn.committed) {
        return spokenTurn.flow.cancel()
      }
      spokenTurn.draft.cancel()
      session.startTask(text, { voice: true, hearingVoice: spokenTurn.draft.activity, flow: spokenTurn.flow })
    },
    stop: () => session.stopTask('Your instruction changed. Check the steps already taken.'),
    stage: (value) => notifyPage('voiceStage', value),
  })
}

function submitSpeech(text, route) {
  if (route === 'pause') return session.handOver('Paused by voice')
  if (route === 'stop') return session.stopTask()
  if (route === 'resume') return session.continueTask()
  if (route === 'unknown') {
    notifyPage('voiceStage', '')
    return sayAgain()
  }
  const { draft, flow } = speechTurns.current ?? {}
  const outcome = session.startTask(flow?.closingText || text, {
    voice: true,
    hearingVoice: draft?.activity,
    flow,
    route,
  })
  if (draft && session.task?.activity !== draft.activity) draft.cancel()
  return outcome
}

const speechTurns = new SpeechTurns({
  preview: speechPreview,
  prepare: planDuringSpeech,
  holdVoice: (holder) => session.holdForVoice(holder),
  // Background video or another voice in the room must not end a running task, so in that case
  // only a plain stop, or a request that starts with the assistant's name, is heard.
  busy: () => !!desktopControl?.ownPointer && !session.config.usesJudge && !!session.controller,
  classify: classifyUtterance,
  createSteps,
  incomplete: (spokenTurn) => {
    if (spokenTurn.assess) sayAgain()
    else session.stopTask('The request is incomplete. Please say the full command.')
  },
  timing: logTiming,
  takeover: () => session.handOver('Listening for a new request'),
  transcript: (text, final) => notifyPage('transcript', { text, final }),
  submit: submitSpeech,
  stop: () => session.stopTask(),
})

function closeMic() {
  targetIndex.clear()
  frameStream.stop()
  if (session.task?.flow && session.controller) session.stopTask()
  speechTurns.reset()
  micOpen = false
  micOpenedAt = -Infinity
  voiceDetector = null
  ++micSession
  transcriber.stop()
  notifyPage('endMic')
}

// Throw away any speech in flight. A local decoder may still hold queued audio
// that would otherwise surface as the first partial of the next request.
function dropPendingSpeech() {
  if (micOpen) return closeMic()
  targetIndex.clear()
  frameStream.stop()
  speechTurns.reset()
}

function releaseDesktop() {
  closeMic()
  transcriber.close()
  session.forgetHistory()
  desktopControl?.close()
  desktopControl = null
  if (markWindow && !markWindow.isDestroyed()) markWindow.destroy()
  markWindow = null
}

// The person already agreed to these settings in this run, for this exact
// connection, so the shortcut can bring the bar straight back.
async function reopenBar() {
  if (lastDesktop && !desktopControl && !areaPicker) {
    try {
      await applySettings(lastDesktop)
    } catch (error) {
      lastDesktop = null
      notifyPage('error', error.message)
    }
  }
  if (mainWindow.isDestroyed()) return
  mainWindow.show()
  mainWindow.focus()
}

function leaveDesktop() {
  if (desktopControl) {
    applySettings({ ...defaultSettings }).catch((error) => notifyPage('error', error.message))
  } else {
    releaseDesktop()
    session.config = { ...defaultSettings }
    notifyPage('configured', session.config)
    mainWindow.hide()
  }
}

// Put the bar away. Control is released first, so nothing acts while it is hidden.
function hideBar() {
  mainWindow.hide()
  leaveDesktop()
}

// The link lets the Claude app look at the screen and act through this bar.
// It is off until the person turns it on, and every run gets a new token.
const linkChoiceFile = () => join(app.getPath('userData'), 'claude-link')
let linkToken = ''
// A second choice, also off at first: the person's own request counts as Approve.
const chatChoiceFile = () => join(app.getPath('userData'), 'claude-chat-approves')
const chatApproves = () => existsSync(chatChoiceFile())

// Someone away from the computer cannot unlock it. This third choice, off at
// first, keeps the display on while Spacedive runs, so the screen saver and the
// lock that follows it do not start. Locking by hand still works.
const quietChoiceFile = () => join(app.getPath('userData'), 'quiet-voice')
const voiceChoiceFile = () => join(app.getPath('userData'), 'spoken-voice')
const awakeChoiceFile = () => join(app.getPath('userData'), 'stay-awake')
let awakeId = null
function setStayAwake(on) {
  if (on && awakeId === null) awakeId = powerSaveBlocker.start('prevent-display-sleep')
  else if (!on && awakeId !== null) {
    powerSaveBlocker.stop(awakeId)
    awakeId = null
  }
  if (on) writeFileSync(awakeChoiceFile(), '')
  else rmSync(awakeChoiceFile(), { force: true })
  return awakeId !== null
}

function requireUnlocked() {
  // Electron only notices a lock that happens while it runs. On macOS the lock
  // screen is also the app in front.
  const front = desktopControl?.driver.foreground()
  const atLockScreen = front && desktopControl.driver.appId?.(front) === 'com.apple.loginwindow'
  if (atLockScreen || powerMonitor.getSystemIdleState(1) === 'locked')
    throw Error('The screen is locked. Only the person can unlock this computer. Tell them.')
}

// The chat app of the AI can come to the front while it reads the result of
// the last steps. The next steps then go back to the app they worked in, so a
// click or text never lands in the chat by mistake.
const chatApps = new Set([
  'com.anthropic.claudefordesktop',
  'com.openai.chat',
  'com.openai.codex',
  'com.todesktop.230313mzl4w4u92',
])
let workedIn = null
const isChatApp = (driver, pid) => chatApps.has(driver.appId(pid))

async function returnToWork(actions) {
  const driver = desktopControl?.driver
  const first = actions.find(({ name }) => !screenOnly.has(name) && name !== 'wait')
  if (!driver || !first || first.name === 'openApp' || !workedIn) return
  const front = driver.foreground()
  if (!front || front === workedIn.pid || Date.now() - workedIn.at > 120_000 || !isChatApp(driver, front))
    return
  try {
    driver.activate(workedIn.pid)
  } catch {
    return
  }
  for (let i = 0; i < 20 && driver.foreground() !== workedIn.pid; i++) await pause(25)
}

function rememberWork() {
  const driver = desktopControl?.driver
  const front = driver?.foreground()
  if (front && !isChatApp(driver, front)) workedIn = { pid: front, at: Date.now() }
}

async function openBridge(port, token) {
  const notReady =
    'Spacedive is open but not ready yet. Ask the person to finish setup in the Spacedive window, or to press Control Space.'
  const barIsUp = (needsMarks) => desktopControl && (!needsMarks || (markWindow && !markWindow.isDestroyed()))
  const missingMacAccess = () =>
    [
      systemPreferences.getMediaAccessStatus('screen') !== 'granted' && 'Screen Recording',
      !systemPreferences.isTrustedAccessibilityClient(false) && 'Accessibility',
    ].filter(Boolean)
  // When the person has agreed to desktop control earlier, a request from the AI app
  // can bring the bar back itself. Just after launch, setup may need a moment to resume.
  const ready = async (needsMarks = false) => {
    for (let elapsed = 0; elapsed <= 8000; elapsed += 250) {
      if (barIsUp(needsMarks)) return
      if (lastDesktop && !desktopControl && !areaPicker) await applySettings(lastDesktop).catch(() => {})
      else await sleep(250)
      if (!lastDesktop && elapsed > 1500 && !mainWindow.isVisible()) break
    }
    // Name exactly what is missing so the AI app can pass it on to the person.
    const missing = process.platform === 'darwin' ? missingMacAccess() : []
    if (missing.length) {
      throw Error(
        `Spacedive is open, but macOS does not allow ${missing.join(' and ')} yet. Ask the person to press Allow everything in the Spacedive window and turn on Spacedive there. Only they can do this.`,
      )
    }
    throw Error(notReady)
  }
  mcpBridge = await openMcpBridge({
    port,
    token,
    status: () => {
      const { marksOnly } = session.config
      return { desktop: !!desktopControl, marksOnly, phase: session.state.phase }
    },
    observe: async (signal) => {
      await ready()
      requireUnlocked()
      return captureScreen(electron, desktopControl, mainWindow, session.config.areaBounds, signal)
    },
    annotate: async (action) => {
      await ready(true)
      showMark(action)
    },
    act: async (actions, goal, repeat, agreed) => {
      await ready()
      requireUnlocked()
      dropPendingSpeech()
      await returnToWork(actions)
      try {
        return await settledState(session.startActions(actions, goal, repeat, agreed && chatApproves()))
      } finally {
        rememberWork()
      }
    },
    submit: async (command) => {
      await ready()
      requireUnlocked()
      dropPendingSpeech()
      return await settledState(session.startLocalCommand(command))
    },
    say: (line) => speaker.say(line),
    stop: (options) => {
      closeMic()
      session.stopTask()
      if (options.clear) showMark({ name: 'clear' })
    },
  })
}

// Reply once the actions finish, or after 40 s. A person still weighing an approval is
// reported in that state, and the approval stays open.
async function settledState(run) {
  const timeout = AbortSignal.timeout(40_000)
  await Promise.race([run, new Promise((done) => timeout.addEventListener('abort', done, { once: true }))])
  const { phase, text } = session.state
  return { phase, text }
}

async function setClaudeLink(on) {
  if (on && !mcpBridge) {
    linkToken = randomBytes(32).toString('hex')
    await openBridge(0, linkToken)
    writeLink({ port: mcpBridge.port, token: linkToken })
  } else if (!on && linkToken) closeLink()
  if (on) writeFileSync(linkChoiceFile(), '')
  else rmSync(linkChoiceFile(), { force: true })
}

function closeLink() {
  removeLink(linkToken)
  mcpBridge?.server.closeAllConnections?.()
  mcpBridge?.close()
  mcpBridge = undefined
  linkToken = ''
}

function reportFault(reason) {
  closeMic()
  session.stopTask(reason)
  notifyPage('error', reason)
}

async function pickArea() {
  if (areaPicker) return
  closeMic()
  session.handOver()
  const display = screen.getPrimaryDisplay()
  const pickerWindow = (areaPicker = ghostWindow({
    ...display.bounds,
    show: false,
    resizable: false,
    webPreferences: secureWebPreferences('area-preload.cjs'),
  }))
  lockNavigation(pickerWindow)
  pickerWindow.setAlwaysOnTop(true, 'screen-saver')
  const outcome = Promise.withResolvers()
  const fromPicker = (event) =>
    event.sender === pickerWindow.webContents && event.senderFrame === pickerWindow.webContents.mainFrame
  const onChosen = (event, chosen) => {
    if (!fromPicker(event)) return
    if (chosen && screen.getPrimaryDisplay().id === display.id) {
      try {
        cropToArea(display.bounds, chosen)
        const { width, height } = display.bounds
        outcome.resolve({
          ...chosen,
          displayId: display.id,
          scale: display.scaleFactor,
          screenWidth: width,
          screenHeight: height,
        })
      } catch {
        outcome.resolve(null)
      }
    }
    pickerWindow.destroy()
  }
  ipcMain.on('selection', onChosen)
  pickerWindow.once('closed', () => {
    ipcMain.off('selection', onChosen)
    areaPicker = null
    outcome.resolve(null)
    if (!mainWindow.isDestroyed()) mainWindow.show()
  })
  pickerWindow.webContents.on('render-process-gone', () => pickerWindow.destroy())
  try {
    await pickerWindow.loadFile(join(appRoot, 'ui/select.html'))
    if (!pickerWindow.isDestroyed()) {
      mainWindow.hide()
      pickerWindow.show()
      pickerWindow.focus()
    }
    return await outcome.promise
  } finally {
    if (!pickerWindow.isDestroyed()) pickerWindow.destroy()
  }
}

// The bar stays where the person drops it, on any display, also after a restart.
// Saved: the middle of the bar and the edge it grows from. In the upper half of a
// display it grows down from its top, in the lower half up from its bottom.
const barPlaceFile = () => join(app.getPath('userData'), 'bar-place.json')
let barPlace, barSnap, barPlaced, barUp
let barSize = { width: 600, height: 88 }

function readBarPlace() {
  try {
    const saved = JSON.parse(readFileSync(barPlaceFile(), 'utf8'))
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y))
      return { x: saved.x, y: saved.y, up: saved.up === true }
  } catch {
    // No place saved yet: start at the top in the middle.
  }
  const { workArea } = screen.getPrimaryDisplay()
  return { x: workArea.x + workArea.width / 2, y: workArea.y + 8, up: false }
}

function placeBar(wanted, height) {
  barSize = { width: wanted, height }
  barPlace ??= readBarPlace()
  const point = { x: Math.round(barPlace.x), y: Math.round(barPlace.y) }
  const { workArea } = screen.getDisplayNearestPoint(point)
  const width = Math.min(wanted, workArea.width)
  height = Math.min(workArea.height, height)
  const fit = (value, low, high) => Math.round(Math.min(Math.max(value, low), Math.max(low, high)))
  const next = {
    x: fit(barPlace.x - width / 2, workArea.x, workArea.x + workArea.width - width),
    y: fit(barPlace.up ? barPlace.y - height : barPlace.y, workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  }
  if (barUp !== barPlace.up) notifyPage('barUp', (barUp = barPlace.up))
  barPlaced = next
  const now = mainWindow.getBounds()
  if (Object.keys(next).some((key) => next[key] !== now[key])) mainWindow.setBounds(next)
}

// A drag ends when the bar has not moved for a moment. Moves the app makes itself
// (growing, shrinking, folding) are not drags and change nothing that is saved.
function barMoved() {
  clearTimeout(barSnap)
  barSnap = setTimeout(() => {
    if (!desktopControl || mainWindow.isDestroyed()) return
    const now = mainWindow.getBounds()
    if (barPlaced && now.x === barPlaced.x && now.y === barPlaced.y) return
    const middle = { x: now.x + now.width / 2, y: now.y + now.height / 2 }
    const { workArea } = screen.getDisplayNearestPoint({ x: Math.round(middle.x), y: Math.round(middle.y) })
    const up = middle.y > workArea.y + workArea.height / 2
    barPlace = { x: middle.x, y: up ? now.y + now.height : now.y, up }
    try {
      writeFileSync(barPlaceFile(), JSON.stringify(barPlace))
    } catch {
      // The place is only a preference. The bar still works without it.
    }
    placeBar(barSize.width, barSize.height)
  }, 450)
}

function showBar() {
  mainWindow.setMinimumSize(200, 60)
  mainWindow.setResizable(false)
  mainWindow.setAlwaysOnTop(true, 'floating')
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  placeBar(600, 88)
  markWindow = ghostWindow({
    ...desktopControl.area,
    focusable: false,
    show: false,
    webPreferences: secureWebPreferences('marks-preload.cjs'),
  })
  lockNavigation(markWindow)
  markWindow.setIgnoreMouseEvents(true, { forward: true })
  markWindow.setAlwaysOnTop(true, 'pop-up-menu')
  markWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  markWindow.loadFile(join(appRoot, 'ui/overlay.html')).then(() => markWindow?.showInactive())
}

// Back to the normal, centered app window (as opposed to the floating bar).
function showWindow() {
  const free = screen.getPrimaryDisplay().workArea
  const size = { width: Math.min(1120, free.width), height: Math.min(820, free.height) }
  const centered = (start, room, used) => start + Math.round((room - used) / 2)
  mainWindow.setAlwaysOnTop(false)
  mainWindow.setVisibleOnAllWorkspaces(false)
  mainWindow.setResizable(true)
  mainWindow.setMinimumSize(Math.min(680, size.width), Math.min(620, size.height))
  mainWindow.setBounds({
    x: centered(free.x, free.width, size.width),
    y: centered(free.y, free.height, size.height),
    ...size,
  })
}

function openAppByName(name) {
  if (process.platform !== 'darwin')
    throw Error('Opening an app by name works on macOS only. Click its icon instead.')
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/open', ['-a', name], { timeout: 8000 }, (error) =>
      error ? reject(Error(`Could not find or open ${name}.`)) : resolve(),
    )
  })
}

async function applySettings(options, notify = true) {
  const settings = resolveSettings(options, modelConfig, !!outcomeVerifier, !!judge)
  if (settings.clickCheck === 'dual' && startupConfig.clickJudge === 'jev' && !judgeProvider)
    throw Error('Set TYPESAFE_API_KEY or JEV_API_KEY, then restart.')
  if (
    settings.clickCheck === 'dual' &&
    !settings.marksOnly &&
    !judgeProvider &&
    startupConfig.clickJudge !== 'planner' &&
    !(startupConfig.clickJudge === 'valen' && !startupConfig.valenAddress)
  )
    throw Error(
      'The decision service for Dual mode is not fully configured. Check SPACEDIVE_CLICK_JUDGE, the endpoint and the key.',
    )
  const { areaBounds } = settings
  if (areaBounds) {
    const primary = screen.getPrimaryDisplay()
    const { width, height } = primary.bounds
    const sameScreen =
      primary.id === areaBounds.displayId &&
      primary.scaleFactor === areaBounds.scale &&
      width === areaBounds.screenWidth &&
      height === areaBounds.screenHeight
    if (!sameScreen) throw Error('Select a screen area again.')
    cropToArea(primary.bounds, areaBounds)
  }
  const onDesktop = !!desktopControl
  releaseDesktop()
  try {
    if (settings.desktop) {
      desktopControl = new DesktopControl(electron, mainWindow, {
        areaBounds,
        overlay: showMark,
        locate: sessionHost.locate,
        openApp: openAppByName,
        escape: () => {
          if (areaPicker) return
          closeMic()
          session.pressEscape()
        },
        user: (touch) => {
          const { onPanel, focusSwitched, acting } = touch
          const turn = speechTurns.current
          const speaking = speechTurns.fromAudio || (turn && !turn.committed)
          if (!focusSwitched && !acting) {
            // Looking, thinking and waiting need no mouse, so a move stops nothing; it only
            // gives a running countdown back to the person.
            if (!onPanel) session.stopCountdown()
            return
          }
          // Picking a window before speaking must keep the microphone on.
          if (!session.controller && !speaking) return
          if (!onPanel && (focusSwitched || speaking)) dropPendingSpeech()
          session.handOver()
        },
        fault: (reason) => {
          leaveDesktop()
          notifyPage('error', reason)
        },
      })
      showBar()
    } else if (onDesktop) showWindow()
    session.config = settings
    if (settings.desktop) lastDesktop = { ...options }
  } catch (error) {
    releaseDesktop()
    showWindow()
    session.config = { ...defaultSettings }
    notifyPage('configured', session.config)
    throw error
  }
  if (notify) notifyPage('configured', settings)
  session.setState('idle', '')
}

// Two ways to hear: a quick pack that writes while the person speaks, and a
// larger one for almost any language that writes after a pause.
const speechChoiceFile = () => join(app.getPath('userData'), 'speech.json')
function speechChoice() {
  let saved = {}
  try {
    saved = JSON.parse(readFileSync(speechChoiceFile(), 'utf8'))
  } catch {}
  const offersMany = !!whisperPackHash && !modelConfig.speechPackPath
  const pack = saved.pack === 'many' && offersMany ? 'many' : 'quick'
  return {
    pack,
    offersMany,
    mac: !!macSpeech && !modelConfig.speechPackPath,
    language: /^[a-z]{2}$/.test(saved.language) ? saved.language : '',
  }
}
const hasSpeech = (pack) =>
  pack === 'many'
    ? !!findWhisperPack()
    : (!!macSpeech && !modelConfig.speechPackPath) || !!findSpeechPack(modelConfig.speechPackPath)

const tellSpeech = () => {
  const speech = speechChoice()
  notifyPage('speechChanged', { speech, voice: hasSpeech(speech.pack) })
}

async function startListening() {
  if (micOpen) closeMic()
  const run = ++micSession
  const isMac = process.platform === 'darwin'
  if (isMac && !(await systemPreferences.askForMediaAccess('microphone'))) {
    throw Error('Microphone access is off. Allow it in System Settings.')
  }
  if (run !== micSession) return
  const { pack: kind, language, mac } = speechChoice()
  const withMac = kind === 'quick' && mac
  if (!hasSpeech(kind)) throw Error('Download speech in Settings first.')
  const started = performance.now()
  if (session.config.earlyPlan || session.config.usesJudge) voiceDetector = new VoiceDetector(logTiming)
  transcriber = withMac ? macSpeech : packTranscriber
  transcriber.start({
    path: kind === 'quick' ? modelConfig.speechPackPath : undefined,
    kind,
    language,
    pace: session.config.pace,
    lookahead: session.config.stepwise ? 'stepwise' : session.config.earlyPlan && !session.config.readText,
    onError() {
      if (run !== micSession) return
      if (!withMac) return reportFault('The speech model could not start. Check the model files.')
      // Go on with the downloaded pack, or offer it when there is none.
      macSpeech = null
      tellSpeech()
      reportFault('The speech of this Mac stopped. Click the microphone to try again.')
    },
    onReady() {
      if (run !== micSession || !micOpen) return
      logTiming('speechReady', started)
      notifyPage('voiceReady')
    },
    onText(text, final) {
      if (run !== micSession || !micOpen || speaker.isEcho(text)) return
      voiceDetector?.transcript(final)
      // The quick pack also knows Chinese and drops into it when an accent confuses it.
      // Those characters are noise for this app, never a request.
      const cleaned = kind === 'quick' ? text.replace(/[\p{Script=Han}，。？！、；：]+/gu, ' ') : text
      const words = cleaned.trim()
      if (words) return speechTurns.local(words, final)
      if (!final) return
      const turn = speechTurns.current
      if (turn && !turn.committed) speechTurns.reset()
      notifyPage('transcript', {
        text: 'I could not make out the words. Say it again, or type it in any language.',
        final: true,
      })
    },
  })
  if (run !== micSession) return
  micOpen = true
  micOpenedAt = performance.now()
  if (session.config.scanAhead && !session.controller) void targetIndex.prepareAll()
  return 16000
}

function limitPermissions() {
  const profile = mainWindow.webContents.session
  const onlyAudio = (pageContents, permission) =>
    pageContents === mainWindow.webContents && permission === 'media' && micOpen
  profile.setPermissionCheckHandler(onlyAudio)
  profile.setPermissionRequestHandler((pageContents, permission, callback, details) => {
    callback(!!(onlyAudio(pageContents, permission) && details.mediaTypes?.every((t) => t === 'audio')))
  })
}

// The only pages the interface can open, by name.
const publicLinks = {
  website: 'https://aniklavida.com',
  github: 'https://github.com/aniklavida',
  youtube: 'https://www.youtube.com/@aniklavida',
  instagram: 'https://www.instagram.com/aniklavida/',
  facebook: 'https://www.facebook.com/aniklavida/',
  linkedin: 'https://www.linkedin.com/in/aniklavida/',
  project: 'https://github.com/aniklavida/spacedive',
  anthropicKey: 'https://platform.claude.com/settings/keys',
  openaiKey: 'https://platform.openai.com/api-keys',
  deepseekKey: 'https://platform.deepseek.com/api_keys',
  geminiKey: 'https://aistudio.google.com/apikey',
  openrouterKey: 'https://openrouter.ai/settings/keys',
  ollama: 'https://ollama.com/search?c=vision',
}

function describeApp() {
  return {
    connection: connections.status(),
    canFetchSpeech: !modelConfig.speechPackPath,
    practice: process.argv.includes('--practice'),
    mode: session.config.mode,
    settings: session.config,
    ...describePlanners(modelConfig),
    judgeInfo: judgeProvider
      ? { name: judgeProvider.name, model: judgeProvider.model, endpoint: judgeProvider.endpoint }
      : null,
    outcomeService: outcomeVerifier
      ? { name: outcomeVerifier.name, endpoint: outcomeVerifier.endpoint }
      : null,
    defaultPlanner: firstVisionSlot(modelConfig),
    voice: hasSpeech(speechChoice().pack),
    speech: speechChoice(),
    openKey: openShortcut,
    speakKey: speakShortcut,
    platform: process.platform,
    version: app.getVersion(),
    claudeLink: !!linkToken,
    chatApproves: chatApproves(),
    stayAwake: awakeId !== null,
    speaks: speaker.enabled,
    voice: speaker.voice,
    canSpeak: process.platform === 'darwin',
    listedAs: app.isPackaged ? 'Spacedive' : 'Electron',
  }
}

// Run the downloader tool as a plain Node child, so a pack arrives next to the app.
async function downloadSpeech(pack) {
  const tool = join(appRoot, 'tools', 'fetch-speech.mjs')
  fetchingSpeech = true
  try {
    const args = pack === 'many' ? [tool, '--many'] : [tool]
    await promisify(execFile)(process.execPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      timeout: 60 * 60 * 1000,
      maxBuffer: 4 << 20,
    })
    if (!hasSpeech(pack)) throw Error()
  } catch {
    throw Error('Check your connection, curl and tar, then retry.')
  } finally {
    fetchingSpeech = false
  }
}

function registerRequests() {
  let modelProbeRunning = false
  const isValid = (event) =>
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    event.senderFrame.url === pageUrl
  ipcMain.on('reply', (e, id, value) => {
    if (isValid(e)) pendingReplies.get(id)?.(value)
  })
  ipcMain.on('pcm', (e, chunk) => {
    if (!isValid(e) || !micOpen || !(chunk instanceof Float32Array) || chunk.length > 2400) return
    // Sound alone is not a request. Without a judge to sort speech from noise,
    // a running task yields to recognized words, in SpeechTurns.begin().
    if (voiceDetector?.push(chunk) && session.config.usesJudge) {
      const { task, controller: aborter } = session
      if (speechTurns.onset(() => session.task === task && session.controller === aborter))
        voiceDetector.held()
    }
    transcriber.push(chunk)
  })
  ipcMain.handle('control', async (event, op, data) => {
    if (!isValid(event)) return
    try {
      switch (op) {
        case 'describeApp':
          return describeApp()
        case 'checkHealth':
          return await checkHealth({ systemPreferences, config: modelConfig })
        case 'openAccess':
          if (
            process.platform === 'darwin' &&
            typeof data === 'string' &&
            Object.values(MAC_ACCESS_URLS).includes(data)
          ) {
            // Asking once puts the app in the list that System Settings shows.
            if (data === MAC_ACCESS_URLS.accessibility) systemPreferences.isTrustedAccessibilityClient(true)
            else if (data === MAC_ACCESS_URLS.microphone) {
              // macOS asks right here the first time. Settings are for a changed mind.
              if (await systemPreferences.askForMediaAccess('microphone')) break
            } else
              await electron.desktopCapturer
                .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
                .catch(() => {})
            await shell.openExternal(data)
          }
          break
        case 'probeModel':
          if (desktopControl || areaPicker) throw Error('Exit desktop control first.')
          if (modelProbeRunning) return 'busy'
          modelProbeRunning = true
          try {
            return await testConnection(data)
          } finally {
            modelProbeRunning = false
          }
        case 'linkModel':
        case 'unlockModel':
        case 'unlinkModel':
          if (desktopControl || areaPicker) throw Error('Exit desktop control first.')
          if (op === 'linkModel') connections.save(data)
          else if (op === 'unlockModel') connections.unlock()
          else connections.clear()
          modelConfig = connections.config
          lastDesktop = null
          await applySettings({ ...defaultSettings }, false)
          return describeApp()
        case 'fetchSpeech':
          if (areaPicker || fetchingSpeech || modelConfig.speechPackPath)
            throw Error('Check the speech pack path.')
          if (!hasSpeech(speechChoice().pack)) await downloadSpeech(speechChoice().pack)
          return describeApp()
        case 'pickArea':
          return await pickArea(data)
        case 'barSize':
          if (desktopControl && Number.isFinite(data?.height)) {
            const width = Number.isFinite(data.width)
              ? Math.min(600, Math.max(60, Math.ceil(data.width)))
              : data.small === true
                ? 300
                : 600
            placeBar(width, Math.max(76, Math.ceil(data.height)))
          }
          break
        case 'setChatApproves':
          if (data === true) writeFileSync(chatChoiceFile(), '')
          else rmSync(chatChoiceFile(), { force: true })
          return chatApproves()
        case 'setSpeech':
          if (fetchingSpeech) throw Error('One moment, the download is still running.')
          writeFileSync(speechChoiceFile(), JSON.stringify({ pack: data?.pack, language: data?.language }))
          if (micOpen) closeMic()
          return describeApp()
        case 'setSpeaks': {
          if (data === true) rmSync(quietChoiceFile(), { force: true })
          else writeFileSync(quietChoiceFile(), '')
          const on = speaker.setEnabled(data === true)
          if (on) void speaker.say('Voice is on. I am ready when you are.')
          return on
        }
        case 'setVoice': {
          const voice = speaker.setVoice(data)
          writeFileSync(voiceChoiceFile(), voice)
          void speaker.say('This is how I sound.')
          return voice
        }
        case 'setStayAwake':
          return setStayAwake(data === true)
        case 'setClaudeLink':
          await setClaudeLink(data === true)
          return !!linkToken
        case 'accountStatus':
          if (data === 'claude-code') return await claudeCodeStatus()
          if (agentPrograms.includes(data)) return await agentStatus(data)
          break
        case 'accountSignIn': {
          const isClaude = data === 'claude-code'
          if (!isClaude && !agentPrograms.includes(data)) break
          const { title, signIn, install } = isClaude
            ? { title: 'Claude', signIn: ['auth', 'login'], install: 'https://code.claude.com/docs/en/setup' }
            : describeProgram(data)
          const program = isClaude ? findClaudeCode() : findProgram(data)
          if (!program) {
            await shell.openExternal(install)
            break
          }
          const byHand = `Run “${isClaude ? 'claude' : data} ${signIn.join(' ')}” in a terminal, then come back.`
          if (process.platform !== 'darwin') throw Error(byHand)
          if (await shell.openPath(writeSignInScript(program, { name: title, command: signIn })))
            throw Error(byHand)
          break
        }
        case 'describeApps':
          return describeApps()
        case 'linkApp': {
          const linked = await linkApp(String(data))
          await setClaudeLink(true)
          return linked
        }
        case 'openLink':
          if (typeof data === 'string' && Object.hasOwn(publicLinks, data))
            await shell.openExternal(publicLinks[data])
          break
        case 'sandboxMoved':
          sandboxAnchors = data
          break
        case 'applySettings':
          await applySettings(data)
          break
        case 'runCommand':
          if (typeof data === 'string') {
            dropPendingSpeech()
            session.startTask(data)
          }
          break
        case 'clearMarks':
          showMark({ name: 'clear' })
          break
        case 'stopTask':
          closeMic()
          session.stopTask()
          showMark({ name: 'clear' })
          break
        case 'pressEscape':
          // On the desktop, Escape is caught by the hardware poll instead.
          if (!desktopControl) {
            closeMic()
            session.pressEscape()
          }
          break
        case 'leaveDesktop':
          leaveDesktop()
          mainWindow.show()
          break
        case 'hideBar':
          hideBar()
          break
        case 'setMic':
          if (data === true) return await startListening()
          closeMic()
          break
        case 'answerReview':
          session.answerReview(data.id, data.accept === true)
          break
        case 'pauseTask':
          dropPendingSpeech()
          session.handOver()
          break
        case 'continueTask':
          dropPendingSpeech()
          session.continueTask()
          break
        case 'reportFault':
          reportFault(String(data).slice(0, 180))
          break
        case 'forgetHistory':
          closeMic()
          session.forgetHistory()
          break
        case 'quitApp':
          app.quit()
          break
        case 'hideWindow':
          if (!desktopControl) mainWindow.minimize()
          break
        case 'zoomWindow':
          if (!desktopControl) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize()
          break
      }
    } catch (error) {
      return { error: error.message }
    }
  })
}

app.whenReady().then(async () => {
  connections = createConnectionStore({
    safeStorage: electron.safeStorage,
    directory: app.getPath('userData'),
    base: startupConfig,
  })
  modelConfig = connections.config
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  )
  mainWindow = ghostWindow({
    icon: join(appRoot, 'assets/icon.png'),
    width: 1120,
    height: 820,
    skipTaskbar: false,
    enableLargerThanScreen: false,
    show: false,
    webPreferences: secureWebPreferences('app-preload.cjs'),
  })
  lockNavigation(mainWindow)
  showWindow()
  limitPermissions()
  registerRequests()
  // Take the first key combination of each list that nobody else has claimed.
  const claimFirst = (combos, handler) =>
    combos.find((combo) => globalShortcut.register(combo, handler)) ?? ''
  openShortcut = claimFirst(['Control+Space', 'Control+Shift+Space'], () => {
    if (mainWindow.isVisible()) hideBar()
    else reopenBar()
  })
  speakShortcut = claimFirst(['Alt+Space', 'Alt+Shift+Space'], () => {
    if (!mainWindow || mainWindow.isDestroyed() || areaPicker) return
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
    notifyPage('voiceToggle')
  })
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && (input.meta || input.control) && input.key.toLowerCase() === 'q')
      app.quit()
  })
  mainWindow.webContents.on('render-process-gone', () => app.quit())
  mainWindow.on('close', () => {
    areaPicker?.destroy()
    releaseDesktop()
  })
  mainWindow.on('move', barMoved)
  app.on('activate', () => mainWindow.isVisible() || reopenBar())
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, () => {
      areaPicker?.destroy()
      if (desktopControl) leaveDesktop()
    })
  }
  if (existsSync(awakeChoiceFile())) setStayAwake(true)
  speaker.setEnabled(process.platform === 'darwin' && !existsSync(quietChoiceFile()))
  try {
    speaker.setVoice(readFileSync(voiceChoiceFile(), 'utf8').trim())
  } catch {
    // No voice chosen yet: the Siri voice.
  }
  powerMonitor.on('suspend', () => {
    if (desktopControl) leaveDesktop()
    else {
      session.stopTask()
      closeMic()
    }
  })
  // Compiled on the first start, which takes a few seconds. Never in the way.
  void prepareMacSpeech().then((program) => {
    if (!program) return
    macSpeech = new MacSpeech(program)
    tellSpeech()
  })
  // The link opens before the page, so setup knows at once that the AI app is
  // connected and can resume by itself.
  try {
    if (process.env.SPACEDIVE_MCP_PORT && process.env.SPACEDIVE_MCP_TOKEN?.trim())
      await openBridge(Number(process.env.SPACEDIVE_MCP_PORT), process.env.SPACEDIVE_MCP_TOKEN)
    else if (existsSync(linkChoiceFile())) await setClaudeLink(true)
  } catch (error) {
    console.error('[spacedive] MCP bridge failed to start:', error?.message || error)
  }
  await mainWindow.loadFile(pageFile)
  mainWindow.show()
})
app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => {
  if (linkToken) closeLink()
  mcpBridge?.close()
  claudeCode.close()
  globalShortcut.unregisterAll()
})
