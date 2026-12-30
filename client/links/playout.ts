import { adjustedMs, liveDelayForOutput, timingMax } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
export { timingMax }
const largestDelay = nativeEdition ? 10000 : timingMax.buffer + timingMax.video

/** Receiver-only screen timing. Values are additional milliseconds after native decoding. */
export interface ScreenTiming {
  buffer: number
  audio: number
  video: number
}

export const nativeTiming: ScreenTiming = { buffer: 0, audio: 0, video: 0 }

function clampMs(value: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(0, Math.round(value))) : 0
}

export function restoreTiming(serialized: string | null): ScreenTiming {
  try {
    const value = JSON.parse(serialized ?? 'null')
    return {
      buffer: adjustedMs(value?.buffer, timingMax.buffer),
      audio: adjustedMs(value?.audio, timingMax.audio),
      video: adjustedMs(value?.video, timingMax.video),
    }
  } catch {
    return { ...nativeTiming }
  }
}

export function playoutDelay(timing: ScreenTiming) {
  const common = clampMs(timing.buffer, timingMax.buffer)
  return {
    audio: common + clampMs(timing.audio, timingMax.audio),
    video: common + clampMs(timing.video, timingMax.video),
  }
}

export function nativeVideoDelay(delay: { audio: number; video: number }, leadMs: number) {
  const extra = Math.max(0, leadMs - delay.audio)
  return Math.min(largestDelay, delay.video + extra)
}

// A relay already includes the host's live lead. Only add the part still
// needed by early hardware routes. Apply it to both streams for lip sync.
export function relayReserve(audioMs: number, leadMs: number) {
  return Math.max(0, liveDelayForOutput(0, leadMs) - audioMs)
}

/**
 * Bound total RGBA storage including the visible canvas. Buckets avoid resizing
 * the entire pool on every small adjustment. The video decoder is browser-owned.
 */
export function framePlan(width: number, height: number, delay: number, compact: boolean) {
  const span =
    delay <= 250
      ? 250
      : delay <= 1500
        ? Math.ceil(delay / 500) * 500
        : delay <= 3000
          ? 3000
          : largestDelay
  // Limit the number of retained frames for multi-second delays. Reserve
  // the original sampling rates for the short, interactive settings.
  const fps = span <= 500 ? 30 : span <= 1000 ? 24 : span <= 1500 ? 20 : span <= 3000 ? 15 : 10
  const slots = Math.ceil((span * fps) / 1000) + 2
  const bytes = (compact ? 24 : 48) * 1024 * 1024
  const ratio = Math.min(
    1,
    1280 / Math.max(width, height),
    720 / Math.min(width, height),
    // Allow one temporary surface when moving between frame sizes.
    Math.sqrt(bytes / ((slots + 2) * 4 * width * height)),
  )
  return {
    width: Math.max(1, Math.floor(width * ratio)),
    height: Math.max(1, Math.floor(height * ratio)),
    fps,
    slots,
  }
}

type FramePlan = ReturnType<typeof framePlan>
interface FrameSlot {
  context: CanvasRenderingContext2D
  at: number
}

function drawingContext(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new Error('Canvas unavailable')
  return context
}

/**
 * The original video always keeps the MediaStream attached. When requested,
 * sample its decoded frames, then present the newest due frame on an overlay.
 * Presentation has its own timer so the last frame of a static screen is shown.
 */
export class ScreenVideoBuffer {
  readonly #video: HTMLVideoElement
  readonly #canvas: HTMLCanvasElement
  readonly #compact: boolean
  readonly #onBuffering: (active: boolean) => void
  readonly #onError: () => void
  readonly #queue: FrameSlot[] = []
  readonly #pool: FrameSlot[] = []
  #output?: CanvasRenderingContext2D
  #plan?: FramePlan
  #sourceWidth = 0
  #sourceHeight = 0
  #sampleTicket?: number
  #animationTicket?: number
  #presentation?: ReturnType<typeof setTimeout>
  #delay = 0
  #active = false
  #disposed = false
  #waiting = false
  #lastSlot = -1

  constructor(
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    options: {
      compact: boolean
      onBuffering: (active: boolean) => void
      onError: () => void
    },
  ) {
    this.#video = video
    this.#canvas = canvas
    this.#compact = options.compact
    this.#onBuffering = options.onBuffering
    this.#onError = options.onError
    this.#canvas.hidden = true
  }

  configure(ms: number, visible: boolean): void {
    if (this.#disposed) return
    const delay = clampMs(ms, largestDelay)
    if (!visible || !delay) {
      if (this.#active) this.#stop()
      return
    }
    const changed = delay !== this.#delay
    this.#delay = delay
    if (!this.#active) {
      this.#active = true
      this.#canvas.hidden = false
      this.#buffering(true)
      this.#sample()
    } else if (changed) {
      this.#present()
    }
  }

  #buffering(active: boolean) {
    if (this.#waiting === active) return
    this.#waiting = active
    if (!this.#disposed) this.#onBuffering(active)
  }

  #sample = (): void => {
    if (!this.#active) return
    this.#sampleTicket = this.#animationTicket = undefined
    try {
      const video = this.#video
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
        const plan = framePlan(video.videoWidth, video.videoHeight, this.#delay, this.#compact)
        if (
          !this.#plan ||
          this.#sourceWidth !== video.videoWidth ||
          this.#sourceHeight !== video.videoHeight
        ) {
          this.#releaseSurfaces()
          this.#sourceWidth = video.videoWidth
          this.#sourceHeight = video.videoHeight
          this.#plan = plan
          this.#canvas.width = plan.width
          this.#canvas.height = plan.height
          this.#output = drawingContext(this.#canvas)
          this.#buffering(true)
        } else if (this.#plan.slots !== plan.slots || this.#plan.fps !== plan.fps) {
          this.#retime(plan)
        }
        const now = performance.now()
        const slot = Math.floor((now * plan.fps) / 1000)
        if (slot !== this.#lastSlot && this.#queue.length < plan.slots) {
          this.#lastSlot = slot
          const frame = this.#pool.pop() ?? this.#allocate(plan)
          frame.context.drawImage(video, 0, 0, plan.width, plan.height)
          frame.at = now
          this.#queue.push(frame)
          if (this.#presentation === undefined) this.#present()
        }
      }
      if (!this.#active) return
      if (typeof video.requestVideoFrameCallback === 'function') {
        this.#sampleTicket = video.requestVideoFrameCallback(this.#sample)
      } else {
        this.#animationTicket = requestAnimationFrame(this.#sample)
      }
    } catch {
      this.#failed()
    }
  }

  #allocate(plan: FramePlan): FrameSlot {
    const surface = document.createElement('canvas')
    surface.width = plan.width
    surface.height = plan.height
    return { context: drawingContext(surface), at: 0 }
  }

  // Keep timestamps and the displayed picture across one-second steps. Dropping
  // the queue on a 5 s → 4 s change would otherwise blank the view for 4 s.
  #retime(plan: FramePlan) {
    for (const { context } of this.#pool) context.canvas.width = context.canvas.height = 0
    this.#pool.length = 0
    this.#lastSlot = -1
    let kept = 0
    for (const frame of this.#queue) {
      const slot = Math.floor((frame.at * plan.fps) / 1000)
      if (slot === this.#lastSlot || kept >= plan.slots) {
        frame.context.canvas.width = frame.context.canvas.height = 0
        continue
      }
      this.#lastSlot = slot
      this.#queue[kept++] = frame
    }
    this.#queue.length = kept
    if (this.#canvas.width !== plan.width || this.#canvas.height !== plan.height) {
      // Convert one frame at a time to stay inside the pixel budget.
      for (const frame of this.#queue) {
        const old = frame.context.canvas
        const { context } = this.#allocate(plan)
        context.drawImage(old, 0, 0, plan.width, plan.height)
        old.width = old.height = 0
        frame.context = context
      }
      const { context } = this.#allocate(plan)
      context.drawImage(this.#canvas, 0, 0, plan.width, plan.height)
      this.#canvas.width = plan.width
      this.#canvas.height = plan.height
      this.#output?.drawImage(context.canvas, 0, 0)
      context.canvas.width = context.canvas.height = 0
    }
    this.#plan = plan
  }

  #present = (): void => {
    if (!this.#active) return
    clearTimeout(this.#presentation)
    this.#presentation = undefined
    const cutoff = performance.now() - this.#delay
    let due: FrameSlot | undefined
    while (this.#queue.length && this.#queue[0]!.at <= cutoff) {
      due = this.#queue.shift()!
      this.#pool.push(due)
    }
    if (due && this.#output) {
      try {
        this.#output.drawImage(due.context.canvas, 0, 0)
        this.#buffering(false)
      } catch {
        this.#failed()
        return
      }
    }
    const next = this.#queue[0]
    if (next) {
      const wait = Math.max(1, Math.ceil(next.at + this.#delay - performance.now()))
      this.#presentation = setTimeout(this.#present, wait)
    }
  }

  #releaseSurfaces() {
    clearTimeout(this.#presentation)
    this.#presentation = undefined
    for (const frame of [...this.#pool, ...this.#queue]) {
      frame.context.canvas.width = frame.context.canvas.height = 0
    }
    this.#pool.length = this.#queue.length = 0
    this.#lastSlot = -1
    this.#plan = this.#output = undefined
    this.#canvas.width = this.#canvas.height = 0
  }

  #stop() {
    this.#active = false
    if (this.#sampleTicket !== undefined) this.#video.cancelVideoFrameCallback(this.#sampleTicket)
    if (this.#animationTicket !== undefined) cancelAnimationFrame(this.#animationTicket)
    this.#sampleTicket = this.#animationTicket = undefined
    this.#releaseSurfaces()
    this.#canvas.hidden = true
    this.#buffering(false)
  }

  #failed() {
    this.#stop()
    if (!this.#disposed) this.#onError()
  }

  dispose() {
    this.#disposed = true
    this.#stop()
  }
}
