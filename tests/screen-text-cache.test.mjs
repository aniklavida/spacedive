import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createTextReader } from '../desktop/screen-text.mjs'

const fresh = () => new AbortController().signal

describe('text reader cache', () => {
  it('serves a repeated frame from memory only for the same text and language', async () => {
    let counter = 0
    const reader = createTextReader(async () => [{ x: ++counter }], 1000)
    const run = async (image, lang) => (await reader.scan(image, fresh(), lang))[0].x

    assert.equal(await run('capture'), 1)
    assert.equal(await run('capture'), 1)
    assert.equal(await run('Capture'), 2)
    assert.equal(await run('capture'), 3)
    assert.equal(await run('capture', 'eng+chi_sim'), 4)
    reader.clear()
    assert.equal(await run('capture', 'eng+chi_sim'), 5)

    const brief = createTextReader(async () => ++counter, 3)
    assert.equal(await brief.scan('repeat', fresh()), 6)
    await sleep(15)
    assert.equal(await brief.scan('repeat', fresh()), 7)
  })

  it('does not let an abort, an error or a superseded read poison later scans', async () => {
    const hold = Promise.withResolvers()
    let attempt = 0
    const reader = createTextReader(async () => {
      attempt += 1
      if (attempt === 1) return hold.promise
      if (attempt === 2) throw new Error('ocr crashed')
      return attempt
    })
    const sig = fresh()

    const slow = reader.scan('a', sig)
    reader.clear()
    await assert.rejects(reader.scan('a', sig), /ocr crashed/)
    assert.equal(await reader.scan('a', sig), 3)
    hold.resolve(1)
    await slow
    assert.equal(await reader.scan('a', sig), 3)

    const stop = new AbortController()
    stop.abort()
    await assert.rejects(reader.scan('a', stop.signal), { name: 'AbortError' })
  })
})
