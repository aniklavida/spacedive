// A fake user32 receives every event; no real keyboard, cursor or window is involved.
import test from 'node:test'
import assert from 'node:assert/strict'
import { openWindowsInput } from '../desktop/input-windows.mjs'
import { allowedKeys } from '../core/actions.mjs'

const RECORD = 40
const quiet = () => new AbortController().signal

// Decode one 40-byte INPUT record: mouse -> [flags, data]; keyboard -> [vk, scan, flags].
function decode(buf, index) {
  const rec = buf.subarray(index * RECORD, (index + 1) * RECORD)
  const kind = rec.readUInt32LE(0)
  assert.ok(kind === 0 || kind === 1, 'record type')
  return kind === 1
    ? [rec.readUInt16LE(8), rec.readUInt16LE(10), rec.readUInt32LE(12)]
    : [rec.readUInt32LE(20), rec.readInt32LE(16)]
}

function makeWorld() {
  const w = {
    sent: [],
    cursorMoves: [],
    focusChild: 311n,
    front: 8n,
    ownerPid: process.pid + 1,
    held: new Set(),
    clock: 7,
    shortAccepts: [],
    mouse: { x: 33, y: 17 },
  }
  const user32 = {
    current: () => w.front,
    focus: () => w.focusChild,
    owner: () => w.ownerPid,
    activate(h) {
      w.front = h
      return true
    },
    cursor(x, y) {
      w.cursorMoves.push([x, y])
      w.clock += 1
      return true
    },
    latestInput: () => w.clock,
    state: (code) => (w.held.has(code) ? -32768 : 0),
    send(count, buf, size) {
      assert.equal(size, RECORD)
      assert.equal(buf.length, RECORD * count)
      w.sent.push(Array.from({ length: count }, (_, i) => decode(buf, i)))
      w.clock += 1
      return w.shortAccepts.shift() ?? count
    },
  }
  const screen = {
    getCursorScreenPoint: () => ({ ...w.mouse }),
    dipToScreenPoint: ({ x, y }) => ({ x: Math.round(x * 1.5), y: Math.round(y * 1.5) }),
  }
  const driver = openWindowsInput({ screen }, null, user32)
  return { w, driver, user32 }
}

const flat = (w) => w.sent.flat()

test('mouse events go through the display-aware conversion, drags included', () => {
  const { w, driver } = makeWorld()
  driver.button('right', true)
  driver.move({ x: 90, y: 60 }, true)
  driver.button('right', false)
  driver.button('left', true)
  driver.button('left', false)
  driver.wheel(90)
  driver.wheel(-2)
  assert.deepEqual(w.cursorMoves, [[135, 90]])
  assert.deepEqual(flat(w), [
    [8, 0],
    [16, 0],
    [2, 0],
    [4, 0],
    [2048, -120],
    [2048, 120],
  ])
})

test('close lifts a held button and then shuts the driver down', () => {
  const { w, driver } = makeWorld()
  driver.button('left', true)
  driver.close()
  assert.deepEqual(w.sent.at(-1), [[4, 0]])
  assert.throws(() => driver.sample(), /Windows/)
  assert.throws(() => driver.move({ x: 8, y: 3 }))
})

test('restoring focus works when another window is in front', () => {
  const { w, driver } = makeWorld()
  const target = driver.foreground()
  w.front = 4n
  driver.activate(target)
  assert.equal(driver.foreground(), target)
})

test('restoring focus is cancelled when the system refuses or the owner is not another process', () => {
  const { w, driver, user32 } = makeWorld()
  const target = driver.foreground()
  w.front = 3n
  user32.activate = () => false
  assert.throws(() => driver.activate(target), /cancell?ed/)
  w.ownerPid += 1
  assert.throws(() => driver.activate(target), /cancell?ed/)
})

test('our own process owning the focus means nothing is typed or pressed', async () => {
  const { w, driver } = makeWorld()
  w.ownerPid = process.pid
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.key('primary+s'), /cancell?ed/)
  await assert.rejects(driver.type('probe', quiet()), /cancell?ed/)
  assert.deepEqual(w.sent, [])
})

test('a chord is one batch: modifiers down, key tap, modifiers up in reverse', () => {
  const { w, driver } = makeWorld()
  driver.key('primary+shift+t')
  assert.deepEqual(w.sent[0], [
    [17, 0, 0],
    [16, 0, 0],
    [84, 0, 0],
    [84, 0, 2],
    [16, 0, 2],
    [17, 0, 2],
  ])
})

test('arrow keys carry the extended-key flag', () => {
  const { w, driver } = makeWorld()
  driver.key('down')
  assert.deepEqual(w.sent[0], [
    [40, 0, 1],
    [40, 0, 3],
  ])
})

test('chords outside the allowlist are refused without sending anything', () => {
  const { w, driver } = makeWorld()
  for (const bad of ['primary+x', 'shift+q']) assert.throws(() => driver.key(bad))
  assert.deepEqual(w.sent, [])
})

test('a physically held Ctrl blocks keys; releasing it re-enables all allowed keys', () => {
  const { w, driver } = makeWorld()
  w.held.add(0x11)
  assert.throws(() => driver.key('tab'))
  assert.equal(w.sent.length, 0)
  w.held.clear()
  for (const name of allowedKeys) driver.key(name)
})

test('text is sent as UTF-16 units and a surrogate pair is never split across batches', async () => {
  const { w, driver } = makeWorld()
  await driver.type('abcdefghijk🔥ক', quiet())
  assert.equal(w.sent.length, 2)
  assert.deepEqual(w.sent[0].slice(-4), [
    [0, 0xd83d, 4],
    [0, 0xd83d, 6],
    [0, 0xdd25, 4],
    [0, 0xdd25, 6],
  ])
  assert.deepEqual(w.sent[1], [
    [0, 0x0995, 4],
    [0, 0x0995, 6],
  ])
})

for (const cause of ['front', 'focusChild', 'abort']) {
  test(`pending text stops after the first batch when ${cause} changes`, async () => {
    const { w, driver } = makeWorld()
    const stop = new AbortController()
    const job = driver.type('q'.repeat(36), stop.signal)
    if (cause === 'abort') stop.abort()
    else w[cause] += 1n
    await assert.rejects(job)
    assert.equal(w.sent.length, 1)
  })
}

test('a chord that is only partly accepted gets its modifiers released and is not retried', () => {
  const { w, driver } = makeWorld()
  w.shortAccepts.push(2)
  assert.throws(() => driver.key('primary+shift+t'))
  assert.deepEqual(w.sent[1], [
    [16, 0, 2],
    [17, 0, 2],
  ])
})

test('a partly accepted text batch fails and releases the stuck key', async () => {
  const { w, driver } = makeWorld()
  w.shortAccepts.push(1)
  await assert.rejects(driver.type('xyz', quiet()))
  assert.deepEqual(w.sent[1], [[0, 120, 6]])
})

test('a rejected button press fails, and close afterwards has nothing to release', () => {
  const { w, driver } = makeWorld()
  w.shortAccepts.push(0)
  assert.throws(() => driver.button('left', true))
  driver.close()
  assert.equal(w.sent.length, 1)
})

test('sample reports Esc, buttons and typing activity but not what was typed', () => {
  const { w, driver } = makeWorld()
  const idle = { x: 33, y: 17, esc: false, buttons: 0, typing: false }
  assert.deepEqual(driver.sample(), idle)
  w.clock += 1
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
  w.held.add(0x1b)
  assert.equal(driver.sample().esc, true)
  w.held.clear()
  w.held.add(1)
  w.clock += 1
  assert.deepEqual(driver.sample(), { ...idle, buttons: 1 })
})

test('moving the pointer or sending our own key does not look like typing', () => {
  const { w, driver } = makeWorld()
  driver.sample()
  w.mouse.x += 1
  w.clock += 1
  assert.equal(driver.sample().typing, false)
  driver.key('tab')
  assert.equal(driver.sample().typing, false)
})

test('the approval callback runs before every text batch, even with unchanged focus', async () => {
  const { w, driver } = makeWorld()
  let revoked = false
  let calls = 0
  const gate = () => {
    calls += 1
    if (revoked) throw new Error('voice takeover')
  }
  const job = driver.type('ABCDEFGHIJKLtail', quiet(), gate)
  revoked = true
  await assert.rejects(job, /voice takeover/)
  assert.equal(calls, 2)
  assert.equal(w.sent.length, 1)
  assert.equal(w.sent[0].length, 24)
})
