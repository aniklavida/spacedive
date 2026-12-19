import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readChoice } from '../desktop/judge-answer.mjs'

const NONE = { choice: 'unknown', probability: undefined }
const P = (value, probability) => ({ value, probability })

// A question offering three options, and a stock answer that picks the first one.
const question = {
  name: 'danger',
  type: 'choice',
  choices: ['low', 'needs_review', 'unknown'].map((value) => ({ value })),
}
const answerWith = (probabilities, extra = {}) => ({
  name: 'danger',
  type: 'choice',
  choice: 'low',
  probabilities,
  ...extra,
})
const lowAnswer = answerWith([P('low', 0.99)])
const resolve = (probabilities, extra) => readChoice([answerWith(probabilities, extra)], question)

describe('readChoice', () => {
  it('picks the top-scored option for each named question, ignoring the confidence field', () => {
    const second = { name: 'target', type: 'choice', choices: [{ value: 'ocr-2' }, { value: 'none' }] }
    const answers = [
      lowAnswer,
      {
        name: 'target',
        type: 'choice',
        choice: 'ocr-2',
        confidence: 0.99,
        probabilities: [P('none', 0.43), P('ocr-2', 0.57)],
      },
    ]
    assert.deepEqual(readChoice(answers, second), { choice: 'ocr-2', probability: 0.57 })
    assert.deepEqual(readChoice(answers, question), { choice: 'low', probability: 0.99 })
    assert.deepEqual(resolve([P('unknown', 0.83)], { choice: 'unknown' }), {
      choice: 'unknown',
      probability: 0.83,
    })
  })

  describe('incomplete score lists', () => {
    const cases = [
      [
        'wins even if the leftover mass all goes to the runner-up',
        [P('low', 0.4), P('unknown', 0.3)],
        { choice: 'low', probability: 0.4 },
      ],
      ['is ambiguous when the leftover could overtake', [P('low', 0.4), P('unknown', 0.2)], NONE],
      ['is ambiguous for a lone score of one half', [P('low', 0.5)], NONE],
      ['gives nothing for a lone weak score', [P('unknown', 0.1)], NONE],
    ]
    for (const [title, scores, expected] of cases)
      it(title, () => assert.deepEqual(resolve(scores), expected))
  })

  describe('scores that must never approve an action', () => {
    const bad = {
      'two options both certain': [P('low', 1), P('needs_review', 1)],
      'a tie at the top': [P('low', 0.45), P('unknown', 0.45), P('needs_review', 0.1)],
      'another option clearly ahead': [P('low', 0.3), P('unknown', 0.5), P('needs_review', 0.2)],
      'sums to under one': [P('low', 0.88), P('unknown', 0), P('needs_review', 0)],
      'repeated option': [P('low', 0.9), P('low', 0.1)],
      'option not offered': [P('low', 0.9), P('other', 0.1)],
      'null entry': [P('low', 0.9), null],
      'list absent': undefined,
      'object instead of list': { low: 1 },
      'empty list': [],
    }
    for (const n of [NaN, Infinity, '1', null, -0.1, 1.1]) bad['probability ' + String(n)] = [P('low', n)]
    for (const [title, scores] of Object.entries(bad))
      it(title, () => assert.deepEqual(resolve(scores), NONE))
  })

  describe('malformed input is tolerated', () => {
    const answerSets = {
      'null answers': null,
      'answers as plain object': {},
      'no answers': [],
      'null answer': [null],
      'same question answered twice': [lowAnswer, lowAnswer],
      'answer of the wrong kind (second)': [lowAnswer, { ...lowAnswer, type: 'bbox' }],
      'answer of the wrong kind': [{ ...lowAnswer, type: 'predicate' }],
      'choice never offered': [answerWith([P('other', 1)], { choice: 'other' })],
    }
    for (const [title, set] of Object.entries(answerSets))
      it(title, () => assert.deepEqual(readChoice(set, question), NONE))

    const queries = {
      'null query': null,
      'empty query': {},
      'null among choices': { ...question, choices: [null] },
      'duplicate choice': { ...question, choices: [...question.choices, question.choices[0]] },
    }
    for (const [title, q] of Object.entries(queries))
      it(title, () => assert.deepEqual(readChoice([lowAnswer], q), NONE))
  })
})
