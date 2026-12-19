import test from 'node:test'
import assert from 'node:assert/strict'
import { planShortcut } from '../core/shortcut-plan.mjs'
import { TaskSession } from '../core/task-session.mjs'
import { chooseLabel } from '../desktop/screen-text.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const baseConfig = { mode: 'vision', desktop: true }
const doneStep = { name: 'done', text: 'Done' }
const findKeys = { name: 'key', key: 'primary+f' }
const FIND_PHRASE = 'find then type "Granite Hill"'
const microtask = () => new Promise((resolve) => setImmediate(resolve))

// Session with a model stub that records every task it is asked to plan.
function build(configPatch = {}, agentPatch = {}) {
  const rec = { modelTasks: [], performed: [] }
  const session = new TaskSession(
    {
      plan(task) {
        rec.modelTasks.push(task)
        return [doneStep]
      },
      carryOut: (a) => rec.performed.push(a),
      ...agentPatch,
    },
    () => {},
  )
  Object.assign(session.config, baseConfig, configPatch)
  rec.session = session
  return rec
}

const exactCommands = [
  [' Please open a new tab! ', { name: 'key', key: 'primary+t' }],
  ['scroll to the bottom', { name: 'key', key: 'end' }],
  ['Scroll DOWN 900 pixels', { name: 'scroll', dy: 900 }],
  ['move 640, 72', { name: 'move', x: 640, y: 72 }],
]
for (const [said, expected] of exactCommands) {
  test(`local shortcut for exact command: ${said.trim()}`, () => {
    assert.deepStrictEqual(planShortcut(said, baseConfig), [expected, doneStep])
  })
}

test('free-form, chained or mode-mismatched requests fall through to the planner', () => {
  const readable = { ...baseConfig, readText: true }
  const fallThrough = [
    'do not scroll down',
    'scroll down if the menu is open',
    'click 12,13 then undo',
    'click Save',
    'type "x"',
    'click "x" then click "y"',
  ]
  for (const said of fallThrough) assert.strictEqual(planShortcut(said, readable), null, said)
  for (const patch of [{ desktop: false }, { mode: 'live' }, { shortcuts: false }]) {
    assert.strictEqual(planShortcut('next tab', { ...baseConfig, ...patch }), null)
  }
  assert.strictEqual(planShortcut('click "Save"', baseConfig), null)
})

test('out-of-range explicit numbers fail locally without capture, input or model', async () => {
  const r = build()
  const invalid = ['scroll down 0', 'scroll up 10000', 'scroll down -1', 'click 1001,0', 'click 1,10000']
  for (const said of invalid) {
    await r.session.startTask(said)
    expectPhase(r.session, 'error', said)
    assert.strictEqual(r.session.state.report.route, 'local')
  }
  assert.strictEqual(r.performed.length, 0)
  assert.strictEqual(r.modelTasks.length, 0)
})

test('"a little more" continues in the earlier direction for 15 seconds only', () => {
  const previous = { time: 500, direction: -1 }
  for (const said of ['a little more', 'scroll a little more']) {
    assert.deepStrictEqual(planShortcut(said, baseConfig, previous, 15499), [
      { name: 'scroll', dy: -200 },
      doneStep,
    ])
    for (const tooEarlyOrLate of [499, 15500]) {
      assert.strictEqual(planShortcut(said, baseConfig, previous, tooEarlyOrLate), null)
    }
    assert.strictEqual(planShortcut(said, baseConfig), null)
  }
})

test('only the latest completed local scroll feeds a follow-up', async () => {
  const r = build()
  const { session } = r
  await session.startTask('scroll up', { voice: true })
  await session.startTask('a bit more')
  assert.deepStrictEqual(r.performed, [
    { name: 'scroll', dy: -380 },
    { name: 'scroll', dy: -200 },
  ])
  assert.strictEqual(session.state.report.route, 'local')
  assert.strictEqual(session.state.report.requests.length, 0)
  assert.strictEqual(r.modelTasks.length, 0)

  await session.startTask('clear marks')
  await session.startTask('scroll a little more')
  assert.strictEqual(session.state.report.route, 'vision')
  assert.deepStrictEqual(
    r.modelTasks.map((t) => [t.goal, t.memory]),
    [['scroll a little more', []]],
  )
  await session.startTask('scroll down')
  session.stopTask()
  await session.startTask('a bit more')
  assert.strictEqual(r.modelTasks.length, 2)
})

test('local scrolls stay out of model context, and a model scroll cannot seed a shortcut', async () => {
  const asked = []
  const r = build(
    {},
    {
      plan(task) {
        task.observe({ hash: String(task.rounds) })
        asked.push(task)
        return asked.length === 1 ? [{ name: 'scroll', dy: -300 }, doneStep] : [doneStep]
      },
    },
  )
  const { session } = r
  await session.startTask('scroll down')
  await session.startTask('scroll down if the menu is open')
  await session.startTask('a little more')
  assert.deepStrictEqual(
    asked.map((t) => t.goal),
    ['scroll down if the menu is open', 'scroll down if the menu is open', 'a little more'],
  )
  assert.deepStrictEqual(asked[0].memory, [])
  assert.strictEqual(asked[0].previous, undefined)
  assert.deepStrictEqual(
    r.performed.map((a) => a.dy),
    [380, -300],
  )
})

test('offline mode never invents a scroll when the follow-up has no valid history', async () => {
  const r = build({ mode: 'local' })
  const stale = { direction: -1, time: performance.now() - 15001 }
  for (const history of [null, stale]) {
    r.session.scroll = history
    await r.session.startTask('scroll a little more')
    expectPhase(r.session, 'error')
  }
  assert.strictEqual(r.performed.length, 0)
})

test('quick commands respect guide mode, click consent and stale approval ids', async () => {
  const r = build({ marksOnly: true })
  const { session } = r
  await session.startTask('click 10,20')
  expectPhase(session, 'error')
  await session.startTask('circle 10,20')
  assert.strictEqual(r.performed[0].name, 'mark')

  session.config.marksOnly = false
  const clickRun = session.startTask('click 10,20')
  expectPhase(session, 'review')
  const oldId = session.state.id
  session.config.skipReview = true
  const tabRun = session.startTask('new tab')
  await clickRun
  session.answerReview(oldId, true)
  expectPhase(session, 'review')
  assert.strictEqual(r.performed.length, 1)
  session.answerReview(session.state.id, true)
  await tabRun
  await session.startTask('click 10,20')
  assert.deepStrictEqual(r.performed.slice(1), [
    { name: 'key', key: 'primary+t' },
    { name: 'click', x: 10, y: 20 },
  ])
  assert.strictEqual(r.modelTasks.length, 0)
  assert.strictEqual(session.memory.length, 0)
})

test('quoted on-screen labels run locally, ask first, and refuse duplicates', async () => {
  const readable = { ...baseConfig, readText: true }
  assert.deepStrictEqual(planShortcut('circle "“Release 3,4”"', readable)[0], {
    name: 'locate',
    gesture: 'mark',
    label: '“Release 3,4”',
  })
  assert.throws(() => planShortcut('click "  "', readable))

  const saveClose = { text: 'Print; then exit', x: 360, y: 410, width: 170, height: 36 }
  let visible = [saveClose]
  const r = build({ readText: true, skipReview: true }, { locate: (cmd) => chooseLabel(cmd, visible) })
  const { session } = r
  const first = session.startTask('click 「Print; then exit」')
  await microtask()
  expectPhase(session, 'review')
  assert.match(session.state.review, /Print; then exit/)
  session.answerReview(session.state.id, false)
  await first
  visible = [saveClose, saveClose]
  await session.startTask('click "Print; then exit"')
  expectPhase(session, 'error')
  assert.match(session.state.text, /[Mm]ore than one/)
  assert.strictEqual(r.performed.length, 0)
  assert.strictEqual(r.modelTasks.length, 0)
})

test('taking over during a local click neither repeats it nor hands it to the model', async () => {
  const gate = Promise.withResolvers()
  let clicks = 0
  const r = build(
    { skipReview: true },
    {
      carryOut() {
        clicks += 1
        return gate.promise
      },
    },
  )
  const run = r.session.startTask('click 500,500')
  expectPhase(r.session, 'running')
  r.session.handOver()
  gate.resolve()
  await run
  await r.session.continueTask()
  expectPhase(r.session, 'idle')
  assert.strictEqual(clicks, 1)
  assert.strictEqual(r.modelTasks.length, 0)
})

test('polite phrasing of scroll, find and tab commands is still handled on device', async () => {
  const r = build()
  const { session } = r
  const phrases = [
    ['would you scroll down please?', 380],
    ['please scroll the page up a bit', -200],
    ['find on page', 'primary+f'],
    ['search the page', 'primary+f'],
    ['go to previous tab', 'primary+shift+tab'],
    ['bold the selection', 'primary+b'],
  ]
  for (const [said, outcome] of phrases) {
    const run = session.startTask(said, { voice: true })
    const isKey = typeof outcome === 'string'
    if (isKey) {
      expectPhase(session, 'review', said)
      session.answerReview(session.state.id, true)
    }
    await run
    expectPhase(session, 'done', said)
    assert.strictEqual(session.state.report.route, 'local', said)
    assert.strictEqual(session.state.report.requests.length, 0)
    const expected = isKey ? { name: 'key', key: outcome } : { name: 'scroll', dy: outcome }
    assert.deepStrictEqual(r.performed.pop(), expected, said)
  }
  assert.strictEqual(r.performed.length, 0)
  assert.strictEqual(r.modelTasks.length, 0)
  session.config.marksOnly = true
  await session.startTask('please scroll down')
  expectPhase(session, 'error')
  assert.strictEqual(r.performed.length, 0)
  assert.strictEqual(r.modelTasks.length, 0)
})

test('politeness does not hide conditions, negation, questions or multi-step asks', () => {
  const notShortcuts = [
    'could you scroll down if the menu is open?',
    'please do not scroll down',
    'please scroll down then undo',
    'scroll down?',
    'find on page "a phrase"',
    'zoom in',
  ]
  for (const said of notShortcuts) assert.strictEqual(planShortcut(said, baseConfig), null, said)
})

for (const query of ['Granite Hill', 'if; then cancel']) {
  test(`quoted find (“${query}”) needs two separate approvals and uses no capture or OCR`, async () => {
    const r = build(
      { skipReview: true, readText: true },
      {
        locate() {
          throw Error('unexpected OCR')
        },
      },
    )
    const { session } = r
    const run = session.startTask(`find then type "${query}"`)
    expectPhase(session, 'review')
    assert.match(session.state.text, /primary\+f/)
    const firstId = session.state.id
    session.answerReview(firstId, true)
    await microtask()
    expectPhase(session, 'review')
    assert.ok(session.state.text.includes(query))
    assert.deepStrictEqual(r.performed, [findKeys])
    assert.notStrictEqual(session.state.id, firstId)
    session.answerReview(firstId, true)
    expectPhase(session, 'review')
    session.answerReview(session.state.id, true)
    await run
    expectPhase(session, 'done')
    assert.deepStrictEqual(r.performed, [findKeys, { name: 'type', text: query }])
    assert.strictEqual(session.state.report.route, 'local')
    assert.strictEqual(session.state.report.requests.length, 0)
    assert.strictEqual(session.memory.length, 0)
    assert.strictEqual(r.modelTasks.length, 0)
  })
}

test('quoted find ignores conditions, extra steps, unquoted text and other routes', async () => {
  const notFind = [
    'find then type Granite Hill',
    'find then type "two" then type "things"',
    'find then type "sample" if the browser is open',
    'find then type "example", never mind',
    'find then type "example" then press enter',
    'find then type "incomplete”',
  ]
  for (const said of notFind) assert.strictEqual(planShortcut(said, baseConfig), null, said)
  for (const patch of [{ shortcuts: false }, { desktop: false }, { mode: 'live' }, { mode: 'local' }]) {
    assert.strictEqual(planShortcut(FIND_PHRASE, { ...baseConfig, ...patch }), null)
  }
  const r = build({ shortcuts: false })
  await r.session.startTask(FIND_PHRASE)
  assert.strictEqual(r.modelTasks.length, 1)
  assert.strictEqual(r.performed.length, 0)
})

test('find rejects unusable literals and honors guide mode and a declined second step', async () => {
  const r = build()
  const { session } = r
  for (const said of [
    'find then type ""',
    'find then type "line\nbreak"',
    `find then type "${'a'.repeat(121)}"`,
  ]) {
    await session.startTask(said)
    expectPhase(session, 'error')
  }
  session.config.marksOnly = true
  await session.startTask(FIND_PHRASE)
  expectPhase(session, 'error')
  assert.strictEqual(r.performed.length, 0)

  session.config.marksOnly = false
  const run = session.startTask(FIND_PHRASE)
  session.answerReview(session.state.id, true)
  await microtask()
  session.answerReview(session.state.id, false)
  await run
  assert.deepStrictEqual(r.performed, [findKeys])
  assert.strictEqual(r.modelTasks.length, 0)
  expectPhase(session, 'idle')
})

test('a find interrupted by takeover cannot resume typing into an unknown field', async () => {
  const gate = Promise.withResolvers()
  const sent = []
  const r = build(
    {},
    {
      carryOut(a) {
        sent.push(a)
        return gate.promise
      },
    },
  )
  const run = r.session.startTask(FIND_PHRASE)
  r.session.answerReview(r.session.state.id, true)
  await microtask()
  expectPhase(r.session, 'running')
  r.session.handOver()
  gate.resolve()
  await run
  await r.session.continueTask()
  expectPhase(r.session, 'idle')
  assert.deepStrictEqual(sent, [findKeys])
  assert.strictEqual(r.modelTasks.length, 0)
})

test('"open <installed app>" is resolved locally', async () => {
  const { findApp } = await import('../desktop/installed-apps.mjs')
  const installed = ['Google Chrome', 'WhatsApp', 'Google Docs', 'PhotoCraft Beta', 'Draw Beta']
  const lookup = (said) => findApp(said, installed)
  const plan = (said, patch = {}) => planShortcut(said, { ...baseConfig, ...patch }, null, 0, lookup)
  const opens = [
    ['open google chrome', 'Google Chrome'],
    ['Please open Chrome.', 'Google Chrome'],
    ['launch the whats app app', 'WhatsApp'],
  ]
  for (const [said, app] of opens) {
    assert.deepStrictEqual(plan(said), [
      { name: 'openApp', app },
      { name: 'done', text: `Opened ${app}` },
    ])
  }
  for (const said of ['open facebook', 'open beta', 'open chrome and go to facebook', 'do not open chrome']) {
    assert.strictEqual(plan(said), null, said)
  }
  assert.strictEqual(plan('open chrome', { marksOnly: true }), null)
  assert.strictEqual(planShortcut('open chrome', baseConfig), null)
})
