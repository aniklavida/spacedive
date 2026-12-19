// Claude Spacedive addition. Claude places points more reliably in absolute
// pixels of the image it processes than in 0..1000. The rest of the app keeps
// speaking in thousandths, so this module converts at the provider boundary.

// Model ids are parsed by generation, so a later release gets current rules.
function modelGeneration(model) {
  const m = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(String(model))
  return m ? Number(m[1]) + Number(m[2] ?? 0) / 100 : 0
}

// Effort is available from 4.6. Older models reject the field.
export const supportsEffort = (model) => modelGeneration(model) >= 4.06

function imageLimits(model) {
  return modelGeneration(model) >= 4.07 ? { edge: 2576, tokens: 4784 } : { edge: 1568, tokens: 1568 }
}

// Math.round sends exact halves up. The API sends them to the even neighbour.
function roundHalfUp(n) {
  const low = Math.floor(n)
  return n - low === 0.5 ? low + (low % 2) : Math.round(n)
}

// The size at which Claude sees the image, after any server-side resize.
export function fitImage({ width, height }, model) {
  const { edge, tokens } = imageLimits(model)
  const fits = (w, h) => {
    const cols = Math.ceil(w / 28),
      textRows = Math.ceil(h / 28)
    return cols * 28 <= edge && textRows * 28 <= edge && cols * textRows <= tokens
  }
  if (fits(width, height)) return { width, height }
  if (height > width) {
    const rotated = fitImage({ width: height, height: width }, model)
    return { width: rotated.height, height: rotated.width }
  }
  const aspect = width / height
  let low = 1,
    high = width
  while (low + 1 < high) {
    const mid = (low + high) >> 1
    if (fits(mid, Math.max(roundHalfUp(mid / aspect), 1))) low = mid
    else high = mid
  }
  return { width: low, height: Math.max(roundHalfUp(low / aspect), 1) }
}

// Read the size from the JPEG or PNG header. Nothing is decoded.
export function imageSize(base64) {
  const b = Buffer.from(base64, 'base64')
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
  }
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return null
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]
    if (marker === 0xff) {
      i++
      continue
    }
    const screenFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (screenFrame) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) }
    i += 2 + b.readUInt16BE(i + 2)
  }
  return null
}

function convertPoints(action, x, y, w, h) {
  if (!action || typeof action !== 'object') return action
  const out = { ...action }
  for (const k of ['x', 'x2']) if (typeof action[k] === 'number') out[k] = x(action[k])
  for (const k of ['y', 'y2']) if (typeof action[k] === 'number') out[k] = y(action[k])
  if (typeof action.width === 'number') out.width = w(action.width)
  if (typeof action.height === 'number') out.height = h(action.height)
  if (Array.isArray(action.points))
    out.points = action.points.map((p) => (Array.isArray(p) && p.length === 2 ? [x(p[0]), y(p[1])] : p))
  return out
}

// A coordinate on the far edge may equal the size. Anything further outside is
// left out of range, so the shared validation rejects it instead of clicking.
const toUnit = (size) => (n) => (n === size ? 1000 : (n / (size - 1)) * 1000)
const toPixel = (size) => (n) => Math.round((n / 1000) * (size - 1))

export function fromPixels(action, { width, height }) {
  const range = (size) => (n) => Math.max(4, (n / size) * 1000)
  return convertPoints(action, toUnit(width), toUnit(height), range(width), range(height))
}

// History and practice controls also carry thousandths. Send one unit only.
export function historyInPixels(task, { width, height }) {
  const range = (size) => (n) => Math.round((n / 1000) * size)
  const convert = (action) =>
    convertPoints(action, toPixel(width), toPixel(height), range(width), range(height))
  return {
    ...task,
    history: task.history?.map(convert),
    ...(task.controls && {
      controls: Object.fromEntries(Object.entries(task.controls).map(([id, c]) => [id, convert(c)])),
    }),
  }
}

export function pixelInstructions(text, { width, height }) {
  const step =
    `The newest image is ${width}x${height} pixels. Use absolute integer pixel coordinates in that image: ` +
    `x from left 0..${width - 1}, y from top 0..${height - 1}.`
  return text
    .replace(
      'Use integer coordinates 0..1000 relative to the entire newest image. x from left, y from top.',
      step,
    )
    .replace('uses CENTER and normalized size', 'uses CENTER and a size in pixels')
    .replace(
      'Aim at its center in integers 0..1000 relative to the entire image.',
      'Aim at its center. ' + step,
    )
}
