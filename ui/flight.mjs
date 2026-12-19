// The practice page: three worlds with real buttons. It is for the automatic
// checks and for development, and people never see it.
import { createFog, vignette } from './atmosphere.mjs'
import { createGround } from './ground.mjs'
import { rgba } from './planets.mjs'

export const worlds = {
  ocean: {
    kind: 'ocean',
    moon: { colors: ['#04122b', '#1e6ea8', '#c8f1ff'], seed: 3301, ring: true },
    sky: ['#02050f', '#0a2340', '#14486b'],
    haze: '#4fb4e6',
    ridges: ['#0a1d33', '#08192c', '#061222'],
    ground: ['#0c3550', '#020810'],
    light: '#8fe6ff',
  },
  lava: {
    kind: 'lava',
    moon: { colors: ['#1a0508', '#c2391c', '#ffcf7a'], seed: 5502, rock: true },
    sky: ['#050207', '#270b15', '#611b13'],
    haze: '#ff6a35',
    ridges: ['#2a0d15', '#1b0910', '#10060b'],
    ground: ['#2a0e10', '#070306'],
    light: '#ff9a4d',
  },
  jungle: {
    kind: 'jungle',
    moon: { colors: ['#06140d', '#3d8f52', '#e4f7a6'], seed: 7703, rock: true },
    sky: ['#02070a', '#0b2a27', '#1d5546'],
    haze: '#59d6a0',
    ridges: ['#0a241f', '#071a17', '#041110'],
    ground: ['#0c2b22', '#020907'],
    light: '#a6ffcf',
  },
}

const calm = matchMedia('(prefers-reduced-motion: reduce)')

export function createFlight(canvas) {
  const pen = canvas.getContext('2d')
  const ground = createGround(pen)
  const fog = createFog()
  let width = 0
  let height = 0
  let road = 0
  let spots = { road: 0, car: 0.42 }
  let time = 0
  let frame = 0
  let last = 0

  function drawStill(world) {
    const sky = pen.createLinearGradient(0, 0, 0, road + 40)
    sky.addColorStop(0, world.sky[0])
    sky.addColorStop(0.62, world.sky[1])
    sky.addColorStop(1, world.sky[2])
    pen.fillStyle = sky
    pen.fillRect(0, 0, width, height)
    for (const [x, y, size, phase] of ground.stars) {
      const alpha = (0.25 + phase * 0.6) * (1 - y * 0.8) * (0.75 + Math.sin(time * 1.4 + phase * 30) * 0.25)
      pen.fillStyle = `rgba(232,238,255,${alpha})`
      pen.fillRect(x * width, y * road, size, size)
    }
    const dawn = pen.createRadialGradient(width * 0.6, road + 30, 0, width * 0.6, road + 30, width * 0.62)
    dawn.addColorStop(0, rgba(world.haze, 0.34))
    dawn.addColorStop(1, rgba(world.haze, 0))
    pen.fillStyle = dawn
    pen.fillRect(0, 0, width, height)
  }

  function draw(dt) {
    if (!width) return
    time += dt
    ground.move(dt)
    pen.clearRect(0, 0, width, height)
    drawStill(ground.world())
    fog(pen, { width, height: road, time, dt, alpha: 0.9 - ground.force() * 0.5 })
    ground.drawLand()
    ground.drawDriver(dt)
    vignette(pen, width, height, 0.5)
  }
  function place() {
    road = spots.road
    ground.layout({ width, height, road, tower: spots.tower, carAt: spots.car })
  }

  function loop(now) {
    frame = requestAnimationFrame(loop)
    if (last && !document.hasFocus() && now - last < 45) return
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0
    last = now
    draw(dt)
  }
  function refresh() {
    if (!calm.matches) return
    ground.settle()
    draw(0)
  }

  new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = last = 0
    width = canvas.clientWidth
    height = canvas.clientHeight
    if (!width) return
    const scale = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    pen.setTransform(scale, 0, 0, scale, 0, 0)
    place()
    draw(0)
    if (!calm.matches) frame = requestAnimationFrame(loop)
  }).observe(canvas)

  return {
    flyTo(name, straight = false) {
      ground.flyTo(worlds[name], straight || !width)
      refresh()
    },
    light(on) {
      ground.light(on)
      refresh()
    },
    // Where the page keeps the road and the lamp, so both can be clicked.
    layout(next) {
      spots = next
      place()
      if (calm.matches) draw(0)
    },
  }
}
