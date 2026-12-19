import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createJevClient, askJev } from '../desktop/jev.mjs'

const RAW_KEY = ' kj-8812 '
const client = createJevClient({ jevKey: RAW_KEY, jevUrl: 'https://untrusted.example/v1/systemone' })
const screenshot =
  'data:image/jpeg;base64,' + readFileSync(new URL('./note.jpg', import.meta.url)).toString('base64')

const panelQuestion = {
  name: 'target',
  type: 'choice',
  instructions: 'Pick the control that brings up the options pane.',
  choices: [
    { value: 'panel', description: 'Options pane' },
    { value: 'nope', description: 'Neither' },
  ],
}
const regionQuestion = {
  name: 'target_bbox',
  type: 'bbox',
  image: 0,
  instructions: 'Point at the options button.',
}
const panelScore = {
  type: 'choice',
  choice: 'panel',
  confidence: 0.93,
  probabilities: { nope: 0.3, panel: 0.7 },
}
const regionScore = { type: 'box', box: { top: 0.2, bottom: 0.6, left: 0.3, right: 0.7 }, confidence: 0.84 }
const visibleScore = { type: 'noul', noul: 0.96 }
const tokens = { input_tokens: 641, output_tokens: 4 }
const respond = (answers) => Response.json({ answers, usage: tokens })

describe('askJev', () => {
  it('batches questions over structured state and returns scores in the order asked', async () => {
    const state = { speech: { text: 'Bring up the options' } }
    let count = 0
    let seen
    const result = await askJev(
      client,
      { text: JSON.stringify(state), questions: [panelQuestion, { ...panelQuestion, name: 'other' }] },
      undefined,
      async (url, init) => {
        count++
        seen = { url, ...init }
        return respond({ other: panelScore, target: panelScore })
      },
    )
    assert.equal(count, 1)
    assert.equal(seen.url, 'https://api.typesafe.ai/v1/systemone')
    assert.equal(seen.method, 'POST')
    assert.equal(seen.redirect, 'error')
    assert.deepEqual(seen.headers, {
      Authorization: 'Bearer kj-8812',
      'Content-Type': 'application/json',
    })
    const asWire = {
      type: 'choice',
      instructions: panelQuestion.instructions,
      criteria: { panel: 'Options pane', nope: 'Neither' },
    }
    assert.deepEqual(JSON.parse(seen.body), {
      model: 'jev-latest',
      state,
      questions: { target: asWire, other: asWire },
    })
    const expectedAnswer = (name) => ({
      name,
      type: 'choice',
      choice: 'panel',
      probabilities: [
        { value: 'panel', probability: 0.7 },
        { value: 'nope', probability: 0.3 },
      ],
    })
    assert.deepEqual(result, { usage: tokens, answers: [expectedAnswer('target'), expectedAnswer('other')] })
  })

  it('shares one screenshot between a choice, a box and the presence check', async () => {
    let init
    const result = await askJev(
      client,
      { text: 'bring up options', image: screenshot, questions: [panelQuestion, regionQuestion] },
      undefined,
      async (_url, options) => {
        init = options
        return respond({ target: panelScore, target_bbox: regionScore, target_bbox_visible: visibleScore })
      },
    )
    assert.equal(init.headers['TypeSafe-Danger-Zone-Images'], 'true')
    const { state, assets, questions } = JSON.parse(init.body)
    assert.equal(state.text, 'bring up options')
    assert.deepEqual(Object.keys(assets), [state.screenshot])
    assert.deepEqual(assets[state.screenshot], {
      type: 'image',
      format: 'jpeg',
      data_base64: screenshot.split(',')[1],
    })
    const kinds = Object.fromEntries(Object.entries(questions).map(([k, v]) => [k, v.type]))
    assert.deepEqual(kinds, { target: 'choice', target_bbox: 'box', target_bbox_visible: 'noul' })
    assert.match(questions.target_bbox.instructions, /screenshot/)
    assert.equal(result.answers.length, 2)
    assert.deepEqual(result.answers[1], {
      name: 'target_bbox',
      type: 'bbox',
      bbox: [0.3, 0.2, 0.7, 0.6],
      point: [0.5, 0.4],
      confidence: 0.84,
    })
  })

  describe('region answers', () => {
    const regions = async (box, presence) =>
      (
        await askJev(client, { image: screenshot, questions: [regionQuestion] }, undefined, async () =>
          respond({ target_bbox: box, target_bbox_visible: presence }),
        )
      ).answers

    it('are kept when the box and presence score are sound', async () => {
      assert.equal((await regions(regionScore, visibleScore)).length, 1)
    })

    const weakPresence = {
      'missing presence answer': undefined,
      'low presence score': { ...visibleScore, noul: 0.6 },
      'presence above one': { ...visibleScore, noul: 1.5 },
      'presence of the wrong kind': { type: 'choice', noul: 1 },
    }
    for (const [title, presence] of Object.entries(weakPresence))
      it(`are withheld on ${title}`, async () => assert.deepEqual(await regions(regionScore, presence), []))

    const badBoxes = {
      'unscored box': { ...regionScore, confidence: undefined },
      'negative confidence': { ...regionScore, confidence: -1 },
      'empty height': { ...regionScore, box: { ...regionScore.box, top: 1 } },
      'edge outside the image': { ...regionScore, box: { ...regionScore.box, left: -0.1 } },
    }
    for (const [title, box] of Object.entries(badBoxes))
      it(`are withheld on ${title}`, async () => assert.deepEqual(await regions(box, visibleScore), []))
  })

  it('drops boxes on a model without them but still asks the other questions', async () => {
    const older = { ...client, model: 'jev-1.13.0' }
    const bodies = []
    const send = async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return respond({ target: panelScore, target_bbox: regionScore, target_bbox_visible: visibleScore })
    }
    const { answers } = await askJev(
      older,
      { image: screenshot, questions: [panelQuestion, regionQuestion] },
      undefined,
      send,
    )
    assert.equal(bodies[0].model, older.model)
    assert.deepEqual(Object.keys(bodies[0].questions), ['target'])
    assert.deepEqual(
      answers.map((a) => a.name),
      ['target'],
    )

    // A box-only batch, or a box without any image, must not hit the network at all.
    await askJev(older, { image: screenshot, questions: [regionQuestion] }, undefined, send)
    await askJev(client, { text: 'text only', questions: [regionQuestion] }, undefined, send)
    assert.equal(bodies.length, 1)
  })

  describe('input checks', () => {
    const input = { text: 'bring up options', questions: [panelQuestion] }

    const badScores = {
      'choice not on the list': { ...panelScore, choice: 'else' },
      'answer of another kind': { ...panelScore, type: 'box' },
      'the no-match choice': { ...panelScore, choice: 'nope' },
      'one score missing': { ...panelScore, probabilities: { panel: 1 } },
      'scores out of range': { ...panelScore, probabilities: { panel: 1.2, nope: -0.2 } },
      'scores adding past one': { ...panelScore, probabilities: { panel: 0.9, nope: 0.9 } },
      'scores as strings': { ...panelScore, probabilities: { panel: '1', nope: 0 } },
    }
    for (const [title, score] of Object.entries(badScores))
      it(`abstains on ${title}`, async () => {
        const { answers } = await askJev(client, input, undefined, async () => respond({ target: score }))
        assert.deepEqual(answers, [])
      })

    const unacceptable = {
      'remote image': { image: 'https://cdn.example/shot' },
      'undecodable image': { image: 'data:image/png;base64,%%%' },
      'repeated question': { questions: [panelQuestion, panelQuestion] },
      'repeated choice': {
        questions: [{ ...panelQuestion, choices: [panelQuestion.choices[0], panelQuestion.choices[0]] }],
      },
      'clashing generated id': {
        image: screenshot,
        questions: [regionQuestion, { ...panelQuestion, name: 'target_bbox_visible' }],
      },
    }
    for (const [title, extra] of Object.entries(unacceptable))
      it(`rejects ${title} before sending`, async () => {
        let sent = 0
        await assert.rejects(
          askJev(client, { ...input, ...extra }, undefined, async () => sent++),
          /Jev/,
        )
        assert.equal(sent, 0)
      })
  })

  describe('secrecy and cancellation', () => {
    const input = { text: 'bring up options', questions: [panelQuestion] }

    it('has no client for a blank key and hides the key in the client', () => {
      assert.equal(createJevClient({ jevKey: ' ' }), null)
      assert.ok(!/kj-8812|untrusted/.test(JSON.stringify(client)))
    })

    it('does not send when already aborted', async () => {
      let sent = 0
      await assert.rejects(
        askJev(client, input, AbortSignal.abort(), async () => sent++),
        { name: 'AbortError' },
      )
      assert.equal(sent, 0)
    })

    const failures = {
      'thrown error': async () => {
        throw new Error(RAW_KEY)
      },
      'rejected status': async () => new Response(RAW_KEY, { status: 401 }),
      'unparseable body': async () => new Response(RAW_KEY),
    }
    for (const [title, send] of Object.entries(failures))
      it(`keeps the key out of a ${title}`, async () => {
        await assert.rejects(
          askJev(client, input, undefined, send),
          (err) => /Jev/.test(err.message) && !err.message.includes('kj-8812'),
        )
      })

    it('ignores a response that arrives after an abort', async () => {
      const ctl = new AbortController()
      await assert.rejects(
        askJev(client, input, ctl.signal, async () => {
          ctl.abort()
          return respond({ target: panelScore })
        }),
        { name: 'AbortError' },
      )
    })
  })
})
