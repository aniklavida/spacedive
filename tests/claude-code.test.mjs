import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { claudeCodeStatus, createClaudeCode, findClaudeCode } from '../desktop/claude-code.mjs'
import { writeSignInScript } from '../desktop/programs.mjs'
import { createConnectionStore } from '../desktop/connections.mjs'
import { describePlanners, firstVisionSlot, readModelConfig } from '../desktop/model-config.mjs'

const image = 'data:image/png;base64,' + readFileSync('assets/icon.png').toString('base64')
const task = {
  goal: 'Open the menu',
  config: { desktop: true, pace: 'fast', marksOnly: false },
  history: [],
  memory: [],
  rounds: 1,
}
const planText = '{"actions":[{"name":"done","text":"Finished"}]}'
const events = [
  { type: 'message_start', message: { usage: { input_tokens: 3 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: planText } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
  { type: 'message_stop' },
]
const streamed = [
  ...events.map((event) => ({ type: 'stream_event', event })),
  { type: 'result', is_error: false, result: planText, stop_reason: 'end_turn', usage: {} },
]
const signedOut = { type: 'assistant', error: 'authentication_failed', message: { content: [] } }

// Stands in for the installed program: records its input and replies on cue.
function fakeProgram(replies) {
  const started = []
  const launch = (program, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      killed: false,
      kill() {
        child.killed = true
      },
    })
    let input = ''
    child.stdin.on('data', (chunk) => (input += chunk))
    child.stdin.on('end', async () => {
      child.request = JSON.parse(input)
      // The real program writes over time, and a line can arrive in two parts.
      for (const line of replies) {
        const text = JSON.stringify(line) + '\n'
        child.stdout.write(text.slice(0, 9))
        await new Promise((resolve) => setTimeout(resolve, 2))
        child.stdout.write(text.slice(9))
      }
    })
    started.push({ program, args, options, child })
    return child
  }
  return {
    started,
    planner: createClaudeCode({ find: () => '/fake/claude', launch, environment: () => ({}) }),
  }
}
const ask = (planner, signal = new AbortController().signal, extra = {}) =>
  planner.plan({ model: 'claude-opus-5-5' }, { ...task, ...extra }, image, signal)

test('Claude Code plans from a screenshot without tools, an API key or saved history', async () => {
  const { started, planner } = fakeProgram(streamed)
  const early = []
  const actions = await ask(planner, undefined, { onEarlyAction: (action) => early.push(action.name) })
  assert.deepEqual(actions, [{ name: 'done', text: 'Finished' }])
  assert.deepEqual(early, ['done'])
  const { args, child } = started[0]
  assert.equal(args[args.indexOf('--tools') + 1], '')
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence'])
    assert(args.includes(flag))
  assert(!args.some((arg) => /dangerously|bypass/.test(arg)))
  assert.deepEqual(
    child.request.message.content.map((part) => part.type),
    ['text', 'image'],
  )
  assert(child.killed)
  planner.close()
})

test('a waiting Claude Code process answers the next step and is never reused', async () => {
  const { started, planner } = fakeProgram(streamed)
  await ask(planner)
  assert.equal(started.length, 2, 'one spare is started after a reply')
  await ask(planner)
  assert(started[1].child.request, 'the spare answered')
  assert.equal(started.length, 3)
  planner.close()
  assert(started.every(({ child }) => child.killed))
})

test('Claude Code problems become plain sentences', async () => {
  await assert.rejects(ask(fakeProgram([signedOut]).planner), /Sign in to Claude Code again/)
  await assert.rejects(ask(fakeProgram([{ ...signedOut, error: 'rate_limit' }]).planner), /reached its limit/)
  await assert.rejects(ask(createClaudeCode({ find: () => null })), /not installed/)
})

test('stopping a task stops Claude Code', async () => {
  const { started, planner } = fakeProgram([])
  const stop = new AbortController()
  const reply = ask(planner, stop.signal)
  setImmediate(() => stop.abort())
  await assert.rejects(reply, { name: 'AbortError' })
  assert(started[0].child.killed)
  assert.equal(started.length, 1)
})

test('the status check returns no account details', async () => {
  const run = (_program, _args, _options, done) =>
    done(null, JSON.stringify({ loggedIn: true, email: 'person@example.invalid', subscriptionType: 'max' }))
  const status = await claudeCodeStatus({ program: '/fake/claude', run })
  assert.deepEqual(status, { installed: true, signedIn: true, plan: 'max' })
  const broken = (_program, _args, _options, done) => done(Error('old'), '')
  assert.equal((await claudeCodeStatus({ program: '/fake/claude', run: broken })).signedIn, false)
  assert.equal((await claudeCodeStatus({ program: null })).installed, false)
})

test('finding and opening Claude Code handles missing programs and quotes', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'spacedive-code-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const program = join(folder, 'claude')
  assert.equal(findClaudeCode({ env: { SPACEDIVE_CLAUDE_PATH: program } }), null)
  writeFileSync(program, '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(findClaudeCode({ env: { SPACEDIVE_CLAUDE_PATH: program } }), program)
  const file = writeSignInScript("/it's here/claude", { folder })
  assert.match(readFileSync(file, 'utf8'), /exec '\/it'\\''s here\/claude' auth login\n$/)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o700)
})

test('choosing Claude Code is remembered without a credential or Keychain use', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'spacedive-code-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const refuse = () => assert.fail('the secret store must stay closed')
  const safeStorage = { isEncryptionAvailable: refuse, encryptString: refuse, decryptString: refuse }
  const base = readModelConfig('/missing', {})
  const open = () => createConnectionStore({ safeStorage, directory, base, platform: 'darwin' })
  open().save({ provider: 'claude-code', model: 'claude-sonnet-5-5', token: 'ignored-value', persist: true })
  const restored = open()
  assert.equal(restored.status().source, 'saved')
  assert.equal(firstVisionSlot(restored.config), 'claudeCode')
  assert.equal(describePlanners(restored.config).claudeCode.model, 'claude-sonnet-5-5')
  assert.doesNotMatch(readFileSync(join(directory, readdirSync(directory)[0]), 'utf8'), /ignored-value/)
})
