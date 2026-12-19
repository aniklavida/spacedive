import test from 'node:test'
import assert from 'node:assert/strict'
import { planWithClaude } from '../desktop/claude.mjs'
import {
  fromPixels,
  imageSize,
  pixelInstructions,
  fitImage,
  supportsEffort,
  historyInPixels,
} from '../desktop/image-scale.mjs'
import { plannerPrompt, reviewerPrompt } from '../desktop/responses-model.mjs'

const opus = 'claude-opus-5-5'

// A minimal header: APP0, then a baseline frame with the given size.
function jpeg(width, height) {
  const screenFrame = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0])
  screenFrame.writeUInt16BE(height, 5)
  screenFrame.writeUInt16BE(width, 7)
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]), screenFrame, Buffer.alloc(4)])
}
const url = (w, h) => 'data:image/jpeg;base64,' + jpeg(w, h).toString('base64')
const task = (extra = {}) => ({
  goal: 'Click Play',
  config: { desktop: true },
  history: [],
  memory: [],
  rounds: 1,
  ...extra,
})
const reply = (text, stop_reason = 'end_turn') => ({
  ok: true,
  json: async () => ({ stop_reason, content: [{ type: 'text', text }] }),
})

test('Image size comes from the file header and unknown data is left alone', () => {
  assert.deepEqual(imageSize(jpeg(1440, 900).toString('base64')), { width: 1440, height: 900 })
  assert.equal(imageSize('AAAA'), null)
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff]).toString('base64')), null)
})

test('A screenshot over the limits of an older model uses the size Claude processes', () => {
  assert.deepEqual(fitImage({ width: 1920, height: 1080 }, 'claude-sonnet-4-5'), {
    width: 1456,
    height: 819,
  })
  assert.deepEqual(fitImage({ width: 1075, height: 1520 }, 'claude-haiku-4-5'), {
    width: 924,
    height: 1307,
  })
  assert.deepEqual(fitImage({ width: 1440, height: 960 }, opus), { width: 1440, height: 960 })
})

test('Effort is only sent to models that accept it', () => {
  for (const id of [
    opus,
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-4-8',
    'claude-sonnet-4-6',
    'claude-sonnet-5',
  ])
    assert.equal(supportsEffort(id), true, id)
  for (const id of ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-sonnet-4-5-20250929', 'custom'])
    assert.equal(supportsEffort(id), false, id)
})

test('Both instruction sets ask for pixels and drop every mention of thousandths', () => {
  for (const text of [plannerPrompt, reviewerPrompt]) {
    const out = pixelInstructions(text, { width: 1440, height: 900 })
    assert.match(out, /1440x900 pixels/)
    assert.doesNotMatch(out, /0\.\.1000|normalized/)
  }
})

test('Pixels convert to thousandths, and history converts back', () => {
  const size = { width: 1001, height: 501 }
  const action = fromPixels({ name: 'drag', x: 500, y: 250, x2: 1001, y2: 0 }, size)
  assert.deepEqual([action.x, action.y, action.x2, action.y2], [500, 500, 1000, 0])
  assert.deepEqual(
    fromPixels(
      {
        name: 'draw',
        points: [
          [0, 0],
          [1000, 500],
        ],
      },
      size,
    ).points,
    [
      [0, 0],
      [1000, 1000],
    ],
  )
  assert.equal(fromPixels({ name: 'scroll', dy: 900 }, size).dy, 900)
  const back = historyInPixels(
    task({ history: [{ name: 'click', x: 500, y: 500 }], controls: { ocean: { x: 100, y: 200 } } }),
    size,
  )
  assert.deepEqual(back.history, [{ name: 'click', x: 500, y: 250 }])
  assert.deepEqual(back.controls, { ocean: { x: 100, y: 100 } })
})

test('Claude receives current parameters and its pixel click lands on the same spot', async () => {
  let body
  const transport = async (_url, init) => {
    body = JSON.parse(init.body)
    return reply('{"actions":[{"name":"click","x":720,"y":450}]}')
  }
  const [clickAction] = await planWithClaude(
    { claudeApiKey: 'test' },
    task(),
    url(1440, 900),
    new AbortController().signal,
    transport,
  )
  assert.deepEqual([clickAction.x, clickAction.y], [500, 501])
  assert.equal(body.model, opus)
  assert.deepEqual(body.output_config, { effort: 'low' })
  assert.equal('temperature' in body || 'thinking' in body, false)
  assert.match(body.system, /1440x900 pixels/)
})

test('A point outside the screenshot and a declined request never become an action', async () => {
  const run = (text, stop) =>
    planWithClaude({ claudeApiKey: 'test' }, task(), url(1440, 900), new AbortController().signal, async () =>
      reply(text, stop),
    )
  await assert.rejects(run('{"actions":[{"name":"click","x":1500,"y":10}]}'), /out of range/)
  await assert.rejects(run('{"actions":[{"name":"click","x":10,"y":10}]}', 'refusal'), /declined/)
})

test('A streamed plan uses the same conversion and a mid-stream refusal runs nothing', async () => {
  const liveStream = (stop) => {
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 1,
        delta: {
          type: 'text_delta',
          text: '{"actions":[{"name":"click","x":720,"y":450}' + (stop === 'refusal' ? '' : ']}'),
        },
      },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]
    return async () =>
      new Response(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
  }
  const early = []
  const liveApp = task({
    config: { desktop: true, pace: 'fast' },
    onEarlyAction: (action) => early.push(action),
  })
  const run = (stop) =>
    planWithClaude(
      { claudeApiKey: 'test' },
      liveApp,
      url(1440, 900),
      new AbortController().signal,
      liveStream(stop),
    )
  const plan = await run('end_turn')
  assert.deepEqual(early, plan)
  assert.deepEqual([plan[0].x, plan[0].y], [500, 501])
  await assert.rejects(run('refusal'), /declined/)
})
