import test from 'node:test'
import assert from 'node:assert/strict'
import { pointerTag } from '../ui/marks.mjs'

test('the pointer tag says what Spacedive is doing in a few words', () => {
  assert.equal(pointerTag('running', 'Click “Search”'), 'Click “Search”')
  assert.equal(pointerTag('running', 'Click (333, 286)'), 'Click')
  assert.equal(pointerTag('thinking', 'Planning'), 'Thinking')
  assert.equal(pointerTag('review', 'Send the message?'), 'Needs your OK')
})

test('a wait keeps the last words, so the screen stays still', () => {
  assert.equal(pointerTag('running', 'Wait'), null)
})

test('long text is cut short', () => {
  const words = pointerTag('running', 'Type “Where are you right now my friend from Dhaka” and press Enter')
  assert.ok(words.length <= 34)
  assert.ok(words.endsWith('…'))
})
