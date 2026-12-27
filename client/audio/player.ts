import {
  PRELOAD_MS,
  getNextTrack,
  positionAt,
  trackEndAt,
  type AudioTimeline,
  type AudioTrack,
} from '../../shared/media.ts'
import type { RoomClock } from './clock.ts'
import { TrackCache } from './cache.ts'
import { browserOutput, type AudioOutputAdapter } from './output.ts'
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

function latencyMs(context: AudioContext): number {
  // Missing estimates are common, especially on mobile Safari.
  const seconds = [context.baseLatency, context.outputLatency].reduce(
    (total, v) => total + (Number.isFinite(v) && v > 0 ? v : 0),
    0,
  )
  return Math.min(seconds * 1000, 2000)
}

function samePlayback(a: AudioTimeline, b: AudioTimeline): boolean {
  return (
    a.trackId === b.trackId &&
    a.durationMs === b.durationMs &&
    !!a.segmented === !!b.segmented &&
    a.running === b.running &&
    a.positionMs === b.positionMs &&
    a.anchorMs === b.anchorMs
  )
}

/** One local renderer for an authoritative room timeline. */
export class SyncPlayer {
  private readonly options: PlayerOptions
  private readonly output: AudioOutputAdapter
  private readonly unsubscribe: () => void
  private readonly cache: TrackCache
  private timeline?: AudioTimeline
  private next: AudioTrack | null = null
  private context?: AudioContext
  private gain?: GainNode
  // 'voice' follows the host. 'queued' may already be playing when the next
  // snapshot arrives. A positive delay can also put a short track entirely
  // behind its host-side end. Keep at most two native slots, including tails.
  private voice?: ScheduledVoice
  private queued?: ScheduledVoice
  private tails: ScheduledVoice[] = []
  private timer?: ReturnType<typeof setInterval>
  private retryTimer?: ReturnType<typeof setTimeout>
  private retryUsed = false
  private enabling?: Promise<void>
  private routing = false
  private active = false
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
      else if (this.timeline?.running) this.render()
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
        context = this.options.createContext?.() ?? new AudioContext({ latencyHint: 'interactive' })
        this.context = context
        this.gain = context.createGain()
        this.gain.gain.value = this.volume
        this.gain.connect(context.destination)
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

  private handleContextState(): void {
    if (!this.active || !this.context) return
    if (this.context.state !== 'running') {
      this.interrupted = true
      this.stopVoices()
      this.report('error', null, '系统暂停了音频，请返回页面并重新启用同播')
    } else if (this.interrupted) {
      this.interrupted = false
      this.render()
    }
  }

  /** Keep the current snapshot for a subsequent user-initiated enable. */
  disable(): void {
    this.active = false
    this.enabling = undefined
    this.interrupted = false
    this.routing = false
    this.retryUsed = false
    this.stopVoices()
    this.cache.clear()
    this.gain?.disconnect()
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
  suspend(): void {
    this.timeline = undefined
    this.next = null
    this.retryUsed = false
    this.stopVoices()
    this.cache.clear()
    if (this.active && this.context?.state === 'running') this.report('idle')
  }

  /** Start a new timeline epoch, for example after connecting to a new host. */
  reset(): void {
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
    const previous = this.timeline
    if (this.disposed || (previous && timeline.revision <= previous.revision)) return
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
        this.stopVoices()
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
    this.render()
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
    const next = clamp(ms, -500, 500)
    if (this.delayMs === next) return
    this.delayMs = next
    if (this.timeline?.running && (!this.finished || this.queued)) this.reschedule()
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
    return this.options.clock.now() + latencyMs(context) - this.delayMs
  }

  private reschedule(): void {
    this.stopVoices()
    this.render()
  }

  /** Reconcile asynchronously resolved slots against the latest room snapshot. */
  private render(): void {
    const { context, timeline, gain } = this
    if (!this.active || !context || !gain || context.state !== 'running') return
    if (!timeline?.trackId) return this.report('idle')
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
          this.tails.at(-1),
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
    const source = this.voice ?? this.queued ?? this.tails.at(-1)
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
    // Completion only retires a node. Never advance the authoritative timeline
    // or recursively generate repeats for arbitrarily short clips.
    this.render()
  }

  private correct(): void {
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
      if (source.buffering) return this.report('loading')
      source.adjust(desired, driftMs, time)
      if (this.voice === source || this.queued === source) this.report('playing', Math.round(driftMs))
      return
    }
    const tolerance = pending && !queued && !this.tails.length ? SOFT_DRIFT_MS : HARD_DRIFT_MS
    if (Math.abs(driftMs) >= tolerance) {
      this.reschedule()
      return
    }
    if (source instanceof PcmVoice && source.buffering) return this.report('loading')
    if (pending) {
      if (this.status.phase === 'loading') this.report('scheduled')
      return
    }
    // Once a successor has an exact context-time start, keep this rate fixed
    // so the two native sources cannot drift apart. Large jumps replan both.
    if (!queued || source === queued) {
      source.setRate(Math.abs(driftMs) < SOFT_DRIFT_MS ? 1 : 1 - driftMs / 3000, time)
      if (!queued) this.planNext(context, gain, timeline)
    }
    this.report('playing', Math.round(driftMs))
  }

  private stopTimer(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  private stopQueued(): void {
    this.cancelRetry()
    this.queued?.stop()
    this.queued = undefined
    if (!this.voice) this.stopTimer()
    this.nextFinished = false
    this.preloadError = undefined
  }

  private stopVoices(): void {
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
