import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readModelConfig } from '../desktop/model-config.mjs'
import { MAC_ACCESS_URLS, checkHealth } from '../desktop/health.mjs'

const byId = (report) => new Map(report.checks.map((c) => [c.id, c]))
const failingExec = async () => {
  throw new Error('ENOENT')
}

describe('checkHealth', () => {
  it('summarises macOS permissions, OCR languages, speech and models without exposing keys', async () => {
    const secrets = {
      ANTHROPIC_API_KEY: 'hidden-anth-value',
      DEEPSEEK_API_KEY: 'hidden-ds-value',
    }
    const report = await checkHealth({
      platform: 'darwin',
      nodeVersion: '22.16.1',
      env: { PATH: '/usr/bin' },
      config: readModelConfig('/missing', secrets),
      systemPreferences: {
        isTrustedAccessibilityClient: () => false,
        getMediaAccessStatus: (kind) => (kind === 'screen' ? 'granted' : 'denied'),
      },
      exec: async () => ({
        stdout: 'List of available languages in "/usr/share/tessdata/" (2):\nchi_sim\neng\n',
      }),
      testSpeech: () => true,
    })
    const checks = byId(report)

    assert.equal(report.ok, false)
    assert.equal(checks.get('accessibility').status, 'missing')
    assert.equal(checks.get('accessibility').settingsUrl, MAC_ACCESS_URLS.accessibility)
    const expected = {
      node: 'ok',
      screen: 'ok',
      microphone: 'warn',
      tesseract: 'ok',
      speech: 'ok',
      models: 'ok',
    }
    for (const [id, status] of Object.entries(expected)) assert.equal(checks.get(id).status, status, id)
    assert.ok(!JSON.stringify(report).includes('hidden-'))
  })

  describe('Linux', () => {
    const linux = (env, config) => ({
      platform: 'linux',
      nodeVersion: '22.13.0',
      env,
      config,
      exec: failingExec,
      testSpeech: () => false,
    })

    it('warns about a Wayland-only session and tolerates absent OCR and speech', async () => {
      const report = await checkHealth(
        linux({ WAYLAND_DISPLAY: 'wayland-1' }, readModelConfig('/missing', {})),
      )
      const checks = byId(report)
      assert.equal(checks.get('display').status, 'warn')
      assert.match(checks.get('display').detail, /Wayland/)
      assert.equal(checks.get('tesseract').status, 'warn')
      assert.equal(checks.get('speech').status, 'warn')
      assert.equal(report.ok, true)
    })

    it('mentions the session type when X is only reachable through XWayland', async () => {
      const blank = { SPACEDIVE_MODEL: '   ' }
      const config = readModelConfig('/missing', blank)
      const report = await checkHealth(linux({ DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }, config))
      const display = byId(report).get('display')
      assert.equal(display.status, 'warn')
      assert.match(display.detail, /XDG_SESSION_TYPE=wayland/)
      assert.equal(config.model, 'gpt-5-mini')
    })
  })
})
