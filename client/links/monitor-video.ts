import { ScreenVideoBuffer } from './playout.ts'

const MAX_MS = 10_000
type Picture = { stamp: number; blob: Blob }
interface Options {
  compact: boolean
  onBuffering: (active: boolean) => void
  onError: () => void
  onTransport: (ms: number) => void
}

// WebRTC captureTime is a best-effort mapping to this performance clock. Some
// WebViews only supply mediaTime (which starts at an unrelated media epoch).
export function captureStamp(now: number, captureTime?: number) {
  return Number.isFinite(captureTime) &&
    captureTime! > 0 &&
    captureTime! <= now &&
    now - captureTime! < 2500
    ? captureTime!
    : now
}

/** Compressed, in-memory scrub window. At most one JPEG encode and one bitmap
 * decode run concurrently. The visible surface doesn't move the source track. */
export class MonitorVideo {
  readonly #video: HTMLVideoElement
  readonly #surface: HTMLCanvasElement
  readonly #options: Options
  readonly #sample = document.createElement('canvas')
  readonly #history: Picture[] = []
  readonly #limit: number
  readonly #interval: number
  #legacy?: ScreenVideoBuffer
  #delay = 0
  #generation = 0
  #bytes = 0
  #next = 0
  #active = false
  #disposed = false
  #waiting = false
  #encoding = false
  #decoding = false
  #shown?: Picture
  #timer?: ReturnType<typeof setTimeout>
  #videoTicket?: number
  #animation?: number
  #lag = 0
  #reportedLag = 0
  #reportAt = 0

  constructor(video: HTMLVideoElement, canvas: HTMLCanvasElement, options: Options) {
    this.#video = video
    this.#surface = canvas
    this.#options = options
    this.#limit = (options.compact ? 18 : 40) * 1024 * 1024
    this.#interval = 1000 / (options.compact ? 20 : 30)
    canvas.hidden = true
  }

  configure(ms: number, visible: boolean) {
    if (this.#disposed) return
    const delay = Number.isFinite(ms) ? Math.max(0, Math.min(ms, MAX_MS)) : 0
    this.#delay = delay
    if (this.#legacy) return this.#legacy.configure(delay, visible)
    if (!visible) {
      if (this.#active) this.#stop()
      return
    }
    if (!this.#active) {
      this.#active = true
      if (typeof createImageBitmap !== 'function' || !this.#sample.toBlob) return this.#fallback()
      this.#listen()
    }
    this.#surface.hidden = !delay
    this.#present()
  }

  #listen() {
    if (this.#video.requestVideoFrameCallback) {
      this.#videoTicket = this.#video.requestVideoFrameCallback((now, meta) =>
        this.#sampleFrame(now, (meta as { captureTime?: number }).captureTime),
      )
    } else this.#animation = requestAnimationFrame((now) => this.#sampleFrame(now))
  }

  #sampleFrame(now: number, captured?: number) {
    if (!this.#active) return
    this.#videoTicket = this.#animation = undefined
    this.#listen()
    const video = this.#video
    if (
      now + 3 < this.#next ||
      this.#encoding ||
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight
    )
      return
    const stamp = captureStamp(now, captured)
    if (stamp < now) {
      this.#lag = this.#lag ? this.#lag * 0.9 + (now - stamp) * 0.1 : now - stamp
      if (now >= this.#reportAt && Math.abs(this.#reportedLag - this.#lag) >= 15) {
        this.#reportAt = now + 1000
        this.#reportedLag = Math.round(this.#lag)
        this.#options.onTransport(this.#reportedLag)
      }
    }
    const previous = this.#history[this.#history.length - 1]
    if (previous && stamp <= previous.stamp) return
    const baseline = Math.max(now - this.#interval / 2, Math.min(this.#next, now))
    this.#next = baseline + this.#interval
    const epoch = this.#generation
    const raw = this.#sample
    try {
      const ratio = Math.min(
        1,
        (this.#options.compact ? 960 : 1280) / Math.max(video.videoWidth, video.videoHeight),
        (this.#options.compact ? 540 : 720) / Math.min(video.videoWidth, video.videoHeight),
      )
      const width = Math.max(1, Math.round(video.videoWidth * ratio))
      const height = Math.max(1, Math.round(video.videoHeight * ratio))
      if (raw.width !== width || raw.height !== height) {
        raw.width = width
        raw.height = height
      }
      const input = raw.getContext('2d', { alpha: false })
      if (!input) return this.#fallback()
      input.drawImage(video, 0, 0, width, height)
      this.#encoding = true
      raw.toBlob(
        (blob) => {
          if (epoch !== this.#generation) return
          this.#encoding = false
          if (!blob?.size || blob.size > this.#limit || blob.type !== 'image/jpeg')
            return this.#fallback()
          this.#history.push({ stamp, blob })
          this.#bytes += blob.size
          // Make a high-entropy desktop use fewer frames, not a shorter timeline.
          this.#next = Math.max(this.#next, now + (blob.size * MAX_MS) / (this.#limit * 0.9))
          while (
            this.#history.length > 1 &&
            (this.#history[1]!.stamp <= stamp - MAX_MS ||
              this.#bytes > this.#limit ||
              this.#history.length > 336)
          ) {
            this.#bytes -= this.#history.shift()!.blob.size
          }
          this.#present()
        },
        'image/jpeg',
        0.8,
      )
    } catch {
      this.#fallback()
    }
  }

  #buffering(value: boolean) {
    if (this.#waiting === value) return
    this.#waiting = value
    if (!this.#disposed) this.#options.onBuffering(value)
  }

  #present = () => {
    clearTimeout(this.#timer)
    if (!this.#active || !this.#delay) return this.#buffering(false)
    if (this.#decoding) return
    const cutoff = performance.now() - this.#delay
    const ahead = this.#history.findIndex((frame) => frame.stamp > cutoff)
    const index = (ahead < 0 ? this.#history.length : ahead) - 1
    const picture = this.#history[index]
    if (!picture || picture === this.#shown) {
      this.#buffering(!picture)
      if (!picture && this.#shown) {
        this.#surface.width = 0
        this.#shown = undefined
      }
      const next = this.#history[index + 1]
      if (next) this.#timer = setTimeout(this.#present, Math.max(1, Math.ceil(next.stamp - cutoff)))
      return
    }
    this.#decoding = true
    const epoch = this.#generation
    const delay = this.#delay
    void createImageBitmap(picture.blob)
      .then((bitmap) => {
        try {
          if (epoch !== this.#generation || this.#delay !== delay) return
          const canvas = this.#surface
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width
            canvas.height = bitmap.height
          }
          const output = canvas.getContext('2d', { alpha: false })
          if (!output) return this.#fallback()
          output.drawImage(bitmap, 0, 0)
          this.#shown = picture
          this.#buffering(false)
        } finally {
          bitmap.close()
        }
      })
      .catch(() => {
        if (epoch === this.#generation) this.#fallback()
      })
      .finally(() => {
        if (epoch !== this.#generation) return
        this.#decoding = false
        this.#present()
      })
  }

  #fallback() {
    this.#stop()
    if (this.#disposed) return
    this.#options.onTransport(0)
    this.#legacy = new ScreenVideoBuffer(this.#video, this.#surface, this.#options)
    this.#legacy.configure(this.#delay, true)
  }

  #stop() {
    this.#generation++
    this.#active = this.#encoding = this.#decoding = false
    if (this.#videoTicket !== undefined) this.#video.cancelVideoFrameCallback(this.#videoTicket)
    if (this.#animation !== undefined) cancelAnimationFrame(this.#animation)
    this.#videoTicket = this.#animation = undefined
    clearTimeout(this.#timer)
    this.#history.length = 0
    this.#bytes = this.#next = 0
    this.#shown = undefined
    this.#sample.width = this.#sample.height = 0
    this.#surface.width = this.#surface.height = 0
    this.#surface.hidden = true
    this.#buffering(false)
  }

  dispose() {
    this.#disposed = true
    this.#legacy?.dispose()
    this.#stop()
  }
}
