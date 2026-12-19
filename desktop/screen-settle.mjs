// Adaptive waiting: a pause can end early once the screen has visibly changed and
// then stopped moving. If nothing ever changes, the whole pause is served.

const CHANNEL_TOLERANCE = 32

function inside(box, x, y) {
  return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
}

function channelsMoved(a, b, at) {
  for (let c = 0; c < 3; c++) {
    if (Math.abs(a[at + c] - b[at + c]) > CHANNEL_TOLERANCE) return true
  }
  return false
}

// True when enough pixels moved. A few stray pixels (cursor blink, spinner) are noise.
export function framesDiffer(a, b, ignore = null) {
  if (!a || !b) return true
  if (a.width !== b.width || a.height !== b.height) return true
  let moved = 0
  let seen = 0
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (ignore && inside(ignore, x, y)) continue
      seen++
      if (channelsMoved(a.data, b.data, (y * a.width + x) * 4)) moved++
    }
  }
  return moved > Math.max(6, seen * 0.002)
}

export async function settleWait(opts) {
  const { ms, sample, sleep, signal } = opts
  const clock = opts.now ?? (() => performance.now())
  const quietNeeded = opts.stillMs ?? 300
  const tick = opts.everyMs ?? 80

  const t0 = clock()
  const deadline = t0 + ms
  const state = { prev: await sample(), moved: false, quietFrom: clock() }

  while (clock() < deadline) {
    signal?.throwIfAborted()
    await sleep(Math.min(tick, deadline - clock()), signal)
    const cur = await sample()
    const comparable = Boolean(cur && state.prev)
    if (comparable) {
      if (framesDiffer(state.prev, cur, cur.skip)) {
        state.moved = true
        state.quietFrom = clock()
      } else if (state.moved && clock() - state.quietFrom >= quietNeeded) {
        return { early: true, tookMs: clock() - t0 }
      }
    }
    state.prev = cur
  }
  signal?.throwIfAborted()
  return { early: false, tookMs: clock() - t0 }
}
