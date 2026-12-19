// The moving scene behind setup. An astronaut drives across a dark world.
// Above it Spacedive is the planet, and every AI is a moon with its own mark
// that a person can pick. Picking one flies the car to the world of that AI,
// and a signal runs between the two. Plain canvas, drawn only while setup is
// on screen.
import { createFog, vignette } from './atmosphere.mjs'
import { createGround } from './ground.mjs'
import { channels, createPlanet, createWorld, mix, rgba, seeded, turn } from './planets.mjs'

const ringTilt = -0.47
const orbitTilt = -0.12
const calm = matchMedia('(prefers-reduced-motion: reduce)')

const hex = (parts) =>
  '#' +
  parts
    .map((c) =>
      Math.round(Math.max(0, Math.min(255, c)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')
const shade = (tint, part, floor = 7) => hex(channels(tint).map((c) => c * part + floor))
// A moon in the colour of the service, dark enough to carry its mark.
const moonOf = (tint, seed) => ({
  colors: [shade(tint, 0.03), shade(tint, 0.2), shade(tint, 0.52)],
  seed,
  rock: true,
})
// The ground of a world, in the same colour.
const landOf = (tint, kind) => ({
  kind,
  haze: shade(tint, 0.8),
  ridges: [shade(tint, 0.13, 6), shade(tint, 0.085, 5), shade(tint, 0.05, 4)],
  ground: [shade(tint, 0.16, 5), shade(tint, 0.012, 3)],
  light: hex(channels(tint).map((c) => c * 0.75 + 64)),
})
const home = {
  kind: 'ocean',
  haze: '#a0523f',
  ridges: ['#1d1023', '#140b1b', '#0c0712'],
  ground: ['#23131f', '#050309'],
  light: '#ffb394',
}

// Places for the planet and the picked satellite, as parts of the window.
const scenes = {
  choose: { x: 0.5, y: 0.462, r: 0.122, spread: 1, others: 1, near: 0, car: 0.14 },
  pick: { x: 0.16, y: 0.6, r: 0.17, spread: 1.5, others: 0, near: 1, car: 0.29 },
  allow: { x: 0.12, y: 0.56, r: 0.27, spread: 1.9, others: 0, near: 1, car: 0.29 },
  talk: { x: 0.42, y: 0.3, r: 0.11, spread: 1.6, others: 0, near: 1, car: 0.29 },
}
const narrow = {
  choose: { x: 0.5, y: 0.5, r: 0.1, spread: 1, others: 1, near: 0, car: 0.5 },
  pick: { x: 0.5, y: 0.03, r: 0.12, spread: 1.5, others: 0, near: 0, car: 0.5 },
  allow: { x: 0.5, y: 0.02, r: 0.14, spread: 1.5, others: 0, near: 0, car: 0.5 },
  talk: { x: 0.5, y: 0.02, r: 0.12, spread: 1.5, others: 0, near: 0, car: 0.5 },
}
const anchors = { pick: [0.33, 0.27], allow: [0.36, 0.25], talk: [0.16, 0.36] }

export function createSpace(canvas, satellites) {
  const pen = canvas.getContext('2d')
  const paintPlanet = createPlanet()
  const random = seeded(20261)
  const fog = createFog()
  const ground = createGround(pen)
  ground.flyTo(home)
  const stars = Array.from({ length: 560 }, () => ({
    x: random() * 2 - 1,
    y: random() * 2 - 1,
    z: random(),
    size: 0.5 + random() ** 4 * 1.5,
    tint: random() < 0.16 ? '255,205,180' : random() < 0.4 ? '190,206,255' : '255,255,255',
    phase: random() * turn,
  }))
  const far = Array.from({ length: 420 }, () => ({
    x: random(),
    y: random(),
    size: 0.3 + random() ** 5 * 1.1,
    light: 0.14 + random() * 0.5,
    phase: random() * turn,
  }))
  const dust = Array.from({ length: 110 }, () => ({
    at: random() * turn,
    far: 0.88 + random() * 0.24,
    size: 0.35 + random() * 0.8,
    speed: 0.75 + random() * 0.5,
  }))
  const inner = Math.min(4, Math.floor(satellites.length / 2))
  const bodies = satellites.map(({ element, tint, id, land }, i) => {
    const isInner = i < inner
    const count = isInner ? inner : satellites.length - inner
    return {
      id,
      element,
      tint,
      world: landOf(tint, land),
      paint: createWorld(element.querySelector('canvas'), moonOf(tint, 1201 + i * 977)),
      orbit: isInner ? 0 : 1,
      start: ((isInner ? i + 0.5 : i - inner) / count) * turn + (isInner ? 0.25 : -0.62),
      shown: 1,
      x: 0,
      y: 0,
    }
  })

  let name = 'choose'
  let view = { ...scenes.choose, spread: 0.1, others: 0 }
  let picked = null
  let signal = 'none'
  let strength = 0
  let warp = calm.matches ? 0 : 1
  let time = 0
  let around = 0.35
  let speed = 1
  let held = false
  let frame = 0
  let last = 0
  let width = 0
  let height = 0
  let nextComet = 3
  let comet = null
  let frames = 0
  let horizon = channels(home.haze)
  let look = { x: 0, y: 0, toX: 0, toY: 0 }

  function resize() {
    const scale = Math.min(2, window.devicePixelRatio || 1)
    width = canvas.clientWidth
    height = canvas.clientHeight
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    pen.setTransform(scale, 0, 0, scale, 0, 0)
  }

  const isNarrow = () => width < 760
  const target = () => (isNarrow() ? narrow : scenes)[name]
  const orbitOf = (body) => {
    const room = Math.min(width * 0.43, 520)
    // Between the heading and the steps, also in a low window.
    const tall = Math.max(40, Math.min((height - 462) / 2, 250))
    return body.orbit ? [room, tall] : [room * 0.61, tall * 0.62]
  }

  function drawSky(dt) {
    const centreX = width * 0.5 + look.x * 14
    const centreY = height * 0.5 + look.y * 10
    for (const [x, y, r, tint, alpha, drift] of [
      [0.84, 0.14, 0.6, '58,70,190', 0.26, 0.05],
      [0.1, 0.3, 0.5, '96,40,150', 0.22, -0.04],
      [0.6, 0.92, 0.6, horizon.map(Math.round).join(','), 0.34, 0.02],
    ]) {
      const cx = (x + Math.sin(time * 0.07 + x * 9) * drift) * width + look.x * 24
      const cy = (y + Math.cos(time * 0.05 + y * 7) * drift) * height + look.y * 18
      const reach = r * Math.max(width, height)
      const glow = pen.createRadialGradient(cx, cy, 0, cx, cy, reach)
      glow.addColorStop(0, `rgba(${tint},${alpha})`)
      glow.addColorStop(0.5, `rgba(${tint},${alpha * 0.3})`)
      glow.addColorStop(1, `rgba(${tint},0)`)
      pen.fillStyle = glow
      pen.fillRect(0, 0, width, height)
    }
    fog(pen, { width, height, time, dt, look, alpha: 1 - warp * 0.8 })
    if (warp < 0.95)
      for (const star of far) {
        const glint = 0.7 + Math.sin(time * 0.9 + star.phase) * 0.3
        pen.fillStyle = `rgba(226,230,255,${star.light * glint * (1 - warp)})`
        const x = ((star.x + time * 0.0007) % 1) * (width + 20) - 10 + look.x * 5
        pen.fillRect(x, star.y * height + look.y * 4, star.size * 1.6, star.size * 1.6)
      }
    const travel = (0.012 + warp * 1.35) * dt
    pen.lineCap = 'round'
    for (const star of stars) {
      star.z -= travel
      if (star.z <= 0.03) star.z += 0.97
      const spreadX = width * 0.5
      const spreadY = height * 0.62
      const x = centreX + (star.x / star.z) * spreadX * 0.6
      const y = centreY + (star.y / star.z) * spreadY * 0.6
      if (x < -60 || x > width + 60 || y < -60 || y > height + 60) continue
      const near = 1 - star.z
      const glint = 0.72 + Math.sin(time * 1.7 + star.phase) * 0.28
      const alpha = Math.min(1, (0.18 + near * 0.8) * glint * Math.min(1, near * 7))
      const size = star.size * (0.35 + near * 0.95)
      if (warp > 0.04) {
        const before = Math.min(1, star.z + warp * 0.16)
        pen.strokeStyle = `rgba(${star.tint},${alpha * 0.9})`
        pen.lineWidth = size
        pen.beginPath()
        pen.moveTo(centreX + (star.x / before) * spreadX * 0.6, centreY + (star.y / before) * spreadY * 0.6)
        pen.lineTo(x, y)
        pen.stroke()
      } else {
        pen.fillStyle = `rgba(${star.tint},${alpha})`
        pen.beginPath()
        pen.arc(x, y, size, 0, turn)
        pen.fill()
      }
    }
    if (comet) {
      comet.age += dt
      const t = comet.age / 0.9
      if (t >= 1) comet = null
      else {
        const x = comet.x + comet.age * 900
        const y = comet.y + comet.age * 330
        const tail = pen.createLinearGradient(x, y, x - 190, y - 70)
        tail.addColorStop(0, `rgba(255,255,255,${Math.sin(t * Math.PI) * 0.85})`)
        tail.addColorStop(1, 'rgba(160,190,255,0)')
        pen.strokeStyle = tail
        pen.lineWidth = 1.6
        pen.beginPath()
        pen.moveTo(x, y)
        pen.lineTo(x - 190, y - 70)
        pen.stroke()
      }
    } else if (time > nextComet) {
      comet = { x: random() * width * 0.6, y: random() * height * 0.35, age: 0 }
      nextComet = time + 5 + random() * 6
    }
  }

  function onOrbit(body, angle, centre, spread) {
    const [rx, ry] = orbitOf(body)
    const x = Math.cos(angle) * rx * spread
    const y = Math.sin(angle) * ry * spread
    return [
      centre[0] + x * Math.cos(orbitTilt) - y * Math.sin(orbitTilt),
      centre[1] + x * Math.sin(orbitTilt) + y * Math.cos(orbitTilt),
    ]
  }

  function drawOrbits(centre) {
    if (view.others < 0.01) return
    for (const body of [bodies[0], bodies.at(-1)]) {
      const [rx, ry] = orbitOf(body)
      pen.strokeStyle = `rgba(190,200,255,${0.13 * view.others})`
      pen.lineWidth = 1
      pen.beginPath()
      pen.ellipse(centre[0], centre[1], rx * view.spread, ry * view.spread, orbitTilt, 0, turn)
      pen.stroke()
    }
    pen.lineCap = 'round'
    for (const body of bodies) {
      const angle = body.start + around
      const parts = 18
      for (let i = 0; i < parts; i++) {
        const from = onOrbit(body, angle - (i + 1) * 0.034, centre, view.spread)
        const to = onOrbit(body, angle - i * 0.034, centre, view.spread)
        pen.strokeStyle = rgba(body.tint, (1 - i / parts) ** 2 * 0.62 * view.others)
        pen.lineWidth = 2.6 * (1 - i / parts) + 0.4
        pen.beginPath()
        pen.moveTo(...from)
        pen.lineTo(...to)
        pen.stroke()
      }
    }
  }

  function drawRing(x, y, r, front) {
    pen.save()
    pen.translate(x, y)
    pen.rotate(ringTilt)
    pen.scale(1, 0.34)
    const from = front ? 0 : Math.PI
    const bands = [
      [1.5, 0.05, 0.34],
      [1.59, 0.09, 0.72],
      [1.7, 0.07, 0.5],
      [1.79, 0.025, 0.28],
    ]
    for (const [far, thick, alpha] of bands) {
      const shade = pen.createLinearGradient(-far * r, 0, far * r, 0)
      shade.addColorStop(0, `rgba(150,62,48,${alpha * (front ? 0.95 : 0.5)})`)
      shade.addColorStop(0.55, `rgba(240,160,124,${alpha * (front ? 1 : 0.55)})`)
      shade.addColorStop(1, `rgba(255,236,218,${alpha * (front ? 1 : 0.7)})`)
      pen.strokeStyle = shade
      pen.lineWidth = thick * r
      pen.lineCap = 'butt'
      pen.beginPath()
      pen.arc(0, 0, far * r, from, from + Math.PI)
      pen.stroke()
    }
    for (const grain of dust) {
      const angle = (grain.at + time * 0.22 * grain.speed) % turn
      if (angle < Math.PI !== front) continue
      const far = r * 1.65 * grain.far
      pen.fillStyle = `rgba(255,236,220,${front ? 0.8 : 0.4})`
      pen.beginPath()
      pen.ellipse(Math.cos(angle) * far, Math.sin(angle) * far, grain.size, grain.size / 0.34, 0, 0, turn)
      pen.fill()
    }
    pen.restore()
    // The diver of the logo, riding the ring with a wake behind.
    const riding = (time * 0.55 + 5.4) % turn
    const place = (angle) => {
      const px = Math.cos(angle) * r * 1.65
      const py = Math.sin(angle) * r * 1.65 * 0.34
      return [
        x + px * Math.cos(ringTilt) - py * Math.sin(ringTilt),
        y + px * Math.sin(ringTilt) + py * Math.cos(ringTilt),
      ]
    }
    const dot = Math.min(r * 0.1, 11)
    const shine = dot * 3.4
    pen.lineCap = 'butt'
    for (let i = 0; i < 26; i++) {
      const angle = riding - i * 0.045
      if (((angle % turn) + turn) % turn < Math.PI !== front) continue
      pen.strokeStyle = `rgba(255,244,230,${(1 - i / 26) ** 2 * 0.9})`
      pen.lineWidth = dot * 1.1 * (1 - i / 26)
      pen.beginPath()
      pen.moveTo(...place(angle - 0.045))
      pen.lineTo(...place(angle))
      pen.stroke()
    }
    if (riding < Math.PI === front) {
      const [dx, dy] = place(riding)
      const halo = pen.createRadialGradient(dx, dy, 0, dx, dy, shine)
      halo.addColorStop(0, 'rgba(255,240,224,.75)')
      halo.addColorStop(1, 'rgba(255,200,160,0)')
      pen.fillStyle = halo
      pen.beginPath()
      pen.arc(dx, dy, shine, 0, turn)
      pen.fill()
      pen.fillStyle = '#fff6ea'
      pen.beginPath()
      pen.arc(dx, dy, dot, 0, turn)
      pen.fill()
    }
  }

  function drawPlanet(x, y, r) {
    const air = pen.createRadialGradient(
      x - r * 0.14,
      y - r * 0.2,
      r * 0.86,
      x - r * 0.14,
      y - r * 0.2,
      r * 1.75,
    )
    air.addColorStop(0, 'rgba(255,150,105,.42)')
    air.addColorStop(0.35, 'rgba(230,110,90,.13)')
    air.addColorStop(1, 'rgba(120,80,200,0)')
    pen.fillStyle = air
    pen.beginPath()
    pen.arc(x, y, r * 2, 0, turn)
    pen.fill()
    drawRing(x, y, r, false)
    const density = canvas.width / Math.max(1, width)
    pen.drawImage(paintPlanet(r * 2 * density, time * 0.018), x - r, y - r, r * 2, r * 2)
    drawRing(x, y, r, true)
  }

  const bendOf = (from, to) => [
    (from[0] + to[0]) / 2 + (to[1] - from[1]) * 0.28,
    (from[1] + to[1]) / 2 - (to[0] - from[0]) * 0.28,
  ]
  const onCurve = (from, bend, to, t) =>
    [0, 1].map((i) => (1 - t) ** 2 * from[i] + 2 * (1 - t) * t * bend[i] + t * t * to[i])

  function drawSignal(from, to, tint) {
    if (strength < 0.01) return
    const bend = bendOf(from, to)
    const at = (t) => onCurve(from, bend, to, t)
    const done = signal === 'done'
    pen.setLineDash(done ? [] : [3, 8])
    pen.lineDashOffset = -time * (signal === 'busy' ? 90 : 16)
    pen.strokeStyle = rgba(tint, (done ? 0.95 : 0.5) * strength)
    pen.lineWidth = done ? 2.4 : 1.5
    pen.beginPath()
    pen.moveTo(...from)
    pen.quadraticCurveTo(...bend, ...to)
    pen.stroke()
    pen.setLineDash([])
    const pulses = signal === 'busy' ? 4 : done ? 2 : 1
    for (let i = 0; i < pulses; i++) {
      const t = (time * (signal === 'busy' ? 0.9 : 0.35) + i / pulses) % 1
      const [x, y] = at(signal === 'busy' && i % 2 ? 1 - t : t)
      const halo = pen.createRadialGradient(x, y, 0, x, y, 13)
      halo.addColorStop(0, `rgba(255,255,255,${strength})`)
      halo.addColorStop(0.3, rgba(tint, 0.6 * strength))
      halo.addColorStop(1, rgba(tint, 0))
      pen.fillStyle = halo
      pen.beginPath()
      pen.arc(x, y, 13, 0, turn)
      pen.fill()
    }
  }

  function draw(dt) {
    const ease = (rate) => (dt === Infinity ? 1 : 1 - Math.exp(-dt * rate))
    const step = Math.min(dt, 0.05)
    time += step
    const to = target()
    for (const key of Object.keys(to)) view[key] = mix(view[key], to[key], ease(3.6))
    const haze = channels(ground.world().haze)
    horizon = horizon.map((part, i) => mix(part, haze[i], ease(4)))
    ground.layout({ width, height, road: height - Math.min(112, height * 0.15), carAt: view.car })
    ground.move(dt === Infinity ? 0 : step)
    speed = mix(speed, held ? 0 : 1, ease(6))
    around += step * 0.11 * speed
    warp = mix(warp, 0, ease(2.2))
    strength = mix(strength, picked && view.near > 0.5 ? 1 : 0, ease(4))
    look.x = mix(look.x, look.toX, ease(3))
    look.y = mix(look.y, look.toY, ease(3))

    pen.clearRect(0, 0, width, height)
    drawSky(step)
    const r = view.r * Math.min(height, width * 0.95)
    const centre = [view.x * width + look.x * 8, view.y * height + look.y * 6]
    drawOrbits(centre)
    drawPlanet(...centre, r)
    const turnOf = frames++ % 3
    const anchor = anchors[name] ?? anchors.pick
    for (const [i, body] of bodies.entries()) {
      const angle = body.start + around
      const [ox, oy] = onOrbit(body, angle, centre, view.spread)
      const depth = (Math.sin(angle) + 1) / 2
      const isPicked = body === picked
      const near = isPicked ? view.near : 0
      const bob = Math.sin(time * 1.1) * 7
      const wantX = mix(ox, anchor[0] * width + look.x * 22, near)
      const wantY = mix(oy, anchor[1] * height + look.y * 16 + bob, near)
      body.x = isPicked && near > 0.02 ? mix(body.x, wantX, ease(5)) : wantX
      body.y = isPicked && near > 0.02 ? mix(body.y, wantY, ease(5)) : wantY
      const size = mix(0.78 + depth * 0.28, name === 'pick' ? 1.6 : 1.1, near)
      const shown = Math.max(near, view.others)
      const { style } = body.element
      style.transform = `translate(${body.x.toFixed(1)}px,${body.y.toFixed(1)}px) translate(-50%,-50%) scale(${size.toFixed(3)})`
      style.opacity = (shown * mix(0.62 + depth * 0.38, 1, near)).toFixed(3)
      style.zIndex = String(10 + Math.round(depth * 10))
      body.element.classList.toggle('near', near > 0.5)
      if (shown > 0.02 && (i % 3 === turnOf || dt === Infinity)) body.paint(time)
      if (!isPicked) continue
      // From the edge of the planet to the edge of the satellite.
      const away = Math.hypot(body.x - centre[0], body.y - centre[1]) || 1
      const along = [(body.x - centre[0]) / away, (body.y - centre[1]) / away]
      const rim = size * 34
      const from = [centre[0] + along[0] * r, centre[1] + along[1] * r]
      const to = [body.x - along[0] * rim, body.y - along[1] * rim]
      drawSignal(from, to, body.tint)
    }
    ground.drawLand()
    ground.drawDriver(dt === Infinity ? 0 : step)
    vignette(pen, width, height)
  }

  function loop(now) {
    frame = requestAnimationFrame(loop)
    // Behind other windows a few frames are enough.
    if (last && !document.hasFocus() && now - last < 45) return
    const dt = last ? (now - last) / 1000 : 1 / 60
    last = now
    draw(dt)
  }
  const still = () => draw(Infinity)

  new ResizeObserver(() => {
    if (!canvas.clientWidth) return
    resize()
    draw(calm.matches ? Infinity : 0)
  }).observe(canvas)
  window.addEventListener('pointermove', ({ clientX, clientY }) => {
    if (!width || calm.matches) return
    look.toX = (clientX / width - 0.5) * -2
    look.toY = (clientY / height - 0.5) * -2
  })

  return {
    start() {
      if (frame) return
      last = 0
      if (calm.matches) still()
      else frame = requestAnimationFrame(loop)
    },
    stop() {
      cancelAnimationFrame(frame)
      frame = 0
    },
    // A moving thing is hard to hit, so it waits for a pointer or a focus.
    hold(on) {
      held = on
    },
    go(scene, id = null) {
      name = scene
      picked = bodies.find((body) => body.id === id) ?? null
      ground.flyTo(picked?.world ?? home)
      if (calm.matches) ground.settle()
      if (calm.matches) still()
    },
    link(state) {
      signal = state
      ground.light(state === 'done')
      if (calm.matches) ground.settle()
      if (calm.matches) still()
    },
    async jump() {
      if (calm.matches) return
      ground.hop()
      await new Promise((resolve) => setTimeout(resolve, 780))
    },
  }
}
