import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { describeSpeech, SpeechTurns } from '../desktop/speech-turns.mjs'
import { SpokenSteps } from '../desktop/spoken-steps.mjs'

const BOTH = 'Click Orchid then click Basalt'
const settled = async (ticks = 1) => {
  for (let i = 0; i < ticks; i++) await flush()
}

// A rig wires SpeechTurns to a SpokenSteps flow with a hand-driven classifier.
// Every classification request is parked until the test answers it.
function rig(t, { desktop = true, prepare } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked = []
  const launched = []
  const handedIn = []
  const turns = new SpeechTurns({
    timing() {},
    transcript() {},
    preview: { cancel() {} },
    prepare: () => ({ cancel() {}, partial() {}, lockDraft() {} }),
    classify: () => (text, final, signal, _trip, hearDraft) => {
      // Even an aborted request stays answerable, to mimic a slow provider.
      const parked = Promise.withResolvers()
      asked.push({ text, final, signal, answer: parked.resolve, hearDraft })
      return parked.promise
    },
    createSteps: () =>
      new SpokenSteps({
        config: { desktop, stepwise: true, clickCheck: 'dual', usesJudge: true },
        prepare,
        focus: () => 'terminal',
        stage() {},
        start: (goal) => launched.push(goal),
        stop: () => launched.push('stopped'),
      }),
    submit: (text, path) => handedIn.push([text, path]),
  })
  const turn = turns.begin()
  return {
    asked,
    launched,
    handedIn,
    flow: turn.flow,
    say: (text) => turns.partial(text, turn),
    end: (text) => turns.finish(turn, text),
    wait: (ms) => t.mock.timers.tick(ms),
    // Answer the n-th (default: latest) classification and let microtasks settle.
    async verdict(answer, n = asked.length - 1) {
      asked[n].answer(answer)
      await settled()
    },
  }
}

describe('speech turns with dual click checking', () => {
  it('judges once while the tail grows and launches the stable first step before the end', async (t) => {
    const r = rig(t)
    for (const text of ['Click Orchid then', 'Click Orchid then c', 'Click Orchid then click']) r.say(text)
    assert.equal(r.asked.length, 1)
    assert.match(r.asked[0].text, /^Click Orchid\b/)
    assert.equal(r.asked[0].signal.aborted, false)
    r.wait(500)
    assert.deepEqual(r.launched, [])

    await r.verdict('start', 0)
    r.wait(100)
    r.say(BOTH)
    r.wait(39)
    assert.deepEqual(r.launched, [])
    r.wait(1)
    assert.deepEqual(r.launched, ['Click Orchid'])
    assert.equal(r.asked.length, 1)
    assert.equal(r.flow.ready, 1)
    assert.equal(r.flow.ended, false)

    const [reviewed] = r.flow.releaseStep(r.flow.units[0], [{ name: 'click', x: 515, y: 190 }])
    assert.ok(reviewed.review)
    r.flow.stepDone(reviewed)

    const closing = r.end(BOTH)
    assert.equal(r.flow.hold, true)
    assert.equal(r.asked[1].text, BOTH)
    assert.equal(r.asked[1].final, true)
    r.asked[1].answer('start')
    await closing
    assert.equal(r.flow.ready, 2)
    assert.equal(r.flow.hold, false)
    assert.equal(r.flow.units[1].label, 'Basalt')
    assert.deepEqual(r.handedIn, [])
  })

  it('drops both the pending judgement and the stability timer when the first target changes', async (t) => {
    const r = rig(t)
    r.say(BOTH)
    r.say('Click Drafts then click Basalt')
    assert.equal(r.asked[0].signal.aborted, true)
    await r.verdict('start', 0)
    r.wait(200)
    assert.deepEqual(r.launched, [])

    await r.verdict('start', 1)
    r.wait(130)
    r.say('Click Billing then click Basalt')
    r.wait(200)
    assert.deepEqual(r.launched, [])
    assert.deepEqual(
      r.asked.map((q) => q.text.split(' then')[0]),
      ['Click Orchid', 'Click Drafts', 'Click Billing'],
    )
    await r.verdict('start', 2)
    r.wait(139)
    assert.deepEqual(r.launched, [])
    r.wait(1)
    assert.deepEqual(r.launched, ['Click Billing'])
  })

  it('cancels the first judgement on a spoken correction so a late "start" is useless', async (t) => {
    const r = rig(t)
    r.say(BOTH)
    r.say('revise: hold on, cancel that')
    assert.equal(r.asked[0].signal.aborted, true)
    await r.verdict('start', 0)
    r.wait(500)
    await r.end('stop')
    assert.deepEqual(r.launched, [])
    assert.deepEqual(r.handedIn, [['stop', 'stop']])
    assert.equal(r.asked.length, 1)
  })

  it('still wants the next verb after a "start", and a new restriction overrides it', async (t) => {
    const r = rig(t)
    r.say('Click Orchid then')
    await r.verdict('start')
    r.wait(300)
    assert.deepEqual(r.launched, [])
    r.say(BOTH)
    r.wait(130)
    r.say(BOTH + ' only when the report is final')
    await r.verdict('start')
    r.wait(300)
    assert.deepEqual(r.launched, [])
  })

  it('does not act on, or re-judge, speech classified as background', async (t) => {
    const r = rig(t)
    r.say('Click Orchid then click')
    await r.verdict('background')
    r.say(BOTH)
    r.wait(500)
    assert.deepEqual(r.launched, [])
    assert.equal(r.asked.length, 1)
    const closing = r.end(BOTH)
    r.asked[1].answer('background')
    await closing
    assert.deepEqual(r.launched, [])
    assert.deepEqual(r.handedIn, [])
  })

  it('keeps an accepted prefix frozen at the final transcript until its own verdict arrives', async (t) => {
    const r = rig(t)
    r.say(BOTH)
    await r.verdict('start')
    r.wait(135)
    const closing = r.end(BOTH)
    r.wait(300)
    assert.deepEqual(r.launched, [])
    r.asked[1].answer('unknown')
    await closing
    assert.deepEqual(r.handedIn, [[BOTH, 'unknown']])
    assert.deepEqual(r.launched, [])
  })

  it('reuses the verdict when a lone click grows into the prefix of a longer request', async (t) => {
    const r = rig(t)
    for (const text of ['Click Orchid', 'Click Orchid then', BOTH]) r.say(text)
    assert.equal(r.asked.length, 1)
    const { text, final, hearDraft } = r.asked[0]
    const facts = describeSpeech({ text, final, wholeText: hearDraft() })
    assert.equal(facts.speech.transcript, 'Click Orchid')
    assert.match(facts.visible_context, /Click Orchid then click Basalt/)
    await r.verdict('start', 0)
    r.wait(140)
    assert.deepEqual(r.launched, ['Click Orchid'])
  })

  describe('someone else is addressed', () => {
    it('before the click is reviewed: cancels the accepted prefix, its lookup and its timer', async (t) => {
      const lookups = []
      const r = rig(t, {
        prepare: (_unit, signal) => {
          lookups.push(signal)
          return { hash: 'test' }
        },
      })
      r.say(BOTH)
      await r.verdict('start')
      assert.equal(lookups.length, 1)
      r.wait(130)

      const toJohn = BOTH + ', John'
      r.say(toJohn)
      assert.equal(lookups[0].aborted, true)
      assert.equal(r.asked[1].text, toJohn)
      await r.verdict('start')
      r.wait(250)
      assert.deepEqual(r.launched, [])

      const closing = r.end(toJohn)
      assert.equal(r.asked[2].text, toJohn)
      r.asked[2].answer('background')
      await closing
      assert.deepEqual(r.launched, [])
    })

    it('after launch: holds and then closes the running flow', async (t) => {
      const r = rig(t)
      r.say(BOTH)
      await r.verdict('start')
      r.wait(140)
      assert.equal(r.flow.started, true)
      r.say(BOTH + ', John')
      assert.equal(r.flow.hold, true)
      assert.equal(r.flow.ready, 0)
      const closing = r.end(BOTH + ', John')
      r.asked[1].answer('background')
      await closing
      assert.deepEqual(r.launched, ['Click Orchid', 'stopped'])
      assert.equal(r.flow.closed, true)
    })
  })

  it('never releases a scroll or mark from partial speech, even after a reviewed first click', async (t) => {
    const r = rig(t)
    const blocked = [
      'Scroll down then click Billing, John',
      'Scroll down then click Billing',
      'Mark Billing then click Orchid',
    ]
    for (const text of blocked) {
      r.say(text)
      assert.equal(r.asked.at(-1).text, text)
      await r.verdict('start')
      r.wait(140)
      assert.deepEqual(r.launched, [])
    }
    r.say('Click Orchid then scroll down then click Billing')
    await r.verdict('start')
    r.wait(140)
    assert.deepEqual(r.launched, ['Click Orchid'])
    assert.equal(r.flow.ready, 1)
    const [first] = r.flow.releaseStep(r.flow.units[0], [{ name: 'click', x: 515, y: 190 }])
    r.flow.stepDone(first)
    assert.throws(
      () => r.flow.releaseStep(r.flow.units[1], [{ name: 'scroll', dy: 380 }]),
      /instruction changed|transcript changed/i,
    )
  })

  it('on a canvas, makes an unreviewed click wait for the final judgement', async (t) => {
    const r = rig(t, { desktop: false })
    r.say(BOTH)
    assert.equal(r.asked[0].text, BOTH)
    await r.verdict('start', 0)
    r.wait(500)
    assert.deepEqual(r.launched, [])
    const closing = r.end(BOTH)
    r.asked[1].answer('start')
    await closing
    assert.deepEqual(r.handedIn, [[BOTH, undefined]])
  })
})
