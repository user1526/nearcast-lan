import type { CaptureSource, ScreenSignal } from '../../shared/media.ts'
import { ScreenPeer } from './peer.ts'
import { nativeEdition } from '../../shared/edition.ts'

export interface ScreenStatus {
  phase: 'idle' | 'capturing' | 'sharing' | 'connecting' | 'watching'
  stream: MediaStream | null
  /** Connected viewers of this device's local capture. */
  viewers: number
}

export interface ScreenOptions {
  send: (to: string, signal: ScreenSignal) => void
  onChange: (state: ScreenStatus) => void
  onEnded: () => void
  onError: (message: string) => void
  capture?: CaptureSource
}

export class BrowserCapture implements CaptureSource {
  capture(options: { audio: boolean; fps: number }): Promise<MediaStream> {
    const fps = Number.isFinite(options.fps) ? Math.max(1, Math.min(60, options.fps)) : 30
    if (nativeEdition) {
      const request = {
        video: { frameRate: { ideal: fps, max: fps } },
        audio: options.audio && {
          channelCount: 2,
          echoCancellation: false,
          autoGainControl: false,
          noiseSuppression: false,
          suppressLocalAudioPlayback: true,
          restrictOwnAudio: true,
        },
        windowAudio: 'window',
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'exclude',
      }
      return navigator.mediaDevices.getDisplayMedia(request)
    }
    return navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: fps, max: fps } },
      audio: options.audio,
    })
  }
}

function captureError(error: unknown): Error {
  switch ((error as { name?: string } | null)?.name) {
    case 'AbortError':
    case 'NotAllowedError':
      return new Error('已取消共享或未获授权。请检查浏览器和系统的屏幕录制权限。')
    case 'NotReadableError':
      return new Error('无法读取所选画面，请检查系统的屏幕录制权限，或换一个窗口重试。')
    case 'InvalidStateError':
      return new Error('请切回当前页面，点击按钮开始共享。')
    case 'NotFoundError':
      return new Error('没有可共享的屏幕或窗口。')
    default:
      return new Error('无法开始屏幕共享，请检查浏览器权限并重新选择窗口。')
  }
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop()
}

function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
}

/** Coordinates either one local capture and N outgoing peers, or one viewer. */
export class ScreenLink {
  readonly #options: ScreenOptions
  readonly #peers = new Map<string, ScreenPeer>()
  #capture: MediaStream | null = null
  #capturing = false
  #generation = 0
  #disposed = false

  constructor(options: ScreenOptions) {
    this.#options = options
  }

  canWatch(): boolean {
    return (
      typeof RTCPeerConnection === 'function' &&
      typeof MediaStream === 'function' &&
      typeof globalThis.crypto?.getRandomValues === 'function'
    )
  }

  canCapture(): boolean {
    return (
      !!this.#options.capture ||
      (globalThis.isSecureContext === true &&
        typeof globalThis.navigator?.mediaDevices?.getDisplayMedia === 'function')
    )
  }

  #emit(): void {
    if (this.#disposed) return
    const peers = Array.from(this.#peers.values())
    const viewer = peers[0]
    const phase = this.#capturing
      ? 'capturing'
      : this.#capture
        ? 'sharing'
        : viewer?.connected
          ? 'watching'
          : viewer
            ? 'connecting'
            : 'idle'
    this.#options.onChange({
      phase,
      stream: this.#capture ?? (viewer?.connected ? viewer.incoming : null),
      viewers: this.#capture ? peers.filter((peer) => peer.connected).length : 0,
    })
  }

  /** Call directly from the share button, while user activation is still valid. */
  async start(options: { audio: boolean; fps: number }): Promise<void> {
    if (this.#disposed) throw new Error('屏幕连接已关闭。')
    if (this.#capturing || this.#capture || this.#peers.size) throw new Error('请先结束当前的屏幕会话。')
    if (!this.canCapture()) {
      throw new Error(
        !globalThis.isSecureContext
          ? '请从主机 localhost 或受信任的 HTTPS 地址共享屏幕。'
          : '当前浏览器不支持屏幕共享，请使用桌面浏览器重试。',
      )
    }
    const generation = ++this.#generation
    this.#capturing = true
    this.#emit()
    let stream: MediaStream | undefined
    try {
      stream = await (this.#options.capture ?? new BrowserCapture()).capture(options)
      if (generation !== this.#generation) throw new DOMException('已取消屏幕共享。', 'AbortError')
      const video = stream.getVideoTracks()[0]
      if (video?.readyState !== 'live') throw new DOMException('No video track', 'NotFoundError')
      // Even a custom capture adapter may never send tracks the user didn't request.
      const audio = options.audio ? stream.getAudioTracks()[0] : null
      for (const track of stream.getTracks()) {
        if (track === video || track === audio) continue
        stream.removeTrack(track)
        track.stop()
      }
      video.addEventListener('ended', this.#captureEnded, { once: true })
      this.#capture = stream
    } catch (error) {
      if (stream) stopTracks(stream)
      if (generation !== this.#generation) throw new DOMException('已取消屏幕共享。', 'AbortError')
      throw captureError(error)
    } finally {
      if (generation === this.#generation) {
        this.#capturing = false
        this.#emit()
      }
    }
  }

  #captureEnded = (): void => {
    if (!this.#capture) return
    this.stop()
    this.#options.onEnded()
  }

  watch(ownerId: string): void {
    if (this.#disposed) return
    if (!this.canWatch())
      return this.#options.onError('当前浏览器无法观看直连画面，请分享者改用主机中转。')
    if (!ownerId || this.#capture || this.#capturing) return this.#options.onError('当前无法开始观看。')
    if (this.#peers.has(ownerId)) return
    if (this.#peers.size) this.stop()
    this.#connect(ownerId, newSessionId())
  }

  #connect(id: string, sessionId: string): void {
    try {
      const peer = new ScreenPeer({
        sessionId,
        source: this.#capture,
        send: (signal) => this.#options.send(id, signal),
        changed: () => this.#emit(),
        failed: (message) => {
          this.#remove(id, true)
          this.#options.onError(
            this.#capture ? '有设备无法直连。若多次尝试仍失败，可改用主机中转。' : message,
          )
        },
      })
      this.#peers.set(id, peer)
      this.#emit()
      peer.start()
    } catch {
      this.#remove(id, true)
      this.#options.onError('浏览器无法建立 WebRTC 连接，请检查网络和浏览器设置后重试。')
    }
  }

  receive(from: string, signal: ScreenSignal): void {
    if (this.#disposed || !from) return
    const peer = this.#peers.get(from)
    if (signal.kind === 'watch') {
      if (!this.#capture || peer?.sessionId === signal.sessionId) return
      if (peer) this.#remove(from, false)
      this.#connect(from, signal.sessionId)
      return
    }
    if (!peer || peer.sessionId !== signal.sessionId) return
    if (signal.kind === 'leave') {
      this.removePeer(from)
      if (!this.#capture) this.#options.onError('共享端已关闭连接，如仍在共享请重新观看。')
      return
    }
    peer.receive(signal)
  }

  #remove(id: string, notify: boolean): void {
    const peer = this.#peers.get(id)
    if (!peer) return
    this.#peers.delete(id)
    peer.close(notify)
    this.#emit()
  }

  /** Room membership changed, so there's no need to signal the departing peer. */
  removePeer(id: string): void {
    this.#remove(id, false)
  }

  stop(): void {
    ++this.#generation
    this.#capturing = false
    const capture = this.#capture
    const peers = Array.from(this.#peers.values())
    this.#peers.clear()
    this.#capture = null
    // The owner releases the entire share via screen.stop at the application layer.
    for (const peer of peers) peer.close(!capture && !this.#disposed)
    if (capture) {
      capture.getVideoTracks()[0]?.removeEventListener('ended', this.#captureEnded)
      stopTracks(capture)
    }
    this.#emit()
  }

  dispose(): void {
    this.#disposed = true
    this.stop()
  }
}
