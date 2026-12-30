import { ensureActive } from '../cancel.ts'
import { observeVisibility, roomHidden } from '../visibility.ts'
import { MAX_FRAME_BYTES } from '../../shared/media.ts'
import { RELAY_VIDEO_MAX } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { fitScreenFrame, isScreenJpeg } from '../../shared/jpeg.ts'

const INTERVAL_MS = 200
const REQUEST_TIMEOUT_MS = 6_000
const FRAME_TIMEOUT_MS = 15_000

export interface RelayOptions {
  now?: () => number
  token: () => string
  onFrame: (url: string | null) => void
  onError: (message: string) => void
}

interface Sender {
  stream: MediaStream
  video: HTMLVideoElement
  canvas: HTMLCanvasElement
  context: CanvasRenderingContext2D
}

interface RelaySession {
  id: string
  sender?: Sender
  still?: Blob
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
  queue: Array<{ at: number; bytes: Uint8Array<ArrayBuffer> }>
  displayTimer?: ReturnType<typeof setTimeout>
  pendingUrl?: string
  displayedAt?: number
  url?: string
  seq: number
  lastFrame: number
  failures: number
}

class FrameError extends Error {}

async function readFrame(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  const declared = response.headers.get('Content-Length')
  const limit = declared === null ? MAX_FRAME_BYTES : Number(declared)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FRAME_BYTES || !response.body) {
    throw new FrameError('中转画面大小不符合要求。')
  }
  const bytes = new Uint8Array(limit)
  const reader = response.body.getReader()
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (size + value.byteLength > limit) {
        void reader.cancel().catch(() => {})
        throw new FrameError('中转画面超出大小限制。')
      }
      bytes.set(value, size)
      size += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  if (declared !== null && size !== limit) throw new FrameError('中转画面接收不完整。')
  return bytes.subarray(0, size)
}

function makeSender(stream: MediaStream): Sender {
  const video = document.createElement('video')
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new FrameError('浏览器无法编码共享画面，请改用屏幕直连。')
  video.autoplay = true
  video.playsInline = true
  video.muted = true
  video.srcObject = stream
  return { stream, video, canvas, context }
}

async function snapshot(sender: Sender, signal: AbortSignal): Promise<Blob | null> {
  const { stream, video, canvas, context } = sender
  if (stream.getVideoTracks()[0]?.readyState !== 'live') throw new FrameError('画面共享已结束。')
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null
  const { width, height } = fitScreenFrame(video.videoWidth, video.videoHeight)
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  context.drawImage(video, 0, 0, width, height)
  return compressPicture(canvas, signal)
}
export async function compressPicture(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<Blob> {
  for (const quality of [0.76, 0.5, 0.28]) {
    const frame = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality),
    )
    ensureActive(signal)
    if (!frame || frame.type !== 'image/jpeg' || !frame.size)
      throw new FrameError('浏览器无法生成 JPEG 画面。')
    if (frame.size <= MAX_FRAME_BYTES) return frame
  }
  throw new FrameError('单帧过大，请尝试共享较小的窗口。')
}

/** A separately selected, same-origin, video-only transport. Never activated by a failed WebRTC call. */
export class FrameRelay {
  readonly #options: RelayOptions
  #active: RelaySession | null = null
  #endVisibility?: () => void
  #disposed = false
  #delay = nativeEdition ? 3000 : 0
  setDelay(ms: number) {
    this.#delay = Number.isFinite(ms) ? Math.max(0, Math.min(ms, RELAY_VIDEO_MAX)) : 0
    const active = this.#active
    if (active && !active.sender)
      void this.#drain(active).catch(() => this.#fail(active, '浏览器无法展示中转画面。'))
  }

  constructor(options: RelayOptions) {
    this.#options = options
  }

  publish(relayId: string, stream: MediaStream): void {
    this.#start(relayId, stream)
  }
  watch(relayId: string): void {
    this.#start(relayId)
  }

  present(id: string, still: Blob) {
    if (still.type !== 'image/jpeg' || !still.size || still.size > MAX_FRAME_BYTES)
      throw new Error('图片尺寸超出中转限制')
    this.#start(id, undefined, still)
  }

  #start(id: string, stream?: MediaStream, still?: Blob): void {
    if (
      this.#disposed ||
      (this.#active?.id === id && this.#active.sender?.stream === stream && this.#active.still === still)
    )
      return
    this.stop()
    if (!/^[a-z0-9_-]{1,128}$/i.test(id)) return this.#options.onError('无效的画面中转标识。')
    const session: RelaySession = {
      id,
      still,
      controller: new AbortController(),
      seq: 0,
      queue: [],
      lastFrame: performance.now(),
      failures: 0,
    }
    this.#active = session
    if (stream) {
      try {
        const sender = (session.sender = makeSender(stream))
        void sender.video.play().catch(() => this.#fail(session, '无法启动画面中转，请重新选择窗口。'))
      } catch {
        this.#fail(session, '浏览器无法启动画面中转，请改用屏幕直连。')
        return
      }
    }
    if (
      !stream &&
      !still &&
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function'
    ) {
      this.#endVisibility = observeVisibility(() => this.#visibility())
      if (roomHidden()) return
    }
    void this.#tick(session)
  }

  #visibility() {
    const session = this.#active
    if (!session || session.sender || session.still) return
    if (!roomHidden()) {
      session.lastFrame = performance.now()
      void this.#tick(session)
      return
    }
    // Discard compressed history and pending work without tearing down
    // companion audio. An in-flight decoder cannot publish into the new session.
    this.#active = {
      id: session.id,
      url: session.url,
      controller: new AbortController(),
      queue: [],
      seq: 0,
      failures: 0,
      lastFrame: 0,
    }
    session.controller.abort()
    clearTimeout(session.timer)
    clearTimeout(session.displayTimer)
    session.queue = []
    if (session.pendingUrl) {
      URL.revokeObjectURL(session.pendingUrl)
      session.pendingUrl = undefined
    }
  }

  async #tick(session: RelaySession): Promise<void> {
    if (session !== this.#active) return
    let wait = session.still ? 1200 : INTERVAL_MS
    try {
      const frame = session.sender
        ? await snapshot(session.sender, session.controller.signal)
        : session.still
      if (session !== this.#active) return
      const updated = frame !== null && (await this.#request(session, frame))
      if (session !== this.#active) return
      session.failures = 0
      if (updated) session.lastFrame = performance.now()
      else if (performance.now() - session.lastFrame > FRAME_TIMEOUT_MS) {
        throw new FrameError('长时间未收到新画面，请检查共享端后重试。')
      }
    } catch (error) {
      if (session !== this.#active) return
      if (error instanceof FrameError) return this.#fail(session, error.message)
      if (++session.failures >= 3) return this.#fail(session, '画面中转连接失败，请检查房间网络后重试。')
      wait *= 2 ** session.failures
    }
    // At most one encode/request/decode in flight. A slow client skips frames.
    session.timer = setTimeout(() => void this.#tick(session), wait)
  }

  async #request(session: RelaySession, frame?: Blob): Promise<boolean> {
    const token = this.#options.token()
    if (!token) throw new FrameError('房间连接已失效，请重新配对。')
    const stop = session.controller.signal
    const request = new AbortController()
    const abort = () => request.abort()
    const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS)
    stop.addEventListener('abort', abort, { once: true })
    try {
      const path = '/api/screen/' + session.id + (frame ? '' : '?after=' + session.seq)
      const response = await fetch(path, {
        method: frame ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + token,
          'X-Nearcast': '1',
          ...(frame ? { 'Content-Type': 'image/jpeg' } : {}),
        },
        body: frame,
        signal: request.signal,
        mode: 'same-origin',
        // WebKit can send an opaque Origin on non-CORS writes under the page's
        // no-referrer policy. Send the origin only to our fixed same-origin API.
        ...(frame && { referrerPolicy: 'origin' as const }),
        cache: 'no-store',
        redirect: 'error',
      })
      ensureActive(request.signal)
      if (response.status === 204) return !!frame
      if (response.status >= 500 || response.status === 429) throw new Error('Retry')
      if (response.status === 401 || response.status === 403)
        throw new FrameError('无权访问该共享画面。')
      if (response.status === 404 || response.status === 409 || response.status === 410) {
        throw new FrameError('共享画面已结束或已切换，请重新观看。')
      }
      if (frame || response.status !== 200) throw new FrameError('主机未接受画面中转请求。')
      const seq = Number(response.headers.get('X-Frame-Seq'))
      if (
        !Number.isSafeInteger(seq) ||
        seq <= session.seq ||
        response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'image/jpeg'
      ) {
        throw new FrameError('主机返回了无效的画面信息。')
      }
      const bytes = await readFrame(response)
      ensureActive(request.signal)
      if (!isScreenJpeg(bytes)) throw new FrameError('主机返回了无效的 JPEG 画面。')
      const now = this.#options.now?.() ?? Date.now()
      const stamp = Number(response.headers.get('X-Frame-Time'))
      const at =
        Number.isFinite(stamp) && Math.abs(stamp - now) <= (nativeEdition ? RELAY_VIDEO_MAX : 6000)
          ? stamp
          : now
      session.seq = seq
      session.queue.push({ at, bytes })
      // Compressed JPEGs only, at most five frames per second plus one in flight.
      if (session.queue.length > Math.ceil(RELAY_VIDEO_MAX / 200) + 1) session.queue.shift()
      await this.#drain(session)
      return true
    } finally {
      clearTimeout(timeout)
      stop.removeEventListener('abort', abort)
    }
  }

  async #drain(session: RelaySession): Promise<void> {
    if (session !== this.#active || session.pendingUrl) return
    clearTimeout(session.displayTimer)
    const head = session.queue[0]
    if (!head) return
    const now = this.#options.now?.() ?? Date.now()
    const due = now - this.#delay
    if (head.at > due && this.#delay > 0) {
      session.displayTimer = setTimeout(
        () => void this.#drain(session).catch(() => this.#fail(session, '浏览器无法展示中转画面。')),
        Math.min(6200, Math.max(1, head.at - due)),
      )
      return
    }
    // If a user reduces the delay, skip straight to the newest eligible frame.
    let next = head
    if (nativeEdition) {
      const future = session.queue.findIndex((frame) => frame.at > due && this.#delay > 0)
      next = session.queue[(future < 0 ? session.queue.length : future) - 1]!
      // Retain compressed frames (including those already visible) for manual seeks.
      if (session.displayedAt === next.at) {
        if (future > 0)
          session.displayTimer = setTimeout(
            () => void this.#drain(session).catch(() => this.#fail(session, '无法展示中转画面。')),
            Math.min(RELAY_VIDEO_MAX, Math.max(1, session.queue[future]!.at - due)),
          )
        return
      }
    } else {
      session.queue.shift()
      while (session.queue[0] && (session.queue[0].at <= due || !this.#delay))
        next = session.queue.shift()!
    }
    const url = (session.pendingUrl = URL.createObjectURL(
      new Blob([next.bytes], { type: 'image/jpeg' }),
    ))
    const image = new Image()
    image.src = url
    try {
      await image.decode()
      if (session !== this.#active) return
      const old = session.url
      session.displayedAt = next.at
      session.pendingUrl = undefined
      session.url = url
      this.#options.onFrame(url)
      if (old) URL.revokeObjectURL(old)
    } catch {
      throw new FrameError('浏览器无法解码中转画面。')
    } finally {
      if (session.pendingUrl === url) {
        URL.revokeObjectURL(url)
        session.pendingUrl = undefined
      }
    }
    if (session.queue.length) await this.#drain(session)
  }

  #fail(session: RelaySession, message: string): void {
    if (session !== this.#active) return
    this.stop()
    this.#options.onError(message)
  }

  stop(): void {
    this.#endVisibility?.()
    this.#endVisibility = undefined
    const session = this.#active
    if (!session) return
    this.#active = null
    session.controller.abort()
    clearTimeout(session.timer)
    clearTimeout(session.displayTimer)
    session.queue = []
    this.#delay = nativeEdition ? 3000 : 0
    if (session.sender) {
      const { video, canvas } = session.sender
      video.pause()
      video.srcObject = null
      canvas.width = canvas.height = 0
      // The shared MediaStream is owned and closed by ScreenLink.
    }
    if (session.pendingUrl) {
      URL.revokeObjectURL(session.pendingUrl)
      session.pendingUrl = undefined
    }
    if (session.url) {
      URL.revokeObjectURL(session.url)
      if (!this.#disposed) this.#options.onFrame(null)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.stop()
  }
}
