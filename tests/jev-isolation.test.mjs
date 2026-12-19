import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stagePackage } from '../tools/stage-package.mjs'

// Environment that mixes the official key with unrelated proxy/judge credentials.
const noisyEnv = {
  BASE_URL: 'https://gw.invalid/team/v2/responses',
  AUTH_TOKEN: 'leak-proxy',
  TYPESAFE_API_KEY: 'good-key',
  JEV_API_KEY: 'leak-jev',
  JEV_MODEL: 'jev-latest',
  JUDGE_BASE_URL: 'https://judge.invalid',
  JUDGE_API_KEY: 'leak-judge',
  VALEN_API_URL: 'https://decide.invalid',
  VALEN_API_KEY: 'leak-valen',
  SPACEDIVE_CLICK_JUDGE: 'jev',
  SPACEDIVE_OUTCOME_JUDGE: 'jev',
  JEV_BASE_URL: 'https://ignored.invalid',
  JEV_RELAY_URL: 'https://ignored.invalid',
}
const OFFICIAL_URL = 'https://api.typesafe.ai/v1/systemone'
const evidence = { goal: 'Pick the green option', visibleState: { selection: 'amber' } }
const abortSignal = new AbortController().signal

const incompleteReply = () =>
  Response.json({
    answers: {
      goal_status: {
        type: 'choice',
        choice: 'incomplete',
        probabilities: { complete: 0, incomplete: 1, unknown: 0 },
      },
    },
  })

// The verifier must hit exactly the official URL with only the official token.
async function expectOfficialTraffic(verifier) {
  const seen = []
  const verdict = await verifier.decide(evidence, abortSignal, async (url, init) => {
    seen.push(url)
    assert.equal(init.headers.Authorization, 'Bearer good-key')
    assert.equal(init.redirect, 'error')
    const payload = JSON.parse(init.body)
    assert.equal(payload.model, 'jev-latest')
    assert.equal(payload.questions.goal_status.type, 'choice')
    assert.ok(payload.state)
    assert.ok(!/leak-|ignored\.invalid/.test(init.body), 'request leaked an unrelated credential or host')
    return incompleteReply()
  })
  assert.equal(verdict.choice, 'incomplete')
  assert.deepEqual(seen, [OFFICIAL_URL])
}

describe('staged package uses only the official judge transport', () => {
  it('ignores inherited proxy credentials and hosts', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'spacedive-staged-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    stagePackage(`${process.platform}-${process.arch}`, dir)
    assert.equal(existsSync(join(dir, '.env')), false)
    assert.equal(existsSync(join(dir, 'tests')), false)

    const staged = (name) => import(pathToFileURL(join(dir, 'desktop', `${name}.mjs`)).href)
    const [{ readModelConfig }, { selectJudge }, { createOutcomeVerifier, judgeOutcomeVerifier }] =
      await Promise.all([staged('model-config'), staged('judge-services'), staged('outcome-check')])

    const cfg = readModelConfig(devNull, noisyEnv)
    const judge = selectJudge(cfg)
    assert.equal(judge.endpoint, 'https://api.typesafe.ai')

    for (const verifier of [judgeOutcomeVerifier(judge), createOutcomeVerifier(cfg)]) {
      await expectOfficialTraffic(verifier)

      const requested = []
      await assert.rejects(
        verifier.decide(evidence, abortSignal, async (url) => {
          requested.push(url)
          return new Response('blocked', { status: 451 })
        }),
        /451/,
      )
      assert.deepEqual(requested, [OFFICIAL_URL])
    }

    const keyless = readModelConfig(devNull, { ...noisyEnv, TYPESAFE_API_KEY: '', JEV_API_KEY: '' })
    assert.equal(selectJudge(keyless), null)
    assert.equal(createOutcomeVerifier(keyless), null)

    for (const profile of ['decisions', 'valen']) {
      const id = 'TypeSafe/JEV-1.14.0'
      const other = readModelConfig(devNull, {
        ...noisyEnv,
        SPACEDIVE_CLICK_JUDGE: profile,
        SPACEDIVE_OUTCOME_JUDGE: profile,
        VALEN_MODEL: id,
        JUDGE_MODEL: id,
      })
      assert.equal(selectJudge(other), null, profile)
      assert.equal(createOutcomeVerifier(other), null, profile)
    }
  })
})
