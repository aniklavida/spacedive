// The ground that the car drives on. Every world has a sky, hills, something
// that grows or burns there, and a beacon. Flying to another world lets the
// ground fall away, stretches the stars and brings the next ground up.
import { mix, rgba, seeded, turn } from './planets.mjs'
import { drawCar, drawWake } from './space-car.mjs'

const chance = (n) => {
  const value = Math.sin(n * 127.1 + 11.7) * 43758.5453
  return value - Math.floor(value)
}
// A line through random heights: jagged for rock, rounded for the rest.
const profile = (x, jagged) => {
  const cell = Math.floor(x)
  const t = x - cell
  return mix(chance(cell), chance(cell + 1), jagged ? t : t * t * (3 - 2 * t))
}

export function createGround(pen) {
  const random = seeded(60821)
  const stars = Array.from({ length: 260 }, () => [
    random(),
    random() ** 1.3,
    0.4 + random() ** 4 * 1.4,
    random(),
  ])
  const sparks = Array.from({ length: 46 }, () => [random(), random(), 0.6 + random() * 1.6, random() * turn])
  const car = { x: 0, y: 0, lean: 0, size: 1.6, facing: 1 }
  const wake = []
  let width = 0
  let height = 0
  let road = 0
  let tower = null
  let carAt = 0.42
  let world
  let next = null
  let trip = 1
  let lit = false
  let glow = 0
  let time = 0
  let travelled = 0

  const surface = (x) => {
    const bend = ((x - width / 2) / width) ** 2 * 52
    const at = (x + travelled) / 210
    const swell =
      world.kind === 'ocean' ? Math.sin(time * 1.3 + x / 130) * 4 + Math.sin(time * 0.8 + x / 61) * 2 : 0
    return road + bend + (profile(at, false) - 0.5) * (world.kind === 'ocean' ? 6 : 16) + swell
  }

  function shape(points, fill) {
    pen.fillStyle = fill
    pen.beginPath()
    pen.moveTo(-10, height + 420)
    for (const [x, y] of points) pen.lineTo(x, y)
    pen.lineTo(width + 10, height + 420)
    pen.fill()
  }

  function drawRidge(world, i) {
    const tall = [150, 104, 60][i] * Math.min(1, height / 760)
    const wide = [230, 150, 96][i]
    const shift = travelled * [0.08, 0.2, 0.42][i]
    const jagged = world.kind === 'lava'
    const points = []
    const step = jagged ? 12 : 16
    for (let x = -10 - (shift % step); x <= width + step; x += step) {
      const at = (x + shift) / wide + i * 37
      let rise = profile(at, jagged) * 0.72 + profile(at * 2.7, jagged) * 0.28
      if (world.kind === 'ocean') rise = rise * 0.34 + (Math.sin(time * (0.5 + i * 0.3) + x / 120) + 1) * 0.07
      points.push([x, road + 14 - i * 4 - rise * tall])
    }
    const fill = pen.createLinearGradient(0, road - tall, 0, road + 30)
    fill.addColorStop(0, world.ridges[i])
    fill.addColorStop(1, rgba(world.haze, 0.2 - i * 0.05))
    shape(points, world.ridges[i])
    shape(points, fill)
    if (i < 1) return
    // What grows there: coral light, fire or tall glowing plants.
    const gap = [0, 190, 250][i]
    for (let n = Math.floor(shift / gap) - 1; n * gap - shift < width + 90; n++) {
      const luck = chance(n + i * 91)
      if (luck < 0.35) continue
      const x = n * gap - shift + chance(n * 3 + i) * gap * 0.6
      const base = road + 12
      const size = (34 + luck * 74) * (i === 2 ? 1.25 : 0.85)
      if (world.kind === 'jungle') plant(x, base, size, world, n)
      else if (world.kind === 'lava') vent(x, base, size, world, n)
      else spire(x, base, size, world, n)
    }
  }

  function plant(x, base, size, world, n) {
    const sway = Math.sin(time * 0.7 + n) * size * 0.05
    pen.strokeStyle = world.ridges[2]
    pen.lineWidth = size * 0.07
    pen.beginPath()
    pen.moveTo(x, base)
    pen.quadraticCurveTo(x + sway, base - size * 0.6, x + sway * 2, base - size)
    pen.stroke()
    const top = base - size
    pen.fillStyle = '#04110e'
    pen.beginPath()
    pen.ellipse(x + sway * 2, top, size * 0.4, size * 0.2, 0, Math.PI, turn)
    pen.fill()
    pen.strokeStyle = rgba(world.light, 0.6 + Math.sin(time * 1.2 + n) * 0.25)
    pen.lineWidth = 1.6
    pen.beginPath()
    pen.ellipse(x + sway * 2, top, size * 0.4, size * 0.07, 0, 0, Math.PI)
    pen.stroke()
    halo(x + sway * 2, top + 3, size * 0.62, world.light, 0.17)
  }
  function vent(x, base, size, world, n) {
    pen.fillStyle = '#0a0408'
    pen.beginPath()
    pen.moveTo(x - size * 0.55, base)
    pen.lineTo(x - size * 0.1, base - size)
    pen.lineTo(x + size * 0.09, base - size * 0.94)
    pen.lineTo(x + size * 0.5, base)
    pen.fill()
    const heat = 0.5 + Math.sin(time * 2.3 + n * 5) * 0.3
    halo(x, base - size, size * 0.6, world.light, 0.5 * heat)
    pen.strokeStyle = rgba(world.light, 0.75 * heat + 0.15)
    pen.lineWidth = 1.5
    pen.beginPath()
    pen.moveTo(x, base - size * 0.96)
    pen.lineTo(x - size * 0.06, base - size * 0.66)
    pen.lineTo(x + size * 0.07, base - size * 0.42)
    pen.lineTo(x + size * 0.01, base - size * 0.1)
    pen.stroke()
  }
  function spire(x, base, size, world, n) {
    const y = base - size * 0.5 + Math.sin(time * 0.9 + n) * 5
    const ice = pen.createLinearGradient(x, y - size * 0.6, x, base)
    ice.addColorStop(0, rgba(world.light, 0.5))
    ice.addColorStop(1, rgba(world.light, 0.02))
    pen.fillStyle = ice
    pen.beginPath()
    pen.moveTo(x - size * 0.13, base)
    pen.lineTo(x - size * 0.04, y - size * 0.5)
    pen.lineTo(x + size * 0.15, base)
    pen.fill()
    halo(x, y - size * 0.3, size * 0.5, world.light, 0.12)
  }
  function halo(x, y, r, tint, alpha) {
    const ring = pen.createRadialGradient(x, y, 0, x, y, r)
    ring.addColorStop(0, rgba(tint, alpha))
    ring.addColorStop(1, rgba(tint, 0))
    pen.fillStyle = ring
    pen.beginPath()
    pen.arc(x, y, r, 0, turn)
    pen.fill()
  }

  function drawGround(world) {
    const points = []
    for (let x = -10; x <= width + 14; x += 14) points.push([x, surface(x)])
    const fill = pen.createLinearGradient(0, road - 10, 0, Math.max(road + 60, height))
    fill.addColorStop(0, world.ground[0])
    fill.addColorStop(1, world.ground[1])
    shape(points, fill)
    pen.strokeStyle = rgba(world.light, 0.5)
    pen.lineWidth = 1.5
    pen.beginPath()
    for (const point of points) pen.lineTo(...point)
    pen.stroke()
    // Marks that rush past show the speed.
    for (let row = 1; row < 6; row++) {
      const speed = 1 + row * 0.5
      const gap = 150 + row * 46
      const shift = travelled * speed
      for (let n = Math.floor(shift / gap) - 1; n * gap - shift < width + 60; n++) {
        const x = n * gap - shift + chance(n + row * 17) * gap
        const y = surface(x) + row * row * 4.4 + 4
        const long = (16 + chance(n * 7 + row) * 46) * (0.6 + row * 0.2)
        pen.strokeStyle = rgba(world.light, (0.1 + chance(n * 5 + row) * 0.3) * (1 - row / 9))
        pen.lineWidth = 0.8 + row * 0.35
        pen.beginPath()
        pen.moveTo(x, y)
        if (world.kind === 'lava') pen.lineTo(x + long * 0.4, y + 3 + row)
        pen.lineTo(x + long, y)
        pen.stroke()
      }
    }
  }

  function drawTower(world) {
    if (!tower) return
    const { x, y } = tower
    const base = surface(x) + 4
    pen.save()
    if (glow > 0.01) {
      pen.globalCompositeOperation = 'lighter'
      const angle = time * 0.9
      for (const side of [0, Math.PI]) {
        const across = Math.cos(angle + side)
        const reach = width * 0.8 * across
        const beam = pen.createLinearGradient(x, y, x + reach, y)
        beam.addColorStop(0, `rgba(255,240,206,${0.5 * glow * Math.abs(across)})`)
        beam.addColorStop(1, 'rgba(255,220,170,0)')
        pen.fillStyle = beam
        pen.beginPath()
        pen.moveTo(x, y - 3)
        pen.lineTo(x + reach, y - 70 * Math.abs(across) - 8)
        pen.lineTo(x + reach, y + 46 * Math.abs(across) + 8)
        pen.lineTo(x, y + 3)
        pen.fill()
      }
      for (let i = 0; i < 3; i++) {
        const t = (time * 0.4 + i / 3) % 1
        pen.strokeStyle = `rgba(255,228,180,${(1 - t) * 0.4 * glow})`
        pen.lineWidth = 1.3
        pen.beginPath()
        pen.arc(x, y, 16 + t * 92, 0, turn)
        pen.stroke()
      }
      pen.globalCompositeOperation = 'source-over'
    }
    const steel = pen.createLinearGradient(x - 14, 0, x + 14, 0)
    steel.addColorStop(0, '#05060c')
    steel.addColorStop(0.7, '#1d2033')
    steel.addColorStop(1, rgba(world.light, 0.5))
    pen.fillStyle = steel
    pen.beginPath()
    pen.moveTo(x - 4, y + 12)
    pen.lineTo(x + 4, y + 12)
    pen.lineTo(x + 13, base)
    pen.lineTo(x - 13, base)
    pen.fill()
    pen.fillRect(x - 11, y + 9, 22, 4)
    const idle = 0.35 + (Math.sin(time * 2.4) > 0.6 ? 0.5 : 0)
    halo(x, y, mix(20, 58, glow), lit ? '#ffe6b4' : '#ff5a4a', mix(idle, 0.95, glow))
    pen.fillStyle = lit ? '#fff5dc' : '#7d2b2b'
    pen.beginPath()
    pen.arc(x, y, 6.5, 0, turn)
    pen.fill()
    pen.restore()
  }

  function drawSparks(world) {
    for (const [x, y, size, phase] of sparks) {
      const rise = (y + time * (world.kind === 'lava' ? 0.05 : 0.012)) % 1
      const at = (((x - travelled / 2600 + Math.sin(time * 0.6 + phase) * 0.01) % 1) + 1) % 1
      const alpha = Math.sin(rise * Math.PI) * (0.45 + Math.sin(time * 2 + phase) * 0.35)
      pen.fillStyle = rgba(world.light, Math.max(0, alpha))
      pen.beginPath()
      pen.arc(at * width, road + 30 - rise * road * 0.62, size * 0.8, 0, turn)
      pen.fill()
    }
  }

  function drawJump(force) {
    if (force < 0.02) return
    pen.lineCap = 'round'
    for (const [x, y, size, phase] of stars) {
      const at = (((x - time * (1.4 + phase * 2.4)) % 1) + 1) % 1
      pen.strokeStyle = `rgba(226,234,255,${force * (0.2 + phase * 0.7)})`
      pen.lineWidth = size
      pen.beginPath()
      pen.moveTo(at * width * 1.3, y * height)
      pen.lineTo(at * width * 1.3 + 60 + force * 220 * (0.4 + phase), y * height)
      pen.stroke()
    }
  }

  const force = () => Math.sin(trip * Math.PI)

  return {
    stars,
    force,
    world: () => world,
    glow: () => glow,
    // Where the page wants the road, the lamp and the car.
    layout(spots) {
      ;({ width, height, road, tower = null, carAt } = spots)
    },
    flyTo(wanted, straight) {
      if (wanted === (next ?? world) && world) return
      if (straight || !world) {
        world = wanted
        next = null
        trip = 1
      } else {
        next = wanted
        if (trip >= 0.5) trip = 0
      }
    },
    // A jump that lands on the same world, further on.
    hop() {
      if (trip === 1) trip = 0
    },
    light(on) {
      lit = on
    },
    // Without motion every change is there at once.
    settle() {
      if (next) world = next
      next = null
      trip = 1
      glow = lit ? 1 : 0
    },
    move(dt) {
      time += dt
      if (trip < 1) {
        trip = Math.min(1, trip + dt / 1.7)
        if (next && trip >= 0.5) {
          world = next
          next = null
        }
      }
      glow = mix(glow, lit ? 1 : 0, 1 - Math.exp(-dt * 5))
      travelled += dt * mix(120, 720, force())
      for (const part of wake) {
        part.age += dt
        part.x -= dt * mix(130, 760, force())
      }
      while (wake[0]?.age > 1.8) wake.shift()
    },
    drawLand() {
      const away = trip < 1 ? force() ** 1.4 * (height - road + 190) : 0
      drawJump(force())
      pen.save()
      pen.translate(0, away)
      for (let i = 0; i < 3; i++) drawRidge(world, i)
      drawTower(world)
      drawGround(world)
      pen.restore()
      drawSparks(world)
    },
    drawDriver(dt) {
      const x = carAt * width
      const size = Math.min(1.85, Math.max(1.02, width / 640))
      const slope = Math.atan2(surface(x + 40) - surface(x - 40), 80)
      Object.assign(car, {
        x,
        y: surface(x) - 20.5 * size - force() * height * 0.08 + Math.sin(time * 11) * 0.5,
        size,
        lean: slope - Math.cos(trip * Math.PI) * force() * 0.42,
      })
      if (dt) wake.push({ ...car, side: 1, age: 0 })
      drawWake(pen, wake)
      drawCar(pen, { ...car, time, power: 0.1 + force() * 1.6, waving: lit ? glow : 0 })
    },
  }
}
