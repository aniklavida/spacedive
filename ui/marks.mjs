// Annotation layer: shapes, arrows, freehand lines, captions and the assistant's own cursor.
// All mark coordinates are in a 0..1000 space that maps onto the layer.
const PALETTE = Object.freeze({
  clay: '#e0714c',
  blue: '#8fb8ff',
  red: '#ff6b5e',
  green: '#6fd39a',
  amber: '#f2a33c',
  white: '#fff',
  black: '#141216',
})
const DARK_TEXT_ON = ['blue', 'green', 'amber', 'white']
const LIMIT = 32
const LIFETIME_DEFAULT = 12000
const SVG_NS = 'http://www.w3.org/2000/svg'

const cursorMemory = { phase: null, text: '' }

function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag)
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v))
  return node
}

function htmlNode(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const pct = (v) => v / 10 + '%'
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

// ---- geometry of a single mark ----

function arrowPoints(m, layer) {
  const w = layer.clientWidth
  const h = layer.clientHeight
  const heading = Math.atan2((m.y2 - m.y) * h, (m.x2 - m.x) * w)
  const wing = (delta) => [
    m.x2 - (14000 * Math.cos(heading + delta)) / w,
    m.y2 - (14000 * Math.sin(heading + delta)) / h,
  ]
  return [[m.x, m.y], [m.x2, m.y2], wing(0.48), [m.x2, m.y2], wing(-0.48)]
}

function buildShape(m, layer, paint) {
  switch (m.name) {
    case 'draw':
      return svgNode('polyline', { points: m.points.join(' '), ...paint })
    case 'arrow':
      return svgNode('polyline', { points: arrowPoints(m, layer).join(' '), ...paint })
    case 'mark':
      if (m.shape === 'label') return null
      if (m.shape === 'box') {
        const geom = { x: m.x - m.width / 2, y: m.y - m.height / 2, width: m.width, height: m.height, rx: 9 }
        return svgNode('rect', { ...geom, ...paint })
      }
      return svgNode('ellipse', { cx: m.x, cy: m.y, rx: m.width / 2, ry: m.height / 2, ...paint })
    default:
      return null
  }
}

// top-left of the bounding area, used to place the dismiss button
function topLeft(m) {
  if (m.name === 'mark') return { x: m.x - (m.width || 0) / 2, y: m.y - (m.height || 0) / 2 }
  if (m.name === 'arrow') return { x: Math.min(m.x, m.x2), y: Math.min(m.y, m.y2) }
  const xs = m.points.map((p) => p[0])
  const ys = m.points.map((p) => p[1])
  return { x: Math.min(...xs), y: Math.min(...ys) }
}

function buildCaption(m, fill) {
  const tag = htmlNode('span', '', m.label)
  tag.style.background = fill
  if (DARK_TEXT_ON.includes(m.color)) tag.style.color = PALETTE.black
  const anchorX = m.x ?? m.points[0][0]
  const anchorY = m.y ?? m.points[0][1]
  const lift = m.shape === 'label' ? 0 : (m.height || 0) / 2
  tag.style.left = pct(anchorX)
  tag.style.top = pct(anchorY - lift)
  return tag
}

function buildDismiss(m, holder) {
  const btn = htmlNode('button', 'dismiss', '×')
  btn.type = 'button'
  btn.title = btn.ariaLabel = 'Clear marks'
  const pos = topLeft(m)
  btn.style.left = clamp(pos.x / 10, 2, 98) + '%'
  btn.style.top = clamp(pos.y / 10, 3, 97) + '%'
  btn.onclick = (ev) => {
    ev.stopPropagation()
    holder.remove()
  }
  return btn
}

// Pull a caption back inside the layer after it has been laid out.
function fitCaption(tag, layer) {
  const fit = (v, room) => clamp(v, 4, room - 4) + 'px'
  const x = tag.offsetLeft - tag.offsetWidth / 2
  const y = tag.offsetTop - tag.offsetHeight - 6
  tag.style.left = fit(x, layer.clientWidth - tag.offsetWidth)
  tag.style.top = fit(y, layer.clientHeight - tag.offsetHeight)
}

// ---- the assistant's cursor ----

export function pointerTag(phase, text = '') {
  if (phase === 'review') return 'Needs your OK'
  if (phase === 'thinking') return 'Thinking'
  const cleaned = String(text)
    .replace(/\s*\(\d+, \d+\).*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || /^Wait\b/.test(cleaned)) return null
  return cleaned.length <= 34 ? cleaned : cleaned.slice(0, 33).trimEnd() + '…'
}

function setCursorStatus(cursor, phase, text) {
  cursor.dataset.phase = phase
  const words = pointerTag(phase, text)
  if (words === null) return // waiting keeps the previous caption
  const badge = cursor.querySelector('.pointer-tag')
  badge.textContent = words
  badge.hidden = false
}

function spawnCursor(host) {
  const cursor = htmlNode('div', 'own-pointer')
  const arrow = svgNode('svg', { viewBox: '0 0 24 24' })
  arrow.append(svgNode('path', { d: 'M4 2.5 20 11l-7 2.2L9.6 20Z' }))
  const badge = htmlNode('span', 'pointer-tag')
  badge.hidden = true
  cursor.append(htmlNode('span', 'pointer-orbit'), arrow, badge)
  host.append(cursor)
  if (cursorMemory.phase) setCursorStatus(cursor, cursorMemory.phase, cursorMemory.text)
  return cursor
}

function leaveTrail(host, layer, a, b) {
  const dx = ((b.x - a.x) * layer.clientWidth) / 1000
  const dy = ((b.y - a.y) * layer.clientHeight) / 1000
  const len = Math.hypot(dx, dy)
  if (len < 24) return
  const streak = htmlNode('div', 'pointer-trail')
  Object.assign(streak.style, {
    left: (a.x * layer.clientWidth) / 1000 + 'px',
    top: (a.y * layer.clientHeight) / 1000 + 'px',
    width: len + 'px',
    transform: 'rotate(' + Math.atan2(dy, dx) + 'rad)',
  })
  host.append(streak)
  streak.addEventListener('animationend', () => streak.remove())
}

function moveCursor(layer, { x, y, press, away }) {
  const host = layer.parentElement
  const existing = host.querySelector('.own-pointer')
  if (away) {
    host.querySelectorAll('.pointer-trail').forEach((t) => t.remove())
    cursorMemory.phase = null
    existing?.classList.add('away')
    return
  }
  const wasVisible = existing && !existing.classList.contains('away')
  const cursor = existing ?? spawnCursor(host)
  if (wasVisible) leaveTrail(host, layer, { x: +cursor.dataset.x, y: +cursor.dataset.y }, { x, y })
  Object.assign(cursor.dataset, { x, y })
  cursor.classList.remove('away', 'press')
  cursor.style.left = pct(x)
  cursor.style.top = pct(y)
  if (press) {
    void cursor.offsetWidth // restart the animation
    cursor.classList.add('press')
  }
}

function updateCursorStatus(layer, { phase, text }) {
  Object.assign(cursorMemory, { phase, text })
  const cursor = layer.parentElement.querySelector('.own-pointer')
  if (cursor) setCursorStatus(cursor, phase, text)
}

// ---- entry point ----

function addAnnotation(layer, m, lifetime) {
  const fill = PALETTE[m.color] ?? PALETTE.clay
  const holder = htmlNode('div', 'annotation' + (m.preview ? ' preview' : ''))
  const canvas = svgNode('svg', { viewBox: '0 0 1000 1000', preserveAspectRatio: 'none', fill: 'none' })
  const pen = {
    stroke: fill,
    'stroke-width': 3.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'vector-effect': 'non-scaling-stroke',
  }
  const outline = buildShape(m, layer, pen)
  if (outline) canvas.append(outline)
  holder.append(canvas)
  const caption = m.label ? buildCaption(m, fill) : null
  if (caption) holder.append(caption)
  // Only the sandbox can take a click without raising the window below it.
  if (!m.preview && layer.hasAttribute('data-dismissible')) holder.append(buildDismiss(m, holder))
  if (layer.children.length >= LIMIT) {
    if (m.preview) return
    ;(layer.querySelector('.preview') || layer.firstElementChild).remove()
  }
  layer.append(holder)
  if (caption) fitCaption(caption, layer)
  if (!m.preview) setTimeout(() => holder.remove(), lifetime)
}

const SPECIAL = {
  pointer: (layer, m) => moveCursor(layer, m),
  pointerState: (layer, m) => updateCursorStatus(layer, m),
  clear: (layer) => layer.replaceChildren(),
  removePreview: (layer) => layer.querySelectorAll('.preview').forEach((n) => n.remove()),
}

export function drawMark(layer, mark, lifetime = LIFETIME_DEFAULT) {
  const special = SPECIAL[mark.name]
  if (special) return special(layer, mark)
  addAnnotation(layer, mark, lifetime)
}
