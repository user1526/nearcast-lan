import type { MovieRole, MovieState } from '../../shared/cinema.ts'
import { MOVIE_STEP, needsMoviePreroll, readMovie } from '../../shared/cinema.ts'
import type { RoomClock } from '../audio/clock.ts'
import { browserAudio, nativeInfo, postNative, type NativeEvent } from '../native.ts'
import { BrowserMovieOutput } from './browser-output.ts'

type Queued = { positionMs: number; at: number; pcm: Uint8Array }

// A selected channel is mapped exactly once. Leave both copies identical so a
// mono phone and a stereo Bluetooth amplifier reproduce the same selected side.
export function routeMovie(pcm: Uint8Array, role: MovieRole) {
  if (role === 'stereo') return pcm
  const selected = pcm.slice()
  for (let i = 0; i < selected.length; i += 4) {
    const from = i + (role === 'right' ? 2 : 0)
    const to = i + (role === 'right' ? 0 : 2)
    selected[to] = selected[from]!
    selected[to + 1] = selected[from + 1]!
  }
  return selected
}

/** Keep a bounded audio-only window upstream of the short OS output queue.
 * Drain on packets too: a screen-off WebView can clamp interval timers. */
export class CinemaOutput {
  private readonly clock: RoomClock
  private readonly changed: () => void
  private readonly problem: (message: string) => void
  private phase: 'closed' | 'opening' | 'active' = 'closed'
  private web?: BrowserMovieOutput
  private watchdog?: ReturnType<typeof setTimeout>
  private timer?: ReturnType<typeof setInterval>
  private frames: Queued[] = []
  private watermark = -1
  private seq = 0
  private epoch = -1
  private correction = 0
  private channel: MovieRole = 'stereo'
  private offset?: number
  private lastInput = 0
  private stoppedLocally = false
  private late = false
  private joinedAt = 0
  private awaitingPreroll = false
  private readonly status: () => void
  private onStart?: () => void
  private movie?: MovieState
  private waitingForPlay?: boolean
  sent = 0
  lost = 0
  constructor(
    clock: RoomClock,
    changed: () => void,
    problem: (message: string) => void,
    status: () => void = () => {},
  ) {
    this.clock = clock
    this.changed = changed
    this.problem = problem
    this.status = status
  }
  get isOpen() {
    return this.phase !== 'closed'
  }
  get ready() {
    return this.phase === 'active'
  }
  get paused() {
    return this.stoppedLocally
  }
  private get maxFrames() {
    // Usually 336 frames. Only long, positive per-route delays need extra
    // history to refill the native mixer after a calibration change.
    return 336 + Math.ceil(Math.max(0, (nativeInfo()?.tailMs ?? 0) - 1000) / MOVIE_STEP)
  }
  get hold() {
    return this.stoppedLocally ? ('paused' as const) : this.late ? ('late' as const) : undefined
  }
  get waiting() {
    return this.movie?.running && this.ready && !this.stoppedLocally && (!this.lastInput || this.late)
  }
  open(start: () => void) {
    if (this.phase !== 'closed') return
    if (browserAudio()) {
      this.phase = 'opening'
      this.onStart = start
      this.watchdog = setTimeout(() => this.problem('浏览器没有启动声音，请允许播放后重试'), 6500)
      this.changed()
      try {
        const web = (this.web = new BrowserMovieOutput())
        void web
          .open((paused) => {
            if (this.web === web) this.handle({ type: 'action', action: paused ? 'pause' : 'play' })
          })
          .then((paused) => {
            if (this.web === web)
              this.handle({ type: 'active', id: 'cinema', ...(paused && { paused: true as const }) })
          })
          .catch(() => {
            if (this.web === web) this.problem('请允许浏览器播放声音，再点击加入收听')
          })
      } catch {
        this.problem('无法开启浏览器音频，请先检查本机输出')
      }
      return
    }
    const native = nativeInfo()
    if (!native?.enabled || !native.cinemaPcm || native.reconfiguring) {
      this.problem('请在「音频输出」启用新版原生播放，确认音箱已连接。')
      return
    }
    this.phase = 'opening'
    this.onStart = start
    this.watchdog = setTimeout(() => this.problem('观影音频输出未就绪，请重新选择音箱'), 6500)
    this.changed()
    if (!postNative({ type: 'open', id: 'cinema', rate: 48000, channels: 2 }))
      this.problem('无法连接本机音频输出')
  }
  resume() {
    if (this.web) this.web.resume()
    else postNative({ type: 'action', action: 'play' })
  }
  handle(event: NativeEvent) {
    if (!this.isOpen) return
    if (event.type === 'ready') {
      if (this.web) return this.problem('音频输出已改变，请重新加入收听')
      if (nativeInfo()?.reconfiguring) return
      const resume = this.onStart ?? (() => {})
      clearInterval(this.timer)
      this.timer = undefined
      clearTimeout(this.watchdog)
      postNative({ type: 'close', id: 'cinema' })
      this.phase = 'closed'
      this.waitingForPlay = undefined
      this.watermark = -1
      this.offset = undefined
      this.open(resume)
    } else if (event.type === 'active' && event.id === 'cinema' && !this.ready) {
      clearTimeout(this.watchdog)
      this.phase = 'active'
      // Adopt the service's state before the first listen report. Echoing
      // pause here would override Android's resume-after-focus-gain intent.
      if (event.paused) this.stoppedLocally = true
      else if (this.stoppedLocally) postNative({ type: 'action', action: 'pause' })
      const start = this.onStart
      this.onStart = undefined
      start?.()
      this.updateStandby()
      this.drain()
      this.changed()
    } else if (event.type === 'error' && event.id === 'cinema')
      this.problem(event.message || '音箱已断开，请重新收听')
    else if (event.type === 'action') {
      if (event.action === 'stop') return this.problem('已停止本机观影收听')
      this.stoppedLocally = event.action === 'pause'
      this.flush(false)
      this.drain()
      this.status()
      this.changed()
    }
  }
  private updateStandby() {
    if (!this.ready || !this.movie || this.web || nativeInfo()?.platform === 'windows') return
    const waiting = !this.movie.running
    if (this.waitingForPlay === waiting) return
    if (postNative({ type: 'standby', id: 'cinema', waiting })) this.waitingForPlay = waiting
  }
  sync(movie: MovieState, role: MovieRole, audioMs: number) {
    const reset = movie.epoch !== this.epoch
    const changed = movie.running !== this.movie?.running
    this.movie = movie
    this.updateStandby()
    this.epoch = movie.epoch
    if (reset || role !== this.channel || this.correction !== audioMs) {
      if (reset) {
        this.joinedAt = Date.now()
        this.awaitingPreroll = false
      } else if (
        movie.running &&
        !this.awaitingPreroll &&
        !this.hold &&
        this.lastInput &&
        Date.now() - this.lastInput < 520 &&
        audioMs < this.correction &&
        needsMoviePreroll(movie, -audioMs)
      ) {
        // A large negative adjustment can put every frame in the old window
        // in the past. Give the player time to acknowledge and re-prime,
        // once per epoch. A stale link or a local pause must still be reported.
        this.awaitingPreroll = true
        this.joinedAt = Date.now()
      }
      this.channel = role
      this.correction = audioMs
      this.flush(reset)
      this.drain()
    } else if (changed) this.drain()
  }
  receive(bytes: Uint8Array) {
    if (!this.isOpen) return
    const frame = readMovie(bytes, this.movie)
    if (!frame) return
    const prev = this.frames[this.frames.length - 1]
    if (prev && frame.positionMs <= prev.positionMs) return
    if (prev) this.lost += Math.max(0, (frame.positionMs - prev.positionMs) / MOVIE_STEP - 1)
    this.lastInput = Date.now()
    this.frames.push(frame)
    while (this.frames.length > this.maxFrames) this.frames.shift()
    this.drain()
  }
  private drain() {
    if (!this.ready) return
    if (this.movie?.running && !this.stoppedLocally) {
      this.timer ??= setInterval(() => this.drain(), 42)
    } else {
      clearInterval(this.timer)
      this.timer = undefined
    }
    const { wall: local, now, offset } = this.clock.nativeTime()
    const current = this.movie
    const last = this.frames[this.frames.length - 1]
    // A stream with seconds of valid prebuffer is not starving. A stalled
    // side of a stereo pair should be reported only after that buffer runs out.
    const end = current
      ? current.anchorMs + current.durationMs - current.positionMs + this.correction
      : 0
    const starving =
      !!current?.running &&
      !this.stoppedLocally &&
      !nativeInfo()?.reconfiguring &&
      local - this.joinedAt > 1800 &&
      now > current.anchorMs + this.correction + 400 &&
      now < end - 250 &&
      (!last || now > last.at + this.correction + 520)
    if (starving !== this.late) {
      this.late = starving
      this.status()
      this.changed()
    }
    if (!current?.running || !this.frames.length || !this.clock.stats().samples) return
    if (this.offset !== undefined && Math.abs(offset - this.offset) > 65) this.flush(false)
    this.offset = offset
    const tail = nativeInfo()?.tailMs ?? 0
    while (
      this.frames.length > this.maxFrames ||
      (this.frames[0] && this.frames[0].at < now - 5100 - tail)
    )
      this.frames.shift()
    if (this.stoppedLocally || nativeInfo()?.reconfiguring) return
    for (const frame of this.frames) {
      if (frame.positionMs <= this.watermark) continue
      const due = frame.at + this.correction
      if (due > now + 1450) break
      // Keep holes on the media timeline. If one listener missed a packet, the
      // output mixer must not pull its next packet forward to cover the gap.
      if (this.watermark >= 0) this.seq += (frame.positionMs - this.watermark) / MOVIE_STEP - 1
      this.watermark = frame.positionMs
      const seq = this.seq++
      if (due + tail + MOVIE_STEP <= now) continue
      const bytes = routeMovie(frame.pcm, this.channel)
      if (this.web) {
        try {
          if (this.web.send(seq, due - now, bytes)) this.sent++
        } catch {
          this.problem('浏览器音频中断，请重新加入收听')
          return
        }
        continue
      }
      if (
        !postNative({
          type: 'pcm',
          id: 'cinema',
          seq,
          at: Math.round(due + offset),
          pcm: btoa(String.fromCharCode(...bytes)),
        })
      ) {
        this.problem('无法发送观影音频，请检查本机输出')
        return
      }
      this.sent++
    }
  }
  flush(clear = true) {
    if (this.web) this.web.flush()
    else if (this.ready) postNative({ type: 'flush', id: 'cinema' })
    this.watermark = -1
    this.offset = undefined
    if (clear) {
      this.frames = []
      this.lastInput = this.sent = this.lost = 0
    }
  }
  close() {
    clearTimeout(this.watchdog)
    clearInterval(this.timer)
    this.timer = undefined
    if (this.web) {
      this.web.close()
      this.web = undefined
    } else if (this.isOpen) postNative({ type: 'close', id: 'cinema' })
    this.phase = 'closed'
    this.stoppedLocally = false
    this.late = false
    this.onStart = undefined
    this.movie = undefined
    this.waitingForPlay = undefined
    this.epoch = -1
    this.flush()
    this.changed()
  }
}
