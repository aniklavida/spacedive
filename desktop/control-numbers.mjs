// Numbered overlay for screenshots: finds rows of high-contrast pixels that look like text runs,
// groups them into boxes and stamps a small digit tag above each box. The model can then name a
// tag number instead of guessing coordinates. Works on raw RGBA bitmaps only (no OCR, no fonts).

const TAG_W = 26
const TAG_H = 18
const MAX_BOXES = 80
const EDGE_GREEN = 45
const EDGE_BLUE = 65
const MAX_RAW_BOXES = 4000
const SIZE = { minW: 14, maxW: 240, minH: 7, maxH: 36, aspect: 1.25, minTop: 20 }

// Horizontal runs of "busy" pixels in one scanline: [start, end, edgeCount].
function scanRow(px, width, y) {
  const runs = []
  let from = -1
  let to = -1
  let hits = 0
  const close = () => {
    if (hits >= 2) runs.push([from, to, hits])
  }
  const rowStart = y * width * 4
  for (let x = 1; x < width; x++) {
    const at = rowStart + x * 4
    const dGreen = Math.abs(px[at - 3] - px[at + 1])
    const dBlue = Math.abs(px[at - 2] - px[at + 2])
    if (dGreen < EDGE_GREEN && dBlue < EDGE_BLUE) continue
    if (from < 0 || x - to > 10) {
      close()
      from = x
      hits = 0
    }
    hits++
    to = x
  }
  close()
  return runs
}

function findRegions(px, width, height) {
  if (px.length !== 4 * width * height) return []
  const boxes = []
  let previous = []
  for (let y = 0; y < height; y += 1) {
    const current = []
    for (const [from, to, hits] of scanRow(px, width, y)) {
      const parent = previous.find((b) => from <= b.right && to >= b.left && !current.includes(b))
      if (parent) {
        parent.left = Math.min(parent.left, from)
        parent.right = Math.max(parent.right, to)
        parent.bottom = y
        parent.edges += hits
        current.push(parent)
      } else {
        const fresh = { left: from, right: to, top: y, bottom: y, edges: hits }
        boxes.push(fresh)
        current.push(fresh)
      }
    }
    previous = current
    if (boxes.length > MAX_RAW_BOXES) return []
  }
  return boxes.filter(({ left, right, top, bottom, edges }) => {
    const w = right - left
    const h = bottom - top
    const sized = w >= SIZE.minW && w <= SIZE.maxW && h >= SIZE.minH && h <= SIZE.maxH
    return sized && w > h * SIZE.aspect && edges >= w && top >= SIZE.minTop
  })
}

// 5x7 digit glyphs, one string per row, '#' = lit.
const GLYPHS = [
  ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  ['#####', '#....', '#....', '####.', '....#', '....#', '####.'],
  ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
]

function paint(px, at, r, g, b) {
  px[at] = r
  px[at + 1] = g
  px[at + 2] = b
}

const MAGENTA = [176, 0, 110]

// Draw a thin frame two pixels outside a text box (clipped to the bitmap).
function strokeBox(px, width, height, box) {
  const pad = 2
  const x0 = Math.max(0, box.left - pad)
  const x1 = Math.min(width - 1, box.right + pad)
  const y0 = box.top - pad
  const y1 = box.bottom + pad
  const dot = (x, y) => paint(px, 4 * (y * width + x), ...MAGENTA)
  for (let x = x0; x <= x1; x++) {
    dot(x, y0)
    if (y1 < height) dot(x, y1)
  }
  const lastRow = Math.min(height, y1) - 1
  for (let y = y0; y <= lastRow; y++) {
    if (x0 < box.left) dot(x0, y)
    if (x1 > box.right) dot(x1, y)
  }
}

function stampTag(px, width, left, top, id) {
  const tens = Math.floor(id / 10)
  const ones = id % 10
  for (let dy = 0; dy < TAG_H; dy++) {
    const glyphRow = (dy >> 1) - 1
    for (let dx = 0; dx < TAG_W; dx++) {
      const glyph = dx < TAG_W / 2 ? GLYPHS[tens] : GLYPHS[ones]
      const column = ((dx - 2) % 12) >> 1
      const lit = dx >= 2 && column < 5 && glyph[glyphRow]?.[column] === '#'
      paint(px, 4 * ((top + dy) * width + left + dx), ...(lit ? [255, 255, 255] : MAGENTA))
    }
  }
}

export function drawNumbers(bitmap, width, height, outline = false) {
  const boxes = findRegions(bitmap, width, height)
  if (boxes.length > MAX_BOXES || boxes.length < 2) return []
  const placed = []
  for (const box of boxes) {
    const cx = (box.left + box.right) >> 1
    const cy = (box.top + box.bottom) >> 1
    const left = cx - TAG_W / 2
    const top = box.top - 20
    if (left < 0 || left + TAG_W > width) continue
    const blocked = boxes.some(
      (o) => o !== box && o.bottom >= top && o.top < top + TAG_H && o.left < left + TAG_W && o.right >= left,
    )
    if (blocked) continue
    if (placed.some((p) => Math.abs(p.cx - cx) < 27 && Math.abs(p.top - top) < 19)) continue
    if (outline) strokeBox(bitmap, width, height, box)
    const toThousand = (v, span) => Math.round((v * 1000) / span)
    placed.push({ cx, top, x: toThousand(cx, width), y: toThousand(cy, height) })
    stampTag(bitmap, width, left, top, placed.length)
  }
  return placed.map(({ x, y }) => ({ x, y }))
}

export function numberControls(imageTools, screenFrame, outline = false) {
  const image = imageTools.createFromDataURL(screenFrame)
  if (image.isEmpty?.()) return null
  const { width, height } = image.getSize()
  if (width < 1 || height < 1) return null
  const bitmap = image.toBitmap({ scaleFactor: 1 })
  const points = drawNumbers(bitmap, width, height, outline)
  if (points.length < 2) return null
  const stamped = imageTools.createFromBitmap(bitmap, { width, height })
  return { points, image: `data:image/jpeg;base64,${stamped.toJPEG(86).toString('base64')}` }
}
