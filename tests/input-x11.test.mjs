import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { openX11Input } from '../desktop/input-x11.mjs'

const koffiLoaded = () => Object.keys(createRequire(import.meta.url).cache).some((p) => /koffi/i.test(p))

test('the X11 and desktop-control modules import without pulling in koffi', () => {
  const hook = `
    export async function resolve(spec, ctx, next) {
      if (spec === 'koffi') throw new Error('koffi was requested at import time')
      return next(spec, ctx)
    }
  `
  const probe = `
    import { register, createRequire } from 'node:module'
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hook)}))
    const x11 = await import('./desktop/input-x11.mjs')
    const dc = await import('./desktop/desktop-control.mjs')
    if (typeof x11.openX11Input !== 'function' || typeof dc.DesktopControl !== 'function') process.exit(3)
    const cache = Object.keys(createRequire(import.meta.url).cache)
    process.exit(cache.some((p) => /koffi/i.test(p)) ? 4 : 0)
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
})

test('opening X11 input fails fast without an X11 session and never touches koffi', (t) => {
  const saved = { DISPLAY: process.env.DISPLAY, XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const environments = [{}, { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }]
  for (const vars of environments) {
    delete process.env.DISPLAY
    delete process.env.XDG_SESSION_TYPE
    Object.assign(process.env, vars)
    assert.throws(() => openX11Input({}, { scaleFactor: 1 }), /X11 session/)
  }
  assert.equal(koffiLoaded(), false)
})
