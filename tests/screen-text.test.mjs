import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { TripRecorder } from '../core/trip-recorder.mjs'
import { parseTextBoxes, joinTextBoxes } from '../desktop/screen-text.mjs'
import { groupRows, bindTextActions, planFromText } from '../desktop/text-planner.mjs'

// Tesseract TSV: a page row (800x560) and two words that should merge into "Save note".
const tsv = (...rows) => rows.join('\n')
const PAGE = '1\t1\t0\t0\t0\t0\t0\t0\t800\t560\t-1\t'
const word = (n, left, top, w, h, text) => `5\t1\t4\t1\t1\t${n}\t${left}\t${top}\t${w}\t${h}\t97\t${text}`
const SAMPLE = tsv(PAGE, word(1, 120, 210, 41, 14, 'Open'), word(2, 168, 211, 30, 13, 'file'))
const SAVE_NOTE = { text: 'Open file', x: 199, y: 388, width: 98, height: 25 }

const textConfig = {
  responses: 'https://example.invalid/v1/responses',
  token: 'test',
  model: 'deepseek-v4.1-flash',
}
const newJob = (extra = {}) => ({ goal: 'Finish', config: {}, memory: [], history: [], ...extra })
const idle = () => new AbortController().signal
const chat = (content, extra = {}) => Response.json({ choices: [{ message: { content }, ...extra }] })
const asJson = (x) => JSON.stringify(x)

describe('parseTextBoxes', () => {
  it('merges neighbouring words and rescales to the model viewport', () => {
    assert.deepEqual(parseTextBoxes(SAMPLE), [SAVE_NOTE])
    assert.throws(() => parseTextBoxes(''))
  })

  it('skips rows with unusable numbers but insists on image dimensions', () => {
    const noisy = tsv(
      SAMPLE,
      '5\t1\t4\t1\t2\t1\tbad\t10\t20\t12\t95\tIgnored',
      '5\t1\t4\t1\t3\t1\t-5\t10\t20\t12\t95\tNegative',
      '5\t1\t4\t1\t3\t1\t10\t10\tNaN\t12\t95\tBadWidth',
      '5\t1\t4\t1\t3\t1\t10\t10\t20\t12\tNaN\tUnknownConfidence',
    )
    assert.throws(() => parseTextBoxes(SAMPLE.replace('800', 'Infinity')), /image dimensions/)
    assert.deepEqual(parseTextBoxes(noisy), [SAVE_NOTE])
  })
})

describe('joinTextBoxes', () => {
  it('fills gaps from a second pass without duplicating or merging known boxes', () => {
    const [known] = parseTextBoxes(SAMPLE)
    const added = { ...known, y: 860 }
    const merged = joinTextBoxes([known], [{ ...known, x: known.x + 3 }, added])
    assert.deepEqual(merged, [known, added])
  })
})

describe('bindTextActions', () => {
  it('replaces model coordinates with those of the observed control', () => {
    const targets = { t0: parseTextBoxes(SAMPLE)[0] }
    const raw = asJson({ actions: [{ name: 'click', target: 't0', x: 900, y: 900 }] })
    assert.deepEqual(bindTextActions(raw, targets), [{ name: 'click', x: 199, y: 388 }])
    assert.throws(() => bindTextActions(raw, {}))
  })
})

describe('groupRows', () => {
  it('keeps ids stable and orders each row left to right', () => {
    const size = { width: 30, height: 18 }
    const rows = groupRows({
      t0: { ...size, text: '$55', x: 200, y: 101 },
      t1: { ...size, text: 'East', x: 100, y: 103 },
      t2: { ...size, text: 'South', x: 100, y: 125 },
    })
    assert.deepEqual(rows, [
      [
        ['t1', 'East', 100, 103],
        ['t0', '$55', 200, 101],
      ],
      [['t2', 'South', 100, 125]],
    ])
  })
})

describe('planFromText', () => {
  it('sends labels only and never an image', async () => {
    const result = await planFromText(
      textConfig,
      newJob({ goal: 'Open file' }),
      parseTextBoxes(SAMPLE),
      idle(),
      async (url, init) => {
        assert.equal(url.pathname, '/v1/chat/completions')
        assert.ok(!init.body.includes('image_url'))
        assert.equal(JSON.parse(init.body).thinking.type, 'disabled')
        return chat('{"actions":[{"name":"click","target":"t0"}]}')
      },
    )
    assert.equal(result[0].x, 199)
  })

  it('reasons over an OCR revision, but stays fast without OCR labels', async () => {
    const job = newJob({
      goal: { firstRequest: 'Open file', revisions: ['Leave the file closed after all.'] },
    })
    for (const labels of [parseTextBoxes(SAMPLE), null]) {
      await planFromText(textConfig, job, labels, idle(), async (_url, { body }) => {
        const req = JSON.parse(body)
        assert.equal(req.thinking.type, labels ? 'enabled' : 'disabled')
        assert.deepEqual(JSON.parse(req.messages.at(-1).content).requestNow, job.goal)
        return chat('{"actions":[{"name":"done","text":"Left closed."}]}')
      })
    }
  })

  it('splits windows into columns but leaves aligned table columns and ids alone', async () => {
    const at = (text, x, y, width = 25) => ({ text, x, y, width, height: 18 })
    const labels = [
      at('Origin', 100, 50),
      at('Target', 600, 50),
      at('Supplier', 60, 150),
      at('Delivery', 400, 150),
      at('Pine', 60, 250),
      at('6 days', 400, 250),
      at('Elm', 60, 350),
      at('4 days', 400, 350),
      at('Supplier field', 600, 200),
      at('Cost field', 600, 300),
      at('Save', 600, 400),
    ]
    const [click] = await planFromText(
      { ...textConfig, model: 'test' },
      newJob({ goal: 'Use the table to fill the supplier field' }),
      labels,
      idle(),
      async (_url, { body }) => {
        const { screenColumns } = JSON.parse(JSON.parse(body).messages.at(-1).content)
        const ids = screenColumns.map((col) => col.flat().map(([id]) => id))
        assert.deepEqual(ids, [
          ['t0', 't2', 't3', 't4', 't5', 't6', 't7'],
          ['t1', 't8', 't9', 't10'],
        ])
        return chat('{"actions":[{"name":"click","target":"t8"}]}')
      },
    )
    assert.deepEqual([click.x, click.y], [600, 200])
  })

  describe('bounded retry', () => {
    const answer = (reason) =>
      Response.json({
        usage: { prompt_tokens: 44, completion_tokens: 7 },
        choices: [
          {
            finish_reason: reason,
            message: {
              content: asJson({
                actions: [
                  reason === 'length' ? { name: 'click', x: 52, y: 81 } : { name: 'done', text: 'OK' },
                ],
              }),
            },
          },
        ],
      })

    it('discards a truncated reply and bills both requests', async () => {
      const trip = new TripRecorder()
      const budgets = []
      const result = await planFromText(
        textConfig,
        newJob({ activity: trip, goal: 'ping' }),
        [],
        idle(),
        async (_url, init) => {
          budgets.push(JSON.parse(init.body).max_tokens)
          return answer(budgets.length === 1 ? 'length' : 'stop')
        },
      )
      assert.deepEqual(budgets, [1400, 2800])
      assert.deepEqual(result, [{ name: 'done', text: 'OK' }])
      assert.deepEqual(trip.report().tokens, { input: 88, output: 14, total: 102 })
    })

    it('gives up after the second truncated reply', async () => {
      const trip = new TripRecorder()
      await assert.rejects(
        planFromText(textConfig, newJob({ activity: trip, goal: 'ping' }), [], idle(), async () =>
          answer('length'),
        ),
        /output limit/,
      )
      assert.equal(trip.report().requests.length, 2)
    })

    it('does not retry once cancelled', async () => {
      const stop = new AbortController()
      let sent = 0
      await assert.rejects(
        planFromText(textConfig, newJob({ goal: 'ping' }), [], stop.signal, async () => {
          sent++
          stop.abort()
          return answer('length')
        }),
        { name: 'AbortError' },
      )
      assert.equal(sent, 1)
    })
  })

  describe('reply handling', () => {
    it('accepts end_turn as a normal ending', async () => {
      const result = await planFromText(textConfig, newJob(), [], idle(), async () =>
        chat('{"actions":[{"name":"done","text":"OK"}]}', { finish_reason: 'end_turn' }),
      )
      assert.deepEqual(result, [{ name: 'done', text: 'OK' }])
    })

    it('cancels the body of a failed HTTP response', async () => {
      let cancelled = false
      const failing = async () => ({
        ok: false,
        status: 502,
        body: { cancel: () => void (cancelled = true) },
      })
      await assert.rejects(planFromText(textConfig, newJob(), [], idle(), failing), /Text model HTTP 502/)
      assert.ok(cancelled)
    })

    const empties = {
      'a non-JSON body': () => new Response('not json', { status: 200 }),
      'a blank completion': () => chat('   ', { finish_reason: 'stop' }),
    }
    for (const [title, reply] of Object.entries(empties))
      it(`rejects ${title}`, async () => {
        await assert.rejects(planFromText(textConfig, newJob(), [], idle(), reply), /Incomplete model/)
      })
  })
})
