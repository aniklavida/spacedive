// Geometry for a user-chosen screen area. Display bounds are Electron DIPs,
// while the captured video can have another pixel density, so values are
// rescaled before use.

const SMALLEST = { width: 120, height: 80 }
const PICK_AGAIN = 'Select a screen area again.'
const RATIO_CHANGED = 'Screen proportions changed. Select the area again.'
const OUTPUT_LIMIT = { width: 1440, height: 960 }
const MASK_MARGIN = 4

const isWhole = (...values) => values.every((v) => Number.isSafeInteger(v))

// Convert a selection made relative to the display into absolute bounds.
export function cropToArea(bounds, picked) {
  if (picked == null) return { ...bounds }
  if (typeof picked !== 'object' || Array.isArray(picked)) throw Error(PICK_AGAIN)
  const { x, y, width, height } = picked
  if (!isWhole(x, y, width, height)) throw Error(PICK_AGAIN)
  const spillsOut = x + width > bounds.width || y + height > bounds.height
  const tooSmall = width < SMALLEST.width || height < SMALLEST.height
  if (x < 0 || y < 0 || spillsOut || tooSmall) throw Error(PICK_AGAIN)
  return { x: x + bounds.x, y: y + bounds.y, width, height }
}

export function areaLayout({ display, areaBounds, panel }, videoWidth, videoHeight) {
  const area = cropToArea(display, areaBounds)
  const sizes = [display?.width, display?.height, videoWidth, videoHeight]
  if (!sizes.every((n) => Number.isFinite(n) && n > 0)) throw Error(RATIO_CHANGED)
  const scaleX = videoWidth / display.width
  const scaleY = videoHeight / display.height
  if (!(scaleX > 0 && scaleY > 0) || Math.abs(scaleX / scaleY - 1) >= 0.01) throw Error(RATIO_CHANGED)

  // Round toward the inside so no pixel row outside the choice is captured.
  const originX = Math.ceil((area.x - display.x) * scaleX)
  const originY = Math.ceil((area.y - display.y) * scaleY)
  const sizeX = Math.floor((area.x - display.x + area.width) * scaleX) - originX
  const sizeY = Math.floor((area.y - display.y + area.height) * scaleY) - originY

  const shrink = Math.min(OUTPUT_LIMIT.width / sizeX, OUTPUT_LIMIT.height / sizeY, 1)
  const width = Math.round(sizeX * shrink)
  const height = Math.round(sizeY * shrink)
  if (width === 0 || height === 0) throw Error('Invalid screen size.')

  // The Spacedive panel itself must not appear in what the model sees.
  const toOutX = (px) => (px * scaleX - originX) * shrink
  const toOutY = (py) => (py * scaleY - originY) * shrink
  const mask = [
    Math.floor(toOutX(panel.x - display.x)) - MASK_MARGIN,
    Math.floor(toOutY(panel.y - display.y)) - MASK_MARGIN,
    Math.ceil(panel.width * scaleX * shrink) + MASK_MARGIN * 2,
    Math.ceil(panel.height * scaleY * shrink) + MASK_MARGIN * 2,
  ]
  return { source: [originX, originY, sizeX, sizeY], width, height, mask }
}
