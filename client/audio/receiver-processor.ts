/** Adapt the output clock once for all native renderers. The first frame in
 * each packet keeps its exact offset even for non-integral rate conversions. */
export const OUTPUT_RATE = 48000
export const PACKET_FRAMES = 1920
export interface AudioPacket {
  frame: number
  bytes: ArrayBuffer
}
export class PacketEncoder {
  private readonly rate: number
  private readonly emit: (p: AudioPacket) => void
  private samples = new ArrayBuffer(PACKET_FRAMES * 4)
  private view = new DataView(this.samples)
  private count = 0
  private start = 0
  private next = 0
  private end = -1
  private lastLeft = 0
  private lastRight = 0
  constructor(rate: number, emit: (p: AudioPacket) => void) {
    if (!Number.isFinite(rate) || rate < 8000 || rate > 384000) throw new RangeError('不支持的采样率')
    this.rate = rate
    this.emit = emit
  }
  private write(offset: number, value: number) {
    this.view.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true)
  }
  reset() {
    this.end = -1
    this.next = 0
    this.count = 0
  }
  push(left: Float32Array, right: Float32Array, frame: number) {
    const n = left.length
    if (!n || n !== right.length) return
    // Position is measured in units of 1/48000 of one input frame.
    // Only interpolate across blocks if they really are contiguous.
    if (this.end !== frame) this.reset()
    while (this.next <= (n - 1) * OUTPUT_RATE) {
      const at = this.next / OUTPUT_RATE
      const i = Math.floor(at),
        part = at - i
      const l = i < 0 ? this.lastLeft : left[i]!
      const r = i < 0 ? this.lastRight : right[i]!
      if (!this.count) this.start = frame + at
      this.write(this.count * 4, part ? l + (left[i + 1]! - l) * part : l)
      this.write(this.count * 4 + 2, part ? r + (right[i + 1]! - r) * part : r)
      this.next += this.rate
      if (++this.count === PACKET_FRAMES) {
        const bytes = this.samples
        this.count = 0
        this.samples = new ArrayBuffer(PACKET_FRAMES * 4)
        this.view = new DataView(this.samples)
        this.emit({ bytes, frame: this.start })
      }
    }
    this.end = frame + n
    this.next -= n * OUTPUT_RATE
    this.lastLeft = left[n - 1]!
    this.lastRight = right[n - 1]!
  }
}

declare const sampleRate: number, currentFrame: number
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

if (typeof registerProcessor === 'function') {
  class NearcastReceiver extends AudioWorkletProcessor {
    private pending = 0
    private done = false
    private parked = false
    private stamp = -1
    private cursor = 0
    private readonly burstLimit = Math.floor((3 * sampleRate * PACKET_FRAMES) / OUTPUT_RATE)
    private readonly encoder = new PacketEncoder(sampleRate, (p) => {
      // The UI thread can be suspended. Never let the port grow an unbounded
      // queue. A resumed receiver discards old blocks using the context clock.
      if (this.pending >= 8) return
      ++this.pending
      this.port.postMessage(p, [p.bytes])
    })
    constructor() {
      super()
      this.port.onmessage = (e) => {
        if (e.data === 'end') this.done = true
        else if (e.data === 'flush' || e.data === 'park' || e.data === 'wake') {
          if (e.data !== 'flush') {
            this.parked = e.data === 'park'
            this.stamp = -1
          }
          // Keep the burst cursor and outstanding credits on the same clock.
          this.encoder.reset()
          this.port.postMessage('flushed')
        } else if (this.pending) this.pending--
      }
    }
    process(inputs: Float32Array[][]) {
      if (this.done) return false
      if (this.parked) return true
      const [left, right] = inputs[0] ?? []
      if (left) {
        // On Android a burst can report the same currentFrame for several
        // real, consecutive render quanta. Count their samples until the
        // timestamp advances again. Do not invent time across a silent input,
        // a seek or a stalled clock lasting longer than three 40 ms packets.
        const frame = currentFrame
        if (this.stamp !== frame) this.cursor = this.stamp = frame
        const remaining = this.burstLimit - (this.cursor - frame)
        if (remaining >= left.length) {
          this.encoder.push(left, right ?? left, this.cursor)
          this.cursor += left.length
        } else {
          if (remaining > 0) {
            const l = left.subarray(0, remaining)
            this.encoder.push(l, right?.subarray(0, remaining) ?? l, this.cursor)
            this.cursor += remaining
          }
          this.encoder.reset()
        }
      } else if (this.stamp >= 0) {
        this.encoder.reset()
        this.stamp = -1
      }
      // Output buffers remain silent. The host is the only audible renderer.
      return true
    }
  }
  registerProcessor('nearcast-receiver', NearcastReceiver)
}
