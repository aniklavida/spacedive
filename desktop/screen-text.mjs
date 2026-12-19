import * as cp from 'node:child_process'
import * as nodeCrypto from 'node:crypto'
import { textTarget } from '../core/actions.mjs'

const abortIfStopped = (signal) => signal.throwIfAborted()
const ignore = () => {}
const BOX_CAP = 160
const WORD_CONFIDENCE_FLOOR = 45
const NO_MATCH = 'No exact text match. Check spelling or move the panel.'
const POINTER_ACTIONS = new Set(['click', 'rightClick', 'doubleClick'])
const LANGUAGE_CODE = /^[a-zA-Z0-9_+]{2,60}$/

// The recognizer runs as a child process with a minimal environment. Its
// output is parsed here and never stored, and callers cannot change the command.
function childEnvironment() {
  const keep = ['PATH', 'LD_LIBRARY_PATH', 'TESSDATA_PREFIX']
  const env = Object.fromEntries(keep.map((name) => [name, process.env[name]]))
  return { ...env, LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' }
}

// Split one TSV report into the page size and words grouped per text line.
// Columns: level, page, block, paragraph, line, word, left, top, width, height, conf, text.
function collectWords(tsv) {
  const page = { width: 0, height: 0 }
  const byLine = new Map()
  for (const record of tsv.split('\n')) {
    const cells = record.split('\t')
    const [level, , block, paragraph, line, , left, top, width, height, conf] = cells.slice(0, 11).map(Number)
    if (level === 1) Object.assign(page, { width, height })
    const text = cells[11]?.trim()
    if (level !== 5 || !text || !(conf >= WORD_CONFIDENCE_FLOOR)) continue
    if (![left, top, width, height].every(Number.isFinite)) continue
    if (left < 0 || top < 0 || width <= 0 || height <= 0) continue
    const lineId = [block, paragraph, line].join('/')
    const bucket = byLine.get(lineId) ?? []
    bucket.push({ text, x: left, y: top, w: width, h: height })
    byLine.set(lineId, bucket)
  }
  return { page, byLine }
}

// One box (in thousandths of the page) that encloses a run of words.
function enclose(run, page) {
  const xs = run.flatMap((word) => [word.x, word.x + word.w])
  const ys = run.flatMap((word) => [word.y, word.y + word.h])
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)]
  const [y0, y1] = [Math.min(...ys), Math.max(...ys)]
  const joined = run.map((word) => word.text).join(' ')
  return {
    text: joined.slice(0, 128),
    x: Math.round(((x0 + x1) * 500) / page.width),
    y: Math.round(((y0 + y1) * 500) / page.height),
    width: Math.round(((x1 - x0) * 1000) / page.width),
    height: Math.round(((y1 - y0) * 1000) / page.height),
  }
}

// Words on one line stay together unless a wide gap separates them.
function splitAtGaps(words) {
  const runs = []
  for (const next of words) {
    const open = runs.at(-1)
    const last = open?.at(-1)
    const gap = last ? next.x - (last.x + last.w) : 0
    if (last && gap > Math.max(18, last.h * 1.8)) runs.push([next])
    else if (open) open.push(next)
    else runs.push([next])
  }
  return runs
}

export function parseTextBoxes(tsv) {
  const { page, byLine } = collectWords(tsv)
  if (!(page.width > 0 && page.height > 0) || !Number.isFinite(page.width + page.height)) {
    throw Error('OCR returned no image dimensions')
  }
  const found = [...byLine.values()].flatMap((words) => splitAtGaps(words).map((run) => enclose(run, page)))
  return found.slice(0, BOX_CAP)
}

const touches = (a, b) =>
  2 * Math.abs(a.x - b.x) < a.width + b.width && 2 * Math.abs(a.y - b.y) < a.height + b.height

// Sparse mode catches table cells and placeholders; the automatic layout pass
// picks up labels on solid buttons that sparse mode misses. They must come
// from the same cropped frame, never from different observations.
export function joinTextBoxes(sparse, page) {
  const onlyInPage = page.filter((box) => !sparse.some((other) => touches(other, box)))
  return sparse.concat(onlyInPage).slice(0, BOX_CAP)
}

export async function runTesseract(image, signal, language = 'eng') {
  const passes = await Promise.all([
    ocrOnce(image, signal, language, '11'),
    ocrOnce(image, signal, language, '3'),
  ])
  return joinTextBoxes(...passes)
}

// Every call works on a newly captured, masked frame. Just the latest digest
// and its OCR result are kept, and only for a few seconds; plans and clicks
// are never replayed from here.
export function createTextReader(read = runTesseract, ttl = 3500) {
  let epoch = 0
  let cached = null
  let expiry

  const reset = () => {
    epoch += 1
    cached = null
    clearTimeout(expiry)
  }

  const scan = async (image, signal, language = 'eng') => {
    abortIfStopped(signal)
    const digest = nodeCrypto.createHash('sha256').update(image).digest('hex')
    const fresh = cached && cached.digest === digest && cached.language === language
    if (fresh && performance.now() < cached.until) return cached.boxes
    reset()
    const myEpoch = epoch
    const boxes = await read(image, signal, language)
    abortIfStopped(signal)
    if (myEpoch === epoch) {
      cached = { digest, language, boxes, until: performance.now() + ttl }
      expiry = setTimeout(reset, ttl)
      expiry.unref()
    }
    return boxes
  }
  return { scan, clear: reset }
}

function ocrOnce(image, signal, language, mode) {
  abortIfStopped(signal)
  if (!LANGUAGE_CODE.test(language)) throw Error('Invalid OCR language')
  const args = ['stdin', 'stdout', '-l', language, '--psm', mode, 'tsv']
  const options = { signal, timeout: 6500, maxBuffer: 2 * 1024 * 1024, env: childEnvironment() }
  const payload = Buffer.from(image.slice(image.indexOf(',') + 1), 'base64')
  return new Promise((done, fail) => {
    const child = cp.execFile('tesseract', args, options, (error, stdout) => {
      if (error)
        return fail(
          Error('Local OCR is not available. Install Tesseract along with the configured language pack.'),
        )
      try {
        done(parseTextBoxes(stdout))
      } catch (problem) {
        fail(problem)
      }
    })
    child.stdin.on('error', ignore)
    child.stdin.end(payload)
  })
}

const canonical = (text) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

// Every box whose normalized text equals the normalized label.
export function findLabels(label, boxes) {
  const wanted = canonical(label)
  return boxes.filter((box) => canonical(box.text) === wanted)
}

export function chooseLabel({ label, gesture }, boxes) {
  const matches = findLabels(label, boxes)
  if (!matches.length) throw Error(NO_MATCH)
  if (matches.length > 1) throw Error('More than one match. Narrow the selected area.')
  const [{ x, y, width, height, text }] = matches
  if (gesture === 'mark') {
    const grow = (size, pad) => Math.min(1000, size + pad)
    return { x, y, name: 'mark', label: text, width: grow(width, 24), height: grow(height, 26) }
  }
  // Text located through OCR always goes through approval.
  return { name: gesture, x, y, review: `OCR · ${text}`, [textTarget]: text }
}

export function attachTextTarget(action, boxes) {
  if (!POINTER_ACTIONS.has(action.name)) return action
  // Even coordinates alone must resolve to exactly one observed text centre.
  const here = boxes.filter((box) => box.x === action.x && box.y === action.y)
  if (here.length !== 1) throw Error(NO_MATCH)
  const bound = chooseLabel({ label: here[0].text, gesture: action.name }, boxes)
  if (action.review) bound.review = action.review
  return bound
}

export async function confirmTextTarget(action, locate, signal) {
  abortIfStopped(signal)
  const again = await locate({ label: action[textTarget], gesture: action.name }, signal)
  abortIfStopped(signal)
  // OCR may round slightly differently, but an approved click is never moved.
  const drift = Math.max(Math.abs(again.x - action.x), Math.abs(again.y - action.y))
  if (drift > 2) throw Error('Target moved. Click cancelled. Please try again.')
}
