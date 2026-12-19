#!/usr/bin/env node
// Prints the environment health checks one per line; exits 1 when something blocks use.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readModelConfig } from '../desktop/model-config.mjs'
import { checkHealth } from '../desktop/health.mjs'

const repoDir = fileURLToPath(new URL('../', import.meta.url))
const result = await checkHealth({ config: readModelConfig(join(repoDir, '.env')) })

const tag = { ok: '[OK]', warn: '[WARN]', missing: '[MISSING]' }
const lines = [`Spacedive health (${result.platform})`, '']
for (const check of result.checks) {
  lines.push(`${tag[check.status].padEnd(9)} ${check.label}: ${check.detail}`)
  if (check.fix) lines.push(`${' '.repeat(10)}-> ${check.fix}`)
}
console.log(lines.join('\n'))
process.exitCode = result.ok ? 0 : 1
