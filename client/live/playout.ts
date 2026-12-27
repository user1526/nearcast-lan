import {
  LIVE_BYTES,
  LIVE_CHANNELS,
  LIVE_FRAME_MS,
  LIVE_FRAMES,
  LIVE_LEAD_MS,
  LIVE_RATE,
} from '../../shared/live.ts'

const BLOCK_SECONDS = LIVE_FRAME_MS / 1000
const MAX_AHEAD_MS = LIVE_LEAD_MS + 500 + LIVE_FRAME_MS * 6
function windowMs(delayMs: number) {
  return MAX_AHEAD_MS + Math.min(5500, Math.max(0, delayMs - 500))
}

interface Slot {
  playAt: number
  source: AudioBufferSourceNode
  buffer: AudioBuffer
  start: number
  end: number
  offset: number
  rate: number
}

function outputLatency(context: AudioContext): number {
  const seconds = [context.baseLatency, context.outputLatency].reduce(
    (sum, value) => sum + (Number.isFinite(value) && value > 0 ? value : 0),
    0,
  )
  return Math.min(seconds, 2)
}

function decode(context: AudioContext, pcm: Uint8Array): AudioBuffer {
  const data = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const buffer = context.createBuffer(LIVE_CHANNELS, LIVE_FRAMES, LIVE_RATE)
  const left = buffer.getChannelData(0)
  const right = buffer.getChannelData(1)
  for (let i = 0; i < LIVE_FRAMES; i++) {
    left[i] = data.getInt16(i * 4, true) / 32768
    right[i] = data.getInt16(i * 4 + 2, true) / 32768
  }
  return buffer
}

/** One independent, bounded Web Audio queue per subscribed source. */
export class LivePlayout {
  private readonly context: AudioContext
  private readonly gain: GainNode
  private readonly queue = new Set<Slot>()
  private last?: Slot
  private latestHostTime = -Infinity

  constructor(context: AudioContext) {
    this.context = context
    this.gain = context.createGain()
    this.gain.connect(context.destination)
  }

  setVolume(value: number): void {
    if (Number.isFinite(value)) {
      this.gain.gain.setTargetAtTime(Math.min(1, Math.max(0, value)), this.context.currentTime, 0.008)
    }
  }

  push(playAt: number, pcm: Uint8Array, now: number, delayMs: number): void {
    const context = this.context
    if (
      context.state !== 'running' ||
      pcm.byteLength !== LIVE_BYTES ||
      !Number.isFinite(now) ||
      !Number.isFinite(playAt) ||
      playAt - this.latestHostTime < LIVE_FRAME_MS / 2
    )
      return

    const ahead = (playAt + delayMs - now) / 1000 - outputLatency(context)
    if (ahead <= -BLOCK_SECONDS || ahead * 1000 > windowMs(delayMs)) return
    const current = context.currentTime
    const target = current + ahead
    for (const slot of this.queue) {
      if (slot.end <= current) this.release(slot)
    }
    const previous = this.last
    if (
      previous &&
      Math.abs(playAt - previous.playAt - LIVE_FRAME_MS) <= 1 &&
      Math.abs(previous.end - target) > BLOCK_SECONDS
    ) {
      // The room clock or output device latency changed discontinuously.
      this.retime(now, delayMs)
    }
    if (this.queue.size >= Math.ceil(windowMs(delayMs) / LIVE_FRAME_MS) + 2) return
    this.latestHostTime = playAt
    this.schedule(decode(context, pcm), playAt, target, current, 0)
  }

  private schedule(
    buffer: AudioBuffer,
    playAt: number,
    target: number,
    current: number,
    consumed: number,
  ) {
    const previous = this.last
    let start = target
    let rate = 1
    if (previous && Math.abs(playAt - previous.playAt - LIVE_FRAME_MS) <= 1) {
      // Anchor a contiguous packet to the *native* end of its predecessor.
      // Tiny rate changes absorb clock drift without a gap every 40 ms.
      const error = previous.end - target
      start = previous.end
      if (Math.abs(error) > 0.003) rate += Math.max(-0.005, Math.min(0.005, error * 0.5))
    }
    const earliest = consumed ? target + consumed : -Infinity
    const when = Math.max(current, start, previous?.end ?? -Infinity, earliest)
    const offset = Math.max(consumed, (when - start) * rate)
    if (offset >= BLOCK_SECONDS) return
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = rate
    source.connect(this.gain)
    const slot = {
      source,
      buffer,
      playAt,
      start: when,
      end: when + (BLOCK_SECONDS - offset) / rate,
      offset,
      rate,
    }
    source.onended = () => this.release(slot)
    this.queue.add(slot)
    this.last = slot
    source.start(when, offset)
  }

  retime(now: number, delayMs: number): void {
    const pending = [...this.queue]
    this.clear()
    if (this.context.state !== 'running' || !Number.isFinite(now)) return
    const current = this.context.currentTime
    const latency = outputLatency(this.context)
    for (const slot of pending) {
      const ahead = (slot.playAt + delayMs - now) / 1000 - latency
      if (slot.end <= current || ahead <= -BLOCK_SECONDS || ahead * 1000 > windowMs(delayMs)) continue
      const consumed = slot.offset + Math.max(0, current - slot.start) * slot.rate
      this.schedule(slot.buffer, slot.playAt, current + ahead, current, consumed)
    }
  }

  private release(slot: Slot): void {
    this.queue.delete(slot)
    if (this.last === slot) this.last = undefined
    slot.source.onended = null
    slot.source.disconnect()
  }

  clear(): void {
    for (const slot of this.queue) {
      this.release(slot)
      try {
        slot.source.stop()
      } catch {
        // A failed start() has no native rendering to stop.
      }
    }
  }

  dispose(): void {
    this.clear()
    this.gain.disconnect()
  }
}
