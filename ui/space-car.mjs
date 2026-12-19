// The driver of the scene: a lone astronaut in a dark space car. Almost a
// silhouette, seen by its own lights. Faces right around 0,0, about 120 wide.
const turn = Math.PI * 2

function glowAt(pen, x, y, r, tint, alpha) {
  const glow = pen.createRadialGradient(x, y, 0, x, y, r)
  glow.addColorStop(0, `rgba(${tint},${alpha})`)
  glow.addColorStop(1, `rgba(${tint},0)`)
  pen.fillStyle = glow
  pen.beginPath()
  pen.arc(x, y, r, 0, turn)
  pen.fill()
}

// Long and low, with a fin: one line from the tail over the hood to the nose.
function upper(pen) {
  pen.moveTo(-62, -5)
  pen.lineTo(-56, -17)
  pen.quadraticCurveTo(-44, -13, -32, -12)
  pen.lineTo(-16, -11.5)
  pen.quadraticCurveTo(-13, -6, 0, -6)
  pen.quadraticCurveTo(12, -6.5, 15, -11)
  pen.quadraticCurveTo(38, -10.5, 55, -2.5)
  pen.quadraticCurveTo(62, 0, 63, 3)
}
function body(pen) {
  pen.beginPath()
  upper(pen)
  pen.quadraticCurveTo(63, 8, 54, 9)
  pen.lineTo(-50, 9)
  pen.quadraticCurveTo(-60, 8, -62, -5)
  pen.closePath()
}

function beams(pen, time) {
  const flicker = 0.9 + Math.sin(time * 23) * 0.04 + Math.sin(time * 7.3) * 0.06
  pen.save()
  pen.globalCompositeOperation = 'lighter'
  for (const [spread, alpha, reach] of [
    [46, 0.2, 250],
    [20, 0.34, 190],
  ]) {
    const light = pen.createLinearGradient(58, 0, 58 + reach, 0)
    light.addColorStop(0, `rgba(255,226,176,${alpha * flicker})`)
    light.addColorStop(0.35, `rgba(255,206,150,${alpha * 0.36 * flicker})`)
    light.addColorStop(1, 'rgba(255,190,140,0)')
    pen.fillStyle = light
    pen.beginPath()
    pen.moveTo(58, -0.5)
    pen.lineTo(58 + reach, -spread * 0.7)
    pen.quadraticCurveTo(66 + reach, spread * 0.4, 58 + reach, spread * 1.3)
    pen.lineTo(58, 3.5)
    pen.fill()
  }
  // Dust that only shows inside the light.
  for (let i = 0; i < 12; i++) {
    const far = 1 - ((time * (0.22 + (i % 5) * 0.05) + i * 0.137) % 1)
    const y = Math.sin(i * 12.9) * 26 * far + 4 * far
    pen.fillStyle = `rgba(255,232,200,${(1 - far) * 0.75})`
    pen.fillRect(60 + far * 170, y, 1.5, 1.5)
  }
  glowAt(pen, 58, 1, 22, '255,220,170', 0.8 * flicker)
  pen.restore()
}

function ghostFire(pen, time, power) {
  pen.save()
  pen.globalCompositeOperation = 'lighter'
  for (const [tint, length, wide] of [
    ['110,84,255', 66, 10],
    ['96,214,255', 40, 6],
    ['240,250,255', 17, 3],
  ]) {
    const reach = length * (0.72 + power * 0.8) * (1 + Math.sin(time * 37 + length) * 0.09)
    const fire = pen.createLinearGradient(-58, 0, -58 - reach, 0)
    fire.addColorStop(0, `rgba(${tint},.75)`)
    fire.addColorStop(1, `rgba(${tint},0)`)
    pen.fillStyle = fire
    pen.beginPath()
    pen.moveTo(-58, -wide * 0.5)
    pen.quadraticCurveTo(-58 - reach * 0.4, -wide + Math.sin(time * 19) * 1.5, -58 - reach, 1)
    pen.quadraticCurveTo(-58 - reach * 0.4, wide + Math.sin(time * 23) * 1.5, -58, wide * 0.7)
    pen.fill()
  }
  pen.restore()
}

function wheel(pen, x, time) {
  pen.save()
  pen.translate(x, 10)
  pen.globalCompositeOperation = 'lighter'
  glowAt(pen, 0, 3, 23, '90,110,255', 0.42)
  pen.globalCompositeOperation = 'source-over'
  pen.fillStyle = '#05050b'
  pen.beginPath()
  pen.arc(0, 0, 10.5, 0, turn)
  pen.fill()
  pen.strokeStyle = 'rgba(150,170,255,.95)'
  pen.lineWidth = 1.5
  pen.beginPath()
  pen.arc(0, 0, 7.6, 0, turn)
  pen.stroke()
  pen.rotate(time * 8)
  pen.strokeStyle = 'rgba(150,170,255,.5)'
  pen.lineWidth = 1
  for (let i = 0; i < 5; i++) {
    pen.rotate(turn / 5)
    pen.beginPath()
    pen.moveTo(2, 0)
    pen.lineTo(7, 0)
    pen.stroke()
  }
  pen.restore()
}

function driver(pen, time, waving) {
  pen.lineCap = pen.lineJoin = 'round'
  // A torn scarf, long and slow.
  const edge = []
  for (let i = 0; i <= 12; i++)
    edge.push([-4 - i * 4.6, -18 + Math.sin(time * 5.2 - i * 0.62) * i * 0.75 - i * 0.55, 3.4 * (1 - i / 13)])
  const cloth = pen.createLinearGradient(-4, 0, -60, 0)
  cloth.addColorStop(0, '#d8492f')
  cloth.addColorStop(0.5, '#7a1f2a')
  cloth.addColorStop(1, 'rgba(60,14,36,.1)')
  pen.fillStyle = cloth
  pen.beginPath()
  for (const [x, y, thick] of edge) pen.lineTo(x, y - thick)
  for (const [i, [x, y, thick]] of [...edge.entries()].reverse())
    pen.lineTo(x, y + thick * (i % 2 ? 1.5 : 0.5))
  pen.fill()
  const suit = pen.createLinearGradient(-10, -18, 8, -4)
  suit.addColorStop(0, '#4a4668')
  suit.addColorStop(1, '#0f0e1b')
  pen.fillStyle = suit
  pen.beginPath()
  pen.roundRect(-9, -20, 15, 17, 6)
  pen.fill()
  pen.strokeStyle = '#2b2941'
  pen.lineWidth = 4.2
  pen.beginPath()
  pen.moveTo(1, -14)
  pen.lineTo(9, -10)
  pen.lineTo(14.5, -14)
  pen.stroke()
  if (waving > 0.02) {
    const swing = -1.9 + Math.sin(time * 6) * 0.3
    pen.strokeStyle = `rgba(74,70,104,${waving})`
    pen.beginPath()
    pen.moveTo(-5, -16)
    pen.lineTo(-11, -23)
    pen.lineTo(-11 + Math.cos(swing) * 12, -23 + Math.sin(swing) * 12)
    pen.stroke()
  }
  const helmet = pen.createRadialGradient(-5, -35, 1, 0, -29, 13)
  helmet.addColorStop(0, '#a9a4cf')
  helmet.addColorStop(0.45, '#3d3a59')
  helmet.addColorStop(1, '#0d0c18')
  pen.fillStyle = helmet
  pen.beginPath()
  pen.arc(0, -29, 11, 0, turn)
  pen.fill()
  // No face. Only a light behind the glass.
  const breath = 0.82 + Math.sin(time * 1.7) * 0.18
  const glass = pen.createLinearGradient(-2, -33, 10, -25)
  glass.addColorStop(0, `rgba(255,138,76,${breath})`)
  glass.addColorStop(0.5, `rgba(255,206,130,${breath})`)
  glass.addColorStop(1, `rgba(255,96,60,${breath})`)
  pen.fillStyle = glass
  pen.beginPath()
  pen.ellipse(4, -29, 6.6, 4.6, 0.06, 0, turn)
  pen.fill()
  pen.save()
  pen.globalCompositeOperation = 'lighter'
  glowAt(pen, 5, -29, 21, '255,140,80', 0.5 * breath)
  pen.restore()
}

// Thin light that hangs in the dark for a while where the car has been.
export function drawWake(pen, trail) {
  if (trail.length < 3) return
  pen.save()
  pen.globalCompositeOperation = 'lighter'
  pen.lineCap = 'butt'
  for (const [tint, offset, wide] of [
    ['120,100,255', 6, 5],
    ['255,92,70', -4, 1.6],
  ])
    for (let i = 1; i < trail.length; i++) {
      const [from, to] = [trail[i - 1], trail[i]]
      if (from.side !== to.side) continue
      const left = Math.max(0, 1 - to.age / 1.8)
      pen.strokeStyle = `rgba(${tint},${left ** 2 * 0.42})`
      pen.lineWidth = wide * to.size * left
      pen.beginPath()
      for (const { x, y, side, lean, size } of [from, to])
        pen.lineTo(x - side * 58 * size * Math.cos(lean), y - 58 * size * Math.sin(lean) + offset * size)
      pen.stroke()
    }
  pen.restore()
}

export function drawCar(pen, { x, y, size, facing, lean, time, power, waving }) {
  pen.save()
  pen.translate(x, y)
  // Turning around shows the car edge-on for a moment, never mirrored flat.
  pen.scale(size * (Math.abs(facing) < 0.12 ? 0.12 * Math.sign(facing || 1) : facing), size)
  pen.rotate(lean)
  beams(pen, time)
  ghostFire(pen, time, power)
  driver(pen, time, waving)
  const paint = pen.createLinearGradient(0, -14, 0, 10)
  paint.addColorStop(0, '#3a3758')
  paint.addColorStop(0.3, '#17162a')
  paint.addColorStop(1, '#040409')
  pen.fillStyle = paint
  body(pen)
  pen.fill()
  // Light of the planet along the top edge, and one seam of its own.
  const rim = pen.createLinearGradient(-62, 0, 63, 0)
  rim.addColorStop(0, 'rgba(255,120,84,.95)')
  rim.addColorStop(0.5, 'rgba(255,190,160,.8)')
  rim.addColorStop(1, 'rgba(255,236,214,.95)')
  pen.strokeStyle = rim
  pen.lineWidth = 1.4
  pen.beginPath()
  upper(pen)
  pen.stroke()
  pen.strokeStyle = `rgba(140,160,255,${0.65 + Math.sin(time * 2.1) * 0.25})`
  pen.lineWidth = 1.1
  pen.beginPath()
  pen.moveTo(-46, 1)
  pen.lineTo(-8, 1)
  pen.lineTo(-3, 4)
  pen.lineTo(46, 4)
  pen.stroke()
  pen.fillStyle = 'rgba(150,170,255,.12)'
  pen.strokeStyle = 'rgba(200,214,255,.75)'
  pen.beginPath()
  pen.moveTo(15, -11)
  pen.quadraticCurveTo(20, -20, 13, -26)
  pen.quadraticCurveTo(27, -21, 31, -9.6)
  pen.closePath()
  pen.fill()
  pen.stroke()
  pen.save()
  pen.globalCompositeOperation = 'lighter'
  glowAt(pen, -59, -6, 15, '255,60,50', 0.85)
  glowAt(pen, 0, 13, 44, '90,90,255', 0.16)
  pen.restore()
  pen.fillStyle = '#ff6a55'
  pen.fillRect(-60.5, -9, 2.2, 6)
  pen.fillStyle = '#fff3da'
  pen.beginPath()
  pen.ellipse(58.5, 1.4, 3.2, 2, 0.1, 0, turn)
  pen.fill()
  wheel(pen, -36, time)
  wheel(pen, 37, time)
  pen.restore()
}
