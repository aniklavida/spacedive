import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { build } from 'esbuild'
import { manifest, root, stagePackage } from '../tools/stage-package.mjs'

const hostTarget = `${process.platform}-${process.arch}`

// Lay out a fake native-module folder for one target and return what the stager should emit.
function fakeNativeModules(base, lock, { target, binding, runtime, extra }) {
  const native = join(base, target, 'native')
  const koffi = `@koromix/koffi-${target}`
  const sherpa = `sherpa-onnx-${target.startsWith('win32-') ? target.replace('win32', 'win') : target}`
  const makePackage = (name) => {
    const dir = join(native, name)
    fs.mkdirSync(dir, { recursive: true })
    const { version } = lock['node_modules/' + name]
    fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }))
    return dir
  }
  const koffiDir = makePackage(koffi)
  fs.mkdirSync(join(koffiDir, binding), { recursive: true })
  fs.writeFileSync(join(koffiDir, binding, 'koffi.node'), '')
  const sherpaDir = makePackage(sherpa)
  for (const file of ['sherpa-onnx.node', extra, runtime]) fs.writeFileSync(join(sherpaDir, file), '')
  return {
    native,
    out: join(base, target, 'app'),
    runtimeFile: join(sherpaDir, runtime),
    wantRuntime: join('node_modules', sherpa, runtime),
    wantBinding: join('node_modules', koffi, binding, 'koffi.node'),
  }
}

describe('stagePackage', () => {
  it('ships every local file that the main process and the speech thread import', async () => {
    const shipped = new Set(stagePackage(hostTarget))
    const { metafile } = await build({
      bundle: true,
      write: false,
      metafile: true,
      outdir: 'out/check-imports',
      format: 'esm',
      platform: 'node',
      packages: 'external',
      entryPoints: [manifest.main, 'desktop/transcriber-thread.mjs'],
      absWorkingDir: root,
    })
    const absent = Object.keys(metafile.inputs).filter((file) => !shipped.has(normalize(file)))
    assert.deepEqual(absent, [])
  })

  const targets = [
    {
      runtime: 'onnxruntime.dll',
      target: 'win32-x64',
      extra: 'onnxruntime_providers_shared.dll',
      binding: 'win32_x64',
    },
    {
      runtime: 'libonnxruntime.so.1',
      target: 'linux-x64',
      extra: 'libsherpa-onnx-c-api.so',
      binding: 'linux_x64',
    },
  ]
  for (const spec of targets) {
    it(`finds locked native packages and the ONNX runtime for ${spec.target}`, (t) => {
      const lock = JSON.parse(fs.readFileSync(join(root, 'package-lock.json'), 'utf8')).packages
      const base = fs.mkdtempSync(join(tmpdir(), 'spacedive-pkgcheck-'))
      const previous = process.env.SPACEDIVE_NATIVE_MODULES
      t.after(() => {
        if (previous === undefined) delete process.env.SPACEDIVE_NATIVE_MODULES
        else process.env.SPACEDIVE_NATIVE_MODULES = previous
        fs.rmSync(base, { recursive: true, force: true })
      })
      const layout = fakeNativeModules(base, lock, spec)
      process.env.SPACEDIVE_NATIVE_MODULES = layout.native

      const staged = stagePackage(spec.target, layout.out)
      assert.ok(staged.includes(layout.wantRuntime), 'runtime missing: ' + layout.wantRuntime)
      assert.ok(staged.includes(layout.wantBinding), 'koffi binding missing: ' + layout.wantBinding)
      assert.ok(fs.existsSync(join(layout.out, layout.wantRuntime)))
      assert.ok(fs.existsSync(join(layout.out, 'package.json')))

      fs.unlinkSync(layout.runtimeFile)
      assert.throws(() => stagePackage(spec.target), /Missing ONNX runtime/)
    })
  }
})
