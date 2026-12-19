// Planets drawn pixel by pixel from a seed: the one in the logo and the small
// ones that a person can fly to.
export const turn = Math.PI * 2
export const mix = (a, b, t) => a + (b - a) * t
export const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
export const rgba = (hex, alpha) => `rgba(${channels(hex)},${alpha})`

// The same numbers on every start, so the sky is always the same sky.
export function seeded(seed) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647
}

// A cloud map that wraps around, coloured as the bands of a gas planet.
function planetMap(width, height, { ramp, seed, rock }) {
  const random = seeded(seed)
  const noise = (columns, rows) => {
    const grid = Array.from({ length: columns * (rows + 1) }, random)
    const smooth = (t) => t * t * (3 - 2 * t)
    return (u, v) => {
      const x = u * columns
      const y = v * rows
      const x0 = Math.floor(x)
      const y0 = Math.min(Math.floor(y), rows - 1)
      const tx = smooth(x - x0)
      const ty = smooth(y - y0)
      const at = (i, j) => grid[(((i % columns) + columns) % columns) + j * columns]
      return mix(mix(at(x0, y0), at(x0 + 1, y0), tx), mix(at(x0, y0 + 1), at(x0 + 1, y0 + 1), tx), ty)
    }
  }
  const wide = noise(5, 9)
  const medium = noise(12, 22)
  const fine = noise(36, 60)
  const bands = noise(3, 17)
  const map = new Uint8ClampedArray(width * height * 3)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = x / width
      const v = y / height
      const swirl = (medium(u, v) - 0.5) * 0.075 + (wide(u, v) - 0.5) * 0.09
      const bent = Math.min(0.999, Math.max(0, v + swirl))
      const tone = rock
        ? wide(u, v) * 0.42 + medium(u, v) * 0.34 + fine(u, v) * 0.24
        : bands(u, bent) * 0.74 + medium(u, bent) * 0.14 + fine(u, v) * 0.12
      const place = Math.min(0.999, Math.max(0, (tone - 0.16) * 1.4)) * (ramp.length - 1)
      const low = ramp[Math.floor(place)]
      const high = ramp[Math.min(ramp.length - 1, Math.floor(place) + 1)]
      for (let c = 0; c < 3; c++) map[(y * width + x) * 3 + c] = mix(low[c], high[c], place % 1)
    }
  return map
}

const home = {
  seed: 90210,
  ramp: [
    [74, 24, 36],
    [146, 58, 42],
    [205, 102, 70],
    [232, 142, 105],
    [250, 196, 160],
  ],
}

export function createPlanet(look = home, width = 768) {
  const height = width / 2
  const map = planetMap(width, height, look)
  const page = document.createElement('canvas')
  const pen = page.getContext('2d')
  let size = 0
  let image, places, columns, rows, light, edge

  // Where each pixel of the disc lies on the ball, and how much sun it gets.
  function measure(next) {
    size = page.width = page.height = next
    image = pen.createImageData(size, size)
    const found = []
    const radius = size / 2 - 1
    const tilt = 0.34
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const px = (x - size / 2 + 0.5) / radius
        const py = (y - size / 2 + 0.5) / radius
        const away = px * px + py * py
        if (away >= 1.02) continue
        const z = Math.sqrt(Math.max(0, 1 - away))
        const tx = px * Math.cos(tilt) + py * Math.sin(tilt)
        const ty = py * Math.cos(tilt) - px * Math.sin(tilt)
        const sun = Math.max(0, px * -0.46 + py * -0.62 + z * 0.63)
        found.push([
          (y * size + x) * 4,
          ((Math.atan2(tx, z) / turn + 1) % 1) * width,
          Math.min(
            height - 1,
            Math.floor((Math.asin(Math.max(-1, Math.min(1, ty))) / Math.PI + 0.5) * height),
          ),
          0.035 + sun ** 0.85 * 1.12,
          (1 - z) ** 3 * sun,
          Math.min(1, Math.max(0, (1 - Math.sqrt(away)) * radius + 0.5)),
        ])
      }
    places = Uint32Array.from(found, (f) => f[0])
    columns = Float32Array.from(found, (f) => f[1])
    rows = Uint16Array.from(found, (f) => f[2])
    light = Float32Array.from(found, (f) => f[3])
    edge = Float32Array.from(found, (f) => f[4])
    for (const f of found) image.data[f[0] + 3] = f[5] * 255
  }

  return (diameter, spin) => {
    const wanted = Math.min(640, Math.max(96, Math.ceil(diameter / 64) * 64))
    if (wanted !== size) measure(wanted)
    const shift = (((spin % 1) + 1) % 1) * width
    const { data } = image
    for (let i = 0; i < places.length; i++) {
      const from = (rows[i] * width + (Math.floor(columns[i] + shift) % width)) * 3
      const at = places[i]
      const glow = edge[i] * 130
      data[at] = map[from] * light[i] + glow
      data[at + 1] = map[from + 1] * light[i] + glow * 0.72
      data[at + 2] = map[from + 2] * light[i] + glow * 0.66
    }
    pen.putImageData(image, 0, 0)
    return page
  }
}

// A small world on a canvas of its own, from three colours: shade, middle, light.
export function createWorld(page, { colors, seed, rock, ring }) {
  page.width = page.height = 200
  const pen = page.getContext('2d')
  const [dark, middle, light] = colors.map(channels)
  const between = (a, b) => a.map((value, i) => (value + b[i]) / 2)
  const ramp = [dark, between(dark, middle), middle, between(middle, light), light]
  const paint = createPlanet({ ramp, seed, rock }, 256)
  const half = (front) => {
    if (!ring) return
    pen.save()
    pen.translate(100, 100)
    pen.rotate(-0.42)
    pen.scale(1, 0.3)
    for (const [far, thick, alpha] of [
      [80, 9, 0.85],
      [92, 5, 0.5],
    ]) {
      pen.strokeStyle = rgba(colors[2], alpha * (front ? 1 : 0.6))
      pen.lineWidth = thick
      pen.beginPath()
      pen.arc(0, 0, far, front ? 0 : Math.PI, front ? Math.PI : turn)
      pen.stroke()
    }
    pen.restore()
  }
  const size = ring ? 104 : 136
  return (time) => {
    pen.clearRect(0, 0, 200, 200)
    half(false)
    pen.drawImage(paint(size, time * 0.03 + seed / 97), 100 - size / 2, 100 - size / 2, size, size)
    half(true)
  }
}
