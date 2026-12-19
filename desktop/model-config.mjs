import { parseEnv } from 'node:util'
import { readFileSync } from 'node:fs'
import { VALEN_DEFAULT_MODEL } from './valen.mjs'
import { CLAUDE_DEFAULT_MODEL } from './claude.mjs'
import { isThisComputer } from './compatible-model.mjs'
import { readsTextOnly } from './text-planner.mjs'

const OPENROUTER_BASE = 'https://openrouter.ai/api/v1'
const trimmed = (v) => v?.trim()
const trimmedOr = (v, fallback) => trimmed(v) || fallback

// Turn a configured base address into a full endpoint URL ending in `suffix`.
function buildEndpoint(base, suffix) {
  const url = new URL(String(base).trim())
  const plain = ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
  if (!plain || url.search || url.hash) throw Error('The model endpoint must be an HTTP(S) base URL.')
  // Most services end in /v1; Gemini's compatible address is /v1beta/openai.
  const path = url.pathname.replace(/\/+$/, '').replace(new RegExp(`/${suffix}$`), '')
  const versioned = /\/v\d+[a-z]*(?:\/openai)?$/.test(path)
  url.pathname = `${versioned ? path : `${path}/v1`}/${suffix}`
  return url
}

function loadEnvFile(file) {
  try {
    return parseEnv(readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    throw err
  }
}

// The address and key used for any OpenAI-style chat endpoint.
function chatSettings(opt) {
  const customBase = trimmed(opt.CHAT_BASE_URL)
  const routerKey = trimmedOr(opt.OPENROUTER_API_KEY, '')
  const base = customBase || (routerKey ? OPENROUTER_BASE : '')
  return {
    compatibleUrl: base ? buildEndpoint(base, 'chat/completions') : null,
    compatibleKey: customBase ? trimmedOr(opt.CHAT_API_KEY, '') : routerKey,
    compatibleModel: customBase
      ? trimmedOr(opt.CHAT_MODEL, 'qwen2.5vl')
      : trimmedOr(opt.OPENROUTER_MODEL, 'anthropic/claude-opus-5.5'),
  }
}

export function readModelConfig(file, env = process.env) {
  const opt = { ...loadEnvFile(file), ...env }

  // The two OpenAI-style providers keep separate credentials even when both are set.
  const viaProxy = Boolean(opt.BASE_URL)
  const responses = buildEndpoint(
    opt.BASE_URL || opt.OPENAI_BASE_URL || 'https://api.openai.com',
    'responses',
  )
  const token = trimmed(viaProxy ? opt.AUTH_TOKEN : opt.OPENAI_API_KEY)
  const model = trimmedOr(opt.SPACEDIVE_MODEL, viaProxy ? 'deepseek-v4.1-flash' : 'gpt-5-mini')
  const backup = trimmed(opt.SPACEDIVE_BACKUP_MODEL)
  const effortFor = (name) => opt.SPACEDIVE_EFFORT ?? (name === 'gpt-6-luna' ? 'low' : undefined)
  const profile = (name) => ({ model: name, withoutImages: readsTextOnly(name), effort: effortFor(name) })

  const judgeKind = trimmed(opt.SPACEDIVE_CLICK_JUDGE)
  // A Valen-Decision server is used only when the person names their own.
  const valenUrl = trimmed(opt.VALEN_API_URL)
  const valenAddress = valenUrl ? buildEndpoint(valenUrl, 'decisions') : null

  // Program-backed models use the person's own sign-in; no credential is stored.
  const claudeCode = trimmedOr(opt.SPACEDIVE_CLAUDE_CODE, '')
  const codex = trimmedOr(opt.SPACEDIVE_CODEX, '')

  return {
    responses,
    ...profile(model),
    alternate: backup && backup !== model ? profile(backup) : null,
    textLanguage: opt.SPACEDIVE_TEXT_LANGUAGE || 'eng',
    token,
    deepseekApiKey: trimmed(opt.DEEPSEEK_API_KEY),
    claudeCodeModel: claudeCode === '1' ? CLAUDE_DEFAULT_MODEL : claudeCode,
    codexModel: codex === '1' ? 'default' : codex,
    openCodeModel: trimmedOr(opt.SPACEDIVE_OPENCODE, ''),
    claudeApiKey: trimmedOr(opt.ANTHROPIC_API_KEY, ''),
    claudeModelId: trimmedOr(opt.ANTHROPIC_MODEL, CLAUDE_DEFAULT_MODEL),
    ...chatSettings(opt),
    valenAddress,
    valenModelId: trimmedOr(opt.VALEN_MODEL, VALEN_DEFAULT_MODEL),
    valenApiKey: trimmedOr(opt.VALEN_API_KEY, ''),
    outcomeJudge: trimmedOr(opt.SPACEDIVE_OUTCOME_JUDGE, 'valen'),
    clickJudge: judgeKind || 'planner',
    valenCheckModel: trimmedOr(opt.VALEN_MODEL, 'valen-4b'),
    // Tells an explicit BASE_URL apart from a direct OpenAI planner.
    viaProxy,
    judgeUrl:
      judgeKind === 'decisions' && trimmed(opt.JUDGE_BASE_URL)
        ? buildEndpoint(opt.JUDGE_BASE_URL, 'decisions')
        : null,
    judgeKey: trimmedOr(opt.JUDGE_API_KEY, ''),
    judgeModel: trimmedOr(opt.JUDGE_MODEL, ''),
    jevModel: trimmedOr(opt.JEV_MODEL, 'jev-latest'),
    jevKey: trimmedOr(opt.TYPESAFE_API_KEY, '') || trimmedOr(opt.JEV_API_KEY, ''),
    speechPackPath: opt.SPACEDIVE_SPEECH_DIR,
  }
}

const chatReady = (cfg) =>
  Boolean(cfg.compatibleUrl && (cfg.compatibleKey || isThisComputer(cfg.compatibleUrl)))

// Pick a configured image-capable model for the launch form. A reachable
// public endpoint on its own is no consent to share a screenshot.
export function firstVisionSlot(cfg) {
  const sees = (profile) => !profile.withoutImages
  const checks = [
    ['claudeCode', Boolean(cfg.claudeCodeModel)],
    ['codex', Boolean(cfg.codexModel)],
    ['opencode', Boolean(cfg.openCodeModel)],
    ['deepseek', Boolean(cfg.deepseekApiKey)],
    ['primary', Boolean(cfg.token) && sees(cfg)],
    ['alternate', Boolean(cfg.token && cfg.alternate) && sees(cfg.alternate ?? {})],
    ['anthropic', Boolean(cfg.claudeApiKey)],
    ['chat', chatReady(cfg)],
  ]
  return checks.find(([, ok]) => ok)?.[0] ?? null
}

// The primary and alternate models share one endpoint. Native profiles carry
// their own isolated credentials and never inherit a proxy token. Only a
// settings change may choose another model, and a failed text request must
// never lead to a screenshot being sent.
export function resolvePlanner(cfg, slot = 'primary') {
  const imageCapable = { withoutImages: false }
  if (slot === 'primary' || (slot === 'alternate' && cfg.alternate)) {
    const { model, withoutImages, effort } = slot === 'primary' ? cfg : cfg.alternate
    return { model, withoutImages, effort, responses: cfg.responses, token: cfg.token }
  }
  switch (slot) {
    case 'valen':
      if (cfg.valenAddress) {
        return {
          model: cfg.valenModelId || VALEN_DEFAULT_MODEL,
          ...imageCapable,
          valenAddress: cfg.valenAddress,
          valenApiKey: cfg.valenApiKey || '',
        }
      }
      break
    case 'claudeCode':
      if (cfg.claudeCodeModel) return { model: cfg.claudeCodeModel, ...imageCapable }
      break
    case 'codex':
      if (cfg.codexModel) return { model: cfg.codexModel, ...imageCapable }
      break
    case 'opencode':
      if (cfg.openCodeModel) return { model: cfg.openCodeModel, ...imageCapable }
      break
    case 'anthropic':
      if (cfg.claudeApiKey) {
        return {
          model: cfg.claudeModelId || CLAUDE_DEFAULT_MODEL,
          ...imageCapable,
          claudeApiKey: cfg.claudeApiKey,
        }
      }
      break
    case 'chat':
      if (chatReady(cfg)) {
        return {
          model: cfg.compatibleModel,
          ...imageCapable,
          compatibleUrl: cfg.compatibleUrl,
          compatibleKey: cfg.compatibleKey || '',
        }
      }
      break
    case 'deepseek':
      if (cfg.deepseekApiKey) {
        return { model: 'deepseek-flash', ...imageCapable, deepseekApiKey: cfg.deepseekApiKey }
      }
      break
  }
  throw Error('This model is unavailable. Check your settings.')
}

// Explicit allowlist for renderer IPC: never forward a config or URL object.
export function describePlanners(cfg) {
  const brief = ({ model, withoutImages }) => ({ model, withoutImages })
  const out = {
    ...brief(cfg),
    alternate: cfg.alternate ? brief(cfg.alternate) : null,
    vision: Boolean(cfg.token),
  }
  const add = (key, slot, extra) => {
    out[key] = { ...brief(resolvePlanner(cfg, slot)), ...extra }
  }
  if (cfg.valenAddress) add('valen', 'valen', { endpoint: cfg.valenAddress.origin })
  if (cfg.claudeCodeModel) add('claudeCode', 'claudeCode', { endpoint: 'https://api.anthropic.com' })
  if (cfg.codexModel) add('codex', 'codex', { endpoint: 'https://chatgpt.com' })
  if (cfg.openCodeModel) {
    add('opencode', 'opencode', { endpoint: `${cfg.openCodeModel.split('/')[0]} through OpenCode` })
  }
  if (cfg.claudeApiKey) add('anthropic', 'anthropic', { endpoint: 'https://api.anthropic.com' })
  if (chatReady(cfg)) {
    add('chat', 'chat', { endpoint: cfg.compatibleUrl.origin, local: isThisComputer(cfg.compatibleUrl) })
  }
  if (cfg.deepseekApiKey) add('deepseek', 'deepseek', { endpoint: 'https://api.deepseek.com' })
  out.endpoint = cfg.responses.origin
  return out
}
