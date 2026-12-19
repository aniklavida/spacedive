import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { agentStatus, createAgentProgram, usableModels } from '../desktop/agent-programs.mjs'
import { createConnectionStore } from '../desktop/connections.mjs'
import {
  describePlanners,
  firstVisionSlot,
  readModelConfig,
  resolvePlanner,
} from '../desktop/model-config.mjs'
import { programEnvironment } from '../desktop/programs.mjs'

const image = 'data:image/png;base64,' + Buffer.from('picture').toString('base64')
const task = {
  goal: 'Open the menu',
  config: { desktop: true, pace: 'fast', marksOnly: false },
  history: [],
  memory: [],
  rounds: 1,
}
const plan = '{"actions":[{"name":"click","x":400,"y":300},{"name":"done","text":"Open"}]}'

function fakeProgram(lines, { silent = false } = {}) {
  const started = []
  const launch = (program, args, options) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.kill = () => (child.killed = true)
    const flag = args.includes('--image') ? '--image' : '--file'
    const imageFile = args.includes(flag) ? args[args.indexOf(flag) + 1] : ''
    const run = {
      program,
      args,
      options,
      child,
      asked: '',
      imageFile,
      folder: imageFile && dirname(imageFile),
      files: imageFile ? readdirSync(dirname(imageFile)) : [],
      mode: imageFile ? statSync(imageFile).mode & 0o777 : 0,
      picture: imageFile ? readFileSync(imageFile, 'utf8') : '',
    }
    started.push(run)
    child.stdin.on('data', (chunk) => (run.asked += chunk))
    child.stdin.on('end', () => {
      if (silent) return
      child.stdout.write(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
      child.stdout.once('end', () => child.emit('close', 0)).end()
    })
    return child
  }
  return { started, launch }
}
const make = (name, fake, more) =>
  createAgentProgram(name, {
    find: () => '/fake/' + name,
    launch: fake.launch,
    environment: () => ({ PATH: '/fake' }),
    ...more,
  })
const ask = (planner, model, signal = new AbortController().signal) => planner({ model }, task, image, signal)

test('Codex reads one screenshot with its tools off and leaves no file behind', async () => {
  const fake = fakeProgram([
    { type: 'thread.started', thread_id: 'x' },
    { type: 'item.completed', item: { type: 'agent_message', text: plan } },
    { type: 'turn.completed' },
  ])
  const actions = await ask(make('codex', fake), 'default')
  assert.equal(actions[0].name, 'click')
  const [run] = fake.started
  assert.equal(fake.started.length, 1)
  for (const flag of ['--ephemeral', '--ignore-user-config', 'read-only', 'features.shell_tool=false'])
    assert(run.args.includes(flag), flag)
  assert(!run.args.includes('--model'))
  assert(!run.args.join(' ').includes(task.goal))
  assert.match(run.asked, /Open the menu/)
  assert.deepEqual([run.mode, run.picture], [0o600, 'picture'])
  assert(!existsSync(run.folder))
})

test('OpenCode runs an agent that may do nothing, and its session is deleted', async () => {
  const fake = fakeProgram([
    { type: 'step_start', sessionID: 'ses_1' },
    { type: 'text', sessionID: 'ses_1', part: { text: '```json\n' + plan + '\n```' } },
  ])
  const actions = await ask(make('opencode', fake), 'deepseek/deepseek-flash#none')
  assert.equal(actions[0].name, 'click')
  const [run, forget] = fake.started
  assert(run.files.includes('opencode.json'))
  assert.equal(run.options.env.PWD, run.options.cwd)
  assert.equal(run.args[run.args.indexOf('--model') + 1], 'deepseek/deepseek-flash#none')
  assert.deepEqual(forget.args, ['session', 'delete', 'ses_1'])
  assert(!existsSync(run.folder))
})

test('failures name the program and what to do, never its raw reply', async () => {
  const quota = fakeProgram([
    { type: 'error', sessionID: 'ses_2', error: { type: 'provider.quota', message: 'secret detail 429' } },
  ])
  await assert.rejects(ask(make('opencode', quota), 'a/b'), (error) => {
    assert.match(error.message, /OpenCode has reached a usage limit/)
    assert.doesNotMatch(error.message, /secret/)
    return true
  })
  assert.equal(quota.started.length, 2)
  const prose = fakeProgram([{ type: 'turn.failed', error: { message: '401 Unauthorized' } }])
  await assert.rejects(ask(make('codex', prose), 'default'), /Sign in to Codex again/)
  const missing = createAgentProgram('codex', { find: () => null })
  await assert.rejects(ask(missing, 'default'), /Codex is not installed/)
})

test('stopping a task and a silent program both end the child process', async (t) => {
  // A real child keeps the process alive. These stand-ins do not.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const stopped = fakeProgram([], { silent: true })
  const stop = new AbortController()
  const reply = ask(make('codex', stopped), 'default', stop.signal)
  setImmediate(() => stop.abort())
  await assert.rejects(reply, { name: 'AbortError' })
  assert(stopped.started[0].child.killed)
  assert(!existsSync(stopped.started[0].folder))
  const slow = fakeProgram([], { silent: true })
  await assert.rejects(ask(make('codex', slow, { limitMs: 40 }), 'default'), /Codex did not respond/)
  assert(slow.started[0].child.killed)
})

test('the model list keeps models that see, and leaves free OpenCode models to OpenCode', () => {
  const model = (providerID, id, more = {}) => ({
    providerID,
    id,
    name: id,
    capabilities: { input: ['text', 'image'], output: ['text'] },
    cost: [{ input: 1, output: 2 }],
    ...more,
  })
  const free = { cost: [{ input: 0, output: 0 }] }
  const list = usableModels({
    data: [
      model('anthropic', 'claude-opus-5-5'),
      model('deepseek', 'deepseek-flash', { variants: [{ id: 'high' }, { id: 'none' }] }),
      model('deepseek', 'words-only', { capabilities: { input: ['text'], output: ['text'] } }),
      model('opencode', 'some-model-free', free),
      model('lmstudio', 'own-model', free),
      model('openai', 'switched-off', { enabled: false }),
      model('bad provider', 'x'),
    ],
  })
  assert.deepEqual(
    list.map(({ id }) => id),
    ['deepseek/deepseek-flash#none', 'anthropic/claude-opus-5-5', 'lmstudio/own-model'],
  )
  assert.deepEqual(usableModels(null), [])
})

test('the status check says only whether it is installed and signed in', async () => {
  const says =
    (text, notes = '') =>
    (_program, _args, _options, done) =>
      done(null, text, notes)
  assert.deepEqual(await agentStatus('codex', { program: '/x', run: says('', 'Logged in using ChatGPT') }), {
    installed: true,
    signedIn: true,
    models: [],
  })
  assert.equal((await agentStatus('codex', { program: '/x', run: says('Not logged in') })).signedIn, false)
  assert.equal((await agentStatus('opencode', { program: '/x', run: says('old version') })).signedIn, false)
  assert.equal((await agentStatus('opencode', { program: null })).installed, false)
})

test('a chosen program is remembered without a credential or Keychain use', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'spacedive-programs-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const refuse = () => assert.fail('the secret store must stay closed')
  const safeStorage = { isEncryptionAvailable: refuse, encryptString: refuse, decryptString: refuse }
  const base = readModelConfig('/missing', {})
  const open = () => createConnectionStore({ safeStorage, directory, base, platform: 'darwin' })
  for (const [provider, model, slot] of [
    ['codex', 'default', 'codex'],
    ['opencode', 'deepseek/deepseek-flash#none', 'opencode'],
  ]) {
    open().save({ provider, model, token: 'ignored-value', persist: true })
    const { config, status } = open()
    assert.equal(status().source, 'saved')
    assert.equal(firstVisionSlot(config), slot)
    assert.equal(resolvePlanner(config, slot).model, model)
    assert.equal(describePlanners(config)[slot].model, model)
    assert.doesNotMatch(readFileSync(join(directory, readdirSync(directory)[0]), 'utf8'), /ignored-value/)
  }
  assert.throws(() => open().save({ provider: 'opencode', model: 'no-slash' }), /Choose a model/)
})

test('a program starts outside the session of an agent that opened this app', () => {
  const env = programEnvironment('/tools/codex', {
    PATH: '/bin',
    CLAUDECODE: '1',
    CODEX_THREAD_ID: 'x',
    OPENCODE: '1',
    CODEX_HOME: '/home/codex',
    HOME: '/home',
  })
  assert.deepEqual(Object.keys(env).sort(), ['CODEX_HOME', 'HOME', 'PATH'])
  assert(env.PATH.startsWith('/tools'))
})
