import {
  moviePacket,
  moviePosition,
  movieAdvance,
  needsMoviePreroll,
  movieTail,
  MOVIE_ADVANCE,
  MOVIE_ROLES,
  MOVIE_STEP,
  type MovieState,
  type MovieRole,
} from '../../shared/cinema.ts'
import type { Command, RoomState } from '../../shared/protocol.ts'
import type { RoomClock } from '../audio/clock.ts'
import { store } from '../helpers.ts'
import { nativeInfo, observeNative, type NativeEvent } from '../native.ts'
import { roomHidden } from '../visibility.ts'
import { localId } from './id.ts'
import { CinemaOutput } from './output.ts'
import { MovieSource } from './source.ts'

interface Transport {
  clock: RoomClock
  send: (request: Command) => boolean
  packet: (frame: Uint8Array) => boolean
  notify: (message: string) => void
}

const ms = (n: number) => (Number.isFinite(n) ? Math.round(Math.max(-5000, Math.min(5000, n))) : 0)
const stereoPair = (m: MovieState) =>
  (['left', 'right'] as const).every((role) => m.listeners.some((l) => l.role === role && !l.hold))
const lostPair = '左右声道有一侧暂停、掉线或未跟上，影片已暂停。请检查两侧的收听状态后继续。'
const noOutput = '当前没有可用的出声设备，已暂停。请重新加入收听，或让放映端也参与同播。'
type PictureRecovery = {
  phase: 'pausing' | 'reading' | 'starting'
  listeners: MovieState['listeners']
}
export class CinemaController {
  private readonly t: Transport
  private readonly off: () => void
  private readonly listeners = new Set<() => void>()
  private revision = 0
  private movie?: MovieState
  private self?: string
  // The system file picker can outlive Android's background network connection.
  // Bind a local selection to one member until the very first read. Once
  // reading starts, normal movie teardown always applies on disconnection.
  private picker?: { member: string; origin?: string }
  private id?: string
  private element?: HTMLElement
  private published = false
  private pendingPlay = false
  private playRequest?: 'starting' | 'cancelled'
  private admitted = false
  private intent = false
  private lastFrame?: number
  private ticker?: ReturnType<typeof setInterval>
  private timeout?: ReturnType<typeof setTimeout>
  private tune?: ReturnType<typeof setTimeout>
  private report?: string
  private finished = false
  private waitForResume = false
  private recovery?: PictureRecovery
  private lastRecoveryAt = -Infinity
  private pendingSeek?: number
  private onScreen = true
  private deferredSeek?: number
  private adjustment?: { epoch: number; time: number; start: number }
  source?: MovieSource
  readonly output: CinemaOutput
  audioMs: number
  videoMs: number
  role: MovieRole
  issue = ''
  constructor(t: Transport) {
    this.t = t
    const [a, v] = (store.get('native.cinema.sync') ?? '0,0').split(',')
    this.audioMs = ms(Number(a))
    this.videoMs = ms(Number(v))
    const r = store.get('native.cinema.role') as MovieRole
    this.role = MOVIE_ROLES.includes(r) ? r : 'stereo'
    this.output = new CinemaOutput(t.clock, this.change, this.outputFailed, () => this.reportListen())
    this.off = observeNative(this.handle)
  }
  get selecting() {
    return !!this.source && !this.published
  }
  get waitingForPicker() {
    return this.picker !== undefined
  }
  get owns() {
    return !!this.source && this.movie?.ownerId === this.self && this.movie?.id === this.id
  }
  private get busy() {
    return this.pendingSeek !== undefined || this.playRequest !== undefined
  }
  get canPauseStart() {
    return this.recovering || this.pendingPlay || this.playRequest === 'starting'
  }
  get inFlight() {
    return this.busy || this.pendingPlay || this.recovering
  }
  get recovering() {
    return !!this.recovery
  }
  get listening() {
    return this.intent
  }
  get received() {
    return this.admitted
  }
  get staging() {
    return !!this.source && !this.source.ready && !this.finished && !this.waitForResume
  }
  get interrupted() {
    return this.waitForResume
  }
  get casting() {
    return this.owns && this.movie?.running
  }
  get ended() {
    return this.finished
  }
  get isPlaying() {
    return !!this.movie?.running
  }
  get movieRole() {
    return this.owns ? 'stereo' : this.role
  }
  subscribe = (cb: () => void) => {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }
  snapshot = () => this.revision
  private change = () => {
    this.revision++
    for (const cb of this.listeners) cb()
  }
  private warn = (message: string) => {
    this.issue = message
    this.t.notify(message)
    this.change()
  }
  private trackRequest() {
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => {
      this.close()
      this.warn('主机没有确认观影操作，请重新选择影片')
    }, 8500)
  }
  private handle = (event: NativeEvent) => {
    if (event.type === 'action' && event.action !== 'play') this.cancelStart()
    else if (event.type === 'ready' || (event.type === 'error' && event.id === 'cinema'))
      this.cancelRecovery()
    this.output.handle(event)
    if (event.type === 'active' && event.id === 'cinema') this.reportListen()
    if (
      event.type === 'cinemaFrame' ||
      event.type === 'cinemaReady' ||
      event.type === 'cinemaCancel' ||
      event.type === 'cinemaPrimed' ||
      event.type === 'cinemaStall' ||
      event.type === 'cinemaError'
    )
      this.source?.handle(event)
  }
  attach = (element: HTMLElement | undefined) => {
    this.element = element
    this.source?.attach(element)
  }
  layout = () => this.source?.layout()
  visible = (visible: boolean) => {
    this.onScreen = visible
    if (this.picker) return this.prepareSelection()
    if (!visible) {
      this.cancelStart()
      if (this.casting && !this.busy) this.pause()
      else if (
        this.source?.hasData &&
        !this.busy &&
        !this.waitForResume &&
        !this.finished &&
        this.deferredSeek === undefined
      ) {
        this.deferredSeek = this.source.startMs
        this.source.suspend()
      }
    } else if (this.deferredSeek !== undefined && this.source) {
      const position = this.deferredSeek
      this.deferredSeek = undefined
      this.source.seek(position)
    }
    this.change()
  }
  private prepareSelection() {
    if (!this.picker) return
    if (this.picker.origin !== nativeInfo()?.origin) return this.releaseSource()
    if (this.source?.hasData && this.onScreen && !roomHidden() && this.picker.member === this.self) {
      this.picker = undefined
      this.source.seek(0)
    }
    this.change()
  }
  // Called only after renewing a remembered device in the same running room.
  // A new ticket does not admit the member until the next room snapshot.
  resolvePickerRenewal(member?: string) {
    if (!this.picker) return
    const { origin } = this.picker
    if (!member || this.self || !origin?.startsWith('https://') || origin !== nativeInfo()?.origin)
      this.releaseSource()
    else this.picker.member = member
  }
  choose = (file?: File) => {
    if (!this.self || this.source || this.movie) return
    this.issue = ''
    this.finished = false
    this.onScreen = true
    const native = nativeInfo()
    if (!file && (native?.platform === 'android' || native?.platform === 'tv'))
      this.picker = { member: this.self, origin: native.origin }
    const id = (this.id = localId())
    const source = (this.source = new MovieSource(
      {
        ready: () => {
          if (this.id !== id) return
          if (this.picker) this.prepareSelection()
          else {
            source.seek(0)
            this.change()
          }
        },
        primed: () => {
          if (this.id !== id) return
          if (!this.published) {
            if (this.t.send({ type: 'cinema.offer', id, durationMs: source.durationMs }))
              this.trackRequest()
            else this.fail('未能连接房间，请重新选择影片')
          } else if (this.recovery?.phase === 'reading') {
            this.recovery.phase = 'starting'
            this.start()
            if (!this.busy) this.cancelRecovery()
          } else if (this.pendingPlay) this.start()
          this.change()
        },
        failed: (message) => {
          if (this.id === id) this.fail(message)
        },
        stalled: (message, reason) => {
          if (this.id === id) this.stall(message, reason)
        },
        cancelled: () => {
          if (this.id === id) this.releaseSource()
        },
      },
      this.t.clock,
    ))
    source.attach(this.element)
    this.change()
    void source.choose(file)
  }
  private fail(message: string) {
    this.close()
    this.warn(message)
  }
  private recoverPicture() {
    const m = this.movie
    const now = Date.now()
    if (
      !m?.running ||
      !this.source?.ready ||
      !this.onScreen ||
      this.finished ||
      this.inFlight ||
      nativeInfo()?.platform !== 'tv' ||
      !this.t.clock.stats().samples ||
      !m.listeners.length ||
      m.listeners.some((l) => l.hold) ||
      m.listeners.some((l) => l.role === 'left') !== m.listeners.some((l) => l.role === 'right') ||
      now - this.lastRecoveryAt < 120_000
    )
      return false
    const elapsed = this.t.clock.now() - m.anchorMs
    const playhead = m.positionMs + elapsed + movieAdvance(m)
    if (
      elapsed < 0 ||
      this.position() >= m.durationMs ||
      playhead >= m.durationMs ||
      this.lastFrame === undefined ||
      this.lastFrame + MOVIE_STEP <= playhead + 130
    )
      return false
    this.lastRecoveryAt = now
    this.recovery = {
      phase: 'pausing',
      listeners: m.listeners.map((l) => ({ ...l })),
    }
    this.issue = ''
    this.reposition(this.position(), false)
    return true
  }
  private observeRecovery(prev: MovieState | undefined, m: MovieState) {
    if (!this.recovery) return
    const { listeners, phase } = this.recovery
    // Even a short-lived change invalidates the original listening setup.
    if (
      !prev ||
      !this.onScreen ||
      !this.owns ||
      !this.t.clock.stats().samples ||
      m.positionMs === m.durationMs ||
      listeners.length !== m.listeners.length ||
      listeners.some((before) => {
        const next = m.listeners.find((l) => l.id === before.id)
        return (
          !next ||
          next.hold ||
          next.role !== before.role ||
          next.audioMs !== before.audioMs ||
          next.leadMs !== before.leadMs ||
          next.tailMs !== before.tailMs
        )
      })
    )
      return this.cancelRecovery()
    if (prev.epoch === m.epoch) return
    const expected = prev.epoch >= 0xffffffff ? 1 : prev.epoch + 1
    if (m.epoch !== expected) return this.cancelRecovery()
    if (phase === 'pausing' && !m.running) {
      this.recovery.phase = 'reading'
      return
    }
    if (phase !== 'starting' || !m.running || m.positionMs !== this.source?.startMs)
      return this.cancelRecovery()
    // The room may have sent its reply while the TV was still busy. Leave
    // two frames of margin before the earliest speaker's scheduling deadline.
    const lead = Math.max(0, -this.videoMs, ...m.listeners.map((l) => (l.leadMs ?? 200) - l.audioMs))
    if (m.anchorMs - this.t.clock.now() < lead + 2 * MOVIE_STEP) return this.cancelRecovery()
    this.recovery = undefined
  }
  private cancelRecovery() {
    if (!this.recovery) return
    this.recovery = undefined
    if (this.playRequest) this.playRequest = 'cancelled'
    this.pendingPlay = false
    this.deferredSeek = undefined
    // A play request might already be in transit. Keep its timeout and
    // re-pause on the reply before starting either the screen or the sender.
    this.waitForResume = true
    this.source?.suspend()
    this.change()
  }
  private cancelStart() {
    if (!this.canPauseStart) return
    if (this.recovering) return this.cancelRecovery()
    // Keep an ordinary seek's target and its paused preview. If the room
    // already has our play request we must still wait for its reply.
    this.pendingPlay = false
    if (this.playRequest) this.playRequest = 'cancelled'
    this.change()
  }
  private stall(message: string, reason?: 'picture') {
    if (!this.owns || !this.published) return this.fail(message)
    if (this.recovering) {
      this.cancelRecovery()
      this.warn(message)
      return
    }
    // A seek is already retiring the old decoder. A late failure of that
    // generation must not replace the new position or its resume intent.
    if (this.pendingSeek !== undefined || this.waitForResume) return
    if (reason === 'picture' && this.recoverPicture()) return
    this.cancelStart()
    this.deferredSeek = undefined
    this.waitForResume = true
    // Keep the selected movie and room membership, but cancel all in-flight
    // reads now. Re-opening a still-offline NAS on the pause ACK loses both.
    this.source?.suspend()
    if (this.movie?.running && !this.busy) this.pause()
    this.warn(message)
  }
  private start() {
    const m = this.movie
    if (!this.owns || !m || !this.source?.ready || this.busy || !this.onScreen) return
    this.pendingPlay = false
    if (!m.listeners.length) {
      this.warn('还没有出声设备，请在手机上加入收听，或让本机参与同播')
      return
    }
    if (m.listeners.every((l) => !!l.hold)) {
      this.warn('收听设备都在本机暂停中，请先恢复收听')
      return
    }
    if (!this.t.clock.stats().samples) {
      this.warn('正在与主机对时，请稍后再播放')
      return
    }
    this.issue = ''
    this.finished = false
    const sent = this.t.send({
      type: 'cinema.play',
      id: m.id,
      epoch: m.epoch,
      positionMs: this.source.startMs,
      videoMs: this.videoMs,
    })
    if (sent) {
      this.playRequest = 'starting'
      this.trackRequest()
    } else this.warn('播放请求未发出，请检查房间连接后重试。')
    this.change()
  }
  position() {
    const m = this.movie
    if (!m) return 0
    if (this.pendingSeek !== undefined) return this.pendingSeek
    return moviePosition(m, this.t.clock.now() - (this.owns ? this.videoMs : 0))
  }
  remaining() {
    const m = this.movie
    return m?.running
      ? Math.max(0, Math.ceil(m.anchorMs + (this.owns ? this.videoMs : 0) - this.t.clock.now()))
      : 0
  }
  play = () => {
    if (
      !this.owns ||
      this.inFlight ||
      !this.movie ||
      this.movie.running ||
      !this.source ||
      !this.onScreen
    )
      return
    const fresh = this.finished || this.waitForResume
    const point = this.finished ? 0 : this.movie.positionMs
    this.pendingPlay = true
    this.finished = false
    this.waitForResume = false
    if (fresh) {
      this.issue = ''
      this.source.seek(point)
    }
    if (this.source.ready) this.start()
    this.change()
  }
  pause = () => {
    if (this.canPauseStart) return this.cancelStart()
    if (!this.owns || this.busy || !this.movie?.running) return
    this.reposition(this.position(), false)
  }
  seek = (positionMs: number) => {
    if (!this.owns || this.busy || this.recovering || !this.onScreen || !Number.isFinite(positionMs))
      return
    this.waitForResume = false
    this.deferredSeek = undefined
    this.reposition(positionMs, !!this.movie?.running || this.pendingPlay)
  }
  private reposition(position: number, resume: boolean) {
    const m = this.movie
    if (!this.owns || !m || this.busy || !Number.isFinite(position)) return
    const positionMs = Math.max(0, Math.min(m.durationMs, Math.round(position)))
    this.stopSend()
    // Retire a scheduled picture now, including a countdown that could
    // otherwise fire while the room is confirming a seek.
    if (m.running) this.source?.suspend()
    this.pendingPlay = resume && positionMs < m.durationMs
    this.pendingSeek = positionMs
    if (!this.t.send({ type: 'cinema.pause', id: m.id, epoch: m.epoch, positionMs })) {
      this.fail('连接已中断，请重新加入房间')
      return
    }
    this.output.flush()
    this.syncOutput(m)
    this.trackRequest()
    this.change()
  }
  private stopSend() {
    clearInterval(this.ticker)
    this.ticker = undefined
    this.lastFrame = undefined
  }
  private publish = () => {
    const m = this.movie,
      source = this.source
    if (!m?.running || !this.owns || !source || this.busy) return
    const now = this.t.clock.now()
    const elapsed = now - m.anchorMs
    const position = m.positionMs + elapsed
    // Allow each endpoint to drain its last sample before publishing a stopped state.
    if (position >= m.durationMs + movieTail(m, this.videoMs) + 120) {
      this.reposition(m.durationMs, false)
      return
    }
    const ahead = movieAdvance(m)
    const limit = Math.min(m.durationMs, position + MOVIE_ADVANCE + ahead)
    source.readForPlayback(limit + 1200, ahead + this.videoMs)
    let budget = 10
    for (
      let frame = source.peek();
      frame && frame.positionMs < limit && budget-- > 0;
      frame = source.peek()
    ) {
      if (m.listeners.length) {
        if (!this.t.packet(moviePacket(m.id, m.epoch, frame.positionMs, frame.bytes))) break
      }
      this.lastFrame = frame.positionMs
      source.shift()
    }
    if (
      position + ahead < m.durationMs &&
      position + ahead > Math.max(m.positionMs, (this.lastFrame ?? m.positionMs) + MOVIE_STEP) - 130 &&
      (this.lastFrame ?? -1) + MOVIE_STEP < m.durationMs &&
      m.listeners.length
    ) {
      this.stall('预读赶不上播放，已暂停。检查 NAS 和局域网连接后继续。')
    }
  }
  listen = (enabled: boolean, role?: MovieRole) => {
    if (role && !this.owns) this.setRole(role)
    if (!this.movie || enabled === this.intent) return
    this.cancelRecovery()
    this.issue = ''
    this.intent = enabled
    if (enabled)
      this.output.open(() => {
        this.reportListen()
      })
    else this.leaveOutput(true)
    this.change()
  }
  private leaveOutput(request: boolean) {
    this.cancelRecovery()
    clearTimeout(this.tune)
    if (request && this.movie && (this.output.isOpen || this.report || this.admitted))
      this.t.send({ type: 'cinema.listen', id: this.movie.id, role: null, audioMs: 0 })
    this.report = undefined
    this.admitted = this.intent = false
    this.output.close()
  }
  private outputFailed = (message: string) => {
    this.leaveOutput(true)
    this.warn(message)
  }
  private reportListen() {
    if (!this.intent || !this.output.ready || !this.movie) return
    const tailMs = nativeInfo()?.tailMs ?? 0,
      leadMs = nativeInfo()?.leadMs ?? 200,
      hold = this.output.hold
    const key = [this.movie.id, this.movieRole, this.audioMs, tailMs, leadMs, hold].join('|')
    if (this.report === key) return
    if (
      this.t.send({
        type: 'cinema.listen',
        id: this.movie.id,
        role: this.movieRole,
        audioMs: this.audioMs,
        ...(tailMs > 0 ? { tailMs } : {}),
        ...(leadMs !== 200 ? { leadMs } : {}),
        ...(hold ? { hold } : {}),
        ...(!this.admitted && this.movie.running ? { preload: true as const } : {}),
      })
    )
      this.report = key
    else this.outputFailed('当前未连接房间')
  }
  setRole = (role: MovieRole) => {
    if (this.owns || !MOVIE_ROLES.includes(role) || role === this.role) return
    this.role = role
    store.put('native.cinema.role', role)
    this.syncOutput(this.movie)
    this.reportListen()
    this.change()
  }
  setAudio = (value: number) => {
    const next = ms(value)
    if (next !== this.audioMs && this.listening) this.cancelRecovery()
    this.audioMs = next
    this.save()
    this.syncOutput(this.movie)
    clearTimeout(this.tune)
    this.tune = setTimeout(() => this.reportListen(), 130)
  }
  setVideo = (value: number) => {
    const next = ms(value),
      delta = next - this.videoMs,
      point = this.position(),
      now = Date.now()
    if (!delta) return
    if (this.playRequest === 'starting') this.cancelStart()
    if (
      this.movie?.running &&
      (!this.adjustment ||
        this.movie.epoch !== this.adjustment.epoch ||
        now - this.adjustment.time > 1400)
    )
      this.adjustment = { epoch: this.movie.epoch, time: now, start: this.videoMs }
    this.videoMs = next
    this.save()
    if (this.owns && this.movie?.running && !this.busy) {
      // A decoder cannot retroactively render a second of video. Re-prime the
      // room at the picture the viewer actually saw before a large adjustment.
      if (Math.abs(delta) >= 250 || Math.abs(next - (this.adjustment?.start ?? next)) >= 250)
        this.reposition(point, true)
      else this.source?.adjust(this.movie.anchorMs + this.videoMs)
    }
  }
  private save() {
    store.put('native.cinema.sync', this.audioMs + ',' + this.videoMs)
    this.change()
  }
  observe(room: RoomState, self: string) {
    const reconnecting = !this.self
    this.self = self
    const prev = this.movie,
      m = (this.movie = room.cinema)
    if (!m && this.picker) {
      if (self !== this.picker.member) this.releaseSource()
      else if (reconnecting) this.prepareSelection()
    }
    if (prev && prev.id !== m?.id) {
      this.leaveOutput(false)
      if (this.source) this.releaseSource()
    }
    if (!m) return
    const first = !prev || prev.id !== m.id
    if (first) this.issue = ''
    if (this.source && (this.picker || !this.owns)) {
      this.releaseSource()
      this.warn('房间已有影片，可直接加入收听。')
    }
    const pairBroken = !!prev && !first && stereoPair(prev) && !stereoPair(m)
    const silent = !m.listeners.some((l) => !l.hold)
    if (this.owns && this.canPauseStart && !this.recovering && (silent || pairBroken)) {
      this.cancelStart()
      this.warn(silent ? noOutput : lostPair)
    }
    this.observeRecovery(prev, m)
    if (this.owns && this.source && (first || prev?.epoch !== m.epoch)) {
      const justPublished = !this.published
      this.published = true
      const cancelled = this.playRequest === 'cancelled'
      this.playRequest = undefined
      this.pendingSeek = undefined
      clearTimeout(this.timeout)
      this.stopSend()
      this.finished = m.positionMs === m.durationMs
      if (m.running) {
        if (!this.onScreen || this.waitForResume || cancelled) this.reposition(m.positionMs, false)
        else if (silent) {
          this.reposition(m.positionMs, false)
          this.warn(noOutput)
        } else {
          this.source.play(m.anchorMs + this.videoMs)
          this.ticker = setInterval(this.publish, 24)
          this.publish()
        }
      } else if (this.finished) {
        this.waitForResume = false
        this.source.suspend()
      } else if (!justPublished && !this.waitForResume) {
        if (!this.onScreen) {
          this.source.suspend()
          this.deferredSeek = m.positionMs
        } else this.source.seek(m.positionMs, this.recovery?.phase === 'reading')
      }
    } else if (this.owns && m.running && !this.busy && this.onScreen && (silent || pairBroken)) {
      this.stall(silent ? noOutput : lostPair)
    } else if (
      this.owns &&
      m.running &&
      prev &&
      !this.busy &&
      this.onScreen &&
      needsMoviePreroll(prev, movieAdvance(m))
    ) {
      // A new, much earlier output needs audio beyond the existing window.
      // Re-anchor the whole group once instead of falsely reporting a slow NAS.
      this.reposition(this.position(), true)
    }
    const me = m.listeners.find((x) => x.id === self)
    if (me && this.intent) {
      this.admitted = true
      this.syncOutput(m)
    } else if (!me && this.admitted) this.leaveOutput(false)
    this.change()
  }
  private syncOutput(movie?: MovieState) {
    if (!movie || !this.intent || !this.admitted) return
    // Ignore in-flight frames and suppress starvation checks as soon as we
    // ask the room to pause. Same-epoch snapshots can precede the reply.
    const paused = this.pendingSeek !== undefined && movie.running
    this.output.sync(paused ? { ...movie, running: false } : movie, this.movieRole, this.audioMs)
  }
  clockChanged() {
    if (this.movie?.running && this.owns && this.pendingSeek === undefined)
      this.source?.adjust(this.movie.anchorMs + this.videoMs)
    this.syncOutput(this.movie)
  }
  receive(bytes: Uint8Array) {
    if (this.intent && this.admitted) this.output.receive(bytes)
  }
  reject(request: string) {
    if (request === 'cinema.listen') this.leaveOutput(true)
    if (request === 'cinema.offer' || request === 'cinema.play' || request === 'cinema.pause')
      this.close()
  }
  close = () => {
    if (this.id) this.t.send({ type: 'cinema.close', id: this.id })
    this.leaveOutput(false)
    this.releaseSource()
  }
  private releaseSource() {
    this.stopSend()
    this.picker = undefined
    this.recovery = undefined
    this.lastRecoveryAt = -Infinity
    this.deferredSeek = undefined
    this.adjustment = undefined
    this.onScreen = true
    this.pendingSeek = undefined
    this.playRequest = undefined
    this.pendingPlay = this.waitForResume = this.finished = this.published = false
    this.id = undefined
    this.source?.close()
    this.source = undefined
    clearTimeout(this.timeout)
    this.change()
  }
  detach(temporary = false) {
    this.movie = this.self = undefined
    this.leaveOutput(false)
    this.issue = ''
    if (temporary && this.picker) this.change()
    else this.releaseSource()
  }
  dispose() {
    this.detach()
    this.off()
    this.listeners.clear()
  }
}
