import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { TripRecorder } from '../core/trip-recorder.mjs'
import { textTarget } from '../core/actions.mjs'
import { compareTable } from '../desktop/table-compare.mjs'
import { groupRows, planFromText } from '../desktop/text-planner.mjs'

const header = ['Plan', 'Rate', 'Setup', 'Wait']
const fares = [
  header,
  ['Basic', '$20', '$9', '5 days'],
  ['Plus', '$28', '$6', '3 days'],
  ['Max', '$41', '$15', '2 days'],
]
const plan = {
  columns: header,
  calculate: {
    total: [
      ['Rate', 3],
      ['Setup', 1],
    ],
  },
  limits: [
    ['total', '<=', 95],
    ['Wait', '<=', 4],
  ],
  order: [['total', 'asc']],
}
const ask = 'Find the cheapest plan for 3 seats at most $95 within 4 days and enter it in the sign-up form.'
const lay = (matrix) =>
  matrix.flatMap((cells, row) =>
    cells.map((text, col) => ({ text, x: 100 + col * 100, y: 100 + row * 60, width: 38, height: 18 })),
  )
const indexed = (boxes) => Object.fromEntries(boxes.map((box, n) => [`t${n}`, box]))
function run(matrix, spec, request = ask) {
  const targets = indexed(lay(matrix))
  return compareTable(spec, targets, groupRows(targets), request)
}
const llmConfig = { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' }
const freshJob = (extra) => ({ config: {}, activity: new TripRecorder(), memory: [], history: [], ...extra })
const chatJson = (payload) => Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] })

describe('compareTable', () => {
  it('filters on every limit before ordering and recomputes after a revision', () => {
    const result = run(fares, plan)
    assert.equal(result.winner, 'Plus')
    const summary = result.candidates.map((c) => [c.name, c.values.total, c.eligible])
    assert.deepEqual(summary, [
      ['Basic', 69, false],
      ['Plus', 90, true],
      ['Max', 138, false],
    ])

    const relaxed = {
      ...plan,
      limits: [
        ['total', '<=', 95],
        ['Wait', '<=', 6],
      ],
    }
    const revised = { firstRequest: ask, revisions: ['Allow up to 6 days.'] }
    assert.equal(run(fares, relaxed, revised).winner, 'Basic')
  })

  describe('rejects unreliable tables', () => {
    it('with a missing cell', () => {
      const without = lay(fares).filter(({ text }) => text !== '$9')
      const targets = indexed(without)
      assert.throws(() => compareTable(plan, targets, groupRows(targets), ask), /complete rows/)
    })
    it('with a short row', () => {
      assert.throws(() => run([header, fares[1], ['Plus'], fares[3]], plan), /complete rows/)
    })
    it('with mixed units in one column', () => {
      const mixed = [header, fares[1], ['Plus', '$28', '$6', '2 hours']]
      assert.throws(() => run(mixed, plan), /consistent units/)
    })
    it('with a limit that the request never mentioned', () => {
      assert.throws(() => run(fares, { ...plan, limits: [['total', '<=', 990]] }), /valid limits/)
    })
  })
})

describe('planFromText with a comparison', () => {
  it('stops with a final message when nothing qualifies, before any desktop input', async () => {
    const request = freshJob({
      goal: ask.replace('$95', '$60') + ' If nobody qualifies, leave the form blank.',
    })
    const strict = {
      ...plan,
      limits: [
        ['total', '<=', 60],
        ['Wait', '<=', 4],
      ],
    }
    let exchanges = 0
    const result = await planFromText(
      llmConfig,
      request,
      lay(fares),
      new AbortController().signal,
      async (_url, { body }) => {
        exchanges++
        assert.match(JSON.parse(body).messages[0].content, /read-only table comparison/)
        return chatJson({ comparison: strict, actions: [{ name: 'click', target: 't4' }] })
      },
    )
    assert.equal(exchanges, 1)
    assert.deepEqual(result, [{ name: 'done', text: 'No visible option meets all the requested limits.' }])
  })

  it('shows only the destination form once a result exists, yet checks all labels', async () => {
    const formLabels = ['Sign-up form', 'Plan name', 'Seat count', 'Submit form']
    const boxes = [
      ...lay(fares),
      ...formLabels.map((text, n) => ({ text, x: 740, y: 120 + n * 60, width: 80, height: 18 })),
    ]
    const job = freshJob({ goal: ask.replace('enter it in', 'fill') })
    let turn = 0
    const result = await planFromText(
      llmConfig,
      job,
      boxes,
      new AbortController().signal,
      async (_url, { body }) => {
        const input = JSON.parse(JSON.parse(body).messages.at(-1).content)
        turn += 1
        if (turn === 1) {
          assert.equal(input.screenColumns.length, 2)
          return chatJson({ comparison: plan })
        }
        assert.equal(input.comparisonResult.winner, 'Plus')
        assert.deepEqual(
          input.screenText.flat().map(([, text]) => text),
          formLabels,
        )
        assert.equal(input.screenColumns, undefined)
        if (turn === 2) return chatJson({ actions: [{ name: 'click', target: 't8' }] })
        assert.match(input.validationFeedback.reason, /destination form/)
        return chatJson({ actions: [{ name: 'edit', label: 'Plan name', text: 'Plus' }] })
      },
    )
    assert.equal(turn, 3)
    assert.equal(result[0][textTarget], 'Plan name')
    assert.equal(result.at(-1).text, 'Plus')
  })
})
