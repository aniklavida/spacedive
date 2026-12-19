// Main process only. The whole connection lives in one encrypted record, so
// an untrusted edit can never point a saved key at a different host.
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { readModelConfig } from './model-config.mjs'
import { isThisComputer } from './compatible-model.mjs'
import { openCodeModel } from './agent-programs.mjs'

const MSG_URL = 'Use an HTTPS base URL or local HTTP.'
const MSG_STORAGE = 'Secure storage is unavailable.'
const MSG_SAVE = 'Could not update the saved connection.'
const MAX_RECORD = 65536

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex')

function parseServiceUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const looksLikeUrl = /^https?:\/\/[^/\\?#@]+(?:\/|$)/i.test(raw)
  const hasForbidden = /[?#\\\s\x00-\x1f\x7f]/.test(raw)
  if (raw.length > 2048 || !looksLikeUrl || hasForbidden) throw Error(MSG_URL)
  const url = URL.parse(raw)
  const embedsLogin = Boolean(url?.username || url?.password)
  if (!url || embedsLogin || url.port === '0') throw Error(MSG_URL)
  const secure = url.protocol === 'https:' || isThisComputer(url)
  if (!secure) throw Error(MSG_URL)
  return url.href
}

const PROVIDERS = new Set(
  'ollama lmstudio gemini openrouter anthropic deepseek proxy openai opencode codex claude-code'.split(' '),
)
const LOCAL_DEFAULTS = { lmstudio: 'http://127.0.0.1:1234/v1', ollama: 'http://127.0.0.1:11434/v1' }
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai'
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1'

// Providers that run as a program on this computer and sign in on their own.
const PROGRAMS = new Set(['claude-code', 'codex', 'opencode'])
const isProgram = (name) => PROGRAMS.has(name)
const isLocalServer = (name) => name === 'ollama' || name === 'lmstudio'

function cleanModelId(value, secret) {
  const id = typeof value === 'string' ? value.trim() : ''
  const shapeOk = /^[a-z0-9][a-z0-9._+/:@-]{0,159}$/i.test(id)
  if (!shapeOk || (secret && id === secret)) throw Error('Enter a valid model ID.')
  return id
}

function checkConnection(input) {
  const provider = input?.provider
  if (!PROVIDERS.has(provider)) throw Error('Choose a provider.')
  const program = isProgram(provider)
  const local = isLocalServer(provider)

  const token = !program && typeof input.token === 'string' ? input.token.trim() : ''
  if (token ? !/^[\x21-\x7e]{1,4096}$/.test(token) : !local && !program) throw Error('Enter a valid API key.')

  if (provider === 'deepseek') return { token, provider }
  if (provider === 'opencode') {
    const model = typeof input.model === 'string' ? input.model.trim() : ''
    if (!openCodeModel.test(model)) throw Error('Choose a model from OpenCode.')
    return { provider, model }
  }

  const model = cleanModelId(input.model || (provider === 'codex' ? 'default' : ''), token)
  if (program) return { provider, model }

  const fixedBase = { anthropic: '', openrouter: OPENROUTER_BASE, gemini: GEMINI_BASE }[provider]
  if (fixedBase !== undefined) return { provider, token, model, alternate: '', baseUrl: fixedBase }
  if (local) {
    const baseUrl = parseServiceUrl(input.baseUrl || LOCAL_DEFAULTS[provider])
    if (!isThisComputer(baseUrl)) throw Error(MSG_URL)
    return { provider, token, model, alternate: '', baseUrl }
  }

  const spare = input.alternate
  const noSpare = spare == null || (typeof spare === 'string' && !spare.trim())
  return {
    provider,
    token,
    model,
    alternate: noSpare ? '' : cleanModelId(spare, token),
    baseUrl: provider === 'proxy' ? parseServiceUrl(input.baseUrl) : '',
  }
}

const CHAT_PROVIDERS = new Set(['openrouter', 'gemini', 'ollama', 'lmstudio'])

export function configFromForm(input, base = {}) {
  const { provider, token, baseUrl, model, alternate } = checkConnection(input)
  // Only the form decides credentials: neither a project .env nor inherited variables can fill gaps.
  const shared = { SPACEDIVE_SPEECH_DIR: base.speechPackPath, SPACEDIVE_TEXT_LANGUAGE: base.textLanguage }
  const build = (vars) => readModelConfig(os.devNull, { ...shared, ...vars })

  switch (provider) {
    case 'claude-code':
      return build({ SPACEDIVE_CLAUDE_CODE: model })
    case 'codex':
      return build({ SPACEDIVE_CODEX: model })
    case 'opencode':
      return build({ SPACEDIVE_OPENCODE: model })
    case 'deepseek':
      return build({ DEEPSEEK_API_KEY: token })
    case 'anthropic':
      return build({ ANTHROPIC_API_KEY: token, ANTHROPIC_MODEL: model })
  }
  if (CHAT_PROVIDERS.has(provider))
    return build({ CHAT_BASE_URL: baseUrl, CHAT_MODEL: model, CHAT_API_KEY: token })
  const credentials =
    provider === 'proxy' ? { BASE_URL: baseUrl, AUTH_TOKEN: token } : { OPENAI_API_KEY: token }
  return build({ ...credentials, SPACEDIVE_MODEL: model, SPACEDIVE_BACKUP_MODEL: alternate })
}

const LINUX_BACKENDS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'])

export function createConnectionStore({ safeStorage, directory, base, platform = process.platform }) {
  const recordPath = path.join(directory, 'connection.json')
  const state = { config: base, source: 'default', cannotRead: false }

  function encryptionReady() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false
      if (typeof safeStorage.encryptString !== 'function') return false
      if (typeof safeStorage.decryptString !== 'function') return false
      return platform !== 'linux' || LINUX_BACKENDS.has(safeStorage.getSelectedStorageBackend())
    } catch {
      return false
    }
  }

  // On macOS even asking about encryption can raise a Keychain dialog, so the
  // option is advertised up front and verified only when the person uses it.
  const status = () => ({
    mayRemember: platform === 'darwin' || encryptionReady(),
    source: state.source,
    cannotRead: state.cannotRead,
  })

  const useConfig = (config, source) => Object.assign(state, { config, source })

  // Decrypt and integrity-check an encrypted record, returning the saved form values.
  function openSealed(record) {
    const sealed = record?.encrypted
    if (record?.version !== 1 || typeof sealed !== 'string' || sealed === '') throw Error(MSG_SAVE)
    const bytes = Buffer.from(sealed, 'base64')
    if (bytes.toString('base64') !== sealed) throw Error(MSG_SAVE)
    const wrapper = JSON.parse(safeStorage.decryptString(bytes))
    // Backends without integrity checks can still hand back damaged text.
    if (typeof wrapper.payload !== 'string' || sha256(wrapper.payload) !== wrapper.checksum)
      throw Error(MSG_SAVE)
    return JSON.parse(wrapper.payload)
  }

  // Records for programs with their own sign-in carry no secret.
  function plainRecordConfig(record) {
    if (record?.version !== 1 || record.encrypted) return null
    if (record.claudeCode) {
      return configFromForm({ provider: 'claude-code', model: record.claudeCode.model }, base)
    }
    return isProgram(record.program?.provider) ? configFromForm(record.program, base) : null
  }

  function loadSaved(explicit) {
    try {
      const info = fs.lstatSync(recordPath, { throwIfNoEntry: false })
      if (!info) {
        if (explicit) throw Error(MSG_STORAGE)
        return
      }
      if (!info.isFile() || info.size > MAX_RECORD) throw Error(MSG_STORAGE)
      const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'))

      const plain = plainRecordConfig(record)
      if (plain) return void useConfig(plain, 'saved')
      const needsUnlock = platform === 'darwin' && !explicit
      if (needsUnlock) {
        state.source = 'locked'
        return
      }
      if (!encryptionReady()) throw Error(MSG_STORAGE)
      useConfig(configFromForm(openSealed(record), base), 'saved')
      state.cannotRead = false
    } catch {
      if (explicit) throw Error(MSG_STORAGE)
      state.cannotRead = true
    }
  }
  loadSaved(false)

  function removeRecord() {
    try {
      fs.unlinkSync(recordPath)
    } catch (failure) {
      if (failure.code !== 'ENOENT') throw Error(MSG_SAVE)
    }
  }

  // Write through a temp file so a crash never leaves a half-written record.
  function writeRecord(text) {
    const scratch = path.join(directory, `.connection-${crypto.randomUUID()}.tmp`)
    try {
      if (text.length > MAX_RECORD) throw Error(MSG_SAVE)
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      fs.writeFileSync(scratch, text, { flag: 'wx', mode: 0o600, flush: true })
      fs.renameSync(scratch, recordPath)
    } catch {
      try {
        fs.unlinkSync(scratch)
      } catch {}
      throw Error(MSG_SAVE)
    }
  }

  function persist(settings) {
    const { provider, model } = settings
    if (provider === 'claude-code') return writeRecord(JSON.stringify({ version: 1, claudeCode: { model } }))
    if (isProgram(provider)) return writeRecord(JSON.stringify({ version: 1, program: { provider, model } }))
    if (!encryptionReady()) throw Error(MSG_STORAGE)
    let sealed
    try {
      const body = JSON.stringify(settings)
      sealed = safeStorage.encryptString(JSON.stringify({ checksum: sha256(body), payload: body }))
    } catch {
      throw Error(MSG_SAVE)
    }
    if (!Buffer.isBuffer(sealed) || sealed.length === 0) throw Error(MSG_SAVE)
    writeRecord(JSON.stringify({ version: 1, encrypted: sealed.toString('base64') }))
  }

  const controller = {
    status,
    unlock() {
      if (state.source !== 'locked') throw Error(MSG_STORAGE)
      loadSaved(true)
      return status()
    },
    save(input) {
      const settings = checkConnection(input)
      const next = configFromForm(settings, base)
      const remember = input.persist === true
      remember ? persist(settings) : removeRecord()
      useConfig(next, remember ? 'saved' : 'session')
      state.cannotRead = false
      return status()
    },
    clear() {
      removeRecord()
      useConfig(base, 'default')
      state.cannotRead = false
      return status()
    },
  }
  // Hidden from enumeration so spreading or serializing it cannot leak secrets.
  return Object.defineProperty(controller, 'config', { get: () => state.config })
}
