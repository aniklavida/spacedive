// Plays one spoken line at a time. A new line replaces the one before it.
let context = null
let source = null
let latest = 0

export function hushVoice() {
  latest++
  try {
    source?.stop()
  } catch {}
  source = null
}

export async function playVoice(bytes) {
  hushVoice()
  const run = latest
  context ??= new AudioContext()
  await context.resume()
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const sound = await context.decodeAudioData(copy)
  if (run !== latest) return
  const next = (source = context.createBufferSource())
  next.buffer = sound
  next.connect(context.destination)
  const ended = new Promise((resolve) => (next.onended = resolve))
  next.start()
  await ended
  if (source === next) source = null
}
