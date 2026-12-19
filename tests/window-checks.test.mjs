import test from 'node:test'
import assert from 'node:assert/strict'
import { areaLayout, cropToArea } from '../core/area-view.mjs'
import { toScreenPoint, readReply } from '../core/actions.mjs'
import { planOffline } from '../core/offline-plan.mjs'
import { TaskSession } from '../core/task-session.mjs'
import { chooseLabel } from '../desktop/screen-text.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const screen = { x: -70, y: 30, width: 1280, height: 800 }
const region = { x: 200, y: 90, width: 610, height: 470 }
const overlay = { x: 270, y: 160, width: 360, height: 100 }
const saveBox = { text: 'Export file', x: 120, y: 435, width: 83, height: 54 }
const voicePlan = (text) => planOffline(text, undefined, { voice: true })
const first = (text) => voicePlan(text)[0]

test('cropping, overlay masking, retina scaling and screen points agree', () => {
  const crop = cropToArea(screen, region)
  assert.deepStrictEqual(crop, { x: 130, y: 120, width: 610, height: 470 })
  assert.deepStrictEqual(toScreenPoint({ x: 400, y: 900 }, crop), { x: 374, y: 542 })
  const input = { display: screen, areaBounds: region, panel: overlay }
  assert.deepStrictEqual(areaLayout(input, 1280, 800), {
    width: 610,
    height: 470,
    source: [200, 90, 610, 470],
    mask: [136, 36, 368, 108],
  })
  assert.deepStrictEqual(areaLayout(input, 2560, 1600).source, [400, 180, 1220, 940])
  assert.throws(() => areaLayout(input, 800, 600))
  const outOfRange = [{ x: -1 }, { height: 771 }, { x: 0.3 }, { width: 110 }, { y: NaN }]
  for (const patch of outOfRange) assert.throws(() => cropToArea(screen, { ...region, ...patch }))
})

test('offline grammar handles chained steps and keeps quoted text intact', () => {
  const steps = planOffline('click "Export file" then type "Oak; then Pine"; press tab')
  assert.deepStrictEqual(steps.slice(0, 3), [
    { name: 'locate', label: 'Export file', gesture: 'click' },
    { name: 'type', text: 'Oak; then Pine' },
    { name: 'key', key: 'tab' },
  ])
  const shortcuts = planOffline('undo; italic; previous tab').slice(0, 3)
  assert.deepStrictEqual(
    shortcuts.map((s) => s.key),
    ['primary+z', 'primary+i', 'primary+shift+tab'],
  )
  assert.strictEqual(planOffline('circle “Export file”')[0].label, 'Export file')
  assert.throws(() => readReply('{"actions":[{"name":"locate","gesture":"click","label":"xyz"}]}'))
})

test('spoken punctuation is forgiven without altering dictation or admitting new keys', () => {
  const keys = voicePlan('Press down then, press tab then undo.')
    .slice(0, 3)
    .map((s) => s.key)
  assert.deepStrictEqual(keys, ['down', 'tab', 'primary+z'])
  const keyCases = [
    ['Press Tab.', 'tab'],
    ['Press Page Down.', 'pagedown'],
    ['Press control N.', 'primary+n'],
  ]
  for (const [said, key] of keyCases) assert.strictEqual(first(said).key, key)
  const labelCases = [
    ['Click Export Table Now.', 'Export Table Now'],
    ['Click Share...', 'Share...'],
    ['Click "Tools.".', 'Tools.'],
  ]
  for (const [said, label] of labelCases) assert.strictEqual(first(said).label, label)
  assert.strictEqual(planOffline('Click Tools.')[0].label, 'Tools.')
  const typed = 'after lunch, press tab'
  assert.strictEqual(planOffline('Type after lunch, press tab')[0].text, typed)
  assert.strictEqual(first('Type after lunch, press tab').text, typed)
  assert.strictEqual(first('Type "after lunch, press tab"').text, typed)
  assert.strictEqual(first('Type Goodbye.').text, 'Goodbye.')
  for (const bad of ['Press control W.', 'Press tab if ready.']) assert.throws(() => first(bad))
})

test('label resolution wants one exact match and always marks it for approval', () => {
  const step = planOffline('click export FILE')[0]
  assert.strictEqual(chooseLabel(step, [saveBox]).review, 'OCR · Export file')
  const unusable = [[], [saveBox, saveBox], [{ ...saveBox, text: 'Export filebook' }]]
  for (const boxes of unusable) assert.throws(() => chooseLabel(step, boxes))
})

test('on-screen label commands need consent and respect guide mode before capturing', async () => {
  let located = 0
  const performed = []
  const session = new TaskSession(
    {
      locate(cmd) {
        located += 1
        return chooseLabel(cmd, [saveBox])
      },
      carryOut: (a) => performed.push(a),
    },
    () => {},
  )
  session.config.desktop = true
  await session.startTask('click Export file')
  expectPhase(session, 'error')

  Object.assign(session.config, { readText: true, marksOnly: true })
  await session.startTask('circle Export file then click Export file')
  expectPhase(session, 'error')
  assert.strictEqual(located, 0)
  await session.startTask('circle Export file')
  assert.strictEqual(located, 1)
  assert.strictEqual(performed[0].name, 'mark')

  Object.assign(session.config, { marksOnly: false, skipReview: true })
  for (const [said, voice] of [
    ['click Export file', false],
    ['click Export file.', true],
  ]) {
    const run = session.startTask(said, { voice })
    await new Promise((r) => setImmediate(r))
    expectPhase(session, 'review')
    session.answerReview(session.state.id, false)
    await run
    assert.strictEqual(performed.length, 1)
  }
})
