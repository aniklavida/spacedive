// Slices the mono microphone stream into 10 ms packets and posts each one to the page.
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super()
    this.packetSize = Math.round(sampleRate / 100)
    this.packet = new Float32Array(this.packetSize)
    this.filled = 0
  }

  process(inputs) {
    const block = inputs[0] && inputs[0][0]
    if (!block) return true
    let from = 0
    while (from < block.length) {
      const room = this.packetSize - this.filled
      const take = Math.min(room, block.length - from)
      this.packet.set(block.subarray(from, from + take), this.filled)
      this.filled += take
      from += take
      if (this.filled === this.packetSize) {
        this.port.postMessage(this.packet)
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor('pcm-tap', PcmTap)
