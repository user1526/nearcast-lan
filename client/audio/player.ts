import {
  PRELOAD_MS,
  getNextTrack,
  positionAt,
  trackEndAt,
  type AudioTimeline,
  type AudioTrack,
} from '../../shared/media.ts'
import type { RoomClock } from './clock.ts'
import { renderContext } from './render-context.ts'
import { audioRange } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { nativeInfo } from '../native.ts'
import { nativeLatency } from './native-sink.ts'
import { PlaylistClock, samePlayback } from './playlist-clock.ts'
import { TrackCache } from './cache.ts'
import { browserOutput, type AudioOutputAdapter } from './output.ts'
import { PlaybackOutput, outputLatencySeconds, playbackPaused } from './playback-session.ts'
import { HARD_DRIFT_MS, SOFT_DRIFT_MS, Voice, type ScheduledVoice, type Placement } from './voice.ts'
import { StreamAsset, StreamVoice } from './stream.ts'
import { PcmAsset } from './pcm.ts'
import { PcmVoice } from './pcm-voice.ts'

export interface PreloadStatus {
  trackId: string
  phase: 'waiting' | 'loading' | 'ready' | 'scheduled' | 'error'
  error?: string
  retryScheduled?: boolean
}

export interface PlayerStatus {
  phase: 'disabled' | 'idle' | 'loading' | 'ready' | 'scheduled' | 'playing' | 'error'
  error: string | null
  /** Estimated position minus desired position. Positive means ahead. */
  driftMs: number | null
  outputLabel: string
  /** Local only. Negotiating a codec must never be a room-wide requirement. */
  renderer?: 'buffer' | 'native' | PcmAsset['format']
  preload?: PreloadStatus | null
}

export interface PlayerOptions {
  clock: RoomClock
  waitForClock?: boolean
  load: (id: string, signal: AbortSignal) => Promise<ArrayBuffer>
  sourceURL?: (id: string, signal: AbortSignal) => Promise<string>
  onChange: (status: PlayerStatus) => void
  createContext?: () => AudioContext
  output?: AudioOutputAdapter
}

const DEFAULT_OUTPUT = '系统默认'
const TICK_MS = 250
export const PRELOAD_RETRY_MS = 1500
const RETRY_RESERVE_MS = 2000

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** One local renderer for an authoritative room timeline. */
export class SyncPlayer {
  private readonly options: PlayerOptions
  private readonly output: AudioOutputAdapter
  private readonly unsubscribe: () => void
  private readonly cache: TrackCache
  private readonly playlist = nativeEdition ? new PlaylistClock() : undefined
  private timeline?: AudioTimeline
  private next: AudioTrack | null = null
  private context?: AudioContext
  private gain?: GainNode
  private playback?: PlaybackOutput
  // 'voice' follows the selected cue. 'queued' may already be playing when the next
  // snapshot arrives. A positive delay can also put a short track entirely
  // behind its host-side end. Keep at most two native slots, including tails.
  private voice?: ScheduledVoice
  private queued?: ScheduledVoice
  private lastMeasurement?: { source: ScheduledVoice; driftMs: number; boundaryMs: number }
  private tails: ScheduledVoice[] = []
  private timer?: ReturnType<typeof setInterval>
  private drainTimer?: ReturnType<typeof setTimeout>
  private retryTimer?: ReturnType<typeof setTimeout>
  private retryUsed = false
  private enabling?: Promise<void>
  private routing = false
  private active = false
  private networkHold = false
  private finished = false
  private nextFinished = false
  private scheduleError?: string
  private preloadError?: string
  private interrupted = false
  private disposed = false
  private volume = 0.8
  private delayMs = 0
  private outputLabel = DEFAULT_OUTPUT
  private status: PlayerStatus = {
    phase: 'disabled',
    error: null,
    driftMs: null,
    outputLabel: DEFAULT_OUTPUT,
    preload: null,
  }

  constructor(options: PlayerOptions) {
    this.options = options
    this.output = options.output ?? browserOutput
    this.cache = new TrackCache(options.load, () => this.render(), options.sourceURL)
    this.unsubscribe = options.clock.subscribe(() => {
      if (this.voice || this.queued) this.correct()
      else if (this.timeline?.running || this.playlist?.running) this.render()
    })
  }

  /** Call in the click handler itself, before any await for network or file IO. */
  async enable(): Promise<void> {
    if (this.disposed) throw new Error('播放器已释放')
    if (this.enabling) return this.enabling
    if (this.active && this.context?.state === 'running' && this.status.phase !== 'error') return
    const pending = this.activate()
    this.enabling = pending
    try {
      await pending
    } finally {
      if (this.enabling === pending) this.enabling = undefined
    }
  }

  private async activate(): Promise<void> {
    if (this.context?.state === 'closed') this.disable()
    let context = this.context
    try {
      if (!context) {
        context = this.options.createContext?.() ?? renderContext()
        this.context = context
        this.gain = context.createGain()
        this.gain.gain.value = this.volume
        this.playback = new PlaybackOutput(
          context,
          () => this.wake(),
          'playlist',
          !!this.timeline?.running,
        )
        this.gain.connect(this.playback.destination)
        context.onstatechange = () => this.handleContextState()
      }
      if (context.state !== 'running') await context.resume()
      if (this.context !== context) return
      if (context.state !== 'running') throw new Error()
    } catch {
      if (context !== this.context) return
      this.disable()
      const message = '请在支持 Web Audio 的浏览器中点击启用，并允许播放声音'
      this.report('error', null, message)
      throw new Error(message)
    }
    this.active = true
    this.interrupted = false
    this.scheduleError = undefined
    if (this.timeline?.trackId) this.cache.clearError('current')
    this.render()
  }

  wake() {
    const context = this.context
    if (!this.active || !context || context.state === 'closed' || playbackPaused()) return
    this.playback?.updatePlayback()
    if (context.state === 'running') {
      if (this.interrupted) this.handleContextState()
      else {
        for (const source of [this.voice, this.queued, ...this.tails])
          if (source instanceof StreamVoice) void source.resume()
        this.correct()
      }
      return
    }
    void context
      .resume()
      .then(() => {
        if (this.context === context && context.state === 'running' && this.interrupted)
          this.handleContextState()
      })
      .catch(() => {})
  }

  private handleContextState(): void {
    if (!this.active || !this.context) return
    if (this.context.state !== 'running') {
      if (this.interrupted && this.context.state !== 'closed') return
      this.interrupted = true
      this.stopVoices()
      this.report('error', null, '系统暂停了音频。若未自动恢复，请点「重新加入」。')
      this.wake()
    } else if (this.interrupted) {
      this.interrupted = false
      this.render()
    }
  }

  /** Keep the current snapshot for a subsequent user-initiated enable. */
  disable(): void {
    this.networkHold = false
    this.active = false
    this.enabling = undefined
    this.interrupted = false
    this.routing = false
    this.retryUsed = false
    this.stopVoices()
    this.cache.clear()
    this.gain?.disconnect()
    this.playback?.dispose()
    this.playback = undefined
    this.gain = undefined
    const context = this.context
    this.context = undefined
    if (context) {
      context.onstatechange = null
      if (context.state !== 'closed') void context.close().catch(() => {})
    }
    this.outputLabel = DEFAULT_OUTPUT
    this.report('disabled')
  }

  /** Network interruption only. Drop room data but keep the user's audio grant. */
  suspend(temporary = true): void {
    this.networkHold = temporary && this.active
    this.playlist?.reset()
    this.timeline = undefined
    this.next = null
    this.retryUsed = false
    this.stopVoices()
    this.cache.clear()
    if (this.active && this.context?.state === 'running') this.report('idle')
    else this.playback?.setPlaying(false, this.networkHold)
  }

  /** Start a new timeline epoch, for example after connecting to a new host. */
  reset(): void {
    this.playlist?.reset()
    this.timeline = undefined
    this.next = null
    this.disable()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.reset()
  }

  sync(timeline: AudioTimeline): void {
    if (this.disposed) return
    if (this.playlist) {
      if (!this.playlist.accept(timeline)) return
    } else if (this.timeline && timeline.revision <= this.timeline.revision) return
    this.networkHold = false
    this.select(this.localCue() ?? timeline)
    this.render()
  }

  private localCue(): AudioTimeline | undefined {
    const { playlist, context } = this
    if (!playlist || !this.active || !context || context.state !== 'running') return
    // A wrong wall clock could otherwise evict both useful slots before
    // the first measurement, including in adapters that load immediately.
    if (!this.options.clock.stats().samples) return
    return playlist.at(this.audibleTime(context))
  }

  private followCue(): boolean {
    const cue = this.localCue()
    if (!cue || (this.timeline && samePlayback(this.timeline, cue))) return false
    this.select(cue)
    return true
  }

  private select(timeline: AudioTimeline): void {
    const previous = this.timeline
    const priorNext = this.next
    const next = getNextTrack(timeline)
    this.cancelRetry()
    if (priorNext?.trackId !== next?.trackId) this.retryUsed = false
    this.timeline = { ...timeline }
    this.next = next && { ...next }
    const advance =
      previous?.running &&
      timeline.running &&
      priorNext &&
      timeline.trackId === priorNext.trackId &&
      timeline.durationMs === priorNext.durationMs &&
      !!timeline.segmented === !!priorNext.segmented &&
      timeline.positionMs === 0 &&
      timeline.anchorMs === trackEndAt(previous)
    this.cache.select(timeline, next, !!advance)

    if (previous && samePlayback(previous, timeline)) {
      // Edits to the list or repeat mode must not restart the active source.
      if (
        priorNext?.trackId !== next?.trackId ||
        priorNext?.durationMs !== next?.durationMs ||
        !!priorNext?.segmented !== !!next?.segmented
      ) {
        this.stopQueued()
      }
    } else {
      const naturalEnd =
        previous?.running &&
        !timeline.running &&
        previous.trackId === timeline.trackId &&
        timeline.positionMs === timeline.durationMs &&
        timeline.anchorMs >= trackEndAt(previous)
      if (advance || naturalEnd) {
        // A repeated track has the same ID. The precise boundary, not a change
        // of ID, distinguishes a natural handoff from a seek or manual skip.
        if (naturalEnd && timeline.anchorMs === trackEndAt(previous)) this.drainOutput()
        this.stopTimer()
        if (this.voice) this.tails.push(this.voice)
        while (this.tails[0] && this.context && this.tails[0].endTime <= this.context.currentTime) {
          this.tails.shift()?.stop()
        }
        if (!advance) this.stopQueued()
        this.voice = this.queued
        this.queued = undefined
        this.finished = this.nextFinished
        this.nextFinished = false
        this.scheduleError = this.preloadError = undefined
      } else {
        this.stopVoices(timeline.running && (!!previous?.running || this.drainTimer !== undefined))
        if (timeline.segmented && this.context)
          this.cache.retarget(positionAt(timeline, this.audibleTime(this.context)))
      }
      // A previously failed transfer gets a fresh foreground attempt on
      // promotion. Invalid media needs an explicit retry, even across controls.
      if (
        timeline.trackId &&
        (timeline.trackId !== previous?.trackId || (advance && timeline.segmented))
      ) {
        const selected = this.cache.get('current')
        if (selected?.phase === 'error' && selected.kind === 'transfer') {
          this.cache.clearError('current')
        }
      }
    }
  }

  /** Retry only the upcoming file. A failed preload never stops the current one. */
  retryPreload(): void {
    const { context, next } = this
    if (
      !this.active ||
      !context ||
      context.state !== 'running' ||
      !next ||
      this.preloadStatus()?.phase !== 'error'
    )
      return
    this.cancelRetry()
    this.retryUsed = true
    this.preloadError = undefined
    this.cache.clearError('next')
    this.cache.ensure('next', context)
    this.render()
  }

  private cancelRetry(): void {
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  private scheduleRetry(context: AudioContext, timeline: AudioTimeline): void {
    // Leave enough time before both the host's promotion and the compensated
    // local boundary. A sleeping tab must recheck its budget on waking.
    const remaining = () =>
      trackEndAt(timeline) - Math.max(this.options.clock.now(), this.audibleTime(context))
    if (
      this.retryTimer !== undefined ||
      this.retryUsed ||
      !this.voice ||
      remaining() < PRELOAD_RETRY_MS + RETRY_RESERVE_MS
    )
      return
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return
      this.retryTimer = undefined
      if (
        this.context === context &&
        this.timeline === timeline &&
        this.voice &&
        remaining() >= RETRY_RESERVE_MS
      ) {
        this.retryPreload()
      } else {
        this.report(this.status.phase, this.status.driftMs, this.status.error)
      }
    }, PRELOAD_RETRY_MS)
    this.retryTimer = timer
  }

  setVolume(value: number): void {
    if (!Number.isFinite(value)) return
    this.volume = clamp(value, 0, 1)
    if (this.gain && this.context) {
      this.gain.gain.setTargetAtTime(this.volume, this.context.currentTime, 0.01)
    }
  }

  /** Positive values make this device later, negative values make it earlier. */
  setDelay(ms: number): void {
    if (!Number.isFinite(ms)) return
    const next = clamp(ms, audioRange.min, audioRange.max)
    if (this.delayMs === next) return
    this.delayMs = next
    if (
      this.playlist
        ? this.playlist.running || this.timeline?.running
        : this.timeline?.running && (!this.finished || this.queued)
    )
      this.reschedule()
  }

  supportsOutputSelection(): boolean {
    return !this.disposed && this.output.supported(this.context)
  }

  async selectOutput(): Promise<string> {
    return this.route(false)
  }

  async useDefaultOutput(): Promise<void> {
    await this.route(true)
  }

  private async route(useDefault: boolean): Promise<string> {
    const context = this.context
    if (!context || !this.active) throw new Error('请先启用本机播放')
    if (!this.supportsOutputSelection()) throw new Error('请在系统声音设置中选择输出设备')
    if (this.routing) throw new Error('已在选择输出设备')
    this.routing = true
    try {
      const choice = useDefault ? { deviceId: '', label: DEFAULT_OUTPUT } : await this.output.choose()
      if (context !== this.context) throw new Error()
      await this.output.route(context, choice.deviceId)
      if (context !== this.context) throw new Error()
      this.outputLabel = choice.label
      if (this.voice || this.queued) this.reschedule()
      this.report(this.status.phase, this.status.driftMs, this.status.error)
      return choice.label
    } catch (error) {
      if (context !== this.context) throw new Error('播放已停止')
      if (error instanceof Error && ['AbortError', 'NotAllowedError'].includes(error.name)) {
        throw new Error('已取消或未获准切换输出设备')
      }
      throw new Error('无法切换输出，请在系统声音设置中选择设备')
    } finally {
      if (context === this.context) this.routing = false
    }
  }

  private audibleTime(context: AudioContext): number {
    return this.options.clock.now() + outputLatencySeconds(context) * 1000 - this.delayMs
  }

  private reschedule(): void {
    this.stopVoices()
    this.render()
  }

  /** Reconcile asynchronously resolved slots against the latest room snapshot. */
  private render(): void {
    this.followCue()
    const { context, timeline, gain } = this
    if (!this.active || !context || !gain || context.state !== 'running') return
    if (!timeline?.trackId) return this.report('idle')
    if (timeline.running && !this.scheduleError) this.playback?.setPlaying(true)
    // A phone may reconnect with an arbitrary wall clock. Wait for the first
    // timestamp before requesting a distant PCM block or scheduling a start.
    if (timeline.running && this.options.waitForClock && !this.options.clock.stats().samples)
      return this.report('loading')
    // Even a stalled source or an early ended callback must leave a way to
    // reach the next local boundary while the server is on another track.
    if (this.playlist && timeline.running && !this.timer)
      this.timer = setInterval(() => this.correct(), TICK_MS)
    // A second promotion can arrive before the local end of the first file.
    // Keep both sources intact; resume loading once a slot is actually free.
    if (this.tails.length >= 2) return this.report(timeline.running ? 'loading' : 'playing')

    const current = this.cache.ensure(
      'current',
      context,
      timeline.segmented ? positionAt(timeline, this.audibleTime(context)) : 0,
    )
    if (current.phase === 'error') return this.report('error', null, current.error)
    if (this.scheduleError) return this.report('error', null, this.scheduleError)
    if (timeline.running && !this.finished && !this.voice && !this.queued && current.phase === 'ready') {
      try {
        this.voice = this.startVoice(
          context,
          gain,
          current.media,
          timeline,
          this.audibleTime(context),
          this.tails[this.tails.length - 1],
        )
      } catch {
        this.scheduleError = '播放失败，请重新启用本机播放'
        this.cache.failStream('current', this.scheduleError)
        return this.report('error', null, this.scheduleError)
      }
    }

    this.planNext(context, gain, timeline)
    if ((this.voice || this.queued) && !this.timer)
      this.timer = setInterval(() => this.correct(), TICK_MS)
    if (current.phase === 'loading') return this.report('loading')
    const source = this.voice ?? this.queued ?? this.tails[this.tails.length - 1]
    if (!source) return this.report('ready')
    if (source instanceof PcmVoice && source.buffering) return this.report('loading')
    this.report(context.currentTime < source.startTime ? 'scheduled' : 'playing')
  }

  private planNext(context: AudioContext, gain: GainNode, timeline: AudioTimeline): void {
    const next = this.next
    if (
      !next ||
      !timeline.trackId ||
      !timeline.running ||
      this.queued ||
      this.tails.length ||
      this.nextFinished ||
      this.preloadError
    )
      return
    const now = this.audibleTime(context)
    if (timeline.durationMs - positionAt(timeline, now) > PRELOAD_MS) return
    const upcoming = this.cache.ensure('next', context)
    if (upcoming.phase === 'error' && upcoming.kind === 'transfer') {
      this.scheduleRetry(context, timeline)
      return
    }
    if (upcoming.phase !== 'ready' || this.cache.get('current')?.phase !== 'ready') return
    try {
      this.queued = this.startVoice(
        context,
        gain,
        upcoming.media,
        { anchorMs: trackEndAt(timeline), positionMs: 0, durationMs: next.durationMs },
        now,
        this.voice,
      )
    } catch {
      this.preloadError = '下一首排程失败，请重试预载'
      this.cache.failStream('next', this.preloadError)
    }
  }

  private startVoice(
    context: AudioContext,
    gain: GainNode,
    media: AudioBuffer | StreamAsset | PcmAsset,
    track: Placement,
    nowMs: number,
    previous?: ScheduledVoice,
  ): ScheduledVoice | undefined {
    if (media instanceof StreamAsset || media instanceof PcmAsset) {
      const options = {
        context,
        output: gain,
        track,
        nowMs,
        previous,
        ended: this.ended,
        failed: this.streamFailed,
      }
      return media instanceof PcmAsset
        ? PcmVoice.start({ ...options, asset: media })
        : StreamVoice.start({ ...options, asset: media })
    }
    return Voice.start(context, gain, media, track, nowMs, previous, this.ended)
  }

  private readonly streamFailed = (source: ScheduledVoice, message: string): void => {
    if (source === this.voice) {
      this.stopVoices()
      this.cache.failStream('current', message)
    } else if (source === this.queued) {
      this.stopQueued()
      this.cache.failStream('next', message)
    } else if (this.tails.includes(source)) {
      this.ended(source)
      return
    } else return
    this.render()
  }

  private readonly ended = (source: ScheduledVoice): void => {
    if (this.lastMeasurement?.source === source) this.lastMeasurement = undefined
    if (source === this.voice) {
      this.cancelRetry()
      this.voice = undefined
      this.finished = true
    } else if (this.tails.includes(source)) this.tails = this.tails.filter((tail) => tail !== source)
    else if (source === this.queued) {
      this.queued = undefined
      this.nextFinished = true
    } else return
    source.stop()
    if (!this.voice && !this.queued) this.stopTimer()
    // Completion only retires a node. The clock, never a callback count,
    // determines whether a local promotion is due.
    this.render()
  }

  private correct(): void {
    if (this.followCue()) return this.render()
    const { context, voice, queued, timeline, gain } = this
    if (!context || !timeline?.running || !gain || context.state !== 'running') return
    const time = context.currentTime
    if (voice instanceof PcmVoice) voice.refresh()
    if (queued instanceof PcmVoice) queued.refresh()
    // A late host snapshot or an uncalibrated first clock can leave only
    // the next node active. A large correction must invalidate both slots.
    const source = queued && (!voice || time >= queued.startTime) ? queued : voice
    if (!source) return
    const pending = time < source.startTime
    const zero = source === queued ? trackEndAt(timeline) : timeline.anchorMs - timeline.positionMs
    const desired = this.audibleTime(context) - zero
    const driftMs = source.position(time) - desired
    if (!pending && source instanceof StreamVoice) {
      // Never tear down a Range request just because its media clock stalled.
      // Re-anchor only if the room clock itself moved, otherwise seek in place.
      if (Math.abs(source.expected(time) - desired) >= HARD_DRIFT_MS) return this.reschedule()
      if (!queued) this.planNext(context, gain, timeline)
      if (source.buffering) {
        source.retryWhileLocked(time)
        return this.report('loading')
      }
      source.adjust(desired, driftMs, time)
      if (this.voice === source || this.queued === source) this.report('playing', Math.round(driftMs))
      return
    }
    // Output latency and currentTime can be updated on different render
    // ticks. Confirm an intermediate jump before cutting off audible audio.
    const previous = this.lastMeasurement?.source === source ? this.lastMeasurement : undefined
    const boundaryMs =
      queued && source === voice ? (queued.startTime - time) * 1000 + desired - timeline.durationMs : 0
    this.lastMeasurement = { source, driftMs, boundaryMs }
    const confirmed = previous && previous.driftMs * Math.sign(driftMs) >= HARD_DRIFT_MS
    const tolerance = pending
      ? !queued && !this.tails.length
        ? SOFT_DRIFT_MS
        : HARD_DRIFT_MS
      : confirmed
        ? HARD_DRIFT_MS
        : 2 * HARD_DRIFT_MS
    if (Math.abs(driftMs) >= tolerance) {
      this.reschedule()
      return
    }
    if (source instanceof PcmVoice && source.buffering) return this.report('loading')
    if (pending) {
      if (this.status.phase === 'loading') this.report('scheduled')
      return
    }
    if (!queued || source === queued) {
      source.setRate(Math.abs(driftMs) < SOFT_DRIFT_MS ? 1 : 1 - driftMs / 3000, time)
      if (!queued) this.planNext(context, gain, timeline)
    } else if (
      !(queued instanceof StreamVoice) &&
      queued.startTime - time > 1 &&
      previous &&
      Math.abs(boundaryMs) >= 15 &&
      previous.boundaryMs * Math.sign(boundaryMs) >= 15
    ) {
      // During a long preload the hardware clock can drift again. Trim the
      // playing rate and move only the still-silent successor with its end.
      const target = time + (timeline.durationMs - desired) / 1000
      const boundary = source.joinAt(time, target)
      if (Math.abs(boundary - queued.startTime) > 0.000001) {
        this.stopQueued()
        this.planNext(context, gain, timeline)
      }
    }
    this.report('playing', Math.round(driftMs))
  }

  private stopTimer(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** Web Audio can finish before the last PCM packet reaches the speakers.
   * Keep the native path alive just for its reported lead and route offsets,
   * with a little room for the final packet and render quantum. */
  private drainOutput(): void {
    if (!this.playlist || !this.context || (!this.voice && !this.finished)) return
    const lead = nativeLatency(this.context)
    if (!lead) return
    const info = nativeInfo()
    const tail = info?.tailMs ?? (info?.outputs ? 5015 : 0)
    clearTimeout(this.drainTimer)
    this.drainTimer = setTimeout(
      () => {
        this.drainTimer = undefined
        this.report(this.status.phase, this.status.driftMs, this.status.error)
      },
      Math.ceil(lead * 1000) + tail + 100,
    )
  }

  private stopQueued(): void {
    this.cancelRetry()
    this.queued?.stop()
    this.queued = undefined
    if (!this.voice) this.stopTimer()
    this.nextFinished = false
    this.preloadError = undefined
  }

  private stopVoices(discontinuity = false): void {
    const draining = this.drainTimer !== undefined
    if (draining) {
      clearTimeout(this.drainTimer)
      this.drainTimer = undefined
    }
    if (discontinuity && this.playlist && this.context && nativeLatency(this.context)) {
      // Stop packets already queued on a delayed device when seeking or
      // jumping. Android keeps its foreground grant during this handoff.
      this.playback?.setPlaying(false, true)
      this.playback?.setPlaying(true)
    } else if (draining) this.playback?.setPlaying(false)
    this.lastMeasurement = undefined
    this.stopTimer()
    this.stopQueued()
    this.voice?.stop()
    for (const tail of this.tails) tail.stop()
    this.tails = []
    this.voice = undefined
    this.finished = false
    this.scheduleError = undefined
  }

  private preloadStatus(): PreloadStatus | null {
    if (!this.active || !this.next || this.interrupted) return null
    const { trackId } = this.next
    const entry = this.cache.get('next')
    if (this.preloadError) return { trackId, phase: 'error', error: this.preloadError }
    if (this.queued instanceof PcmVoice && this.queued.buffering) return { trackId, phase: 'loading' }
    if (this.queued) return { trackId, phase: 'scheduled' }
    if (entry?.phase === 'error') {
      return {
        trackId,
        phase: 'error',
        error: entry.error,
        retryScheduled: this.retryTimer !== undefined,
      }
    }
    return { trackId, phase: entry?.phase ?? 'waiting' }
  }

  private report(
    phase: PlayerStatus['phase'],
    driftMs: number | null = null,
    error: string | null = null,
  ): void {
    if (this.disposed) return
    const { status, outputLabel } = this
    this.playback?.setPlaying(
      (!!this.timeline?.running && (phase !== 'error' || this.interrupted)) ||
        this.tails.length > 0 ||
        this.drainTimer !== undefined,
      this.networkHold ||
        (this.active &&
          !!this.timeline?.trackId &&
          !this.timeline.running &&
          this.timeline.positionMs < this.timeline.durationMs &&
          phase !== 'error'),
    )
    const preload = this.preloadStatus()
    const current = this.cache.get('current')
    const renderer =
      current?.phase === 'ready'
        ? current.media instanceof PcmAsset
          ? current.media.format
          : current.media instanceof StreamAsset
            ? 'native'
            : 'buffer'
        : undefined
    if (
      status.phase === phase &&
      status.driftMs === driftMs &&
      status.error === error &&
      status.outputLabel === outputLabel &&
      status.renderer === renderer &&
      status.preload?.phase === preload?.phase &&
      status.preload?.trackId === preload?.trackId &&
      status.preload?.retryScheduled === preload?.retryScheduled &&
      status.preload?.error === preload?.error
    )
      return
    this.status = { phase, error, driftMs, outputLabel, preload, renderer }
    this.options.onChange({ ...this.status, preload: preload && { ...preload } })
  }
}
