import { ensureActive } from '../cancel.ts'
import { roomHidden } from '../visibility.ts'
import { nativeInfo } from '../native.ts'
import { playlistStatus } from './native-sink.ts'
import { STREAM_AUDIO_MS } from '../../shared/media.ts'
import { durationMs, sameOriginMedia } from './decode.ts'
import { MediaCursor } from './media-clock.ts'
import { mobilePlayback, playbackPaused } from './playback-session.ts'
import { HARD_DRIFT_MS, startPoint, type Placement, type ScheduledVoice } from './voice.ts'

import { StreamTransferError } from './block-reader.ts'
export { StreamTransferError } from './block-reader.ts'

function unload(audio: HTMLAudioElement): void {
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

/** A native, seekable resource. One media element can only have one Web Audio source. */
export class StreamAsset {
  readonly audio: HTMLAudioElement
  private readonly input: MediaElementAudioSourceNode
  private leased = false
  private consumed = false
  readonly webKit =
    typeof navigator !== 'undefined' &&
    (navigator.vendor === 'Apple Computer, Inc.' || /iPhone|iPad|iPod/.test(navigator.userAgent))
  /** A WebKit media node can retain pre-seek audio even after pause().
   * Reload the same leased element to flush that decoder queue. */
  get needsReset(): boolean {
    return this.webKit && this.consumed
  }
  markStarted(): void {
    this.consumed = true
  }
  private retired = false

  private constructor(context: AudioContext, audio: HTMLAudioElement) {
    this.audio = audio
    this.input = context.createMediaElementSource(audio)
  }

  static async open(
    context: AudioContext,
    url: string,
    positionMs: number,
    signal: AbortSignal,
  ): Promise<StreamAsset> {
    ensureActive(signal)
    if (typeof Audio === 'undefined' || !context.createMediaElementSource) {
      throw new Error('当前浏览器不支持分段音频播放')
    }
    const audio = new Audio()
    let fallback: ReturnType<typeof setTimeout> | undefined
    let abort: (() => void) | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        audio.onerror = () =>
          reject(
            audio.error?.code === 2
              ? new StreamTransferError()
              : new Error('浏览器无法读取分段音频，请检查文件格式或重新添加'),
          )
        audio.onloadedmetadata = () => {
          try {
            const length = durationMs(audio.duration, STREAM_AUDIO_MS)
            if (positionMs > 0 && positionMs < length) audio.currentTime = positionMs / 1000
            // Keep preload at metadata. Switching to auto can cause WebKit
            // to read the entire sequence of ranges while still paused.
            if (audio.readyState >= 2 && !audio.seeking) return resolve()
            fallback = setTimeout(resolve, 1500)
          } catch (error) {
            reject(error)
          }
        }
        audio.onloadeddata = audio.oncanplay = () => resolve()
        audio.preload = 'metadata'
        audio.src = sameOriginMedia(url)
      })
      ensureActive(signal)
      durationMs(audio.duration, STREAM_AUDIO_MS)
      return new StreamAsset(context, audio)
    } catch (error) {
      unload(audio)
      throw error
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
      clearTimeout(fallback)
      audio.onloadedmetadata = audio.onloadeddata = audio.oncanplay = audio.onerror = null
    }
  }

  attach(destination: GainNode): void {
    if (this.leased || this.retired || this.audio.error) throw new Error('分段音频未就绪')
    this.input.connect(destination)
    this.leased = true
  }

  detach(): void {
    this.leased = false
    this.audio.pause()
    this.input.disconnect()
    if (this.retired) unload(this.audio)
  }

  retire(): void {
    this.retired = true
    // A positive local delay can leave a brief tail still playing after
    // promotion. Its scheduled gain cutoff remains authoritative.
    if (!this.leased) unload(this.audio)
  }
}

interface StreamSchedule {
  context: AudioContext
  output: GainNode
  asset: StreamAsset
  track: Placement
  nowMs: number
  previous?: ScheduledVoice
  ended: (voice: ScheduledVoice) => void
  failed: (voice: ScheduledVoice, reason: string) => void
}

/** Native playback cannot be sample-started. Gate its output in the shared
 * context and continuously compare the actual media cursor to the room. */
export class StreamVoice implements ScheduledVoice {
  readonly startTime: number
  readonly endTime: number
  private readonly options: StreamSchedule
  private readonly gate: GainNode
  private readonly offsetMs: number
  private readonly cursor?: MediaCursor
  private sampling?: ReturnType<typeof setInterval>
  private beginTimer?: ReturnType<typeof setTimeout>
  private endTimer?: ReturnType<typeof setTimeout>
  private stallTimer?: ReturnType<typeof setTimeout>
  private stopped = false
  private started = false
  private resuming = false
  private lastResume = -Infinity
  private hiddenSince?: number
  private hiddenAttempt = 0
  private lastSeek = -Infinity
  private lastRateChange = -Infinity
  private seekLeadMs = 0
  private lastDeficitMs = 0

  private constructor(options: StreamSchedule, when: number, offsetMs: number) {
    this.options = options
    this.startTime = when
    this.offsetMs = offsetMs
    this.endTime = when + (options.track.durationMs - offsetMs) / 1000
    this.gate = options.context.createGain()
    if (options.asset.webKit) this.cursor = new MediaCursor()
  }

  static start(options: StreamSchedule): StreamVoice | undefined {
    const { context, track, nowMs, previous, asset } = options
    const { when, offsetMs } = startPoint(context.currentTime, track, nowMs, previous)
    if (offsetMs >= track.durationMs || offsetMs >= asset.audio.duration * 1000) return
    const voice = new StreamVoice(options, when, offsetMs)
    asset.attach(voice.gate)
    try {
      voice.schedule()
      return voice
    } catch (error) {
      voice.stop()
      throw error
    }
  }

  private schedule(): void {
    const { context, asset, output, ended, failed } = this.options
    const audio = asset.audio
    const gate = this.gate.gain
    gate.value = 0
    gate.setValueAtTime(1, this.startTime)
    gate.setValueAtTime(0, this.endTime)
    this.gate.connect(output)
    // Match the buffer path's bounded resampling. Pitch-preserving stretch
    // can introduce a decoder-sized pause on every small speed adjustment.
    if ('preservesPitch' in audio) audio.preservesPitch = false
    audio.playbackRate = 1
    audio.onended = () => {
      if (!this.stopped && audio.ended) ended(this)
    }
    audio.onpause = () => {
      if (!this.stopped && this.started && audio.paused && !audio.ended) {
        if (mobilePlayback() || roomHidden()) {
          this.clearStall()
          if (context.currentTime - this.lastResume >= 1) void this.resume()
          else if (!playbackPaused()) this.watchStall()
          return
        }
        failed(this, '系统暂停了分段音频，请重新启用播放')
      }
    }
    audio.onerror = () => failed(this, '分段音频读取中断，请检查网络并重新启用播放')
    audio.onwaiting = audio.onseeking = () => {
      if (this.started) this.cursor?.cancel()
      this.watchStall()
    }
    audio.onplaying = audio.onseeked = () => {
      if (!audio.paused) this.clearInterruption()
      if (!audio.seeking && audio.readyState >= 3) this.clearStall()
    }
    const arm = () => {
      if (this.stopped) return
      audio.onloadedmetadata = null
      try {
        // On WebKit even an explicit seek to exactly zero can retain a stale
        // priming queue. Request a sub-millisecond positive position only on
        // the native fallback path, never on sample-scheduled tracks.
        if (asset.webKit && this.offsetMs === 0) audio.currentTime = 0.0001
        else if (Math.abs(audio.currentTime * 1000 - this.offsetMs) > 0.5)
          audio.currentTime = this.offsetMs / 1000
      } catch {
        failed(this, '浏览器无法定位分段音频，请重新启用播放')
        return
      }
      // WebKit primes its decoder after play(). Keep the gain gate on the
      // common audio timeline even when it is possible to prime early.
      const lead = asset.webKit ? 75 : 0
      const waitMs = (this.startTime - context.currentTime) * 1000 - lead
      if (waitMs > 0) this.beginTimer = setTimeout(() => void this.begin(), Math.ceil(waitMs))
      else queueMicrotask(() => void this.begin())
    }
    // Seeking eagerly makes WebKit download successive ranges while the
    // current track is still playing. Prime only the imminent playback.
    const prepare = () => {
      if (this.stopped) return
      audio.onloadedmetadata = null
      const remaining = (this.startTime - context.currentTime) * 1000
      if (asset.webKit && remaining > 160) this.beginTimer = setTimeout(arm, remaining - 160)
      else arm()
    }
    if (asset.needsReset) {
      this.watchStall()
      audio.onloadedmetadata = prepare
      audio.load()
    } else prepare()
    this.endTimer = setTimeout(() => ended(this), Math.ceil((this.endTime - context.currentTime) * 1000))
  }

  private async begin(): Promise<void> {
    if (this.stopped) return
    const { context, asset, failed, ended } = this.options
    if (context.currentTime >= this.endTime) return ended(this)
    const audio = asset.audio
    try {
      const offset = this.expected(context.currentTime)
      if (offset - this.offsetMs >= 20) audio.currentTime = offset / 1000
      this.watchStall()
      asset.markStarted()
      await audio.play()
      if (this.stopped) return
      this.started = true
      const cursor = this.cursor
      if (cursor && !cursor.done) {
        this.sampling = setInterval(() => {
          const at = (context.currentTime - this.startTime) * 1000
          if (this.stopped || this.buffering || at > 1400 || cursor.done) {
            clearInterval(this.sampling)
            return
          }
          cursor.observe(at, audio.currentTime * 1000 - this.offsetMs)
        }, 60)
      }
      if (!this.buffering) {
        this.clearStall()
        const target = this.expected(context.currentTime)
        if (Math.abs(audio.currentTime * 1000 - target) >= 250) this.seek(target, context.currentTime)
      }
    } catch {
      if (!this.stopped) failed(this, '浏览器无法播放分段音频，请允许声音并重新启用同播')
    }
  }

  private clearInterruption() {
    this.hiddenSince = undefined
    this.hiddenAttempt = 0
  }

  /** Range decoders sometimes remain paused even though the WebView and
   * foreground player still run. Reuse the drift check. Never retry an
   * explicit local pause or a permissions failure while in the background. */
  retryWhileLocked(time: number) {
    const audio = this.options.asset.audio
    if (
      !this.started ||
      this.resuming ||
      !audio.paused ||
      audio.ended ||
      playbackPaused() ||
      !roomHidden() ||
      this.hiddenAttempt >= 2
    )
      return
    const native = nativeInfo()
    if (
      !native?.enabled ||
      (native.platform !== 'android' && native.platform !== 'tv') ||
      playlistStatus() !== 'active'
    )
      return
    this.hiddenSince ??= time
    if (time - this.hiddenSince < (this.hiddenAttempt ? 30 : 8) || time - this.lastResume < 1) return
    this.hiddenAttempt++
    void this.resume()
  }

  /** Resume at the current room position, not the stale decoder cursor. */
  async resume(): Promise<void> {
    const { context, asset, failed, ended } = this.options
    const audio = asset.audio
    if (
      this.stopped ||
      this.resuming ||
      !this.started ||
      !audio.paused ||
      audio.ended ||
      context.state !== 'running' ||
      playbackPaused()
    )
      return
    const now = context.currentTime
    if (now >= this.endTime) return ended(this)
    if (roomHidden()) this.hiddenSince ??= now
    else this.clearInterruption()
    this.lastResume = now
    this.resuming = true
    try {
      this.cursor?.cancel()
      audio.currentTime = Math.max(this.offsetMs, this.expected(now)) / 1000
      this.watchStall()
      await audio.play()
      if (!audio.paused) this.clearInterruption()
      if (!this.stopped && !this.buffering) this.clearStall()
    } catch (error) {
      if (this.stopped) return
      if (roomHidden()) {
        if (
          error instanceof DOMException &&
          ['NotAllowedError', 'SecurityError', 'NotSupportedError'].includes(error.name)
        )
          this.hiddenAttempt = 2
        this.clearStall()
      } else failed(this, '系统暂停了分段音频，请重新启用播放')
    } finally {
      this.resuming = false
    }
  }

  private clearStall(): void {
    clearTimeout(this.stallTimer)
    this.stallTimer = undefined
  }

  private watchStall(): void {
    this.stallTimer ??= setTimeout(() => {
      if (!this.stopped) this.options.failed(this, '分段音频缓冲超时，请检查网络并重新启用播放')
    }, 45000)
  }

  get buffering(): boolean {
    const audio = this.options.asset.audio
    return !this.started || audio.paused || audio.seeking || audio.readyState < 3
  }

  expected(time: number): number {
    return this.offsetMs + (time - this.startTime) * 1000
  }

  position(time: number): number {
    if (!this.started) return this.expected(time)
    const raw = this.options.asset.audio.currentTime * 1000
    return this.cursor?.corrected(raw, this.expected(time)) ?? raw
  }

  adjust(targetMs: number, driftMs: number, time: number): void {
    // AVFoundation may expose a frozen or even older media cursor for a
    // few render cycles immediately after play(), seeking or a rate change.
    // Don't restart its decoder in response to those transient observations.
    if (time < this.startTime + (this.cursor ? 1.15 : 0.75) || time - this.lastSeek < 1) return
    if (Math.abs(driftMs) >= HARD_DRIFT_MS) return this.seek(targetMs, time)
    // Even a 0.5% rate change can restart AVFoundation's output queue.
    // Keep its native rate for sub-threshold errors instead of inserting a gap.
    if (this.cursor || time - this.lastRateChange < 1) return
    const rate = Math.abs(driftMs) < 15 ? 1 : 1 - driftMs / 3000
    const before = this.options.asset.audio.playbackRate
    this.setRate(rate)
    if (before !== this.options.asset.audio.playbackRate) this.lastRateChange = time
  }

  private seek(targetMs: number, time: number): void {
    if (
      this.stopped ||
      time - this.lastSeek < 1 ||
      targetMs < 0 ||
      targetMs >= this.options.track.durationMs
    )
      return
    // Some native decoders pause for hundreds of ms after *each* seek.
    // Learn only a repeatable deficit immediately after a correction. A
    // one-off network stall must not push a healthy cursor into the future.
    this.cursor?.cancel()
    const deficit = targetMs - this.options.asset.audio.currentTime * 1000
    const repeated =
      time - this.lastSeek < 1.8 &&
      this.lastDeficitMs >= HARD_DRIFT_MS &&
      deficit >= HARD_DRIFT_MS &&
      deficit < 500
    this.seekLeadMs = repeated ? Math.min(350, this.seekLeadMs + deficit) : 0
    this.lastDeficitMs = deficit
    this.lastSeek = time
    if (this.endTime - time < 0.75) return
    try {
      this.options.asset.audio.currentTime = (targetMs + this.seekLeadMs) / 1000
    } catch {
      this.options.failed(this, '浏览器无法定位分段音频，请重新启用播放')
    }
  }

  setRate(value: number): void {
    const audio = this.options.asset.audio
    const rate = Math.min(1.005, Math.max(0.995, value))
    if (audio.playbackRate !== rate) {
      try {
        audio.playbackRate = rate
      } catch {
        // Native playback may only support 1x. Hard seeks still correct it.
      }
    }
  }

  joinAt(): number {
    return this.endTime
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.sampling)
    clearTimeout(this.beginTimer)
    clearTimeout(this.endTimer)
    this.clearStall()
    const { asset } = this.options
    const audio = asset.audio
    audio.onloadedmetadata =
      audio.onpause =
      audio.onended =
      audio.onerror =
      audio.onwaiting =
      audio.onplaying =
      audio.onseeking =
      audio.onseeked =
        null
    this.gate.disconnect()
    asset.detach()
  }
}
