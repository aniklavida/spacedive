import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { addSkill, describeApps, linkApp, linkableApps, serverCommand } from '../desktop/app-links.mjs'

const command = serverCommand({ versions: {}, execPath: '/node' })
function fixture(t, programs = []) {
  const home = mkdtempSync(join(tmpdir(), 'sd-apps-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const place = { home, env: { PATH: '/bin' }, platform: 'linux' }
  const find = (name) => (programs.includes(name) ? '/tools/' + name : null)
  return { home, place, find, of: (id) => describeApps({ place, find }).find((app) => app.id === id) }
}

test('linking Cursor keeps other servers, a copy and the file mode, and runs once', async (t) => {
  const { home, place, find, of } = fixture(t)
  const file = join(home, '.cursor/mcp.json')
  mkdirSync(join(home, '.cursor'))
  const before = '{"mcpServers":{"kept":{"command":"tool-z"}},"theme":7}'
  writeFileSync(file, before, { mode: 0o600 })
  assert.deepEqual([of('cursor').installed, of('cursor').linked], [true, false])
  const state = await linkApp('cursor', { place, find, command })
  assert(state.linked && state.restart)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(saved.mcpServers.kept, { command: 'tool-z' })
  assert.equal(saved.theme, 7)
  assert.equal(saved.mcpServers.spacedive.command, '/node')
  assert.equal(readFileSync(file + '.before-spacedive', 'utf8'), before)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  const written = statSync(file).mtimeMs
  await linkApp('cursor', { place, find, command })
  assert.equal(statSync(file).mtimeMs, written)
})

test('a settings file that cannot be read is left exactly as it was', async (t) => {
  const { home, place, find } = fixture(t)
  const file = join(home, '.config/Claude/claude_desktop_config.json')
  mkdirSync(join(home, '.config/Claude'), { recursive: true })
  for (const text of ['{ "mcpServers": { // comment\n', '"text"', '{"mcpServers":"nope"}']) {
    writeFileSync(file, text)
    await assert.rejects(linkApp('claude', { place, find, command }), /left alone/)
    assert.equal(readFileSync(file, 'utf8'), text)
    assert(!existsSync(file + '.before-spacedive'))
  }
})

test('command line apps are linked by their own command, with the server path last', async (t) => {
  const { place, find } = fixture(t, ['claude', 'codex', 'opencode', 'agy', 'gemini'])
  for (const id of linkableApps.filter((name) => !['claude', 'cursor'].includes(name))) {
    const calls = []
    const run = (program, args, _options, done) => done(null, calls.push([program, args]))
    await linkApp(id, { place, find, run, command })
    const [[program, args]] = calls
    assert.match(program, /^\/tools\//)
    assert.deepEqual(args.slice(0, 2), ['mcp', 'add'])
    assert(args.includes('spacedive'))
    assert.deepEqual(args.slice(-2), command)
  }
  const fails = (_program, _args, _options, done) => done(Error('no'))
  await assert.rejects(linkApp('codex', { place, find, run: fails, command }), /docs\/mcp\.md/)
})

test('an app that is missing or unknown is refused', async (t) => {
  const { place, find } = fixture(t)
  await assert.rejects(linkApp('codex', { place, find, command }), /Codex was not found/)
  await assert.rejects(linkApp('__proto__', { place, find, command }), /Choose an app/)
})

test('the server runs on Node, or on the runtime of the packaged app', () => {
  assert.equal(command[0], '/node')
  assert.match(command[1], /desktop[\\/]mcp-server\.mjs$/)
  const packaged = { versions: { electron: '41' }, execPath: '/Apps/Dive', find: () => null }
  if (process.platform !== 'win32')
    assert.deepEqual(serverCommand(packaged).slice(0, 3), [
      '/usr/bin/env',
      'ELECTRON_RUN_AS_NODE=1',
      '/Apps/Dive',
    ])
  assert.equal(serverCommand({ ...packaged, find: () => '/opt/node' })[0], '/opt/node')
})

test('the skill comes with the tools, and a folder of another skill with that name is left alone', async (t) => {
  const { home, place, find } = fixture(t, ['claude', 'codex'])
  const run = (program, args, options, done) => done(null)
  await linkApp('claude-code', { place, find, run, command })
  await linkApp('codex', { place, find, run, command })
  for (const file of [
    join(home, '.claude/skills/spacedive/SKILL.md'),
    join(home, '.codex/skills/spacedive/SKILL.md'),
  ])
    assert.match(readFileSync(file, 'utf8'), /^name: spacedive$/m)
  const other = join(home, 'foreign')
  mkdirSync(join(other, 'spacedive'), { recursive: true })
  writeFileSync(join(other, 'spacedive/SKILL.md'), '---\nname: unrelated-skill\n---\n')
  assert.equal(addSkill(other), null)
  assert.match(readFileSync(join(other, 'spacedive/SKILL.md'), 'utf8'), /unrelated-skill/)
})
