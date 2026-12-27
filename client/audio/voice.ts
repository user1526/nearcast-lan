import type { AudioTimeline } from '../../shared/media.ts'

export const SOFT_DRIFT_MS = 5
export const HARD_DRIFT_MS = 60

export type Placement = Pick<AudioTimeline, 'anchorMs' | 'positionMs' | 'durationMs'>

export interface ScheduledVoice {
  readonly startTime: number
  readonly endTime: number
  position(time: number): number
  setRate(value: number, time: number): void
  joinAt(time: number, target: number): number
  stop(): void
}

export function startPoint(
  time: number,
  track: Placement,
  nowMs: number,
  previous?: ScheduledVoice,
): { when: number; offsetMs: number } {
  const waitMs = track.anchorMs - nowMs
  const target = time + waitMs / 1000
  if (previous && previous.endTime > time) {
    // Preserve tails even when the host advances ahead of the user's delay.
    return { when: previous.joinAt(time, target), offsetMs: track.positionMs }
  }
  return { when: Math.max(time, target), offsetMs: track.positionMs + Math.max(0, -waitMs) }
}

/** A single scheduled Web Audio source, expressed in this context's clock. */
export class Voice {
  readonly startTime: number
  private readonly node: AudioBufferSourceNode
  private readonly endMs: number
  private referenceTime: number
  private positionMs: number
  private rate = 1

  private constructor(node: AudioBufferSourceNode, startTime: number, offsetMs: number, endMs: number) {
    this.node = node
    this.startTime = this.referenceTime = startTime
    this.positionMs = offsetMs
    this.endMs = endMs
  }

  static start(
    context: AudioContext,
    gain: GainNode,
    buffer: AudioBuffer,
    track: Placement,
    nowMs: number,
    previous: ScheduledVoice | undefined,
    ended: (voice: ScheduledVoice) => void,
  ): Voice | undefined {
    const { when, offsetMs } = startPoint(context.currentTime, track, nowMs, previous)
    const decodedMs = buffer.duration * 1000
    // The shared duration has millisecond precision. Preserve the final samples
    // when the decoder reports a fractional millisecond beyond that boundary.
    const endMs = decodedMs < track.durationMs + 1 ? decodedMs : track.durationMs
    if (offsetMs >= endMs) return
    const node = context.createBufferSource()
    const voice = new Voice(node, when, offsetMs, endMs)
    try {
      node.buffer = buffer
      node.connect(gain)
      node.onended = () => ended(voice)
      node.start(when, offsetMs / 1000, (endMs - offsetMs) / 1000)
      return voice
    } catch (error) {
      voice.stop()
      throw error
    }
  }

  position(time: number): number {
    return this.positionMs + (time - this.referenceTime) * 1000 * this.rate
  }

  get endTime(): number {
    return this.referenceTime + (this.endMs - this.positionMs) / (1000 * this.rate)
  }

  setRate(value: number, time: number): void {
    const rate = Math.min(1.005, Math.max(0.995, value))
    if (rate === this.rate) return
    // Integrate the preceding interval at the old speed before changing it.
    this.positionMs = this.position(time)
    this.referenceTime = time
    this.node.playbackRate.setValueAtTime(rate, time)
    this.rate = rate
  }

  joinAt(time: number, target: number): number {
    const errorMs = (this.endTime - target) * 1000
    // A corrupt duration can disagree substantially with the decoded length.
    // Never pull the next track forward by seconds on an invalid short buffer.
    if (errorMs < -HARD_DRIFT_MS && this.rate === 1) return target
    if (
      time >= this.startTime &&
      target > time &&
      (this.rate !== 1 || Math.abs(errorMs) >= SOFT_DRIFT_MS)
    ) {
      this.setRate((this.endMs - this.position(time)) / (1000 * (target - time)), time)
    }
    return this.endTime
  }

  stop(): void {
    this.node.onended = null
    try {
      this.node.stop()
    } catch {
      // start() may have failed.
    }
    this.node.disconnect()
  }
}
