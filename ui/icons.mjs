const stroke = (d) => `<path d="${d}"/>`
const paths = {
  // A ringed planet with a diver riding the ring in.
  logo:
    '<g transform="rotate(-27 12 12)" stroke-width="1.5">' +
    '<path d="M1.6 12a10.4 3.7 0 0 1 20.8 0"/>' +
    '<circle cx="12" cy="12" r="6.3" fill="currentColor" stroke="none"/>' +
    '<path d="M1.6 12a10.4 3.7 0 0 0 20.8 0" stroke="#17141a" stroke-width="3.6" stroke-linecap="butt"/>' +
    '<path d="M1.6 12a10.4 3.7 0 0 0 20.8 0"/>' +
    '<circle cx="21.4" cy="10.4" r="2.1" fill="currentColor" stroke="none"/></g>',
  display: '<rect x="2.5" y="4" width="19" height="13" rx="2.6"/>' + stroke('M8.5 20.5h7M12 17v3.5'),
  reset: stroke('M4 4.8v5h5') + stroke('M4.6 9.6a8 8 0 1 1-.5 4.6'),
  beacon: stroke('m12 3.2 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1-5.4-3-5.4 3 1.1-6.1-4.5-4.3 6.1-.8Z'),
  mic:
    '<rect x="9" y="2.8" width="6" height="11.6" rx="3"/>' +
    stroke('M5.4 11.2a6.6 6.6 0 0 0 13.2 0M12 17.8v3.4'),
  single:
    '<circle cx="12" cy="12" r="7.6"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/>',
  dual: '<circle cx="8.8" cy="12" r="5.8"/><circle cx="15.2" cy="12" r="5.8"/>',
  pause: '<path d="M8.6 6v12M15.4 6v12" stroke-width="3"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2.6" fill="currentColor" stroke="none"/>',
  circle: stroke(
    'M15.6 4.6C9.8 3.2 3.4 7.4 3.2 13c-.1 4.4 4 6.4 8.2 6.2 5.6-.3 9.6-4.4 9.4-8.8-.2-3.8-5.4-5.4-9-2.8',
  ),
  type: stroke('M5 7.6V5h14v2.6M12 5v14M9.2 19h5.6'),
  sun:
    '<circle cx="12" cy="12" r="3.8"/>' +
    stroke('M12 3v1.8m0 14.4V21M3 12h1.8m14.4 0H21M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4'),
  pointer:
    '<path d="M4 3.2 20.4 11c.9.4.8 1.2-.1 1.4l-6.7 1.4-3 6.1c-.4.8-1.2.7-1.4-.2Z" fill="currentColor" stroke="#141216" stroke-width="1.2"/>',
  tune:
    stroke('M3.5 7.5h4m4.6 0h8.4M3.5 16.5h8.4m4.6 0h4') +
    '<circle cx="9.8" cy="7.5" r="2.2"/><circle cx="14.2" cy="16.5" r="2.2"/>',
  eraser: stroke(
    'm4 13.4 8.9-8.9a1.9 1.9 0 0 1 2.7 0l3.9 3.9a1.9 1.9 0 0 1 0 2.7L11.7 19H8.3L4 16.1a1.9 1.9 0 0 1 0-2.7ZM8.6 8.9l6.5 6.5M12 19h8',
  ),
  play: '<path d="M8 5.3v13.4l10.8-6.7Z" fill="currentColor"/>',
  close: stroke('m6.6 6.6 10.8 10.8M17.4 6.6 6.6 17.4'),
  fold: stroke('M6.5 12h11'),
}

export function drawIcons() {
  for (const holder of document.querySelectorAll('[data-icon]')) {
    holder.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none">' +
      paths[holder.dataset.icon] +
      '</svg>'
  }
}
