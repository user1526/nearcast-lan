import { ensureActive } from '../cancel.ts'
import { observeSink, liveLeadMs } from '../audio/native-sink.ts'
import { fastLiveBuffer, liveDelayForOutput, musicBuffer } from '../../shared/timing.ts'
import { liveRange, LIVE_HISTORY_MS, LIVE_LEAD_MS, SCREEN_AUDIO_MAX } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { PlaybackOutput, playbackPaused } from '../audio/playback-session.ts'
import { renderContext } from '../audio/render-context.ts'
import { LiveCapture } from './capture.ts'
import { LivePlayout } from './playout.ts'
import { browserLivePlatform, closeContext, waitFor, type LivePlatform } from './runtime.ts'

export interface LiveEngineOptions {
  now: () => number
  onFrame: (id: string, pcm: Uint8Array) => void
  onEnded: (id: string) => void
  onListeningEnded?: (id: string) => void
  onInterruption?: (interrupted: boolean) => void
  onError: (message: string) => void
  platform?: LivePlatform
}

interface Listener {
  monitor: boolean
  music: boolean
  scheduled?: boolean
  screenDelay?: number
  audio: LivePlayout
  cancel: AbortController
  ready: Promise<void>
}

/** Room transport and publishing decisions belong to the controller. */
export class LiveEngine {
  private readonly options: LiveEngineOptions
  private readonly platform: LivePlatform
  private readonly captures = new Map<string, LiveCapture>()
  private readonly listeners = new Map<string, Listener>()
  private output?: AudioContext
  private playback?: PlaybackOutput
  private interrupted = false
  private delayMs = 0
  private musicExtra = 0
  private fastExtra?: number
  private readonly stopObserver: () => void
  private disposed = false

  constructor(options: LiveEngineOptions) {
    this.options = options
    this.platform = options.platform ?? browserLivePlatform
    let previous = liveLeadMs()
    this.stopObserver = observeSink(() => {
      const next = liveLeadMs()
      if (next === previous) return
      previous = next
      if (this.listeners.size)
        queueMicrotask(() => {
          if (!this.disposed && this.listeners.size) this.retime()
        })
    })
  }

  canCapture(): boolean {
    return !this.disposed && this.platform.canCapture()
  }

  async capture(id: string, music = false): Promise<void> {
    if (!this.canCapture()) throw new Error('请在本机或可信 HTTPS 页面使用支持共享标签页声音的浏览器。')
    if (this.captures.has(id)) throw new Error('此声音来源已打开。')
    const session = new LiveCapture(this.platform, {
      frame: (pcm) => {
        if (this.captures.get(id) === session) this.options.onFrame(id, pcm)
      },
      ended: (message) => {
        if (this.captures.get(id) !== session) return
        this.stopCapture(id)
        this.options.onEnded(id)
        if (message) this.options.onError(message)
      },
    })
    this.captures.set(id, session)
    try {
      await session.start(music)
      if (this.captures.get(id) !== session) throw new DOMException('已取消共享', 'AbortError')
    } catch (error) {
      if (this.captures.get(id) === session) this.stopCapture(id)
      if (error instanceof Error && !(error instanceof DOMException)) throw error
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new Error('无法启动应用声音采集，请确认浏览器支持并重试。')
    }
  }

  stopCapture(id: string): void {
    const session = this.captures.get(id)
    this.captures.delete(id)
    session?.stop()
  }

  async listen(id: string, monitor = false, music = false): Promise<void> {
    if (this.disposed) throw new Error('实时声音已关闭。')
    const active = this.listeners.get(id)
    if (active) return active.ready
    let listener: Listener | undefined
    try {
      const context = (this.output ??= renderContext((options) => this.platform.createContext(options)))
      const cancel = new AbortController()
      this.playback ??= new PlaybackOutput(context, () => this.wake(), 'live')
      const audio = new LivePlayout(context, this.playback.destination)
      listener = { audio, cancel, monitor, music, ready: this.unlock(context, cancel.signal) }
      this.listeners.set(id, listener)
      await listener.ready
    } catch (error) {
      if (listener && this.listeners.get(id) === listener) this.stopListening(id)
      this.releaseOutput()
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new Error('无法开启实时收听，请重新点击并确认浏览器允许播放声音。')
    }
  }

  private async unlock(context: AudioContext, signal: AbortSignal): Promise<void> {
    await waitFor(context.resume(), signal, 5000)
    ensureActive(signal)
    if (context.state !== 'running') throw new Error('浏览器暂停了声音。')
    context.onstatechange = () => {
      if (this.output !== context) return
      if (context.state === 'running') return this.recovered()
      if (context.state !== 'closed') {
        if (this.interrupted) return
        this.interrupted = true
        this.flush()
        this.options.onInterruption?.(true)
        this.wake()
        return
      }
      for (const id of this.listeners.keys()) {
        this.stopListening(id)
        this.options.onListeningEnded?.(id)
      }
      this.options.onError('系统中断了实时声音，请重新点击收听。')
    }
  }

  private recovered() {
    if (!this.interrupted) return
    this.interrupted = false
    this.options.onInterruption?.(false)
  }

  wake() {
    const context = this.output
    if (!context || !this.listeners.size || context.state === 'closed' || playbackPaused()) return
    this.playback?.updatePlayback()
    if (context.state === 'running') return this.recovered()
    void context
      .resume()
      .then(() => {
        if (this.output === context && context.state === 'running') this.recovered()
      })
      .catch(() => {})
  }

  flush(onlyPaired = false) {
    if (
      nativeEdition &&
      (!onlyPaired || [...this.listeners.values()].some((item) => item.screenDelay !== undefined))
    )
      this.playback?.flushNative()
    for (const listener of this.listeners.values()) {
      if (!onlyPaired || listener.screenDelay !== undefined) listener.audio.clear()
    }
  }

  private releaseOutput(): void {
    if (this.listeners.size) return
    this.interrupted = false
    this.playback?.dispose()
    this.playback = undefined
    closeContext(this.output)
    this.output = undefined
  }

  stopListening(id: string): void {
    const listener = this.listeners.get(id)
    if (!listener) return
    this.listeners.delete(id)
    listener.cancel.abort()
    listener.audio.dispose()
    // Queued PCM was already mixed. Discard it without closing a different
    // speaker bus or losing Android's foreground playback permission.
    if (nativeEdition && listener.scheduled && this.listeners.size) this.playback?.flushNative()
    this.releaseOutput()
  }

  receive(id: string, playAtMs: number, pcm: Uint8Array) {
    const listener = this.listeners.get(id)
    if (!listener) return
    try {
      const accepted = listener.audio.push(
        playAtMs,
        pcm,
        this.options.now(),
        this.effectiveDelay(listener),
      )
      if (accepted) listener.scheduled = true
      return accepted
    } catch {
      this.stopListening(id)
      this.options.onListeningEnded?.(id)
      this.options.onError('实时音频排程失败，请重新点击收听。')
    }
  }

  setVolume(id: string, value: number): void {
    this.listeners.get(id)?.audio.setVolume(value)
  }

  private effectiveDelay(listener?: Listener) {
    if (listener?.music) return musicBuffer(liveLeadMs(), this.musicExtra) - LIVE_LEAD_MS
    if (
      nativeEdition &&
      this.fastExtra !== undefined &&
      listener &&
      !listener.monitor &&
      listener.screenDelay === undefined
    )
      return fastLiveBuffer(liveLeadMs(), this.fastExtra) - LIVE_LEAD_MS
    if (nativeEdition) return liveDelayForOutput(listener?.screenDelay ?? this.delayMs, liveLeadMs())
    return listener?.screenDelay ?? liveDelayForOutput(this.delayMs, liveLeadMs())
  }

  bufferMs(id: string) {
    const delay = this.effectiveDelay(this.listeners.get(id))
    return Math.min(LIVE_HISTORY_MS, LIVE_LEAD_MS + delay)
  }

  setTrackDelay(id: string, ms?: number) {
    const listener = this.listeners.get(id)
    if (!listener || listener.music || (ms !== undefined && !Number.isFinite(ms))) return
    const screenDelay =
      ms === undefined
        ? undefined
        : Math.max(nativeEdition ? -LIVE_LEAD_MS : 0, Math.min(SCREEN_AUDIO_MAX, ms))
    const previous = this.effectiveDelay(listener)
    listener.screenDelay = screenDelay
    const next = this.effectiveDelay(listener)
    if (previous === next) return
    try {
      listener.audio.retime(this.options.now(), next, nativeEdition)
    } catch {
      this.stopListening(id)
      this.options.onListeningEnded?.(id)
      this.options.onError('无法重新排程配套声音，请重新点击收听。')
    }
  }
  setDelay(ms: number): void {
    if (!Number.isFinite(ms) || this.disposed) return
    const delay = Math.min(liveRange.max, Math.max(liveRange.min, ms))
    if (delay === this.delayMs) return
    this.delayMs = delay
    this.retime('standard')
  }

  setFast(extraMs?: number) {
    if (!nativeEdition || this.disposed || extraMs === this.fastExtra) return
    this.fastExtra = extraMs
    // This is a user seek for the independent sources only. A native bus
    // flush would also discard the already mixed picture and monitor audio.
    this.retime('fast')
  }

  setMusicDelay(ms: number) {
    if (this.disposed || this.musicExtra === ms) return
    this.musicExtra = ms
    this.retime('music')
  }

  retime(change: 'clock' | 'standard' | 'fast' | 'music' = 'clock') {
    const now = this.options.now()
    for (const [id, listener] of this.listeners) {
      if (change !== 'clock' && (change === 'music') !== listener.music) continue
      if (change !== 'clock' && listener.screenDelay !== undefined) continue
      if (change === 'fast' && listener.monitor) continue
      if (change === 'standard' && this.fastExtra !== undefined && !listener.monitor) continue
      try {
        listener.audio.retime(now, this.effectiveDelay(listener), nativeEdition && change !== 'clock')
      } catch {
        this.stopListening(id)
        this.options.onListeningEnded?.(id)
        this.options.onError('无法调整实时声音延迟，请重新点击收听。')
      }
    }
  }

  reset(): void {
    for (const id of this.captures.keys()) this.stopCapture(id)
    for (const id of this.listeners.keys()) this.stopListening(id)
  }

  dispose(): void {
    this.disposed = true
    this.stopObserver()
    this.reset()
  }
}
