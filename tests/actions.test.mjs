import test from 'node:test'
import assert from 'node:assert/strict'
import {
  approvalReason,
  readAction,
  describeAction,
  wantsApproval,
  readReply,
  toScreenPoint,
} from '../core/actions.mjs'

const INVALID = /Invalid action format/
const quick = { desktop: true, skipReview: true }
const parse = readAction
const drawing = (points) => ({ name: 'draw', points })
const typeStep = (text) => ({ name: 'type', text })

test('draw: rounds valid points and rejects any malformed point', () => {
  const parsed = readAction({
    name: 'draw',
    points: [
      [2.3, 7.7],
      [640, 310],
      [915, 88.4],
    ],
    color: 'red',
    label: 'Path',
  })
  assert.deepStrictEqual(parsed, {
    name: 'draw',
    points: [
      [2, 8],
      [640, 310],
      [915, 88],
    ],
    color: 'red',
    label: 'Path',
  })

  const goodPoint = [310, 420]
  const badPointLists = [
    [undefined, goodPoint],
    [null, goodPoint],
    [{ x: 5, y: 6 }, goodPoint],
    [[77], [3, 4]],
    [
      [1, 2, 3],
      [3, 4],
    ],
    ['12,34', [3, 4]],
  ]
  for (const points of badPointLists) {
    assert.throws(() => parse(drawing(points)), INVALID)
  }
  for (const points of [
    [[8, 9], null],
    [[8, 9], [4]],
  ]) {
    const wire = JSON.stringify({ actions: [drawing(points)] })
    assert.throws(() => readReply(wire), INVALID)
  }
})

test('scroll and mark defaults, plus approval basics, wording and point scaling', () => {
  assert.throws(() => parse({ dy: 0, name: 'scroll' }), /zero/)
  assert.deepStrictEqual(parse({ dy: -340, name: 'scroll' }), { dy: -340, name: 'scroll' })
  assert.deepStrictEqual(readAction({ name: 'scroll', dy: 90, x: 410, y: 630 }), {
    name: 'scroll',
    dy: 90,
    x: 410,
    y: 630,
  })
  const mark = parse({ name: 'mark', x: 250, y: 720 })
  assert.deepStrictEqual([mark.width, mark.height, mark.shape, mark.color], [110, 100, 'circle', 'clay'])
  assert.strictEqual(mark.x + mark.y, 970)

  const plainClick = { name: 'click', x: 9, y: 14 }
  assert.strictEqual(wantsApproval(plainClick, quick), false)
  assert.strictEqual(wantsApproval({ ...plainClick, review: 'Look first' }, quick), true)
  assert.strictEqual(wantsApproval({ name: 'type', text: 'abc' }, quick), true)
  assert.strictEqual(describeAction({ name: 'scroll', dy: -35 }), 'Scroll up')
  assert.strictEqual(describeAction({ name: 'scroll', dy: 35 }), 'Scroll down')
  const box = { x: 60, y: 90, width: 801, height: 401 }
  assert.deepStrictEqual(toScreenPoint({ x: 250, y: 750 }, box), { x: 260, y: 390 })
})

const everyRiskyLabel = [
  'Accept cookies',
  'Agree and continue',
  'Allow access',
  'Authorize app',
  'Buy ticket',
  'Check out',
  'Checkout',
  'Confirm booking',
  'Delete row',
  'Donate $5',
  'Empty the trash',
  'Empty bin',
  'Empty cart',
  'Erase disk',
  'Install update',
  'Log out',
  'Move to Trash',
  'Move to bin',
  'Order pizza',
  'Pay invoice',
  'Place bid',
  'Post comment',
  'Publish page',
  'Purchase plan',
  'Remove item',
  'Send',
  'Sign out',
  'Submit form',
  'Subscribe',
  'Transfer funds',
  'Tweet this',
  'Uninstall',
  'Withdraw cash',
  '  “Send” later',
  'পাঠান',
  'মুছে ফেলুন',
  'কিনুন',
  'জমা দিন',
]
const harmlessLabels = [
  'Google Chrome',
  'Sender',
  'Blog post',
  'Empty page area',
  'Payment history',
  'Ordering guide',
  'Next',
  'Postcard',
]
const everyRiskyGoal = [
  'buy',
  'comment',
  'delete',
  'email',
  'e-mail',
  'erase',
  'message',
  'order',
  'pathao',
  'pathaw',
  'patha',
  'pay',
  'post',
  'publish',
  'purchase',
  'remove',
  'reply',
  'send',
  'submit',
  'transfer',
  'tweet',
]
const sensitiveApps = [
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'dev.warp.Warp-Stable',
  'com.mitchellh.ghostty',
  'net.kovidgoyal.kitty',
  'org.alacritty',
  'com.github.wez.wezterm',
  'co.zeit.hyper',
  'com.apple.ScriptEditor2',
  'com.apple.systempreferences',
  'com.apple.keychainaccess',
  'com.apple.Passwords',
  'com.1password.1password',
  'com.bitwarden.desktop',
  'com.lastpass.LastPass',
  'com.dashlane.dashlane',
]

test('quick mode: every weighty label waits for approval and ordinary ones do not', () => {
  const chrome = { goal: 'Look around the shop', app: 'com.google.Chrome' }
  const why = (action, ctx = chrome) => approvalReason(action, quick, ctx)
  const clickOn = (label) => readAction({ name: 'click', x: 7, y: 8, label })
  for (const label of everyRiskyLabel) assert.notStrictEqual(why(clickOn(label)), '', label)
  for (const label of harmlessLabels) assert.strictEqual(why(clickOn(label)), '', label)
  // double clicks and right clicks follow the same label rule
  for (const name of ['doubleClick', 'rightClick']) {
    assert.notStrictEqual(why({ ...readAction({ name, x: 7, y: 8 }), label: 'Delete row' }), '')
  }
  assert.strictEqual(why({ ...clickOn('Next'), review: 'Submits the form' }), 'Submits the form')

  const plain = [
    typeStep('boots'),
    { name: 'key', key: 'enter' },
    { name: 'key', key: 'primary+l' },
    { name: 'scroll', dy: 120 },
  ]
  for (const step of plain) assert.strictEqual(why(step), '', JSON.stringify(step))
})

test('quick mode: Enter is held back for every send-like request word, and typing for guarded apps', () => {
  const enterKey = { name: 'key', key: 'enter' }
  const typing = { name: 'type', text: 'ls -la' }
  for (const word of everyRiskyGoal) {
    const ctx = { goal: `Please ${word} it`, app: 'com.google.Chrome' }
    assert.notStrictEqual(approvalReason(enterKey, quick, ctx), '', word)
    assert.notStrictEqual(approvalReason({ name: 'type', text: 'hi', enter: true }, quick, ctx), '', word)
  }
  assert.notStrictEqual(approvalReason(enterKey, quick, { goal: 'এটা পাঠাও', app: 'com.google.Chrome' }), '')
  assert.strictEqual(
    approvalReason(enterKey, quick, { goal: 'Open the news page', app: 'com.google.Chrome' }),
    '',
  )
  for (const app of sensitiveApps) {
    assert.notStrictEqual(approvalReason(typing, quick, { app }), '', app)
    assert.notStrictEqual(
      approvalReason({ name: 'openApp', app }, quick, { app: 'com.google.Chrome' }),
      '',
      app,
    )
  }
  assert.strictEqual(approvalReason({ name: 'openApp', app: 'Calendar' }, quick, {}), '')
  assert.notStrictEqual(approvalReason(typing, quick, {}), '')
  assert.notStrictEqual(approvalReason(typing, quick, { goal: 'x', app: '' }), '')
})

test('with review enabled everything that acts waits, and marks never do', () => {
  const ask = { desktop: true }
  const chrome = { goal: 'Open the news page', app: 'com.google.Chrome' }
  const acting = [
    readAction({ name: 'click', x: 3, y: 4, label: 'Google Chrome' }),
    { name: 'key', key: 'enter' },
    typeStep('boots'),
  ]
  for (const step of acting) assert.ok(wantsApproval(step, ask, chrome))
  assert.strictEqual(
    describeAction(readAction({ name: 'click', x: 3, y: 4, label: 'Google Chrome' })),
    'Click “Google Chrome”',
  )
})

test('trailing newline in typed text becomes an Enter flag and keeps the send check', () => {
  const normalized = readAction({ name: 'type', text: 'example.org\n' })
  assert.deepStrictEqual(normalized, { name: 'type', text: 'example.org', enter: true })
  assert.deepStrictEqual(readAction(normalized), normalized)
  assert.strictEqual(describeAction(normalized), 'Type “example.org” and press Enter')
  for (const text of ['one\ntwo', '\n', '']) {
    assert.throws(() => parse(typeStep(text)))
  }
  assert.strictEqual(readAction({ name: 'key', key: 'cmd+N' }).key, 'primary+n')
  assert.strictEqual(readAction({ name: 'key', key: 'Return' }).key, 'enter')

  const app = 'org.mozilla.firefox'
  assert.strictEqual(approvalReason(normalized, quick, { goal: 'Visit the docs', app }), '')
  assert.notStrictEqual(approvalReason(normalized, quick, { goal: 'Reply to Mina', app }), '')
})
