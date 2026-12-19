// Microphone capture: mono audio is forwarded to the desktop process in small chunks.
const live = { gen: 0, tracks: null, ctx: null }

function stopTracks(media) {
  if (!media) return
  for (const t of media.getTracks()) t.stop()
}

export function closeMicrophone() {
  live.gen += 1
  stopTracks(live.tracks)
  live.ctx?.close().catch(() => {})
  live.tracks = null
  live.ctx = null
}

export async function openMicrophone(sampleRate) {
  const gen = ++live.gen
  const constraints = {
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  }
  const media = await navigator.mediaDevices.getUserMedia(constraints)
  if (gen !== live.gen) return stopTracks(media)
  live.tracks = media
  const ctx = new AudioContext({ sampleRate })
  live.ctx = ctx
  await ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url))
  if (gen !== live.gen) return
  const tap = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfOutputs: 1, channelCount: 1 })
  tap.port.onmessage = (event) => {
    if (gen === live.gen) window.spacedive.audio(event.data)
  }
  const silent = ctx.createGain()
  silent.gain.value = 0
  media.getAudioTracks()[0].onended = () => window.spacedive.call('setMic', false)
  ctx.createMediaStreamSource(media).connect(tap)
  tap.connect(silent)
  silent.connect(ctx.destination)
  await ctx.resume()
  return true
}
