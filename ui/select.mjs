const tip = document.querySelector('p')
const frame = document.getElementById('box')
const smallest = { width: 120, height: 80 }
let origin = null
tip.textContent = 'Drag over the area to use. Esc cancels.'

const pointerAt = (event) => ({
  x: Math.round(Math.max(0, Math.min(innerWidth, event.clientX))),
  y: Math.round(Math.max(0, Math.min(innerHeight, event.clientY))),
})

function stretch(event) {
  const corner = pointerAt(event)
  const area = {
    x: Math.min(origin.x, corner.x),
    y: Math.min(origin.y, corner.y),
    width: Math.abs(corner.x - origin.x),
    height: Math.abs(corner.y - origin.y),
  }
  Object.assign(frame.style, {
    left: area.x + 'px',
    top: area.y + 'px',
    width: area.width + 'px',
    height: area.height + 'px',
  })
  tip.textContent = `${area.width} × ${area.height}    ·    Esc cancels`
  return area
}

document.body.onpointerdown = (event) => {
  if (event.button !== 0) return
  origin = pointerAt(event)
  document.body.setPointerCapture(event.pointerId)
  document.body.classList.add('drag')
  frame.hidden = false
  stretch(event)
}
document.body.onpointermove = (event) => {
  if (origin) stretch(event)
}
document.body.onpointerup = (event) => {
  if (!origin) return
  const area = stretch(event)
  origin = null
  if (area.width < smallest.width || area.height < smallest.height) {
    tip.textContent = `Select at least ${smallest.width} × ${smallest.height}`
    return
  }
  window.spaceArea.finish(area)
}
document.onkeydown = (event) => {
  if (event.key === 'Escape') window.spaceArea.finish(null)
}
