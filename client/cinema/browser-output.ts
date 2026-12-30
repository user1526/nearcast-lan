import { LIVE_BYTES, LIVE_FRAMES, LIVE_RATE } from '../../shared/live.ts'
import {
  PlaybackOutput,
  observePause,
  outputLatencySeconds,
  playbackPaused,
  resumeLocalPlayback,
} from '../audio/playback-session.ts'
import { closeContext } from '../live/runtime.ts'
import { renderContext } from '../audio/render-context.ts'

/** Schedule consecutive PCM blocks on one sample clock. Render clock readings
 * jump by an audio quantum. Slew instead of putting a gap between packets. */
export class MovieSampleClock {
  private seq = -1
  private end = 0
  private error = 0
  plan(seq: number, target: number) {
    const seconds = LIVE_FRAMES / LIVE_RATE
    const previous = this.end
    if (this.seq < 0 || seq !== this.seq + 1 || Math.abs(target - previous) > 0.06) {
      this.error = 0
      // A missing packet keeps its hole. A large clock step is handled by
      // CinemaOutput.flush before it can reuse a different room timestamp.
      this.end = target + seconds
      this.seq = seq
      return { when: target, rate: 1 }
    }
    this.seq = seq
    this.error = this.error * 0.9 + (target - previous) * 0.1
    const rate = 1 - Math.max(-0.004, Math.min(0.004, this.error * 0.6))
    this.end = previous + seconds / rate
    return { when: previous, rate }
  }
  reset() {
    this.seq = -1
  }
}

// No encoded file, movie URI or full-length decoded buffer is needed on
// listeners. The outer cinema queue bounds this graph to about 1.45 seconds.
export class BrowserMovieOutput {
  private readonly context: AudioContext
  private readonly output: PlaybackOutput
  private readonly clock = new MovieSampleClock()
  private readonly playing = new Set<AudioBufferSourceNode>()
  private off?: () => void
  private closed = false
  private started = false
  private paused = false
  constructor() {
    const ctx = (this.context = renderContext())
    try {
      this.output = new PlaybackOutput(ctx, undefined, 'cinema')
    } catch (e) {
      closeContext(ctx)
      throw e
    }
  }
  async open(change: (paused: boolean) => void) {
    const ctx = this.context
    await ctx.resume()
    if (this.closed) return false
    if (ctx.state !== 'running') throw new Error('浏览器未允许播放')
    this.started = true
    const observe = () => {
      if (this.closed) return
      const paused = playbackPaused() || ctx.state !== 'running'
      if (this.paused === paused) return
      this.paused = paused
      change(paused)
    }
    ctx.onstatechange = observe
    this.off = observePause(observe)
    this.paused = playbackPaused()
    return this.paused
  }
  resume() {
    if (this.closed) return
    resumeLocalPlayback()
    this.output.updatePlayback()
    void this.context.resume().catch(() => {})
  }
  send(seq: number, aheadMs: number, bytes: Uint8Array) {
    const ctx = this.context
    if (!this.started || this.closed || this.paused || bytes.length !== LIVE_BYTES) return false
    const now = ctx.currentTime
    let heard = now - outputLatencySeconds(ctx)
    // Some engines omit performanceTime or leave the timestamp at zero.
    const sample = ctx.getOutputTimestamp?.()
    if (sample && sample.contextTime && sample.performanceTime) {
      const age = (performance.now() - sample.performanceTime) / 1000
      const observed = sample.contextTime + age
      if (age >= -0.1 && age < 0.25 && observed <= now && observed >= now - 2) heard = observed
    }
    const { when, rate } = this.clock.plan(seq, heard + aheadMs / 1000)
    const skip = Math.max(0, (now - when) * rate)
    if (skip >= LIVE_FRAMES / LIVE_RATE) return true
    const buffer = ctx.createBuffer(2, LIVE_FRAMES, LIVE_RATE)
    const left = buffer.getChannelData(0),
      right = buffer.getChannelData(1)
    const src = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let i = 0; i < LIVE_FRAMES; i++) {
      left[i] = src.getInt16(i * 4, true) / 32768
      right[i] = src.getInt16(i * 4 + 2, true) / 32768
    }
    const node = ctx.createBufferSource()
    node.buffer = buffer
    node.playbackRate.value = rate
    node.connect(this.output.destination)
    this.playing.add(node)
    node.onended = () => {
      this.playing.delete(node)
      node.disconnect()
    }
    node.start(Math.max(now, when), skip)
    return true
  }
  flush() {
    for (const node of this.playing) {
      node.onended = null
      node.disconnect()
      try {
        node.stop()
      } catch {
        /* already ended */
      }
    }
    this.playing.clear()
    this.clock.reset()
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.off?.()
    this.flush()
    this.output.dispose()
    closeContext(this.context)
  }
}
