import { MOVIE_MAX_MS, MOVIE_STEP } from '../../shared/cinema.ts'
import { LIVE_BYTES } from '../../shared/live.ts'
import { type NativeMovieEvent, postNative } from '../native.ts'
import { MovieReadError, openWindowsMovie, type WindowsMovie } from './windows.ts'
import type { RoomClock } from '../audio/clock.ts'

type Frame = { positionMs: number; bytes: Uint8Array }
type SourceHooks = {
  ready: () => void
  primed: () => void
  failed: (message: string) => void
  stalled: (message: string, reason?: 'picture') => void
  cancelled: () => void
}

function videoReady(video: HTMLVideoElement, signal: AbortSignal) {
  if (video.readyState >= 2 && !video.seeking) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      for (const event of ['loadeddata', 'seeked', 'canplay', 'error'])
        video.removeEventListener(event, check)
      signal.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve()
    }
    const cancel = () => finish(new DOMException('已取消', 'AbortError'))
    const check = () => {
      if (video.error) finish(new Error('无法解码视频，请使用可定位的 H.264 / AAC MP4'))
      else if (video.readyState >= 2 && !video.seeking) finish()
    }
    const timer = setTimeout(() => finish(new Error('读取影片超时，请检查磁盘或 NAS 连接')), 20000)
    for (const event of ['loadeddata', 'seeked', 'canplay', 'error'])
      video.addEventListener(event, check)
    signal.addEventListener('abort', cancel, { once: true })
    check()
  })
}

// A source lives on ONE device. Android has its own Surface and decoders.
// Windows keeps the private Blob URL local and decodes audio by file offset.
export class MovieSource {
  private readonly hooks: SourceHooks
  private readonly clock: RoomClock
  private readonly lifetime = new AbortController()
  private work = new AbortController()
  private decoder?: WindowsMovie
  private video?: HTMLVideoElement
  private objectURL?: string
  private loaded = false
  private suspended = false
  private seekId = 0
  private first = 0
  private reserveMs = 0
  private cursor = 0
  private wanted = 0
  private requested = 0
  private reading = false
  private frames: Frame[] = []
  private primed = false
  private timeout?: ReturnType<typeof setTimeout>
  private playTimer?: ReturnType<typeof setTimeout>
  private correctionTimer?: ReturnType<typeof setInterval>
  private expected?: number
  private videoReady = false
  private playing = false
  private lastWall = 0
  private lastCorrection = 0
  private displayLead = 0
  private displaySamples: number[] = []
  // Allow one ordinary 24 fps frame for the first decode. Following seeks
  // use the startup lag observed on this particular video element.
  private startAdvance = 42
  private scheduledAdvance = 42
  private firstFrames: number[] = []
  private frameCallback?: number
  private container?: HTMLElement
  durationMs = 0
  title = ''
  get isWindows() {
    return !!this.video
  }
  get hasData() {
    return this.loaded
  }
  get ready() {
    return this.primed
  }
  get startMs() {
    return this.first
  }
  constructor(hooks: SourceHooks, clock: RoomClock) {
    this.hooks = hooks
    this.clock = clock
  }
  async choose(file?: File) {
    const signal = this.lifetime.signal
    if (!file) {
      if (!postNative({ type: 'cinemaPick' })) this.hooks.failed('请从手机或电视应用中选择影片')
      return
    }
    try {
      this.timeout = setTimeout(() => this.hooks.failed('打开影片超时。请检查磁盘或 NAS 连接。'), 25000)
      const decoder = await openWindowsMovie(file, signal)
      if (signal.aborted) {
        decoder.close()
        return
      }
      clearTimeout(this.timeout)
      this.decoder = decoder
      const video = (this.video = document.createElement('video'))
      video.defaultMuted = video.muted = video.playsInline = video.disablePictureInPicture = true
      video.disableRemotePlayback = true
      video.volume = 0
      video.preload = 'auto'
      video.src = this.objectURL = URL.createObjectURL(file)
      video.addEventListener('volumechange', () => {
        if (!video.muted) video.muted = true
      })
      this.container?.replaceChildren(video)
      await videoReady(video, signal)
      if (signal.aborted) return
      if (
        !Number.isFinite(video.duration) ||
        !video.videoWidth ||
        Math.abs(video.duration * 1000 - decoder.durationMs) > 2000
      )
        throw new Error('影片画面与音轨时长不一致，无法可靠定位')
      video.onerror = () => {
        if (!signal.aborted) this.hooks.failed('影片读入中断，请确认片源仍可访问')
      }
      this.open(file.name, decoder.durationMs)
    } catch (e) {
      if (!signal.aborted) this.hooks.failed(e instanceof Error ? e.message : '无法打开所选影片')
    }
  }
  private open(name: string, durationMs: number) {
    if (this.loaded) return
    if (!Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MOVIE_MAX_MS) {
      this.hooks.failed('影片时长无效或超过 24 小时')
      return
    }
    this.title = name
    this.durationMs = durationMs
    this.loaded = true
    this.hooks.ready()
  }
  attach(element: HTMLElement | undefined) {
    this.container = element
    if (this.video) {
      if (element && this.video.parentNode !== element) element.replaceChildren(this.video)
      else if (!element) this.video.remove()
    }
    this.layout()
  }
  layout = () => {
    if (this.video || !this.loaded) return
    const stage = this.container
    const doc = stage?.ownerDocument
    const rect = doc?.querySelector('dialog[open],.reconnect')
      ? undefined
      : stage?.getBoundingClientRect()
    let clipBottom = 1
    if (doc && !stage?.closest('.movie-large')) {
      for (const overlay of doc.querySelectorAll<HTMLElement>('.tv-guide,.sidebar nav')) {
        const boundary = overlay.getBoundingClientRect()
        if (
          boundary.width > innerWidth * 0.65 &&
          boundary.height > 0 &&
          boundary.bottom >= innerHeight - 2
        ) {
          clipBottom = Math.min(clipBottom, Math.max(0, boundary.top / innerHeight))
        }
      }
    }
    postNative({
      type: 'cinemaRect',
      x: (rect?.left ?? 0) / innerWidth,
      y: (rect?.top ?? 0) / innerHeight,
      width: (rect?.width ?? 0) / innerWidth,
      height: (rect?.height ?? 0) / innerHeight,
      clipBottom,
    })
  }
  handle(event: NativeMovieEvent) {
    if (this.lifetime.signal.aborted || this.video) return
    if (event.type === 'cinemaReady') {
      if (this.loaded) return
      this.reserveMs = event.reserveMs ?? 0
      this.open(event.name, event.durationMs)
    } else if (event.type === 'cinemaError') this.hooks.failed(event.message)
    else if (event.type === 'cinemaCancel') this.hooks.cancelled()
    else if (!this.suspended && event.epoch === this.seekId) {
      if (event.type === 'cinemaStall') this.hooks.stalled(event.message, event.reason)
      if (event.type === 'cinemaPrimed') {
        this.videoReady = true
        this.check()
      }
      if (event.type === 'cinemaFrame') {
        if (event.positionMs !== this.cursor || this.frames.length > 344) return
        const pcm = atob(event.pcm)
        if (pcm.length !== LIVE_BYTES) return
        const bytes = new Uint8Array(LIVE_BYTES)
        for (let i = 0; i < bytes.length; i++) bytes[i] = pcm.charCodeAt(i)
        this.push(bytes)
      }
    }
  }
  private push(bytes: Uint8Array) {
    this.frames.push({ positionMs: this.cursor, bytes })
    this.cursor += MOVIE_STEP
    this.check()
  }
  private check() {
    if (
      this.primed ||
      !this.videoReady ||
      this.cursor < Math.min(this.durationMs, this.first + 960 + this.reserveMs)
    )
      return
    this.primed = true
    clearTimeout(this.timeout)
    this.hooks.primed()
  }
  seek(positionMs: number, recoverPicture = false) {
    this.stopVideo()
    this.suspended = false
    this.work.abort()
    this.work = new AbortController()
    this.seekId++
    this.first =
      this.cursor =
      this.requested =
      this.wanted =
        Math.min(this.durationMs - 1, Math.max(0, Math.round(positionMs)))
    this.frames = []
    this.reading = this.primed = this.videoReady = false
    this.timeout = setTimeout(() => this.hooks.stalled('预读超时。请检查片源和网络后重试。'), 24000)
    const video = this.video
    if (video) {
      const signal = this.work.signal
      video.currentTime = this.first / 1000
      void videoReady(video, signal)
        .then(() => {
          if (!signal.aborted) {
            this.videoReady = true
            this.check()
          }
        })
        .catch(() => {
          if (!signal.aborted) this.hooks.failed('无法定位到所选画面')
        })
    } else {
      this.layout()
      postNative({
        type: 'cinemaSeek',
        epoch: this.seekId,
        positionMs: this.first,
        ...(recoverPicture && { recoverPicture: true }),
      })
    }
    this.read(this.first + 2400 + this.reserveMs)
  }
  // TV can decode extra audio locally without increasing room or speaker delay.
  // Positive separation already uses the shared cache between the audio and
  // picture cursors. Avoid counting that space a second time.
  readForPlayback(until: number, separationMs: number) {
    const extra = Math.max(0, this.reserveMs - Math.max(0, separationMs))
    this.read(until + extra)
  }
  /** Until is exclusive. The source never grows a full-film PCM buffer. */
  read(until: number) {
    if (!this.loaded) return
    const target = Math.min(this.durationMs, Math.ceil(until))
    if (target <= this.wanted && (this.decoder || this.cursor >= this.wanted)) return
    this.wanted = Math.max(target, this.wanted)
    if (this.decoder) {
      if (!this.reading) void this.fill(this.decoder, this.work.signal)
    } else if (
      this.requested + 320 <= target ||
      this.requested === this.first ||
      (target === this.durationMs && this.requested !== target)
    ) {
      if (postNative({ type: 'cinemaRead', epoch: this.seekId, untilMs: target }))
        this.requested = target
    }
  }
  private async fill(decoder: WindowsMovie, signal: AbortSignal) {
    this.reading = true
    try {
      while (this.cursor < this.wanted && !signal.aborted && this.frames.length <= 340) {
        const bytes = await decoder.read(
          this.cursor,
          Math.min(1000, Math.ceil((this.wanted - this.cursor) / MOVIE_STEP) * MOVIE_STEP),
          signal,
        )
        if (signal.aborted) return
        const data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        for (let i = 0; i < data.length; i += LIVE_BYTES) this.push(data.subarray(i, i + LIVE_BYTES))
      }
    } catch (e) {
      if (!signal.aborted) {
        if (e instanceof MovieReadError) this.hooks.stalled(e.message)
        else this.hooks.failed(e instanceof Error ? e.message : '无法继续读取音轨')
      }
    } finally {
      if (!signal.aborted) this.reading = false
    }
  }
  peek() {
    return this.frames[0]
  }
  shift() {
    this.frames.shift()
  }
  get loadedUntil() {
    return this.cursor
  }
  // video.currentTime is the media clock. Decoding and composition can put
  // the frame actually shown several refresh cycles behind it. Measure this
  // separately from the user's picture offset, using the same local clock.
  private observePresentation(video: HTMLVideoElement) {
    if (typeof video.requestVideoFrameCallback !== 'function' || this.frameCallback !== undefined) return
    const frame = (_: number, meta: VideoFrameCallbackMetadata) => {
      if (this.video !== video || this.expected === undefined) return
      this.frameCallback = video.requestVideoFrameCallback(frame)
      if (video.seeking || video.paused || video.ended || !this.playing || video.readyState < 2) return
      const until = meta.expectedDisplayTime - performance.now()
      const mediaMs = meta.mediaTime * 1000 - this.first
      if (mediaMs > 0 && mediaMs <= 480 && this.firstFrames.length < 9 && until >= -60 && until <= 80) {
        const observed = this.clock.now() + until - this.expected - mediaMs
        if (Number.isFinite(observed) && Math.abs(observed) < 150) {
          this.firstFrames.push(observed)
          if (this.firstFrames.length >= 3) {
            const middle = [...this.firstFrames].sort((a, b) => a - b)[
              Math.floor(this.firstFrames.length / 2)
            ]!
            this.startAdvance = Math.max(0, Math.min(105, this.scheduledAdvance + middle * 0.8))
          }
        }
      }
      const lag = (video.currentTime - meta.mediaTime) * 1000 + until * video.playbackRate
      if (!Number.isFinite(lag) || until < -90 || until > 100 || lag < -80 || lag > 180) return
      const recent = this.displaySamples
      recent.push(lag)
      if (recent.length > 9) recent.shift()
      if (recent.length < 3) return
      const median = [...recent].sort((a, b) => a - b)[Math.floor(recent.length / 2)]!
      this.displayLead += Math.max(-5, Math.min(5, (median - this.displayLead) * 0.2))
    }
    this.frameCallback = video.requestVideoFrameCallback(frame)
  }
  play(at: number) {
    this.expected = at
    this.lastCorrection = 0
    this.playing = false
    this.firstFrames = []
    this.scheduledAdvance = this.startAdvance
    this.tick()
    clearInterval(this.correctionTimer)
    this.correctionTimer = setInterval(() => this.tick(), 175)
  }
  adjust(at: number) {
    if (this.expected === undefined) return
    this.expected = at
    this.tick()
  }
  private tick() {
    if (this.expected === undefined) return
    const { now, offset } = this.clock.nativeTime()
    const wall = Math.round(this.expected + offset)
    const video = this.video
    if (!video) {
      if (!this.playing || Math.abs(wall - this.lastWall) > 3) {
        this.lastWall = wall
        this.playing = true
        postNative({ type: 'cinemaPlay', epoch: this.seekId, at: wall })
      }
      return
    }
    const delta = now - this.expected + this.displayLead
    clearTimeout(this.playTimer)
    const untilStart = this.expected - now - this.scheduledAdvance
    if (untilStart > 3) {
      if (!video.paused) video.pause()
      this.playing = false
      this.playTimer = setTimeout(() => this.tick(), untilStart)
      return
    }
    if (delta + this.first >= this.durationMs) return
    const err = delta + this.first - video.currentTime * 1000
    if (!this.playing) {
      this.playing = true
      this.observePresentation(video)
      if (err > 55) video.currentTime = Math.max(0, delta + this.first) / 1000
      const signal = this.work.signal
      void video.play().catch(() => {
        if (!signal.aborted && this.playing) this.hooks.stalled('画面播放被系统暂停，请继续播放')
      })
      this.lastCorrection = now
      return
    }
    if (video.ended) return
    if (video.paused) {
      this.hooks.stalled('画面已被系统暂停。准备好后，请继续播放。')
      return
    }
    if (
      (video.readyState < 2 && err > 400) ||
      (Math.abs(err) > 750 && now - this.lastCorrection < 1600)
    ) {
      this.hooks.stalled('画面缓冲不足，已暂停。请检查 NAS 或磁盘速度后继续。')
      return
    }
    if (Math.abs(err) > 110 && now - this.lastCorrection > 480 && !video.seeking) {
      video.currentTime = Math.max(0, delta + this.first) / 1000
      this.lastCorrection = now
    } else if (!video.seeking) {
      const speed = Math.abs(err) < 12 ? 1 : Math.max(0.97, Math.min(1.03, 1 + err / 1200))
      if (Math.abs(video.playbackRate - speed) > 0.002) video.playbackRate = speed
    }
  }
  private stopVideo() {
    clearTimeout(this.timeout)
    clearTimeout(this.playTimer)
    clearInterval(this.correctionTimer)
    if (this.frameCallback !== undefined) this.video?.cancelVideoFrameCallback?.(this.frameCallback)
    this.frameCallback = undefined
    this.displaySamples = []
    this.expected = undefined
    this.playing = false
    this.video?.pause()
    if (this.video) this.video.playbackRate = 1
  }
  suspend() {
    if (this.suspended) return
    this.suspended = true
    this.stopVideo()
    this.work.abort()
    if (!this.video) postNative({ type: 'cinemaSuspend', epoch: this.seekId })
    this.primed = false
    this.frames = []
    this.seekId++
  }
  close() {
    this.lifetime.abort()
    this.work.abort()
    this.stopVideo()
    this.decoder?.close()
    if (this.video) {
      this.video.onerror = null
      this.video.removeAttribute('src')
      this.video.load()
      this.video.remove()
    } else if (!this.decoder) postNative({ type: 'cinemaClose' })
    if (this.objectURL) URL.revokeObjectURL(this.objectURL)
    this.frames = []
    this.container = undefined
    this.loaded = false
  }
}
