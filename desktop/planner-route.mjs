import { firstVisionSlot, resolvePlanner } from './model-config.mjs'
import { planWithResponses } from './responses-model.mjs'
import { planWithValen } from './valen.mjs'
import { planWithClaude } from './claude.mjs'
import { claudeCode } from './claude-code.mjs'
import { createAgentProgram } from './agent-programs.mjs'
import { planWithCompatibleModel } from './compatible-model.mjs'
import { planWithDeepSeek } from './deepseek.mjs'
import { spokenLabel } from './spoken-command.mjs'
import { allowsStepwise } from './spoken-steps.mjs'

const visionPlanners = new Map([
  ['primary', planWithResponses],
  ['alternate', planWithResponses],
  ['deepseek', planWithDeepSeek],
  ['claudeCode', claudeCode.plan],
  ['codex', createAgentProgram('codex')],
  ['opencode', createAgentProgram('opencode')],
  ['anthropic', planWithClaude],
  ['chat', planWithCompatibleModel],
  ['valen', planWithValen],
])

// These start a program for every answer, and a plan's limit is easily used up.
// Planning ahead on half a sentence would cost more than it saves.
const usesProgram = (slot) => ['claudeCode', 'codex', 'opencode'].includes(slot)

// Every source of a proposal (early, spoken step, typed or follow-up) uses
// this same provider binding. An OCR profile can never acquire an image.
export function planWithVision(plannerSlot, provider) {
  const run = visionPlanners.get(plannerSlot)
  if (!run || !provider || provider.withoutImages) throw Error('The selected model does not support images.')
  return (task, screenFrame, signal) => run(provider, task, screenFrame, signal)
}

export function resolveSettings(options, config, textJudge = false, judgeInfo = false) {
  if (!['vision', 'local'].includes(options.mode)) throw Error('Unknown backend.')
  const usesVision = options.mode === 'vision'
  const plannerSlot = usesVision ? (options.plannerSlot ?? firstVisionSlot(config)) : 'primary'
  if (!visionPlanners.has(plannerSlot)) throw Error('This model is unavailable. Check your settings.')
  const provider = usesVision && resolvePlanner(config, plannerSlot)
  if (usesVision && ['primary', 'alternate'].includes(plannerSlot) && !provider.token)
    throw Error('This model is unavailable. Check your settings.')
  const native = usesVision && !provider.withoutImages
  if (options.clickCheck != null && !['single', 'dual'].includes(options.clickCheck))
    throw Error('Unknown execution mode.')
  const dual = native && options.clickCheck === 'dual'
  const usesJudge = dual && judgeInfo && plannerSlot !== 'valen' && !options.marksOnly
  const desktop = options.desktop === true
  const settings = {
    mode: options.mode,
    plannerSlot,
    clickCheck: dual ? 'dual' : 'single',
    usesJudge,
    desktop,
    areaBounds: desktop ? (options.areaBounds ?? null) : null,
    marksOnly: !!options.marksOnly,
    shortcuts: options.shortcuts !== false,
    pace: ['slow', 'normal', 'fast'].includes(options.pace) ? options.pace : native ? 'fast' : 'normal',
    instructions: String(options.instructions ?? '')
      .trim()
      .slice(0, 1200),
    readText: desktop && (usesVision ? provider.withoutImages : options.readText === true),
    confirmGoal: !!(options.confirmGoal && textJudge && provider.withoutImages && !options.marksOnly),
    acceptsCorrections: !!(usesVision && !options.marksOnly && (provider.withoutImages || usesJudge)),
    skipReview: desktop && !dual && options.skipReview === true,
    autoApprove: !dual && options.autoApprove !== false,
  }
  settings.earlyPlan =
    usesVision &&
    !settings.confirmGoal &&
    (options.earlyPlan ?? (native && !usesProgram(plannerSlot))) === true
  settings.stepwise =
    native && (options.stepwise ?? !usesProgram(plannerSlot)) !== false && allowsStepwise(settings)
  settings.scanAhead =
    plannerSlot === 'deepseek' &&
    settings.stepwise &&
    desktop &&
    !settings.marksOnly &&
    options.scanAhead === true
  if (settings.stepwise) settings.skipReview = settings.autoApprove = false
  return settings
}

// Independent visual reader, with no access to the proposed coordinates.
// Only its agreement can be consumed. It can never dispatch, replace the
// target, skip human approval, or carry an authorization into a later step.
async function parseTarget(plan, task, image, signal) {
  signal.throwIfAborted()
  const step = spokenLabel(task.goal)
  const goal =
    step?.gesture === 'click' && !step.desired
      ? 'Mark ' + step.label
      : 'Mark only the center of the next click target for this goal. If unclear, answer done. Goal: ' +
        (typeof task.goal === 'string' ? task.goal : JSON.stringify(task.goal))
  const read = {
    goal,
    latestRevision: task.goal?.revisions?.at(-1),
    activity: task.activity,
    history: step ? [] : task.history.slice(-4),
    memory: [],
    config: { ...task.config, marksOnly: true, pace: 'fast', earlyPlan: false },
    controls: task.controls,
    rounds: 1,
    voice: false,
    reviewing: true,
    landmarks: task.landmarks,
    label: task.label,
  }
  const cap = AbortSignal.any([signal, AbortSignal.timeout(4500)])
  let outcome
  try {
    outcome = await plan(read, image, cap)
    cap.throwIfAborted()
  } catch {
    signal.throwIfAborted()
    throw Error('Visual check incomplete. Click cancelled.')
  }
  return outcome
}

// For explicit speech steps the target is already known. Both readers can
// start together. Hold the result until there is a proposed click to compare.
// Other requests may result in a non-click, so defer the second call.
export function createVisualReviewer(plan, task, image, draftSignal, timing) {
  const read = async (signal) => {
    const start = performance.now()
    try {
      return await parseTarget(plan, task, image, signal)
    } finally {
      timing?.('visualReviewer', start)
    }
  }
  const pending = draftSignal && read(draftSignal).catch(() => null)
  return async (clickAction, signal) => {
    signal.throwIfAborted()
    const outcome = await (pending || read(signal))
    signal.throwIfAborted()
    if (!Array.isArray(outcome)) throw Error('Visual check incomplete. Click cancelled.')
    const [point, ...tail] = outcome
    if (
      point?.name !== 'mark' ||
      tail.length > 1 ||
      tail.some((action) => action.name !== 'done') ||
      ![point.x, point.y, clickAction.x, clickAction.y].every(
        (n) => Number.isInteger(n) && n >= 0 && n <= 1000,
      ) ||
      Math.abs(point.x - clickAction.x) > (task.landmarks ? 0 : 24) ||
      Math.abs(point.y - clickAction.y) > (task.landmarks ? 0 : 18)
    )
      throw Error('The two target locations disagree. Click cancelled.')
  }
}
