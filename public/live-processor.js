// A bounded transferable queue prevents a throttled page from retaining
// seconds of stale audio. The output is left zero-filled by design.
class LivePCMProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.frames = processorOptions.frames
    this.block = new DataView(new ArrayBuffer(this.frames * 4))
    this.position = 0
    this.pending = 0
    this.epoch = 0
    this.muted = false
    this.port.onmessage = ({ data }) => {
      if (data === 'ack') this.pending = Math.max(0, this.pending - 1)
      else {
        this.epoch = data.epoch
        this.muted = data.muted
        this.position = 0
      }
    }
  }

  process(inputs, outputs) {
    const [left, right = left] = inputs[0]
    const count = outputs[0][0].length
    for (let i = 0; i < count; i++) {
      const offset = this.position * 4
      this.block.setInt16(offset, this.muted ? 0 : sample16(left?.[i]), true)
      this.block.setInt16(offset + 2, this.muted ? 0 : sample16(right?.[i]), true)
      if (++this.position < this.frames) continue
      this.position = 0
      if (this.pending >= 4) continue
      const pcm = new Uint8Array(this.block.buffer)
      const at = currentTime + (i + 1) / sampleRate
      this.port.postMessage({ pcm, at, epoch: this.epoch }, [pcm.buffer])
      this.pending++
      this.block = new DataView(new ArrayBuffer(this.frames * 4))
    }
    return true
  }
}

function sample16(value) {
  return Math.max(-32768, Math.min(32767, Math.round((value || 0) * 32768)))
}

registerProcessor('nearcast-live-pcm', LivePCMProcessor)
