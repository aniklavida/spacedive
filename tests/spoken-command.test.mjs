import test from 'node:test'
import assert from 'node:assert/strict'
import { spokenDraft, spokenIntent, spokenLabel } from '../desktop/spoken-command.mjs'

const nonText = [null, 42, {}, '']
const pipeList = (text) => text.split(' | ')
const speculationBlockers = [
  ...nonText,
  'y'.repeat(150),
  ...pipeList(
    'Click an | Click evenin | Click "Inbo | Click Inbox? | Click Inbox... | Click Inbox when it opens | ' +
      'Never click Inbox | Click Inbox rather | Click Inbox and Help | Click Inbox then click Ocean',
  ),
  ['click Inbox', 'click Ocean'].join('\n'),
  ['click In', 'box'].join('\u200b'),
  ...pipeList(
    'click 77 88 | click Remove | Click Transfer | click bank card | circle ana@example.org | ' +
      'type "click Inbox" | click Reset account',
  ),
]
const labelBlockers = pipeList(
  'click an | click those | click that one | click Export sorry | click Home and Menu | ' +
    'click Export then | Click Export maybe | click Export when ready | click Phone | click Remove file | ' +
    'click ClearAll | click Send | click Pin Code | circle SessionToken | click Checkout steps | ' +
    'click Login field | mark Secret Passcode | click Export then paste | ' +
    'circle My Big Pile Of Old Notes | click 300 40',
)

test('spoken click vs mark keeps the control text exactly', () => {
  const heard = [
    ['Click Afternoon slot.', 'click', 'Afternoon slot'],
    ['Please click on the "Save agenda" button!', 'click', 'Save agenda'],
    ['Circle Details', 'mark', 'Details'],
    ['Highlight Morning slot', 'mark', 'Morning slot'],
  ]
  for (const [said, gesture, label] of heard) {
    const key = spokenDraft(said)
    assert.ok(key, said)
    assert.deepStrictEqual(spokenIntent(said), { key, label, gesture }, said)
  }
})

test('canvas labels carry a target id; near misses carry none', () => {
  const targets = { 'Click Ocean': ['ocean', 'Ocean'], 'Click Jungle': ['jungle', 'Jungle'] }
  for (const [said, [target, label]] of Object.entries(targets)) {
    assert.deepStrictEqual(spokenIntent(said), { key: said.toLowerCase(), label, gesture: 'click', target })
  }
  assert.strictEqual(spokenIntent('circle ocean').gesture, 'mark')
  assert.strictEqual(spokenIntent('click oceans'), null)
  assert.strictEqual(spokenIntent('click Ocean color'), null)
})

test('world phrases ask for a state, not a toggle', () => {
  const phrases = {
    'Switch to Ocean': 'ocean',
    'Set the world to Jungle.': 'jungle',
    'Fly to the Lava world': 'lava',
  }
  for (const [said, target] of Object.entries(phrases)) {
    const got = spokenIntent(said)
    assert.strictEqual(got?.desired, true, said)
    assert.strictEqual(got.target, target)
    assert.strictEqual(got.gesture, 'click')
    assert.strictEqual(spokenDraft(said), got.key)
  }
})

test('draft keys differ when the final wording differs, and only fold space, case and one ending', () => {
  assert.strictEqual(spokenDraft('  CLICK   Evening slot！ '), 'click evening slot')
  assert.strictEqual(spokenDraft('Please click “Inbox”.'), 'please click “inbox”')
  const revisions = [
    ['Click Save', 'Click Save agenda'],
    ['Circle Save agenda', 'Click Save agenda'],
    ['Click Ocean', 'Switch to Ocean'],
  ]
  for (const [early, later] of revisions) {
    assert.ok(spokenDraft(early))
    assert.notStrictEqual(spokenDraft(early), spokenDraft(later), later)
  }
})

test('unfinished, hedged, corrected, chained or sensitive speech gives no intent and no draft', () => {
  for (const said of speculationBlockers) {
    assert.strictEqual(spokenIntent(said), null, String(said))
    assert.strictEqual(spokenDraft(said), '', String(said))
  }
})

test('targets handled only locally never trigger an early text request', () => {
  for (const said of ['Click Start over', 'Click Ship name']) {
    assert.ok(spokenIntent(said))
    assert.strictEqual(spokenDraft(said), '')
  }
})

test('everyday navigation labels are allowed to start an early plan', () => {
  const samples = ['Circle Search', 'Click Calendar', 'Click Refresh', 'Click the Previous Page button']
  for (const said of samples) assert.strictEqual(spokenDraft(said), said.toLowerCase())
})

test('spokenLabel accepts wider short labels and keeps their casing', () => {
  for (const said of ['Click Ocean', 'Use jungle', 'Circle Save agenda']) {
    assert.deepStrictEqual(spokenLabel(said), spokenIntent(said))
  }
  const extra = [
    ['Click Shared drive.', 'Shared drive', 'click'],
    ['Circle Line Spacing', 'Line Spacing', 'mark'],
    ['Click the Tab 4 button', 'Tab 4', 'click'],
  ]
  for (const [said, label, gesture] of extra) {
    assert.deepStrictEqual(spokenLabel(said), { key: said.toLowerCase().replace(/\.$/, ''), gesture, label })
    assert.strictEqual(spokenIntent(said), null)
    assert.strictEqual(spokenDraft(said), '')
  }
})

test('spokenLabel rejects sensitive, revised, chained or vague targets', () => {
  for (const said of labelBlockers) assert.strictEqual(spokenLabel(said), null, said)
})
