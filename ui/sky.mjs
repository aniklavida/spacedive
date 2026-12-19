// Star field painted behind the window. A fixed seed keeps the pattern identical on every launch,
// and it is only repainted when the canvas changes size.
const STAR_COLORS = ['255,255,255', '250,240,225', '240,178,150']

function seededRandom(start) {
  let state = start
  return () => {
    state = (state * 16807) % 2147483647
    return state / 2147483647
  }
}

export function drawSky(canvas) {
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (!w || !h) return
  const dpr = window.devicePixelRatio || 1
  canvas.width = Math.round(w * dpr)
  canvas.height = Math.round(h * dpr)
  const g = canvas.getContext('2d')
  g.scale(dpr, dpr)
  const rand = seededRandom(20261)
  for (let n = Math.round((w * h) / 5200); n > 0; n--) {
    const cx = rand() * w
    const cy = rand() * h
    const glow = rand() ** 6
    const rgb = STAR_COLORS[Math.floor(rand() * STAR_COLORS.length)]
    const alpha = 0.16 + rand() * 0.4 + glow * 0.4
    g.fillStyle = 'rgba(' + rgb + ',' + alpha + ')'
    g.beginPath()
    g.arc(cx, cy, 0.35 + glow * 1.25, 0, 2 * Math.PI)
    g.fill()
  }
}

export function keepSky(canvas) {
  const watcher = new ResizeObserver(() => drawSky(canvas))
  watcher.observe(canvas)
}
