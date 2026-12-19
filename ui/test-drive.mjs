// The test drive: real buttons and one real field in a world of its own, so
// commands can be tried without touching anything else on the computer.
import { createFlight, worlds } from './flight.mjs'
import { createWorld } from './planets.mjs'
import { toScreenPoint, pause, glide } from '../core/actions.mjs'
import { freshFlight } from '../core/flight-state.mjs'
import { drawMark } from './marks.mjs'

const el = (id) => document.getElementById(id)
const sandbox = el('sandbox')
const nameField = el('shipName')
const pointer = el('ghostCursor')
const beacon = el('beacon')
const markLayer = el('inkLayer')
const worldButtons = [...el('worlds').children]
const lessons = [...el('suggestions').children]
const flight = createFlight(el('flightView'))
const desktopOnly = 'This action is available only on the desktop.'

let pointerAt = { x: 110, y: 100 }
let focused = null
let resets = 0
let pointerTimer

// Each line of the flight plan is ticked by what happened, whoever did it.
function tick(index, done = true) {
  lessons[index].toggleAttribute('data-done', done)
  el('leaveDrive').hidden = el('backHome').hidden || !lessons.every((line) => line.hasAttribute('data-done'))
}

function setBeacon(on) {
  beacon.setAttribute('aria-pressed', on)
  flight.light(on)
}

function flyTo(name, straight) {
  sandbox.dataset.world = name
  for (const button of worldButtons)
    button.setAttribute('aria-pressed', String(button.dataset.target === name))
  flight.flyTo(name, straight)
  if (name !== freshFlight.selected) tick(0)
}

function nameChanged() {
  nameField.style.width = Math.max(6, nameField.value.length + 1) + 'ch'
  if (nameField.value.trim() && nameField.value !== freshFlight.shipName) tick(1)
}

// The scene draws the road and the tower where the page has put them.
function layout() {
  const box = sandbox.getBoundingClientRect()
  if (!box.width) return
  const page = el('flightView').getBoundingClientRect()
  const lamp = beacon.querySelector('i').getBoundingClientRect()
  const tag = el('nameTag').getBoundingClientRect()
  flight.layout({
    road: box.bottom - page.top - 34,
    tower: { x: lamp.left + lamp.width / 2 - page.left, y: lamp.top + lamp.height / 2 - page.top },
    car: (tag.left + tag.width / 2 - page.left) / page.width,
  })
}

// Positions use the planner's 0 to 1000 grid, relative to the scene.
export function readAnchors() {
  const box = sandbox.getBoundingClientRect()
  if (!box.width) return
  const across = (value) => Math.round((1000 * value) / box.width)
  const down = (value) => Math.round((1000 * value) / box.height)
  return Object.fromEntries(
    [...sandbox.querySelectorAll('[data-target]')].map((node) => {
      const r = node.getBoundingClientRect()
      return [
        node.dataset.target,
        {
          x: across(r.left + r.width / 2 - box.left),
          y: down(r.top + r.height / 2 - box.top),
          width: across(r.width + 7),
          height: down(r.height + 7),
        },
      ]
    }),
  )
}

export function readSandbox() {
  return {
    ...readAnchors(),
    selected: sandbox.dataset.world,
    shipName: nameField.value,
    nameLimit: nameField.maxLength,
    beaconOn: beacon.getAttribute('aria-pressed') === 'true',
    hasMarks: markLayer.childElementCount > 0,
    resetCount: resets,
    targetInFocus: focused?.dataset.target ?? null,
  }
}

export function sandboxBounds() {
  const { x, y, width, height } = sandbox.getBoundingClientRect()
  return { x: Math.ceil(x), y: Math.ceil(y), width: Math.floor(width), height: Math.floor(height) }
}

export function startSandbox(onTakeover, onMoved) {
  const reset = (straight) => {
    nameField.value = freshFlight.shipName
    nameChanged()
    flyTo(freshFlight.selected, straight)
    setBeacon(freshFlight.beaconOn)
    for (const index of lessons.keys()) tick(index, false)
  }
  reset(true)
  for (const button of worldButtons) {
    createWorld(button.firstElementChild, worlds[button.dataset.target].moon)(0)
    button.onclick = () => flyTo(button.dataset.target)
  }
  beacon.onclick = () => {
    setBeacon(beacon.getAttribute('aria-pressed') !== 'true')
    onMoved(readAnchors())
  }
  el('resetFlight').onclick = () => {
    reset()
    markLayer.replaceChildren()
    pointer.hidden = true
    focused = null
    resets++
    onMoved(readAnchors())
  }
  el('clearInk').onclick = () => markLayer.replaceChildren()
  nameField.oninput = nameChanged
  nameField.onfocus = () => {
    focused = nameField
  }
  new MutationObserver(() => {
    const marked = markLayer.childElementCount > 0
    el('clearInk').hidden = !marked
    if (marked) tick(2)
  }).observe(markLayer, { childList: true })
  new ResizeObserver(() => {
    layout()
    onMoved(readAnchors())
  }).observe(sandbox)
  // Only real input from the person counts. Our own clicks are not trusted events.
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    sandbox.addEventListener(
      type,
      (event) => {
        if (event.isTrusted) onTakeover()
      },
      { passive: true },
    )
  }
}

export function hidePointer() {
  pointer.hidden = true
  clearTimeout(pointerTimer)
}

async function clickControl(action, pace, signal) {
  const box = sandboxBounds()
  const goal = toScreenPoint(action, { ...box, x: 0, y: 0 })
  const place = (at) => {
    pointer.style.left = at.x + 'px'
    pointer.style.top = at.y + 'px'
    pointerAt = at
  }
  clearTimeout(pointerTimer)
  pointer.hidden = false
  pointer.classList.remove('flash')
  // Fast clicks jump, as the desktop driver does. Every other speed, and an
  // explicit move, shows the whole path.
  if (pace === 'fast' && action.name === 'click') {
    place(goal)
    await pause(12, signal)
  } else await glide(pointerAt, goal, pace, signal, place)
  signal.throwIfAborted()
  pointerTimer = setTimeout(() => {
    pointer.hidden = true
  }, 650)
  if (action.name === 'move') return
  const hit = document
    .elementsFromPoint(goal.x + box.x, goal.y + box.y)
    .find((node) => sandbox.contains(node) && node.matches('button[data-target],input[data-target]'))
  if (!hit) throw Error('There is no control at that position. Try again.')
  if (!['click', 'doubleClick'].includes(action.name)) throw Error(desktopOnly)
  pointer.classList.add('flash')
  focused = hit
  hit.click()
  if (hit === nameField) {
    const end = nameField.value.length
    nameField.setSelectionRange(action.name === 'doubleClick' ? 0 : end, end)
  }
  await pause(140, signal)
}

function typeName(text) {
  const { value, selectionStart, selectionEnd, maxLength } = nameField
  const next = value.slice(0, selectionStart) + text + value.slice(selectionEnd)
  if (Array.from(next).length > maxLength) throw Error('The ship name is too long. Shorten it and try again.')
  nameField.setRangeText(text, selectionStart, selectionEnd, 'end')
  nameChanged()
}

export async function actInSandbox(action, settings, signal) {
  signal.throwIfAborted()
  if (['mark', 'arrow', 'draw', 'clear'].includes(action.name)) return drawMark(markLayer, action, 18000)
  if (action.x != null) return clickControl(action, settings.pace, signal)
  if (focused !== nameField) throw Error('Select the ship name first.')
  if (action.name === 'type') return typeName(action.text)
  if (action.name === 'key' && action.key === 'primary+a')
    return nameField.setSelectionRange(0, nameField.value.length)
  if (action.name === 'key' && action.key === 'enter') {
    focused = null
    return
  }
  throw Error(desktopOnly)
}
