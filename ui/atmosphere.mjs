// What makes space feel deep and a little dangerous: drifting fog, far
// storms and dark corners.
import { mix, seeded, turn } from './planets.mjs'

// One bank of smoke: layered noise with torn edges, drawn once.
function smokeSprite(tint, seed) {
  const random = seeded(seed)
  const width = 360
  const height = 180
  const layer = (columns, rows) => {
    const grid = Array.from({ length: (columns + 1) * (rows + 1) }, random)
    const smooth = (t) => t * t * (3 - 2 * t)
    return (x, y) => {
      const gx = (x / width) * columns
      const gy = (y / height) * rows
      const i = Math.floor(gx)
      const j = Math.floor(gy)
      const at = (c, r) => grid[r * (columns + 1) + c]
      const tx = smooth(gx - i)
      const ty = smooth(gy - j)
      return mix(mix(at(i, j), at(i + 1, j), tx), mix(at(i, j + 1), at(i + 1, j + 1), tx), ty)
    }
  }
  const layers = [
    [layer(4, 5), 0.5],
    [layer(9, 11), 0.27],
    [layer(20, 22), 0.15],
    [layer(44, 40), 0.08],
  ]
  const page = document.createElement('canvas')
  page.width = width
  page.height = height
  const pen = page.getContext('2d')
  const image = pen.createImageData(width, height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const tone = layers.reduce((sum, [noise, part]) => sum + noise(x, y) * part, 0)
      const away = Math.hypot((x / width - 0.5) * 2, (y / height - 0.5) * 2)
      const edge = Math.max(0, 1 - away) ** 0.8
      const at = (y * width + x) * 4
      for (let c = 0; c < 3; c++) image.data[at + c] = tint[c]
      image.data[at + 3] = Math.min(255, Math.max(0, tone - 0.4) * 3.4 * edge * 255)
    }
  pen.putImageData(image, 0, 0)
  return page
}

// One jagged path, split in half again and again, with a few thin branches.
function strikePath(random, from, to, rough, branches = 0) {
  let points = [from, to]
  for (let swing = rough; swing > 2.5; swing /= 2) {
    const finer = [points[0]]
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1]
      const [bx, by] = points[i]
      const long = Math.hypot(bx - ax, by - ay) || 1
      const off = (random() - 0.5) * swing
      finer.push(
        [(ax + bx) / 2 - ((by - ay) / long) * off, (ay + by) / 2 + ((bx - ax) / long) * off],
        points[i],
      )
    }
    points = finer
  }
  const arms = []
  for (let i = 0; i < branches; i++) {
    const at = Math.floor((0.15 + random() * 0.6) * points.length)
    const [x, y] = points[at]
    const long = Math.hypot(to[0] - from[0], to[1] - from[1]) * (0.18 + random() * 0.26)
    const way =
      Math.atan2(to[1] - from[1], to[0] - from[0]) + (random() < 0.5 ? -1 : 1) * (0.4 + random() * 0.5)
    const end = [x + Math.cos(way) * long, y + Math.sin(way) * long]
    arms.push({ at: at / points.length, points: strikePath(random, [x, y], end, rough * 0.4).points })
  }
  return { points, arms }
}

function strokeStrike(pen, points, part, width) {
  const count = Math.max(2, Math.ceil(points.length * Math.min(1, part)))
  pen.lineWidth = width
  pen.beginPath()
  pen.moveTo(...points[0])
  for (let i = 1; i < count; i++) pen.lineTo(...points[i])
  pen.stroke()
}

const violet = ['150,120,255', '226,214,255']
const blue = ['110,160,255', '222,236,255']
const ember = ['255,130,96', '255,228,212']

// Storms in different parts of the sky. Some only light a cloud from inside,
// some crawl from cloud to cloud and some strike down. At least 0.8 seconds lie
// between two of them, and each covers a small part of the view.
function createStorms(random) {
  const strikes = []
  let wait = 0.9
  let side = 0
  return (dt, width, height) => {
    for (const strike of strikes) strike.age += dt
    while (strikes[0]?.age > 1.1) strikes.shift()
    if ((wait -= dt) < 0) {
      wait = 0.8 + random() ** 1.6 * 2.6
      // Take turns, so the same corner does not flash twice in a row.
      side = (side + 1 + Math.floor(random() * 3)) % 5
      const x = ((side + 0.15 + random() * 0.7) / 5) * width
      const y = (0.03 + random() * 0.22) * height
      const kind = random()
      const reach = Math.min(width, height)
      const down = kind < 0.45
      const to = down
        ? [x + (random() - 0.5) * reach * 0.36, y + reach * (0.26 + random() * 0.26)]
        : [x + (random() < 0.5 ? -1 : 1) * reach * (0.3 + random() * 0.3), y + reach * (random() - 0.3) * 0.2]
      const tone = random()
      strikes.push({
        age: 0,
        x,
        y,
        tint: tone < 0.5 ? violet : tone < 0.85 ? blue : ember,
        size: 0.6 + random() * 0.5,
        path: kind < 0.8 ? strikePath(random, [x, y], to, reach * 0.16, down ? 4 : 2) : null,
      })
    }
    return strikes
  }
}
// Two quick pulses and a slow fade.
const brightness = (age) =>
  age < 0.06 ? 1 : age < 0.13 ? 0.35 : age < 0.2 ? 0.95 : Math.max(0, 0.95 - (age - 0.2) * 1.25) ** 1.5

export function createFog() {
  const random = seeded(4711)
  const sprites = [
    [92, 98, 168],
    [108, 72, 140],
    [130, 74, 70],
  ].map((tint, i) => smokeSprite(tint, 97 + i * 31))
  const lit = smokeSprite([206, 216, 255], 613)
  const storms = createStorms(seeded(90210))
  const clouds = Array.from({ length: 9 }, (_, i) => ({
    sprite: sprites[i % sprites.length],
    x: random(),
    y: 0.04 + random() * 0.96,
    size: 0.7 + random() * 0.7,
    speed: 0.002 + random() * 0.005,
    phase: random() * turn,
  }))
  return (pen, { width, height, time, dt, look = { x: 0, y: 0 }, alpha = 1 }) => {
    const strikes = storms(dt, width, height)
    pen.save()
    pen.globalCompositeOperation = 'lighter'
    // The cloud lights up from inside first.
    for (const { x, y, age, size, tint } of strikes) {
      const flash = brightness(age) * alpha
      const reach = Math.max(width, height) * 0.3 * size
      const glow = pen.createRadialGradient(x, y, 0, x, y, reach)
      glow.addColorStop(0, `rgba(${tint[1]},${0.26 * flash})`)
      glow.addColorStop(0.35, `rgba(${tint[0]},${0.15 * flash})`)
      glow.addColorStop(1, `rgba(${tint[0]},0)`)
      pen.globalAlpha = 1
      pen.fillStyle = glow
      pen.fillRect(x - reach, y - reach, reach * 2, reach * 2)
      pen.globalAlpha = Math.min(1, flash * 0.75)
      pen.drawImage(lit, x - reach * 0.85, y - reach * 0.45, reach * 1.7, reach * 0.9)
    }
    for (const cloud of clouds) {
      const w = cloud.size * Math.max(width, 700)
      const h = w * 0.5
      const at = (cloud.x + time * cloud.speed) % 1
      pen.globalAlpha = alpha * (0.2 + Math.sin(time * 0.16 + cloud.phase) * 0.09)
      pen.drawImage(
        cloud.sprite,
        at * (width + w) - w + look.x * 34,
        cloud.y * height - h / 2 + look.y * 22,
        w,
        h,
      )
    }
    pen.globalAlpha = 1
    pen.lineCap = pen.lineJoin = 'round'
    for (const { path, age, tint, size } of strikes) {
      if (!path) continue
      const flash = brightness(age) * alpha
      if (flash < 0.02) continue
      const grown = age / 0.07
      for (const [thick, part, ink] of [
        [15, 0.07, 0],
        [6, 0.2, 0],
        [1.9, 1, 1],
      ]) {
        pen.strokeStyle = `rgba(${tint[ink]},${part * flash})`
        strokeStrike(pen, path.points, grown, thick * size)
        for (const arm of path.arms)
          if (grown > arm.at) strokeStrike(pen, arm.points, (grown - arm.at) * 2, thick * size * 0.5)
      }
    }
    pen.restore()
  }
}

export function vignette(pen, width, height, depth = 0.62) {
  const reach = Math.hypot(width, height) / 2
  const shade = pen.createRadialGradient(width / 2, height / 2, reach * 0.42, width / 2, height / 2, reach)
  shade.addColorStop(0, 'rgba(3,2,8,0)')
  shade.addColorStop(1, `rgba(3,2,8,${mix(0, 1, depth)})`)
  pen.fillStyle = shade
  pen.fillRect(0, 0, width, height)
}
