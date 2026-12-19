// Recognises one line of text on the screen, such as the name above a chat,
// without reading it. A window that loses the focus may get darker, so only the
// pattern counts, not the brightness. The picture never leaves this computer.
const halfWidth = 0.032
const halfHeight = 0.01
const alike = 0.9

export function cutLine(nativeImage, frame, { x, y }) {
  const image = nativeImage.createFromDataURL(frame)
  const { width, height } = image.getSize()
  const bitmap = image.toBitmap()
  const left = Math.max(0, Math.round((x / 1000 - halfWidth) * width))
  const right = Math.min(width, Math.round((x / 1000 + halfWidth) * width))
  const top = Math.max(0, Math.round((y / 1000 - halfHeight) * height))
  const bottom = Math.min(height, Math.round((y / 1000 + halfHeight) * height))
  const light = []
  for (let row = top; row < bottom; row++)
    for (let column = left; column < right; column++) {
      const i = (row * width + column) * 4
      light.push(bitmap[i] * 0.11 + bitmap[i + 1] * 0.59 + bitmap[i + 2] * 0.3)
    }
  const mean = light.reduce((sum, v) => sum + v, 0) / (light.length || 1)
  const centred = light.map((v) => v - mean)
  const size = Math.sqrt(centred.reduce((sum, v) => sum + v * v, 0))
  // A plain area has no pattern and can never be recognised.
  return { width, height, pattern: centred, size, clear: size / Math.sqrt(light.length || 1) >= 10 }
}

export function sameLine(before, now) {
  if (!before?.clear || !now?.clear) return false
  if (before.width !== now.width || before.height !== now.height) return false
  const shared = before.pattern.reduce((sum, v, i) => sum + v * now.pattern[i], 0)
  return shared / (before.size * now.size) >= alike
}
