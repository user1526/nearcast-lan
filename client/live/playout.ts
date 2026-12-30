import {
  LIVE_BYTES,
  LIVE_BURST_MS,
  LIVE_CHANNELS,
  LIVE_FRAME_MS,
  LIVE_FRAMES,
  LIVE_LEAD_MS,
  LIVE_RATE,
} from '../../shared/live.ts'
import { LIVE_HISTORY_MS, SCREEN_AUDIO_MAX } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { RenderClockGuard } from '../audio/render-clock.ts'
import { outputLatencySeconds } from '../audio/playback-session.ts'

const BLOCK_SECONDS = LIVE_FRAME_MS / 1000
const MAX_AHEAD_MS = LIVE_LEAD_MS + LIVE_BURST_MS + LIVE_FRAME_MS * 6
// Decoded history is cheap to keep. Hundreds of scheduled sources per track are
// expensive to tear down and recreate in a background Android WebView.
const LOOKAHEAD_SECONDS = 0.72
const MAX_NODES = 20
const MIN_PRIMED = 6
const MAX_BLOCKS = Math.ceil((LIVE_HISTORY_MS + LIVE_BURST_MS) / LIVE_FRAME_MS) + 1
function windowMs(delayMs: number) {
  return MAX_AHEAD_MS + Math.min(SCREEN_AUDIO_MAX, Math.max(0, delayMs))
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
type Block = Pick<Slot, 'playAt' | 'buffer'> & { consumed?: number }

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
  private hasVolume = false
  private readonly queue = new Set<Slot>()
  // Reuse decoded blocks when the user moves the playhead back. Never use
  // consumed samples for automatic clock corrections or after a stream reset.
  private readonly history: Block[] = []
  // Frames awaiting their turn in Web Audio share PCM with history. The anchor
  // relates the source clock to the context and survives a brief network outage.
  private pending: Block[] = []
  private anchor?: { playAt: number; time: number }
  private readonly clock = new RenderClockGuard(LIVE_FRAME_MS, 1.5)
  private last?: Slot
  private latestHostTime = -Infinity

  constructor(context: AudioContext, destination: AudioNode = context.destination) {
    this.context = context
    this.gain = context.createGain()
    this.gain.connect(destination)
  }

  setVolume(value: number): void {
    if (Number.isFinite(value)) {
      const volume = Math.min(1, Math.max(0, value))
      // Restoring a muted source must never start it at unity.
      if (nativeEdition && !this.hasVolume) this.gain.gain.value = volume
      else this.gain.gain.setTargetAtTime(volume, this.context.currentTime, 0.008)
      this.hasVolume = true
    }
  }

  push(playAt: number, pcm: Uint8Array, now: number, delayMs: number): true | undefined {
    const context = this.context
    if (
      context.state !== 'running' ||
      pcm.byteLength !== LIVE_BYTES ||
      !Number.isFinite(now) ||
      !Number.isFinite(playAt) ||
      playAt - this.latestHostTime < LIVE_FRAME_MS / 2
    )
      return

    const ahead = (playAt + delayMs - now) / 1000 - outputLatencySeconds(context)
    if (ahead * 1000 > windowMs(delayMs)) return
    if (nativeEdition) {
      if (now - (playAt - LIVE_LEAD_MS) >= LIVE_HISTORY_MS + LIVE_FRAME_MS) return
      const block = { playAt, buffer: decode(context, pcm) }
      this.history.push(block)
      // An initial burst can contain samples timestamped after 'now'. They
      // are transport headroom, not part of the past ten-second window.
      while (
        this.history.length > MAX_BLOCKS ||
        (this.history[0] && this.history[0].playAt - LIVE_LEAD_MS <= now - LIVE_HISTORY_MS)
      )
        this.history.shift()
      this.latestHostTime = playAt
      if (ahead <= -BLOCK_SECONDS) return
      this.pending.push(block)
      if (this.pending.length > MAX_BLOCKS) this.pending.shift()
    } else if (ahead <= -BLOCK_SECONDS) return
    const current = context.currentTime
    const target = current + ahead
    for (const slot of this.queue) {
      // schedule() never places a block before the end of its predecessor.
      if (slot.end > current) break
      this.release(slot)
    }
    const previous = this.last
    // Compare the clock against the first unscheduled packet. The arriving
    // packet can be seconds ahead of the end of the rolling render queue.
    const next = nativeEdition ? this.pending[0]!.playAt : playAt
    const nextTarget = target + (next - playAt) / 1000
    if (!previous || Math.abs(next - previous.playAt - LIVE_FRAME_MS) > 1) {
      this.clock.reset()
    } else if (this.clock.jumped((previous.end - nextTarget) * 1000, now, context.baseLatency)) {
      // The room clock or output device latency changed discontinuously.
      this.retime(now, delayMs)
      if (nativeEdition) return
    }
    if (nativeEdition) {
      this.anchor = { playAt, time: target }
      this.fill(current)
      return true
    }
    if (this.queue.size >= Math.ceil(windowMs(delayMs) / LIVE_FRAME_MS) + 2) return
    this.latestHostTime = playAt
    this.schedule(decode(context, pcm), playAt, target, current, 0)
    return true
  }

  private fill(current: number) {
    if (!this.anchor || this.context.state !== 'running') return
    const anchor = this.anchor
    while (this.pending.length && this.queue.size < MAX_NODES) {
      const next = this.pending[0]!
      const target = anchor.time + (next.playAt - anchor.playAt) / 1000
      // Prime a short group even if the first packet is due much later. This
      // lets ended events drive the queue without background timer wakeups.
      if (this.queue.size >= MIN_PRIMED && target - current > LOOKAHEAD_SECONDS) break
      this.pending.shift()
      if (target + BLOCK_SECONDS > current)
        this.schedule(next.buffer, next.playAt, target, current, next.consumed ?? 0)
    }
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
    source.onended = () => {
      if (!this.queue.has(slot)) return
      this.release(slot)
      if (nativeEdition && this.pending.length) this.fill(this.context.currentTime)
    }
    this.queue.add(slot)
    this.last = slot
    source.start(when, offset)
  }

  retime(now: number, delayMs: number, seek = false): void {
    const pending = [...this.queue]
    const latest = this.latestHostTime
    this.unschedule()
    this.latestHostTime = latest
    if (this.context.state !== 'running' || !Number.isFinite(now)) {
      this.pending.length = 0
      return
    }
    const current = this.context.currentTime
    const latency = outputLatencySeconds(this.context)
    if (nativeEdition) {
      // A user seek can replay already heard samples. A clock correction can
      // only move still-pending audio, including the unplayed part of a block.
      const rest = seek
        ? this.history
        : [
            ...pending
              .filter((slot) => slot.end > current)
              .map((slot) => ({
                playAt: slot.playAt,
                buffer: slot.buffer,
                consumed: slot.offset + Math.max(0, current - slot.start) * slot.rate,
              })),
            ...this.pending,
          ]
      this.pending = rest.filter((block) => {
        const ahead = (block.playAt + delayMs - now) / 1000 - latency
        return ahead > -BLOCK_SECONDS && ahead * 1000 <= windowMs(delayMs)
      })
      this.anchor = { playAt: now, time: current + delayMs / 1000 - latency }
      this.fill(current)
      return
    }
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
    this.history.length = 0
    this.pending.length = 0
    this.unschedule()
  }

  private unschedule(): void {
    this.clock.reset()
    this.anchor = undefined
    this.latestHostTime = -Infinity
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
