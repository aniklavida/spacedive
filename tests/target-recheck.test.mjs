import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskSession } from '../core/task-session.mjs'
import { readAction, wantsApproval, textTarget } from '../core/actions.mjs'
import { chooseLabel, confirmTextTarget } from '../desktop/screen-text.mjs'
import { planFromText } from '../desktop/text-planner.mjs'

const expectPhase = (session, phase, note) => assert.strictEqual(session.state.phase, phase, note)

const saveBtn = { x: 520, y: 210, width: 96, height: 34, text: 'Export report' }
const swapped = { ...saveBtn, text: 'Share report' }
const shifted = { ...saveBtn, x: 550 }
const ctl = new AbortController()
const endpoint = { responses: 'https://example.invalid/v1/responses', token: 'test', model: 'test' }
const reply = (actions) => Response.json({ choices: [{ message: { content: JSON.stringify({ actions }) } }] })
const blankTask = (goal, extra = {}) => ({ goal, config: {}, memory: [], history: [], ...extra })
const guarded = { desktop: true, skipReview: true }

// Ask the text planner for one model-chosen action over the given labels.
const propose = (labels, action, controls) =>
  planFromText(endpoint, blankTask(saveBtn.text, { controls }), labels, ctl.signal, async () =>
    reply([action]),
  )

test('OCR clicks from the model attach to one observed label and still need approval', async () => {
  for (const name of ['click', 'rightClick', 'doubleClick']) {
    const [byTarget] = await propose([saveBtn], { name, target: 't0', x: 1, y: 2 })
    const act = readAction(byTarget)
    assert.strictEqual(act[textTarget], saveBtn.text)
    assert.strictEqual(act.x, saveBtn.x)
    assert.ok(wantsApproval(act, guarded))
    const [byPoint] = await propose([saveBtn], { name, x: saveBtn.x, y: saveBtn.y })
    assert.strictEqual(byPoint[textTarget], saveBtn.text)
    await assert.rejects(propose([saveBtn], { name, x: 2, y: 3 }), /No exact text match/)
    await assert.rejects(propose([saveBtn, shifted], { name, target: 't0' }), /[Mm]ore than one/)
  }
  const [webStep] = await propose(null, { name: 'click', target: 'ocean' }, { ocean: saveBtn })
  assert.strictEqual(webStep[textTarget], undefined)
  assert.strictEqual(readAction({ ...webStep, ocrTarget: 'fake' })[textTarget], undefined)
})

test('an ambiguous OCR click makes the planner retry with a correction note', async () => {
  const nameField = { ...saveBtn, x: 140, text: 'Report title' }
  let attempts = 0
  const [step] = await planFromText(
    endpoint,
    blankTask('Edit the draft name'),
    [saveBtn, shifted, nameField],
    ctl.signal,
    async (_url, { body }) => {
      attempts += 1
      if (attempts === 2) assert.match(JSON.parse(body).messages[0].content, /previous proposal was invalid/)
      return reply([{ name: 'click', target: attempts === 1 ? 't0' : 't2' }])
    },
  )
  assert.strictEqual(attempts, 2)
  assert.strictEqual(step[textTarget], nameField.text)
  assert.ok(wantsApproval(step, guarded))
})

test('editing an OCR field keeps its binding and skips the focus click once focused', async () => {
  const field = { ...saveBtn, text: 'Type title' }
  const edit = { name: 'edit', label: field.text, text: 'Quarterly summary' }
  const task = blankTask('Rename the report')
  const send = async () => reply([edit])
  const full = await planFromText(endpoint, task, [field], ctl.signal, send)
  assert.deepStrictEqual(
    full.map((s) => s.name),
    ['click', 'key', 'type'],
  )
  assert.strictEqual(full[0][textTarget], field.text)
  assert.ok(full.every((s) => wantsApproval(s, guarded)))
  const afterFocus = { ...task, history: [full[0]], mayVerifyOutcome: () => true }
  const rest = await planFromText(endpoint, afterFocus, [field], ctl.signal, send)
  assert.deepStrictEqual(
    rest.map((s) => s.name),
    ['key', 'type'],
  )
  const twins = [field, { ...field, x: 100 }]
  await assert.rejects(planFromText(endpoint, afterFocus, twins, ctl.signal, send), /[Mm]ore than one/)
})

test('a reviewed target is rechecked: replaced, moved, or duplicated labels abort', async () => {
  const [fromModel] = await propose([saveBtn], { name: 'click', target: 't0' })
  const fromLocal = chooseLabel({ label: saveBtn.text, gesture: 'click' }, [saveBtn])
  for (const raw of [fromLocal, fromModel]) {
    const act = readAction(raw)
    const recheck = (labels) => confirmTextTarget(act, (cmd) => chooseLabel(cmd, labels), ctl.signal)
    await recheck([saveBtn])
    await recheck([{ ...saveBtn, x: saveBtn.x + 1 }])
    await assert.rejects(recheck([]), /No exact text match/)
    await assert.rejects(recheck([swapped]), /No exact text match/)
    await assert.rejects(recheck([shifted, swapped]), /Target moved/)
    await assert.rejects(recheck([saveBtn, shifted]), /[Mm]ore than one/)
  }
})

test('taking over cancels a recheck in flight, even if OCR answers afterwards', async () => {
  const rechecking = Promise.withResolvers()
  const ocrAnswer = Promise.withResolvers()
  const executed = []
  const session = new TaskSession(
    {
      locate: (cmd) => chooseLabel(cmd, [saveBtn]),
      async carryOut(act, _settings, signal) {
        await confirmTextTarget(
          act,
          () => {
            rechecking.resolve()
            return ocrAnswer.promise
          },
          signal,
        )
        executed.push(act)
      },
    },
    () => {},
  )
  Object.assign(session.config, { desktop: true, readText: true, skipReview: true })
  const run = session.startTask('click "Export report" then type "draft"')
  await new Promise((r) => setImmediate(r))
  expectPhase(session, 'review')
  session.answerReview(session.state.id, true)
  await rechecking.promise
  session.handOver()
  ocrAnswer.resolve(chooseLabel({ label: saveBtn.text, gesture: 'click' }, [saveBtn]))
  await run
  expectPhase(session, 'paused')
  await session.continueTask()
  expectPhase(session, 'idle')
  assert.match(session.state.text, /Click interrupted/)
  assert.strictEqual(executed.length, 0)
})
