import { areaLayout } from '../core/area-view.mjs'

// Per-frame colour grids live here, keyed by the public "facts" object, so they never
// show up when facts are serialized, logged or sent to a model.
const grids = new WeakMap()

// Marker value for cells that hold the Spacedive panel instead of real screen content.
const PANEL_CELL = 0x8000
const PANEL_BGR = [239, 233, 228]
const GRID_LIMIT = { width: 768, height: 512 }

// Bitmap bytes are BGRA. True when the pixel at byte offset `at` is within `tol` of the panel colour.
function matchesPanel(bytes, at, tol) {
  return PANEL_BGR.every((want, c) => Math.abs(bytes[at + c] - want) <= tol)
}

// A lone glyph pixel can decode to the panel grey, so require a mostly solid 3x3 neighbourhood.
function inPanel(bytes, width, height, index) {
  if (!matchesPanel(bytes, index * 4, 6)) return false
  const cx = index % width
  const cy = (index - cx) / width
  let solid = 0
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const x = cx + dx
      const y = cy + dy
      const outside = x < 0 || y < 0 || x >= width || y >= height
      if (!outside && matchesPanel(bytes, (y * width + x) * 4, 3)) solid++
    }
  }
  return solid >= 6
}

// Packs a pixel into 5-5-5 bits (the bitmap order is b, g, r).
function packColour(bytes, at) {
  const [b, g, r] = [bytes[at], bytes[at + 1], bytes[at + 2]]
  return ((r >> 3) << 10) + ((g >> 3) << 5) + (b >> 3)
}

// Turns a screenshot into a small comparable grid and returns plain facts about it.
export function measureFrame(imageTools, screenFrame) {
  try {
    const img = imageTools.createFromDataURL(screenFrame)
    if (img.isEmpty()) return null
    const { width: srcW, height: srcH } = img.getSize()
    const ratio = Math.min(1, GRID_LIMIT.width / srcW, GRID_LIMIT.height / srcH)
    const width = Math.round(srcW * ratio)
    const height = Math.round(srcH * ratio)
    if (Math.min(width, height) < 12) return null
    const scaled = ratio < 1 ? img.resize({ width, height, quality: 'good' }) : img
    const bytes = scaled.toBitmap({ scaleFactor: 1 })
    if (bytes.length !== 4 * width * height) return null
    const cells = Uint16Array.from({ length: width * height }, (_, i) =>
      inPanel(bytes, width, height, i) ? PANEL_CELL : packColour(bytes, i * 4),
    )
    const facts = Object.freeze({ width, height, sourceWidth: srcW, sourceHeight: srcH })
    grids.set(facts, cells)
    return facts
  } catch {
    return null
  }
}

// Frames can be compared only if both were measured here and come from the same source size.
function sameShape(a, b) {
  if (!grids.has(a) || !grids.has(b)) return false
  return a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight
}

// Colour distance between two packed cells: the largest channel gap, scaled to 0..248.
// (The red part is deliberately not masked, so a panel cell reads as very far from any colour.)
function cellDistance(p, q) {
  const gaps = [
    Math.abs((p >> 10) - (q >> 10)),
    Math.abs(((p >> 5) % 32) - ((q >> 5) % 32)),
    Math.abs((p % 32) - (q % 32)),
  ]
  return 8 * Math.max(...gaps)
}

// Box in grid cells around a point given in 0..1000 coordinates, or null if the point is bad.
function boxAround(frame, point) {
  const { x, y } = point ?? {}
  if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000)) return null
  const toCell = (v, size) => Math.round(((size - 1) * v) / 1000)
  const cx = toCell(x, frame.width)
  const cy = toCell(y, frame.height)
  const reach = Math.max(4, Math.round(Math.min(frame.width, frame.height) * 0.04))
  return {
    left: Math.max(0, cx - reach),
    right: Math.min(frame.width - 1, cx + reach),
    top: Math.max(0, cy - reach),
    bottom: Math.min(frame.height - 1, cy + reach),
  }
}

// True when the neighbourhood of the point is textured (edges both ways), unchanged between the
// two frames, and not covered by the panel. This is a cheap local check, not OCR.
export function describeTarget(before, after, clickAction) {
  if (!sameShape(before, after)) return false
  const box = boxAround(before, clickAction)
  if (!box) return false
  const g1 = grids.get(before)
  const g2 = grids.get(after)
  const stride = before.width
  let edgesAcross = 0
  let edgesDown = 0
  for (let y = box.top; y <= box.bottom; y++) {
    const rowStart = y * stride
    for (let x = box.left; x <= box.right; x++) {
      const at = rowStart + x
      if (g1[at] === PANEL_CELL || g2[at] === PANEL_CELL) return false
      if (cellDistance(g1[at], g2[at]) >= 24) return false
      if (x > box.left && cellDistance(g1[at], g1[at - 1]) >= 48) edgesAcross++
      if (y > box.top && cellDistance(g1[at], g1[at - stride]) >= 48) edgesDown++
    }
  }
  return edgesAcross >= 4 && edgesDown >= 4
}

// Compares two frames for a repaint at the target and for a broad content change. Either one can
// justify a fresh model look; neither proves that the goal was reached.
export function compareFrames(before, after, action, opts = {}) {
  const { delta = 32, targetChange = 0.035, screenChange = 0.09, listMayChange = false } = opts
  if (!sameShape(before, after)) return { changed: false, target: false, body: false, relevant: false }
  const g1 = grids.get(before)
  const g2 = grids.get(after)
  const width = before.width
  const height = before.height
  const total = width * height
  const box = boxAround(before, action)
  const inBox = (x, y) => box !== null && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
  const sideMargin = width * 0.04
  // Clocks and status bars live at the edges, so broad changes ignore the outer 8%.
  const [innerL, innerR, innerT, innerB] = [width * 0.08, width * 0.92, height * 0.08, height * 0.92]
  const slot = (v, parts, size) => Math.floor((v * parts) / size)

  const quadrants = new Array(16).fill(0)
  const rows = new Array(12).fill(0)
  let anyChange = 0
  let atTarget = 0
  let broad = 0
  let outline = 0 // changed cells in the strip beside the target

  for (let at = 0; at < total; at++) {
    if (g1[at] === PANEL_CELL || g2[at] === PANEL_CELL) continue
    const x = at % width
    const y = (at - x) / width
    const d = cellDistance(g1[at], g2[at])
    if (listMayChange && box && d >= 16 && y >= box.top && y <= box.bottom) {
      if (x >= box.left - sideMargin && x <= box.right + sideMargin) outline++
    }
    if (d < delta) continue
    anyChange++
    if (inBox(x, y)) atTarget++
    if (x < innerL || x >= innerR || y < innerT || y >= innerB) continue
    quadrants[slot(y, 4, height) * 4 + slot(x, 4, width)]++
    rows[slot(y, 12, height)]++
    broad++
  }

  const boxCells = box ? (box.right - box.left + 1) * (box.bottom - box.top + 1) : 0
  const target = atTarget >= Math.max(6, boxCells * targetChange)
  const spread = quadrants.filter((n) => n >= total * 0.003).length
  const body = broad >= screenChange * total && spread >= 4
  // A thin tab outline plus new list rows is a smaller signal than a page change. It may only
  // trigger a look at the next step; it can never finish a task or vouch for a cached point.
  const list =
    listMayChange &&
    outline >= Math.max(10, boxCells * 0.007) &&
    broad >= total * 0.0035 &&
    rows.filter((n) => n >= total * 0.0008).length >= 2
  return { changed: anyChange >= 6, target, body, relevant: target || body || list }
}

// Stacks the same crop of two (already masked) observations into one image, so a reviewer
// sees only the chosen region and never a new capture of the desktop.
export function findSelectedPanels(imageTools, before, after, point) {
  const inRange = (n) => Number.isFinite(n) && n >= 0 && n <= 1000
  if (!before || !after || !inRange(point?.x) || !inRange(point?.y)) return
  try {
    const imgs = [before, after].map((url) => imageTools.createFromDataURL(url))
    const { width: fullW, height: fullH } = imgs[0].getSize()
    const mismatched = imgs.some((im) => {
      const s = im.getSize()
      return im.isEmpty() || s.width !== fullW || s.height !== fullH
    })
    if (fullW < 48 || fullH < 48 || mismatched) return
    const cropW = Math.min(720, fullW)
    const cropH = Math.min(320, fullH)
    const clamp = (v, hi) => Math.max(0, Math.min(hi, Math.round(v)))
    const left = clamp((fullW * point.x) / 1000 - cropW / 2, fullW - cropW)
    const top = clamp((fullH * point.y) / 1000 - cropH * 0.65, fullH - cropH)
    const strips = imgs.map((im) =>
      im.crop({ x: left, y: top, width: cropW, height: cropH }).toBitmap({ scaleFactor: 1 }),
    )
    if (strips.some((s) => s.length !== cropW * cropH * 4)) return
    return imageTools.createFromBitmap(Buffer.concat(strips), { width: cropW, height: cropH * 2 }).toDataURL()
  } catch {
    // fall through: no combined image
  }
}

// Decides whether a planned step may still run: the target must look the same as when it was
// planned, and if the screen moved noticeably, a reviewer must say 'keep' about the frame they saw.
export async function targetStillThere({
  planned,
  action,
  capture,
  review,
  signal,
  confirmTarget,
  settle = [0],
}) {
  signal.throwIfAborted()
  const baseline = planned?.evidence
  if (!baseline) return false

  // A fading approval marker can linger for a compositor frame, so a covered target is sampled
  // again after each delay. A reviewer's verdict is never retried.
  let latest = null
  for (const ms of settle) {
    const shot = await capture(ms)
    signal.throwIfAborted()
    if (!sameShape(baseline, shot?.evidence)) return false
    if (!confirmTarget || describeTarget(baseline, shot.evidence, action)) {
      latest = shot
      break
    }
  }
  if (!latest) return false

  const cmp = { screenChange: 0.03 }
  if (!compareFrames(baseline, latest.evidence, action, cmp).relevant) return true

  const verdict = await review(latest)
  signal.throwIfAborted()
  if (verdict !== 'keep') return false
  // The verdict covers only the frame that was reviewed, so confirm nothing moved since.
  const fresh = await capture()
  signal.throwIfAborted()
  if (!sameShape(latest.evidence, fresh?.evidence)) return false
  if (compareFrames(latest.evidence, fresh.evidence, action, cmp).relevant) return false
  return !confirmTarget || describeTarget(latest.evidence, fresh.evidence, action)
}

function paintRegion(bitmap, rect, width, height, colour) {
  const [left, top, w, h] = rect
  const x0 = Math.max(0, left)
  const x1 = Math.min(width, left + w)
  if (x0 >= x1) return
  const rowEnd = Math.min(top + h, height)
  for (let row = Math.max(0, top); row < rowEnd; row++) {
    bitmap.fill(colour, (row * width + x0) * 4, (row * width + x1) * 4)
  }
}

// Captures the primary display only (the OS may reorder sources), crops to the chosen area and
// paints the Spacedive panel out, at both its start and end positions.
export async function captureScreen(platform, control, panel, areaBounds, signal, condensed = false) {
  const { nativeImage } = platform
  const display = control.display
  const startBounds = panel.getBounds()
  const request = { fetchWindowIcons: false, thumbnailSize: display.size, types: ['screen'] }
  const sources = await platform.desktopCapturer.getSources(request)
  signal.throwIfAborted()
  control.requireSameDisplay()
  const lone = sources.length === 1 && platform.screen.getAllDisplays().length === 1
  const chosen = sources.find((s) => s.display_id === String(display.id)) ?? (lone ? sources[0] : null)
  const full = chosen?.thumbnail
  if (!full || full.isEmpty()) {
    throw Error('Could not capture the main screen. Check the Screen Recording permission.')
  }
  const fullSize = full.getSize()
  const layoutFor = (bounds) =>
    areaLayout({ display: display.bounds, areaBounds, panel: bounds }, fullSize.width, fullSize.height)

  const first = layoutFor(startBounds)
  const [sx, sy, sw, sh] = first.source
  const { width, height } = first
  const wholeScreen = !areaBounds && !sx && !sy && sw === fullSize.width && sh === fullSize.height
  let view = wholeScreen && full.toBitmap ? full : full.crop({ x: sx, y: sy, width: sw, height: sh })
  if (sw !== width || sh !== height) view = view.resize({ width, height, quality: 'good' })
  const bitmap = view.toBitmap({ scaleFactor: 1 })
  if (bitmap.length !== width * height * 4) throw Error('Invalid screen size.')

  const fill = Buffer.from([...PANEL_BGR, 255])
  const endMask = layoutFor(panel.getBounds()).mask
  const unchanged = endMask.every((v, i) => v === first.mask[i])
  for (const rect of unchanged ? [first.mask] : [first.mask, endMask]) {
    paintRegion(bitmap, rect, width, height, fill)
  }
  const out = nativeImage.createFromBitmap(bitmap, { width, height })
  return `data:image/jpeg;base64,${out.toJPEG(condensed ? 78 : 90).toString('base64')}`
}
