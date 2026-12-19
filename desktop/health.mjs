import childProcess from 'node:child_process'
import util from 'node:util'
import { CLAUDE_DEFAULT_MODEL } from './claude.mjs'
import { isThisComputer } from './compatible-model.mjs'
import { findSpeechPack } from './transcriber.mjs'
import { findWhisperPack } from './whisper.mjs'

const runCommand = util.promisify(childProcess.execFile)

const PRIVACY_PANE = 'x-apple.systempreferences:com.apple.preference.security?Privacy_'
export const MAC_ACCESS_URLS = Object.freeze({
  accessibility: PRIVACY_PANE + 'Accessibility',
  screen: PRIVACY_PANE + 'ScreenCapture',
  microphone: PRIVACY_PANE + 'Microphone',
})

// One row of the report. `ok` rows carry no fix text.
function row(id, label, status, detail, fix, extra = {}) {
  return { id, label, status, detail, fix: status === 'ok' ? '' : fix, ...extra }
}

function checkNode(version) {
  const [, major = 0, minor = 0] = /^(\d+)\.(\d+)/.exec(String(version))?.map(Number) ?? []
  const recent = major * 1000 + minor >= 22 * 1000 + 12
  return row('node', 'Node.js', recent ? 'ok' : 'missing', `v${version}`, 'Install Node.js 22.12 or newer.')
}

async function checkOcr(exec, env) {
  const label = 'Local OCR (Tesseract)'
  let stdout
  try {
    // Only the variables Tesseract needs are passed on.
    const childEnv = {}
    for (const name of ['PATH', 'LD_LIBRARY_PATH', 'TESSDATA_PREFIX']) childEnv[name] = env[name]
    const res = await exec('tesseract', ['--list-langs'], { env: childEnv, windowsHide: true, timeout: 3000 })
    stdout = res.stdout
  } catch {
    return row(
      'tesseract',
      label,
      'warn',
      'not found on PATH (optional)',
      'Install Tesseract for quoted label clicks and text-only OCR mode.',
    )
  }
  const langs = `${stdout}`
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('List of available'))
  const shown = langs.slice(0, 6).join(', ') + (langs.length > 6 ? '…' : '')
  return row(
    'tesseract',
    label,
    langs.includes('eng') ? 'ok' : 'warn',
    langs.length ? `langs: ${shown}` : 'installed',
    'Install the English Tesseract language pack (eng).',
  )
}

function macAccessRows(prefs) {
  if (!prefs) {
    return [
      row(
        'macos',
        'macOS Permissions',
        'warn',
        'check inside the desktop app',
        'Grant Accessibility and Screen Recording (and Microphone for voice) in System Settings → Privacy & Security.',
        { settingsUrl: MAC_ACCESS_URLS.accessibility },
      ),
    ]
  }
  const trusted = Boolean(prefs.isTrustedAccessibilityClient?.(false))
  const media = (kind) => prefs.getMediaAccessStatus?.(kind) || 'unknown'
  const screen = media('screen')
  const mic = media('microphone')
  const pane = (name) => `Enable Spacedive in System Settings → Privacy & Security → ${name}.`
  return [
    row(
      'accessibility',
      'macOS Accessibility',
      trusted ? 'ok' : 'missing',
      trusted ? 'granted' : 'not granted',
      pane('Accessibility'),
      {
        settingsUrl: MAC_ACCESS_URLS.accessibility,
      },
    ),
    row(
      'screen',
      'macOS Screen Recording',
      screen !== 'granted' ? 'missing' : 'ok',
      screen,
      pane('Screen Recording'),
      {
        settingsUrl: MAC_ACCESS_URLS.screen,
      },
    ),
    row(
      'microphone',
      'macOS Microphone',
      mic !== 'granted' ? 'warn' : 'ok',
      mic,
      'Optional: allow Microphone access for voice input.',
      {
        settingsUrl: MAC_ACCESS_URLS.microphone,
      },
    ),
  ]
}

function linuxDisplayRow(env) {
  const display = env.DISPLAY
  const wayland = env.XDG_SESSION_TYPE === 'wayland'
  const healthy = Boolean(display) && !wayland
  let detail
  if (healthy) detail = `X11 (${display})`
  else if (display) detail = `Wayland session (XDG_SESSION_TYPE=wayland, DISPLAY=${display})`
  else if (wayland || env.WAYLAND_DISPLAY) detail = 'Wayland only (no X11 DISPLAY)'
  else detail = 'no DISPLAY set'
  return row(
    'display',
    'Linux Display',
    healthy ? 'ok' : 'warn',
    detail,
    'Desktop control requires an X11 session; practice canvas works on Wayland.',
  )
}

function accessRows(platform, env, prefs) {
  if (platform === 'linux') return [linuxDisplayRow(env)]
  if (platform === 'darwin') return macAccessRows(prefs)
  const windows = platform === 'win32'
  return [
    row(
      'display',
      'Desktop Driver',
      windows ? 'ok' : 'warn',
      windows ? 'Windows Win32 driver' : `unsupported (${platform})`,
      '',
    ),
  ]
}

function checkModels(cfg) {
  const ready = []
  const add = (cond, text) => cond && ready.push(text)
  add(cfg?.claudeCodeModel, `Claude Code (${cfg?.claudeCodeModel})`)
  add(cfg?.codexModel, 'Codex')
  add(cfg?.openCodeModel, `OpenCode (${cfg?.openCodeModel})`)
  add(cfg?.deepseekApiKey, 'DeepSeek Vision')
  add(cfg?.claudeApiKey, `Anthropic (${cfg?.claudeModelId || CLAUDE_DEFAULT_MODEL})`)
  const chatUrl = cfg?.compatibleUrl
  add(
    chatUrl && (cfg.compatibleKey || isThisComputer(chatUrl)),
    `Chat (${cfg?.compatibleModel || 'local'} @ ${chatUrl?.origin})`,
  )
  add(cfg?.token, `Responses (${cfg?.model})`)
  add(cfg?.valenAddress, `Valen (${cfg?.valenModelId || 'valen-2b'})`)
  return row(
    'models',
    'Configured Models',
    ready.length ? 'ok' : 'warn',
    ready.length ? ready.join(', ') : 'local commands only',
    'Connect an AI in the app to plan longer tasks.',
  )
}

export async function checkHealth(options = {}) {
  const platform = options.platform ?? process.platform
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const env = options.env ?? process.env
  const systemPreferences = options.systemPreferences ?? null
  const config = options.config ?? null
  const exec = options.exec ?? runCommand
  const testSpeech = options.testSpeech ?? ((folder) => findSpeechPack(folder) || findWhisperPack())
  const speechReady = Boolean(testSpeech(config?.speechPackPath || env.SPACEDIVE_SPEECH_DIR))
  const speech = row(
    'speech',
    'Offline Speech Pack',
    speechReady ? 'ok' : 'warn',
    speechReady ? 'Sherpa-ONNX ready' : 'not installed (optional)',
    'Run `npm run speech` or click Settings → Download speech pack.',
  )
  const checks = []
  checks.push(checkNode(nodeVersion))
  checks.push(...accessRows(platform, env, systemPreferences))
  checks.push(await checkOcr(exec, env), speech, checkModels(config))
  return { ok: !checks.some((c) => c.status === 'missing'), platform, checks }
}
