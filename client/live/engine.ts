import { ensureActive } from '../cancel.ts'
import { LiveCapture } from './capture.ts'
import { LivePlayout } from './playout.ts'
import { browserLivePlatform, closeContext, waitFor, type LivePlatform } from './runtime.ts'

export interface LiveEngineOptions {
  now: () => number
  onFrame: (id: string, pcm: Uint8Array) => void
  onEnded: (id: string) => void
  onListeningEnded?: (id: string) => void
  onError: (message: string) => void
  platform?: LivePlatform
}

interface Listener {
  extra?: number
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
  private delayMs = 0
  private disposed = false

  constructor(options: LiveEngineOptions) {
    this.options = options
    this.platform = options.platform ?? browserLivePlatform
  }

  canCapture(): boolean {
    return !this.disposed && this.platform.canCapture()
  }

  async capture(id: string): Promise<void> {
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
      await session.start()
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

  async listen(id: string): Promise<void> {
    if (this.disposed) throw new Error('实时声音已关闭。')
    const active = this.listeners.get(id)
    if (active) return active.ready
    let listener: Listener | undefined
    try {
      const context = (this.output ??= this.platform.createContext({ latencyHint: 'interactive' }))
      const cancel = new AbortController()
      const audio = new LivePlayout(context)
      listener = { audio, cancel, ready: this.unlock(context, cancel.signal) }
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
      if (this.output !== context || context.state === 'running') return
      for (const id of this.listeners.keys()) {
        this.stopListening(id)
        this.options.onListeningEnded?.(id)
      }
      this.options.onError('系统中断了实时声音，请重新点击收听。')
    }
  }

  private releaseOutput(): void {
    if (this.listeners.size) return
    closeContext(this.output)
    this.output = undefined
  }

  stopListening(id: string): void {
    const listener = this.listeners.get(id)
    if (!listener) return
    this.listeners.delete(id)
    listener.cancel.abort()
    listener.audio.dispose()
    this.releaseOutput()
  }

  receive(id: string, playAtMs: number, pcm: Uint8Array): void {
    const listener = this.listeners.get(id)
    if (!listener) return
    try {
      listener.audio.push(playAtMs, pcm, this.options.now(), this.delayMs + (listener.extra ?? 0))
    } catch {
      this.stopListening(id)
      this.options.onListeningEnded?.(id)
      this.options.onError('实时音频排程失败，请重新点击收听。')
    }
  }

  setVolume(id: string, value: number): void {
    this.listeners.get(id)?.audio.setVolume(value)
  }

  setTrackDelay(id: string, ms: number) {
    const listener = this.listeners.get(id)
    if (!listener || !Number.isFinite(ms)) return
    const extra = Math.max(0, Math.min(5500, ms))
    if ((listener.extra ?? 0) === extra) return
    listener.extra = extra
    try {
      listener.audio.retime(this.options.now(), this.delayMs + extra)
    } catch {
      this.stopListening(id)
      this.options.onListeningEnded?.(id)
      this.options.onError('无法重新排程配套声音，请重新点击收听。')
    }
  }
  setDelay(ms: number): void {
    if (!Number.isFinite(ms) || this.disposed) return
    const delay = Math.min(500, Math.max(-500, ms))
    if (delay === this.delayMs) return
    this.delayMs = delay
    const now = this.options.now()
    for (const [id, listener] of this.listeners) {
      try {
        listener.audio.retime(now, delay + (listener.extra ?? 0))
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
    this.reset()
  }
}
