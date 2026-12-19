// Collapsible run log below the status line: per-step timings plus model usage.
const byId = (id) => document.getElementById(id)
const fmtTime = (ms) => (ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms + ' ms')
const fmtNum = (n) => n.toLocaleString('en')

const PHASE_LABEL = { thinking: 'Observe', paused: 'Paused', review: 'Review' }
const KIND_LABEL = {
  click: 'Click',
  doubleClick: 'Double-click',
  rightClick: 'Right-click',
  drag: 'Drag',
  key: 'Press',
  type: 'Type',
  move: 'Move',
  mark: 'Mark',
  clear: 'Clear marks',
  draw: 'Draw',
  arrow: 'Arrow',
  wait: 'Wait',
  scroll: 'Scroll',
}

function row(title, figure, fraction = 0) {
  const pct = Math.min(100, Math.round(fraction * 100))
  const cells = [
    ['span', title],
    ['i', ''],
    ['b', figure],
  ].map(([tag, text]) => {
    const cell = document.createElement(tag)
    cell.textContent = text
    return cell
  })
  cells[1].style.setProperty('--progress', pct + '%')
  const wrap = document.createElement('div')
  wrap.append(...cells)
  return wrap
}

function headline(trip) {
  const parts = [trip.actions === 1 ? '1 action' : trip.actions + ' actions', fmtTime(trip.tookMs)]
  if (trip.route === 'local') parts.unshift('Local')
  if (trip.requests.length) {
    const exact = trip.metered === trip.requests.length
    parts.push((trip.tokens ? fmtNum(trip.tokens.total) : '—') + ' tokens' + (exact ? '' : ' (partial)'))
  }
  return parts.join('   ·   ')
}

export function showTrip(trip) {
  const panel = byId('trip')
  const list = byId('tripSteps')
  panel.hidden = !trip
  panel.open = false
  list.replaceChildren()
  if (!trip) return
  if (trip.requests.length) {
    const t = trip.tokens
    const usage = t ? fmtNum(t.input) + ' in, ' + fmtNum(t.output) + ' out' : '—'
    list.append(row('Model calls ' + trip.metered + ' / ' + trip.requests.length + ' metered', usage))
  }
  byId('tripSummary').textContent = headline(trip)
  const total = Math.max(1, trip.tookMs)
  trip.steps.forEach((s) => {
    const title = PHASE_LABEL[s.phase] ?? KIND_LABEL[s.kind] ?? 'Act'
    list.append(row(title, fmtTime(s.ms), s.ms / total))
  })
}
