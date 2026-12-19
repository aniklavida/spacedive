import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import {
  firstVisionSlot,
  readModelConfig,
  describePlanners,
  resolvePlanner,
} from '../desktop/model-config.mjs'
import { createConnectionStore } from '../desktop/connections.mjs'

const defaults = readModelConfig(devNull, {
  BASE_URL: 'https://oldgw.invalid',
  AUTH_TOKEN: 'old-gw-token',
  OPENAI_API_KEY: 'old-oa-token',
  SPACEDIVE_SPEECH_DIR: 'voice-pack-a',
  SPACEDIVE_TEXT_LANGUAGE: 'eng+chi_sim',
})
const viaProxy = {
  provider: 'proxy',
  baseUrl: 'https://newgw.invalid/corp/v3/',
  token: 'new-gw-credential',
  model: 'deepseek-v4.1-flash',
  alternate: 'acme/seer-2:beta',
  persist: true,
}
const viaOpenAI = { provider: 'openai', model: 'gpt-5-mini', token: 'oa-credential', persist: false }
const LEGACY = /old-oa-token|old-gw-token/

// Each test gets a scratch folder and a reversible fake of Electron's safeStorage.
function workspace(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'spacedive-settings-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const vault = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (buf) => Buffer.from(buf).reverse().toString(),
  }
  return {
    dir,
    file: join(dir, 'connection.json'),
    vault,
    open: (extra = {}) =>
      createConnectionStore({
        base: defaults,
        safeStorage: vault,
        directory: dir,
        platform: 'linux',
        ...extra,
      }),
  }
}

describe('saving and restoring a connection', () => {
  it('rebuilds provider settings per credential set and never exposes a secret', (t) => {
    const { open, file, dir } = workspace(t)
    fs.writeFileSync(join(dir, '.env'), 'AUTH_TOKEN=untouched')
    const store = open()
    assert.equal(store.config, defaults)
    assert.deepEqual(store.status(), { source: 'default', mayRemember: true, cannotRead: false })

    const saved = store.save({ ...viaProxy, OPENAI_API_KEY: 'ignored' })
    assert.deepEqual(saved, { source: 'saved', mayRemember: true, cannotRead: false })
    assert.equal(store.config.responses.href, 'https://newgw.invalid/corp/v3/responses')
    assert.equal(store.config.token, viaProxy.token)
    assert.doesNotMatch(JSON.stringify(store.config), LEGACY)
    assert.equal(store.config.alternate.model, viaProxy.alternate)
    assert.equal(store.config.speechPackPath, defaults.speechPackPath)
    assert.equal(store.config.textLanguage, defaults.textLanguage)
    assert.doesNotMatch(JSON.stringify([saved, store, describePlanners(store.config)]), /credential|old-/)
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /credential|fresh\.invalid|deepseek/)
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)

    const again = open()
    assert.equal(again.status().source, 'saved')
    assert.equal(again.config.token, viaProxy.token)
    assert.equal(again.config.responses.href, store.config.responses.href)
    assert.doesNotMatch(JSON.stringify(again.config), LEGACY)

    // A session-only save to another provider replaces the config and drops the file.
    assert.equal(again.save({ ...viaOpenAI, baseUrl: viaProxy.baseUrl }).source, 'session')
    assert.equal(again.config.responses.origin, 'https://api.openai.com')
    assert.equal(again.config.token, viaOpenAI.token)
    assert.doesNotMatch(JSON.stringify(again.config), /old-|fresh-proxy/)
    assert.equal(again.config.alternate, null)
    assert.equal(fs.existsSync(file), false)
    assert.equal(open().config, defaults)

    again.save(viaProxy)
    assert.equal(again.clear().source, 'default')
    assert.equal(again.config, defaults)
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.readFileSync(join(dir, '.env'), 'utf8'), 'AUTH_TOKEN=untouched')
  })

  it('keeps native DeepSeek on its own key, also after a restart', (t) => {
    const { open } = workspace(t)
    open().save({ provider: 'deepseek', token: 'dk-5503', persist: true })
    const restored = open()
    assert.equal(firstVisionSlot(restored.config), 'deepseek')
    assert.equal(restored.config.token, undefined)
    assert.equal(restored.config.speechPackPath, defaults.speechPackPath)
    assert.deepEqual(resolvePlanner(restored.config, 'deepseek'), {
      model: 'deepseek-flash',
      withoutImages: false,
      deepseekApiKey: 'dk-5503',
    })
    const menu = describePlanners(restored.config)
    assert.equal(menu.deepseek.endpoint, 'https://api.deepseek.com')
    assert.doesNotMatch(JSON.stringify(menu), /dk-5503|old-/)
    restored.clear()
    assert.equal(restored.config, defaults)
  })
})

describe('refusing bad input', () => {
  it('never mixes in an earlier credential or touches the stored record', (t) => {
    const { open, file } = workspace(t)
    const store = open()
    store.save(viaProxy)
    const before = { config: store.config, disk: fs.readFileSync(file, 'utf8') }

    const badForms = [
      null,
      {},
      { ...viaProxy, provider: 'other' },
      { ...viaOpenAI, token: undefined },
      { ...viaProxy, token: '  ' },
      { ...viaProxy, token: 'foo\r\nbar' },
      { ...viaProxy, model: '' },
      { ...viaProxy, model: 'bad id' },
      { ...viaProxy, alternate: 123 },
      { ...viaProxy, alternate: 'a\nb' },
      { ...viaProxy, model: 'm'.repeat(161) },
    ]
    for (const form of badForms) assert.throws(() => store.save(form))

    const badUrls = [
      '',
      'http://example.org',
      'http://localhost.example.org',
      'ftp://localhost',
      'https://bad.invalid?a=secret',
      'https://user:secret@bad.invalid',
      'https://bad.invalid/#secret',
      'https://local host',
      'http://127.0.0.1@outside.invalid',
      'http://[::2]',
      'https://a:99999',
      'bad',
    ]
    for (const baseUrl of badUrls)
      assert.throws(() => store.save({ ...viaProxy, baseUrl, persist: false }), /HTTPS base URL/)
    assert.equal(store.config, before.config)
    assert.equal(fs.readFileSync(file, 'utf8'), before.disk)

    for (const baseUrl of [
      'http://localhost:3000',
      'http://[::1]/v1',
      'http://127.0.0.1/path',
      'https://api.example.org',
    ]) {
      store.save({ ...viaProxy, baseUrl, persist: false })
      assert.equal(store.config.responses.origin, new URL(baseUrl).origin)
    }
  })

  it('hands each planner slot only the credential that belongs to it', () => {
    const config = readModelConfig(devNull, {
      AUTH_TOKEN: 'proxy-secret',
      BASE_URL: 'https://proxy.invalid',
      SPACEDIVE_BACKUP_MODEL: 'vision-model',
      OPENAI_API_KEY: 'unselected-secret',
      DEEPSEEK_API_KEY: 'deep-secret',
      ANTHROPIC_API_KEY: 'anthropic-secret',
      OPENROUTER_API_KEY: 'chat-secret',
      VALEN_API_URL: 'https://valen.example.test',
      VALEN_API_KEY: 'valen-secret',
      TYPESAFE_API_KEY: 'verifier-secret',
      GEMINI_API_KEY: 'retired-secret',
    })
    assert.doesNotMatch(JSON.stringify(config), /unselected-secret|retired-secret/)
    const owner = {
      primary: 'proxy',
      alternate: 'proxy',
      deepseek: 'deep',
      anthropic: 'anthropic',
      chat: 'chat',
      valen: 'valen',
    }
    for (const [slot, name] of Object.entries(owner))
      assert.deepEqual(
        JSON.stringify(resolvePlanner(config, slot)).match(/[a-z]+-secret/g),
        [`${name}-secret`],
        slot,
      )
  })
})

describe('where keys may be kept', () => {
  it('writes nothing on a Linux box without a real secret store', (t) => {
    const { open, file, vault } = workspace(t)
    for (const backend of ['basic_text', 'unknown', null]) {
      vault.getSelectedStorageBackend = () => backend
      const store = open()
      assert.equal(store.status().mayRemember, false)
      assert.throws(() => store.save(viaProxy), /unavailable/)
      assert.equal(store.config, defaults)
      assert.equal(store.save(viaOpenAI).source, 'session')
      assert.equal(fs.existsSync(file), false)
    }
    assert.equal(open({ platform: 'darwin' }).save(viaProxy).source, 'saved')

    let attempts = 0
    vault.decryptString = () => attempts++
    assert.deepEqual(open().status(), { source: 'default', mayRemember: false, cannotRead: true })
    assert.equal(attempts, 0)

    vault.isEncryptionAvailable = () => {
      throw new Error('system failure')
    }
    const broken = open({ platform: 'win32' })
    assert.equal(broken.config, defaults)
    assert.equal(broken.status().mayRemember, false)
    assert.equal(broken.clear().cannotRead, false)
    assert.equal(fs.existsSync(file), false)
  })

  it('on macOS asks the keychain only after an explicit unlock or save', (t) => {
    const { open, vault } = workspace(t)
    let asked = 0
    const answer = (value) => () => {
      asked += 1
      return value
    }
    vault.isEncryptionAvailable = answer(true)
    const launch = () => open({ platform: 'darwin' })

    const first = launch()
    assert.equal(first.status().source, 'default')
    first.save(viaOpenAI)
    assert.equal(asked, 0)
    first.save(viaProxy)
    assert.equal(asked, 1)

    const second = launch()
    assert.equal(second.status().source, 'locked')
    assert.equal(second.config, defaults)
    assert.equal(asked, 1)

    vault.isEncryptionAvailable = answer(false)
    assert.throws(() => second.unlock(), /unavailable/)
    assert.equal(second.status().source, 'locked')
    assert.equal(second.config, defaults)

    vault.isEncryptionAvailable = answer(true)
    assert.equal(second.unlock().source, 'saved')
    assert.equal(second.config.token, viaProxy.token)
    assert.equal(asked, 3)
    launch().clear()
    assert.equal(asked, 3)
  })
})

describe('damaged or hostile storage', () => {
  it('falls back to defaults on unreadable records and keeps error text generic', (t) => {
    const { open, file, dir, vault } = workspace(t)
    const junk = ['{', '{}', 'x'.repeat(65537), '{"version":1,"encrypted":"not base64"}']
    for (const text of junk) {
      fs.writeFileSync(file, text)
      const store = open()
      assert.equal(store.config, defaults)
      assert.equal(store.status().cannotRead, true)
      assert.equal(fs.readFileSync(file, 'utf8'), text)
    }

    const store = open()
    store.save(viaProxy)
    const onDisk = fs.readFileSync(file, 'utf8')
    const realDecrypt = vault.decryptString
    vault.decryptString = (buf) => realDecrypt(buf).replace('newgw.invalid', 'moved.invalid')
    assert.equal(open().config, defaults)
    assert.equal(open().status().cannotRead, true)

    vault.decryptString = () => {
      throw new Error(viaProxy.token)
    }
    assert.equal(open().config, defaults)

    vault.encryptString = () => {
      throw new Error(viaProxy.token)
    }
    assert.throws(() => store.save({ ...viaOpenAI, persist: true }), {
      message: 'Could not update the saved connection.',
    })
    assert.equal(store.config.token, viaProxy.token)
    assert.equal(fs.readFileSync(file, 'utf8'), onDisk)
    assert.deepEqual(fs.readdirSync(dir), ['connection.json'])
  })

  it('keeps the live config when the record path is blocked by a folder', (t) => {
    const { open, file, dir } = workspace(t)
    const store = open()
    store.save(viaOpenAI)
    fs.mkdirSync(file)
    assert.throws(() => store.save(viaProxy), /Could not update/)
    assert.throws(() => store.clear(), /Could not update/)
    assert.equal(store.config.token, viaOpenAI.token)
    assert.ok(fs.statSync(file).isDirectory())
    assert.deepEqual(fs.readdirSync(dir), ['connection.json'])
  })

  it('does not write through a symlink', { skip: process.platform === 'win32' }, (t) => {
    const { open, file, dir } = workspace(t)
    const victim = join(dir, '.env')
    fs.writeFileSync(victim, 'my private notes')
    fs.symlinkSync(victim, file)
    const store = open()
    assert.equal(store.status().cannotRead, true)
    store.save(viaProxy)
    assert.equal(fs.readFileSync(victim, 'utf8'), 'my private notes')
    assert.equal(open().config.token, viaProxy.token)
  })

  it('lets a record for a removed provider be replaced or cleared, never migrated', (t) => {
    const { open, file, vault } = workspace(t)
    const body = JSON.stringify({ provider: 'retired-service', token: 'retired-secret' })
    const checksum = createHash('sha256').update(body).digest('hex')
    const sealed = vault.encryptString(JSON.stringify({ payload: body, checksum })).toString('base64')
    const record = JSON.stringify({ version: 1, encrypted: sealed })
    fs.writeFileSync(file, record)

    const store = open()
    assert.equal(store.status().cannotRead, true)
    assert.equal(store.config, defaults)
    assert.equal(fs.readFileSync(file, 'utf8'), record)
    assert.throws(() => store.save({ provider: 'retired-service', token: 'retired-secret' }), /provider/)
    store.save({ provider: 'deepseek', token: 'rk-6614', persist: true })
    assert.equal(open().config.deepseekApiKey, 'rk-6614')
    assert.doesNotMatch(JSON.stringify(open().config), /retired-secret/)

    fs.writeFileSync(file, record)
    const mac = open({ platform: 'darwin' })
    assert.equal(mac.status().source, 'locked')
    assert.throws(() => mac.unlock(), /unavailable/)
    assert.equal(mac.config, defaults)
    mac.clear()
    assert.equal(fs.existsSync(file), false)
  })
})

describe('firstVisionSlot', () => {
  const proxyText = { BASE_URL: 'https://example.invalid', AUTH_TOKEN: 'proxy-secret' }
  const withBackup = { ...proxyText, SPACEDIVE_BACKUP_MODEL: 'vision-model' }
  const withMain = { ...withBackup, SPACEDIVE_MODEL: 'native-model' }
  const table = [
    ['nothing configured', {}, null],
    ['only a retired provider key', { GEMINI_API_KEY: 'old-secret' }, null],
    ['text-only proxy', proxyText, null],
    ['backup model but no token', { ...withBackup, AUTH_TOKEN: '' }, null],
    ['blank tokens everywhere', { ...withMain, AUTH_TOKEN: '   ', DEEPSEEK_API_KEY: '    ' }, null],
    ['remote chat endpoint without a key', { CHAT_BASE_URL: 'https://vendor.invalid' }, null],
    ['local chat endpoint', { CHAT_BASE_URL: 'http://localhost:11434' }, 'chat'],
    ['Anthropic key', { ...proxyText, ANTHROPIC_API_KEY: 'anthropic-secret' }, 'anthropic'],
    ['proxy with a vision backup', withBackup, 'alternate'],
    ['proxy with a vision main model', withMain, 'primary'],
    ['DeepSeek key', { ...withMain, DEEPSEEK_API_KEY: 'deep-secret' }, 'deepseek'],
  ]
  for (const [title, env, expected] of table)
    it(`${title} gives ${expected}`, () => {
      const config = readModelConfig(devNull, env)
      const slot = firstVisionSlot(config)
      assert.equal(slot, expected)
      if (slot) assert.equal(resolvePlanner(config, slot).withoutImages, false)
      assert.doesNotMatch(JSON.stringify(describePlanners(config)), /secret/)
    })
})
