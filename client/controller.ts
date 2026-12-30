import { nativeDownload, nativeInfo, syncNativeCookies } from './native.ts'
import { roomHidden } from './visibility.ts'
import { applySpeakerAssignment, initSpeakers, localRole, setSpeakerRole } from './audio/speakers.ts'
import type { SpeakerRole } from '../shared/speakers.ts'
import { ensureActive } from './cancel.ts'
import {
  VERSION,
  LIMITS,
  credentials,
  serverEvent,
  deviceName,
  type Credentials,
  type RoomState,
  type Command,
  type FileEntry,
  type ServerInfo,
} from '../shared/protocol.ts'
import {
  getNextTrack,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_MS,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
  STREAM_ROOM_BYTES,
  type AudioTrack,
  type BluetoothPeer,
} from '../shared/media.ts'
import {
  AUDIO_TRANSFER_TIMEOUT_MS,
  probeIndexedM4a,
  RoomClock,
  type PlayerStatus,
  type ClockStats,
} from './audio/index.ts'
import type { ScreenStatus } from './links/index.ts'
import {
  browserPlatform,
  type Platform,
  type AudioRenderer,
  type ScreenSession,
  type ScreenRelay,
} from './platform.ts'
import { store, clientKind, defaultName, friendlyError, copyText } from './helpers.ts'
import { LIVE_LEAD_MS, LIVE_HISTORY_MS, audioRange, adjustedMs } from '../shared/timing.ts'
import { nativeEdition } from '../shared/edition.ts'
import { playlistLeadMs, hasActiveSink } from './audio/native-sink.ts'
import { playbackPaused } from './audio/playback-session.ts'
import {
  liveOffset,
  monitorCenter,
  monitorOffset,
  restoreMonitor,
  type Center,
} from '../shared/monitor.ts'
import { LiveController } from './live/controller.ts'
import { CinemaController } from './cinema/controller.ts'
import { isMoviePacket } from '../shared/cinema.ts'
import { RoomVolume } from './audio/room-volume.ts'
import { TextDraft } from './draft.ts'
import { PlaylistWriter } from './playlist-writer.ts'

type Phase = 'loading' | 'join' | 'joining' | 'online' | 'reconnecting' | 'failed'
const ROOM_REPLY_MS = 8000
const FIRST_CONNECTION_RETRIES = 2
export interface ViewState {
  phase: Phase
  info?: ServerInfo
  room?: RoomState
  id?: string
  problem: string
  toast?: { message: string; error: boolean }
  clock: ClockStats
  screen: ScreenStatus
  frame?: string | null
  sound: PlayerStatus
  volume: number
  playlistDelay: number
  liveDelay: number
  liveCenter: Center
  followLive: boolean
  playlistCenter: Center
  peer: BluetoothPeer | null
  pairing: boolean
  task?: { name: string; percent: number }
}

function audioMime(name: string) {
  const ext = name.includes('.') ? (name.split('.').pop()?.toLowerCase() ?? '') : ''
  const mime: Record<string, string> = {
    mp3: 'mpeg',
    wav: 'wav',
    flac: 'flac',
    m4a: 'mp4',
    aac: 'aac',
    opus: 'ogg',
    ogg: 'ogg',
  }
  return typeof mime[ext] === 'string' ? 'audio/' + mime[ext] : undefined
}

function setting(key: string, fallback: number, min: number, max: number) {
  const saved = store.get(key)
  const n = Number(saved)
  return saved && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}
function savedCenter(key: 'playlistDelay' | 'liveDelay') {
  return monitorCenter(nativeEdition ? Number(store.get('native.' + key + '.center')) : undefined)
}
function savedDelay(key: 'playlistDelay' | 'liveDelay') {
  if (nativeEdition) return monitorOffset(Number(store.get('native.' + key)), savedCenter(key))
  // Migrate the old combined preference without coupling future changes.
  return adjustedMs(Number(store.get(key) ?? store.get('delay')), audioRange.max, audioRange.min)
}
function localTime() {
  return performance.timeOrigin + performance.now()
}

function guestInfo({
  version,
  roomId,
  lan,
  tls,
  locked,
  android,
  tv,
  speakers,
  remembered,
  deviceMemory,
  canRememberPermanently,
  permanent,
  publicOrigin,
  nativeSync,
  musicSync,
  macMusic,
  cinema,
}: ServerInfo): ServerInfo {
  return {
    version,
    roomId,
    lan,
    tls,
    locked,
    android,
    tv,
    speakers,
    remembered,
    deviceMemory,
    canRememberPermanently,
    permanent,
    publicOrigin,
    nativeSync,
    musicSync,
    macMusic,
    cinema,
    local: false,
    addresses: [],
  }
}

/** Owns the session independently of which page is visible. Only the server edits room state. */
export class Nearcast {
  readonly clock = new RoomClock()
  readonly live: LiveController
  readonly cinema?: CinemaController
  readonly mix?: RoomVolume
  readonly draft = new TextDraft()
  readonly player: AudioRenderer
  readonly screen: ScreenSession
  private readonly relay: ScreenRelay
  private slide?: { jpeg: Blob; url: string }
  readonly bluetooth: ReturnType<Platform['bluetooth']>
  readonly guestView = new URL(location.href).searchParams.has('join')
  private readonly platform: Platform
  private readonly sessionKey = this.guestView ? 'guest' : 'session'
  private readonly listeners = new Set<() => void>()
  private view: ViewState = {
    phase: 'loading',
    problem: '',
    clock: this.clock.stats(),
    screen: { phase: 'idle', stream: null, viewers: 0 },
    sound: { phase: 'disabled', error: null, driftMs: null, outputLabel: '系统默认' },
    volume: setting('volume', 0.8, 0, 1),
    playlistDelay: savedDelay('playlistDelay'),
    liveDelay: savedDelay('liveDelay'),
    liveCenter: savedCenter('liveDelay'),
    followLive: nativeEdition && !store.get('native.liveDelay.center'),
    playlistCenter: savedCenter('playlistDelay'),
    peer: null,
    pairing: false,
  }
  private auth?: Credentials
  private socket?: WebSocket
  private roomDeadline?: number
  private restoring = false
  private restoredDevice = false
  private consoleAvailable = false
  private reconnect?: number
  private keepAlive?: number
  private lastClockReply = 0
  private wakeProbe?: { timer: number; sentAt: number; forPlayback: boolean }
  private staleUntil = 0
  private toastTimer?: number
  private statusRetry?: number
  private lastStatus = ''
  private failures = 0
  private duplicates = 0
  private transfer?: AbortController
  private readonly playlistWriter = new PlaylistWriter()
  private lifetime = new AbortController()
  private connecting = false
  private disposed = false

  constructor(platform: Platform = browserPlatform) {
    initSpeakers(this.guestView)
    this.platform = platform
    if (nativeEdition) {
      this.mix = new RoomVolume((command) => this.send(command))
      this.cinema = new CinemaController({
        clock: this.clock,
        send: (command) => !!this.view.info?.cinema && this.send(command),
        packet: (frame) => {
          const socket = this.socket
          if (
            this.view.phase !== 'online' ||
            socket?.readyState !== WebSocket.OPEN ||
            socket.bufferedAmount > 512 * 1024
          )
            return false
          socket.send(frame)
          return true
        },
        // The movie page has a persistent inline warning. A second fixed
        // toast would cover the retry button on a small phone.
        notify: (message) => {
          if (typeof location === 'undefined' || location.hash !== '#cinema') this.notify(message, true)
        },
      })
    }
    this.live = new LiveController({
      now: () => this.clock.now(),
      macToken: () => this.auth?.token ?? '',
      followsWindow: () => !!this.view.info?.nativeSync && this.view.followLive,
      prepareListen: (sourceId) => {
        if (nativeEdition && this.view.followLive && this.view.id && this.view.room)
          this.followLiveCenter(this.view.room, this.view.id, sourceId)
      },
      send: (command) => this.send(command),
      error: (message) => this.notify(message, true),
      binary: (packet) => {
        const socket = this.socket
        if (
          this.view.phase === 'online' &&
          socket?.readyState === WebSocket.OPEN &&
          socket.bufferedAmount < 192 * 1024
        )
          socket.send(packet)
      },
    })
    this.live.setDelay(
      nativeEdition ? liveOffset(this.view.liveDelay, this.view.liveCenter) : this.view.liveDelay,
    )
    this.relay = (platform.createRelay ?? browserPlatform.createRelay)({
      now: () => this.clock.now(),
      token: () => this.auth?.token ?? '',
      onFrame: (url) => {
        if (this.view.room?.screenOwnerId !== this.view.id && this.view.frame !== undefined) {
          this.update({
            frame: url,
            screen: { phase: url ? 'watching' : 'connecting', viewers: 0, stream: null },
          })
        }
      },
      onError: (message) => {
        this.stopShare()
        this.notify(message, true)
      },
    })
    this.screen = (platform.createScreen ?? browserPlatform.createScreen)({
      capture: platform.capture,
      send: (to, signal) => this.send({ type: 'screen.signal', to, signal }),
      onEnded: () => {
        this.relay.stop()
        this.send({ type: 'screen.stop' })
        this.notify('屏幕共享已结束')
      },
      onError: (message) => this.notify(message, true),
      onChange: (screen) => this.update({ screen }),
    })
    this.bluetooth = platform.bluetooth((peer) => this.update({ peer }))
    this.player = (platform.createPlayer ?? browserPlatform.createPlayer)({
      clock: this.clock,
      waitForClock: true,
      output: platform.output,
      createContext: platform.audioContext,
      sourceURL: (id, signal) => this.sourceURL(id, signal),
      load: (id, signal) => this.read(id, signal),
      onChange: (sound) => {
        this.update({ sound })
        this.reportAudio()
      },
    })
    this.player.setVolume(this.view.volume)
    this.player.setDelay(this.view.playlistDelay)
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.view
  private update(changes: Partial<ViewState>) {
    if (this.disposed) return
    this.view = { ...this.view, ...changes }
    for (const listener of this.listeners) listener()
  }
  notify(message: string, error = false) {
    if (this.disposed) return
    clearTimeout(this.toastTimer)
    this.update({ toast: { message, error } })
    this.toastTimer = window.setTimeout(() => this.update({ toast: undefined }), error ? 5600 : 2500)
  }
  async run(action: () => Promise<unknown>) {
    try {
      await action()
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) this.notify(friendlyError(err), true)
    }
  }
  async copy(text: string) {
    const copied = await copyText(text)
    this.notify(copied ? '已复制到剪贴板' : '请长按或选中内容手动复制', !copied)
  }

  private restore() {
    try {
      const data = JSON.parse(store.get(this.sessionKey, true) ?? 'null')
      const auth = credentials.safeParse(data).data
      return auth && { auth, guest: data.guest === true }
    } catch {
      return undefined
    }
  }
  private remember(auth: Credentials, host: boolean) {
    // This local-only hint may suppress auto-login, never grant a role. Old
    // console tickets still restore and the host decides actual membership.
    store.put(this.sessionKey, JSON.stringify(host ? auth : { ...auth, guest: true }), true)
  }
  get name() {
    return deviceName.safeParse(store.get(this.guestView ? 'guestName' : 'name')).data || defaultName()
  }
  private async readInfo(): Promise<ServerInfo> {
    const info = await this.platform.files.info()
    if (info.version !== VERSION) throw new Error('协议版本不同，请刷新页面或更新主机')
    this.live.historyMs = nativeEdition && info.nativeSync ? LIVE_HISTORY_MS : 5000
    this.live.musicSync = info.musicSync === true
    this.live.macMusic =
      info.macMusic === true &&
      !nativeInfo() &&
      typeof location !== 'undefined' &&
      location.hostname === '127.0.0.1' &&
      location.protocol === 'http:'
    this.live.center = nativeEdition && info.nativeSync ? this.view.liveCenter : undefined
    // A loopback guest uses the same HTTP endpoint as the console. Never publish
    // console-only fields to the guest view or promote an existing LAN visitor.
    if (!this.guestView && this.view.info?.local !== false && info.local) return info
    return guestInfo(info)
  }
  start(resume = true) {
    return this.openRoom(resume)
  }
  private async openRoom(resume: boolean, guestProblem?: string, previousRoom?: string) {
    if (this.disposed || this.connecting || this.auth || this.view.phase === 'joining') return
    this.connecting = true
    const signal = this.lifetime.signal
    this.update({ phase: 'loading', problem: '' })
    let info: ServerInfo
    try {
      info = await this.readInfo()
    } catch (error) {
      if (!signal.aborted) {
        if (previousRoom) this.resetPlayback()
        this.update({ phase: 'failed', problem: friendlyError(error) })
      }
      return
    } finally {
      if (!signal.aborted) this.connecting = false
    }
    if (signal.aborted) return
    if (!this.view.info) this.consoleAvailable = info.local
    const saved = resume ? this.restore() : undefined
    const restoreDevice = this.platform.files.restoreDevice?.bind(this.platform.files)
    const allowed = !!info.remembered && !this.restoredDevice && !store.get('skipDevice')
    // Retain a user-initiated listening session only while renewing a ticket
    // in the same running room. A restarted host is a different room.
    const continuing = !!previousRoom && previousRoom === info.roomId && allowed && !!restoreDevice
    if (previousRoom && !continuing) this.resetPlayback()
    this.update({ info: saved?.guest ? guestInfo(info) : info })
    if (saved) {
      this.restoring = true
      this.connect(saved.auth)
    } else if (info.local && info.code && !this.guestView && !guestProblem)
      await this.join(this.name, info.code, true)
    else if (allowed && restoreDevice) {
      this.update({ phase: 'joining' })
      try {
        const auth = await restoreDevice({
          name: this.name,
          kind: clientKind(),
        })
        if (signal.aborted) return
        if (continuing && this.cinema?.waitingForPicker) {
          // A device ticket has a new member ID. Never carry a file selection
          // through a host restart, loss of trust or a different capability.
          const verified =
            info.tls && info.cinema ? await this.readInfo().catch(() => undefined) : undefined
          if (signal.aborted) return
          this.cinema.resolvePickerRenewal(
            verified?.tls && verified.cinema && verified.remembered && verified.roomId === previousRoom
              ? auth.id
              : undefined,
          )
        }
        this.restoredDevice = true
        this.remember(auth, false)
        this.connect(auth)
      } catch (error) {
        if (!signal.aborted) {
          if (continuing) this.resetPlayback()
          this.update({ phase: 'join', problem: friendlyError(error) })
        }
      }
    } else if (guestProblem) this.update({ phase: 'join', problem: guestProblem })
    else this.update({ phase: 'join' })
  }
  async refreshInfo() {
    const signal = this.lifetime.signal
    const previous = this.view.info
    const info = await this.readInfo()
    // A room.code event or a later refresh may already have superseded this HTTP response.
    if (!signal.aborted && previous === this.view.info) this.update({ info })
  }
  async join(name: string, code: string, host = false, remember = false, permanent = false) {
    if (
      this.disposed ||
      this.connecting ||
      this.auth ||
      this.view.phase === 'joining' ||
      this.view.phase === 'failed' ||
      (host && !this.view.info?.local)
    )
      return
    const signal = this.lifetime.signal
    this.update({ phase: 'joining', problem: '' })
    try {
      const auth = await this.platform.files.join({
        name: name.trim(),
        code,
        host,
        kind: clientKind(),
        ...(!host && remember && { remember: true }),
        ...(!host &&
          remember &&
          permanent &&
          this.view.info?.canRememberPermanently && { permanent: true as const }),
      })
      if (signal.aborted) return
      if (!host && this.view.info) {
        syncNativeCookies()
        store.put('skipDevice', null)
        this.update({
          info: {
            ...guestInfo(this.view.info),
            remembered: remember,
            permanent: remember && permanent && !!this.view.info.canRememberPermanently,
          },
        })
      }
      store.put(this.guestView ? 'guestName' : 'name', name.trim())
      this.remember(auth, host)
      this.connect(auth)
    } catch (error) {
      if (signal.aborted) return
      this.update({ phase: host ? 'failed' : 'join', problem: friendlyError(error) })
    }
  }
  private connect(auth: Credentials) {
    this.auth = auth
    this.update({ id: auth.id })
    let socket: WebSocket
    try {
      socket = this.platform.socket()
    } catch {
      this.connectionLost(1006)
      return
    }
    this.socket = socket
    const abandon = (timeout: boolean) => {
      if (this.socket !== socket) return
      this.socket = undefined
      socket.close()
      this.connectionLost(1006, timeout)
    }
    // The HTTP request can succeed even when an intermediary blocks WebSocket.
    // Opening a socket alone doesn't confirm that the host has accepted our session.
    this.roomDeadline = window.setTimeout(() => abandon(true), ROOM_REPLY_MS)
    socket.binaryType = 'arraybuffer'
    socket.onopen = () => {
      if (this.socket !== socket) return socket.close()
      try {
        socket.send(JSON.stringify({ type: 'session.hello', token: auth.token, version: VERSION }))
      } catch {
        abandon(false)
      }
    }
    socket.onmessage = (e) => {
      if (this.socket !== socket) return
      if (e.data instanceof ArrayBuffer) {
        if (this.cinema && isMoviePacket(new Uint8Array(e.data))) {
          this.cinema.receive(new Uint8Array(e.data))
          return
        }
        this.live.receive(e.data)
        return
      }
      const received = localTime()
      let message
      try {
        message = serverEvent.parse(JSON.parse(e.data))
      } catch {
        this.disconnect('主机协议不兼容，请刷新页面重试')
        return
      }
      switch (message.type) {
        case 'room.state':
          this.applyState(message.room)
          break
        case 'clock.pong':
          this.lastClockReply = received
          if (this.wakeProbe && message.sentAt >= this.wakeProbe.sentAt) this.clearWakeProbe()
          const previous = this.view.clock
          this.clock.observe(message.sentAt, message.receivedAtServer, message.sentAtServer, received)
          const clock = this.clock.stats()
          this.update({ clock })
          this.cinema?.clockChanged()
          if (clock.samples && !previous.samples) this.live.reconnect(clock.offsetMs)
          else this.live.calibrate(clock.offsetMs - previous.offsetMs)
          break
        case 'screen.signal':
          this.screen.receive(message.from, message.signal)
          break
        case 'room.code':
          if (this.view.info?.local) this.update({ info: { ...this.view.info, code: message.code } })
          break
        case 'error':
          if (message.request?.startsWith('cinema.')) this.cinema?.reject(message.request)
          if (message.request?.startsWith('volume.')) this.mix?.rejected(message.request)
          if (message.liveId) this.live.reject(message.liveId, message.request)
          if (message.request === 'live.follow' && message.code === 'rate') {
            this.live.retryFollow()
            break
          }
          if (
            message.request === 'audio.enqueue' &&
            this.playlistWriter.reject(message.message, message.requestId)
          )
            break
          if (message.request === 'screen.start') {
            this.clearSlide()
            this.screen.stop()
          }
          if (message.request === 'board.post' || message.code === 'invalid') this.draft.release()
          if (message.request === 'audio.status' && message.code === 'rate') {
            clearTimeout(this.statusRetry)
            this.statusRetry = window.setTimeout(() => {
              if (this.socket !== socket) return
              this.lastStatus = ''
              this.reportAudio(true)
            }, 1000)
          }
          this.notify(message.message, true)
          break
        default:
          message satisfies never
      }
    }
    socket.onclose = (e) => {
      if (this.socket !== socket) return
      this.socket = undefined
      this.connectionLost(e.code)
    }
  }
  private connectionLost(code: number, timeout = false) {
    if (code === 4003 || code === 1000) {
      this.disconnect(code === 4003 ? '主机已将此设备移出房间' : '已离开共享空间')
      return
    }
    if (code === 4001 || (code === 4009 && Date.now() >= this.staleUntil && ++this.duplicates > 2)) {
      // Allow one renewed login for a stale local console, never a fresh-login loop.
      const renew = this.view.info?.local && (this.restoring || this.view.room)
      // 4001 also covers an incompatible hello after the server at this address
      // was replaced. Check its public version before asking for another PIN.
      const recheck = code === 4001 && !this.view.info?.local
      const problem = code === 4009 ? '该设备已在其他页面连接，请重新配对' : '会话已失效，请重新配对'
      const previousRoom =
        recheck && this.view.room && this.view.info?.remembered ? this.view.info.roomId : undefined
      this.disconnect(problem, recheck ? 'loading' : 'join', !!previousRoom)
      if (renew) void this.start(false)
      else if (recheck) void this.openRoom(false, problem, previousRoom)
      return
    }
    this.detach(true)
    if (!this.view.room && (timeout || this.failures >= FIRST_CONNECTION_RETRIES)) {
      this.cinema?.resolvePickerRenewal()
      this.update({
        phase: 'failed',
        problem: timeout
          ? '已找到主机，但等待房间回应超时。'
          : '已找到主机，但无法建立实时连接。请检查网络是否允许 WebSocket 连接。',
      })
      return
    }
    const wait =
      code === 4009
        ? Date.now() < this.staleUntil
          ? 2000
          : 500
        : Math.min(8000, 500 * 2 ** this.failures++)
    this.reconnect = window.setTimeout(() => this.retry(), wait)
  }
  retry() {
    if (this.disposed || this.socket || this.connecting) return
    if (this.view.phase === 'failed') {
      if (!this.auth) {
        void this.start()
        return
      }
      this.failures = this.duplicates = 0
      this.update({ phase: 'reconnecting', problem: '' })
    }
    if (!this.auth || this.view.phase !== 'reconnecting') return
    clearTimeout(this.reconnect)
    this.connect(this.auth)
  }
  private clearWakeProbe() {
    clearTimeout(this.wakeProbe?.timer)
    this.wakeProbe = undefined
  }
  pageCached() {
    if (this.disposed || !this.auth || this.view.phase !== 'online') return
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    this.detach()
  }
  // A suspended mobile browser may present a dead connection as OPEN for minutes.
  // Probe once on resume, without silently restarting screen or application capture.
  wake(reason?: 'networkRestored' | 'playbackStalled') {
    if (this.disposed || !this.auth || this.view.phase === 'failed') return
    if (!playbackPaused()) {
      this.player.wake?.()
      this.live.wake()
    }
    if (this.wakeProbe) {
      if (reason) this.wakeProbe.forPlayback = true
      return
    }
    if (this.view.phase !== 'online') return this.retry()
    const socket = this.socket
    if (!socket) return
    const sentAt = localTime()
    const timer = window.setTimeout(() => {
      const background = this.wakeProbe?.forPlayback
      this.wakeProbe = undefined
      if (this.socket !== socket || (roomHidden() && !background)) return
      // Allow the previous socket to expire over the server's two 12 s heartbeats.
      this.staleUntil = Date.now() + 25000
      this.socket = undefined
      socket.close()
      this.detach(true)
      this.retry()
    }, 5500)
    this.wakeProbe = { timer, sentAt, forPlayback: !!reason }
    this.send({ type: 'clock.ping', sentAt })
    this.sampleClock(socket, [180, 480, 950])
  }
  private sampleClock(socket: WebSocket | undefined, times: number[]) {
    for (const t of times)
      window.setTimeout(() => {
        if (this.socket === socket && !this.disposed) this.ping()
      }, t)
  }
  ping = () => {
    if (this.view.phase !== 'online') return
    const sentAt = localTime()
    // A local mixer can keep delivering silent packets when a network goes
    // dark without a close event. Reuse the room clock rather than polling
    // audio amplitude or waking the CPU with an additional periodic timer.
    const platform = nativeInfo()?.platform
    if (
      !this.wakeProbe &&
      sentAt - this.lastClockReply >= 12000 &&
      (platform === 'android' || platform === 'tv') &&
      ((!playbackPaused() && hasActiveSink()) ||
        (this.cinema?.listening && this.cinema.output.ready && !this.cinema.output.paused))
    )
      return this.wake('playbackStalled')
    this.send({ type: 'clock.ping', sentAt })
  }
  private applyState(room: RoomState) {
    const old = this.view.room
    const first = this.view.phase !== 'online'
    const me = room.members.find((m) => m.id === this.auth?.id)
    if (!me) return this.disconnect('当前设备已不在房间')
    if (!me.host && this.view.info?.local) {
      if (this.auth) this.remember(this.auth, false)
      this.update({ info: guestInfo(this.view.info) })
    }
    if (me.name !== old?.members.find((m) => m.id === me.id)?.name)
      store.put(this.guestView ? 'guestName' : 'name', me.name)
    if (old?.screenOwnerId && old.screenOwnerId !== room.screenOwnerId) {
      // A relay can end during its first buffer, before StreamView can unmount.
      if (nativeEdition) this.live.setScreenDelay(undefined, 0)
      if (old.relayId) {
        this.clearSlide()
        this.relay.stop()
        this.update({ frame: undefined })
        this.screen.stop()
      } else if (old.screenOwnerId === this.auth?.id) this.screen.stop()
      else this.screen.removePeer(old.screenOwnerId)
    }
    for (const peer of old?.members ?? []) {
      if (!room.members.some((member) => member.id === peer.id)) this.screen.removePeer(peer.id)
    }
    if (nativeEdition && this.view.followLive) this.followLiveCenter(room, me.id)
    this.live.observe(room.live ?? [], me.id)
    this.draft.observe(room.items, me.id)
    this.playlistWriter.observe(room.audio)
    this.update({ phase: 'online', room, problem: '' })
    if (this.view.info?.cinema) {
      this.cinema?.observe(room, me.id)
      this.mix?.observe(me)
    }
    if (this.view.info?.speakers) {
      if (first) this.send({ type: 'speaker.configure', role: localRole(), allowHost: false })
      if (first || me.speaker?.assigned !== old?.members.find((m) => m.id === me.id)?.speaker?.assigned)
        applySpeakerAssignment(first ? undefined : me.speaker?.assigned)
    }
    if (first) {
      clearTimeout(this.roomDeadline)
      this.restoring = false
      this.restoredDevice = false
      this.clearWakeProbe()
      this.staleUntil = 0
      this.failures = this.duplicates = 0
      this.lastClockReply = localTime()
      this.ping()
      this.sampleClock(this.socket, [160, 400, 800, 1500])
      this.keepAlive = window.setInterval(this.ping, 5000)
    }
    if (room.relayId && room.relayId !== old?.relayId && room.screenOwnerId === this.auth?.id) {
      if (this.slide) this.relay.present?.(room.relayId, this.slide.jpeg)
      else if (this.view.screen.stream) this.relay.publish(room.relayId, this.view.screen.stream)
    }
    this.player.sync(room.audio)
    this.reportAudio()
  }
  private reportAudio(force = false) {
    const { phase, room, sound } = this.view
    if (phase !== 'online' || !room) return
    const listening = sound.phase !== 'disabled' && sound.phase !== 'error'
    const readyFor = ['playing', 'scheduled', 'ready'].includes(sound.phase) ? room.audio.trackId : null
    const preload = sound.preload
    const nextReadyFor =
      readyFor &&
      preload &&
      (preload.phase === 'scheduled' || preload.phase === 'ready') &&
      preload.trackId === getNextTrack(room.audio)?.trackId
        ? preload.trackId
        : null
    // An early output needs advance notice to include the first sample.
    // Keep automatic track boundaries unchanged and report no private route data.
    const startLeadMs =
      nativeEdition && this.view.info?.nativeSync && listening
        ? Math.max(400, Math.min(7000, Math.ceil(playlistLeadMs() + 400 - this.view.playlistDelay)))
        : undefined
    const key = [listening, readyFor, nextReadyFor, startLeadMs].join('/')
    if (!force && this.lastStatus === key) return
    const current = room.members.find((m) => m.id === this.view.id)
    // An earlier status can still be in flight when a listener toggles twice.
    if (
      force ||
      this.lastStatus ||
      current?.listening !== listening ||
      current?.readyFor !== readyFor ||
      (current?.nextReadyFor ?? null) !== nextReadyFor
    ) {
      if (
        !this.send({
          type: 'audio.status',
          listening,
          readyFor,
          nextReadyFor,
          ...(startLeadMs && { startLeadMs }),
        })
      )
        return
    }
    this.lastStatus = key
  }

  private detach(temporary = false, renewing = false) {
    this.cinema?.detach(temporary || renewing)
    this.mix?.detach()
    applySpeakerAssignment()
    this.connecting = false
    clearTimeout(this.roomDeadline)
    this.clearWakeProbe()
    clearInterval(this.keepAlive)
    clearTimeout(this.reconnect)
    clearTimeout(this.statusRetry)
    this.transfer?.abort()
    this.lifetime.abort()
    this.lifetime = new AbortController()
    const offset = temporary ? this.clock.stats().offsetMs : undefined
    this.clock.reset()
    this.lastStatus = ''
    this.update({ phase: 'reconnecting', clock: this.clock.stats(), frame: undefined })
    this.relay.stop()
    this.screen.stop()
    this.clearSlide()
    this.player.suspend(temporary)
    this.live.suspend(offset)
  }
  private resetPlayback() {
    this.cinema?.resolvePickerRenewal()
    this.player.reset()
    this.live.reset()
  }
  private disconnect(problem: string, phase: 'join' | 'loading' = 'join', renewing = false) {
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    this.auth = undefined
    this.restoring = false
    this.failures = this.duplicates = 0
    this.staleUntil = 0
    this.detach(false, renewing && !!this.view.info?.tls)
    if (!renewing) this.resetPlayback()
    this.bluetooth.disconnect()
    this.draft.reset()
    store.put(this.sessionKey, null, true)
    this.update({ phase, room: undefined, id: undefined, problem, toast: undefined })
  }
  leave() {
    if (this.view.info?.remembered && !this.view.info.local) {
      // Suppress automatic re-entry even if the network vanished before logout.
      store.put('skipDevice', '1')
      void this.platform.files
        .forgetDevice?.()
        .then(syncNativeCookies)
        .catch(() => {
          if (nativeEdition && !this.auth && this.view.phase === 'join')
            this.update({
              problem: '已退出本机。未能确认主机已撤销授权，请让主机检查存储并更换配对码。',
            })
        })
      this.update({ info: { ...this.view.info, remembered: false, permanent: false } })
    }
    // A user can cancel after hello but before the first snapshot. Release the
    // session on that same socket rather than occupying a seat until expiry.
    try {
      this.send({ type: 'session.leave' })
    } catch {
      // The socket may already be closing. Forget credentials locally regardless.
    }
    this.disconnect(this.view.room ? '已退出当前房间' : '')
    // An explicit exit can offer the local console button again. Its action
    // must fetch a fresh code and never reuse a guest's session.
    if (this.consoleAvailable && this.view.info && !this.view.info.local)
      this.update({ info: { ...this.view.info, local: true } })
  }
  async rememberDevice(permanent = false) {
    const info = this.view.info
    const token = this.auth?.token
    if (!token || !info?.deviceMemory || info.local || !this.platform.files.rememberDevice) return
    const signal = this.lifetime.signal
    await this.platform.files.rememberDevice(token, permanent)
    syncNativeCookies()
    if (signal.aborted) return
    store.put('skipDevice', null)
    await this.refreshInfo()
    if (signal.aborted) return
    if (!this.view.info?.remembered)
      throw new Error(
        nativeEdition
          ? '未能保存授权，请检查本机安全存储和主机连接'
          : '浏览器没有保留设备凭据，请允许此网站使用 Cookie',
      )
    this.notify(
      this.view.info.permanent
        ? '已永久记住，可随时在连接设置中撤销'
        : this.view.info.deviceMemory === 'month'
          ? '已记住此设备，30 天内可自动加入'
          : '本次开房期间可自动加入',
    )
  }
  async forgetDevice() {
    const info = this.view.info
    if (!info?.remembered || info.local || !this.platform.files.forgetDevice) return
    const signal = this.lifetime.signal
    await this.platform.files.forgetDevice()
    syncNativeCookies()
    if (signal.aborted || !this.view.info) return
    store.put('skipDevice', '1')
    this.update({ info: { ...this.view.info, remembered: false, permanent: false } })
    this.notify(
      nativeEdition
        ? '已取消记住设备，下次打开房间时需重新配对'
        : '已取消记住设备，关闭此标签页后需重新配对',
    )
  }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    const socket = this.socket
    this.socket = undefined
    this.auth = undefined
    socket?.close()
    this.detach()
    this.relay.dispose()
    this.bluetooth.dispose()
    this.screen.dispose()
    this.player.dispose()
    this.live.dispose()
    this.cinema?.dispose()
    this.mix?.dispose()
    this.draft.reset()
    this.listeners.clear()
    clearTimeout(this.toastTimer)
  }
  send(command: Command): boolean {
    if (
      this.socket?.readyState !== WebSocket.OPEN ||
      (this.view.phase !== 'online' && command.type !== 'session.leave')
    )
      return false
    this.socket.send(JSON.stringify(command))
    return true
  }
  configureSpeaker(role: SpeakerRole, allowHost: boolean) {
    setSpeakerRole(role)
    if (this.view.info?.speakers) this.send({ type: 'speaker.configure', role, allowHost })
  }
  rename(name: string) {
    this.send({ type: 'member.rename', name: name.trim() })
  }
  postText() {
    const room = this.view.room
    if (!room) return
    this.draft.submit(
      room.items,
      (command) => this.send(command),
      () => this.notify('发送尚未确认，文字已保留。请查看共享记录后再试。', true),
    )
  }
  setVolume(value: number) {
    this.player.setVolume(value)
    this.update({ volume: value })
    store.put('volume', String(value))
  }
  setPlaylistDelay = (ms: number) => {
    const value = nativeEdition
      ? monitorOffset(ms, this.view.playlistCenter)
      : adjustedMs(ms, audioRange.max, audioRange.min)
    if (value === this.view.playlistDelay) return
    this.player.setDelay(value)
    this.update({ playlistDelay: value })
    if (nativeEdition) this.reportAudio()
    store.put(nativeEdition ? 'native.playlistDelay' : 'playlistDelay', String(value))
  }
  setLiveDelay = (ms: number) => {
    const value = nativeEdition
      ? monitorOffset(ms, this.view.liveCenter)
      : adjustedMs(ms, audioRange.max, audioRange.min)
    if (value === this.view.liveDelay) return
    this.live.setDelay(nativeEdition ? liveOffset(value, this.view.liveCenter) : value)
    this.update({ liveDelay: value })
    store.put(nativeEdition ? 'native.liveDelay' : 'liveDelay', String(value))
  }
  setPlaylistCenter = (center: Center) => {
    const playlistCenter = monitorCenter(center)
    const playlistDelay = monitorOffset(this.view.playlistDelay, playlistCenter)
    this.player.setDelay(playlistDelay)
    this.update({ playlistCenter, playlistDelay })
    this.reportAudio()
    store.put('native.playlistDelay.center', String(playlistCenter))
    store.put('native.playlistDelay', String(playlistDelay))
  }
  private followLiveCenter(room: RoomState, id: string, pending?: string) {
    // A paired source already uses the picture clock. It must not shift
    // independently playing application audio on this device.
    const sources = (room.live ?? []).filter((s) => !s.music && s.ownerId !== this.live.screenOwner)
    if (!sources.length && room.live?.some((s) => s.music)) return
    const active = sources.filter(
      (s) => s.listeners.includes(id) || s.ownerId === id || s.id === pending,
    )
    const refs = new Set((active.length ? active : sources).map((s) => s.centerMs ?? 3000))
    const center = refs.size === 1 ? [...refs][0]! : 3000
    if (this.view.liveCenter !== center || !this.view.followLive) this.applyLiveCenter(center, true)
  }
  followLive = () => {
    if (!this.view.room || !this.view.id) return
    store.put('native.liveDelay.center', null)
    this.followLiveCenter(this.view.room, this.view.id)
  }
  setLiveCenter = (center: Center) => {
    this.applyLiveCenter(center, false)
    store.put('native.liveDelay.center', String(center))
    store.put('native.liveDelay', String(this.view.liveDelay))
    if (this.view.info?.nativeSync && this.live.count)
      this.send({ type: 'sync.window', scope: 'live', centerMs: center })
  }
  private applyLiveCenter(center: Center, followLive: boolean) {
    const liveCenter = monitorCenter(center)
    const liveDelay = monitorOffset(
      followLive ? Number(store.get('native.liveDelay')) : this.view.liveDelay,
      liveCenter,
    )
    this.live.setDelay(liveOffset(liveDelay, liveCenter))
    if (this.live.center !== undefined) this.live.center = liveCenter
    this.update({ liveCenter, liveDelay, followLive })
    this.live.reportFollow()
  }
  private clearSlide() {
    if (!this.slide) return
    URL.revokeObjectURL(this.slide.url)
    this.slide = undefined
    this.update({ frame: undefined, screen: { phase: 'idle', stream: null, viewers: 0 } })
  }
  presentSlide(jpeg: Blob) {
    if (!this.relay.present) throw new Error('设备未启用图片演示')
    if (this.view.room?.screenOwnerId || this.view.screen.phase !== 'idle')
      throw new Error('请等待房间内的共享结束')
    if (!this.send({ type: 'screen.start', mode: 'relay' })) throw new Error('房间连接已断开')
    this.slide = { jpeg, url: URL.createObjectURL(jpeg) }
    this.update({ frame: this.slide.url, screen: { phase: 'sharing', stream: null, viewers: 0 } })
  }
  async startShare(audio: boolean, fps: number, mode: 'direct' | 'relay') {
    await this.screen.start({ audio: mode === 'direct' && audio, fps: mode === 'relay' ? 5 : fps })
    if (
      !this.send({
        type: 'screen.start',
        mode,
        ...(nativeEdition &&
          this.view.info?.nativeSync && {
            centerMs: restoreMonitor(store.get('native.screen.send')).buffer,
          }),
      })
    )
      this.screen.stop()
  }
  relayTiming(owner: string | undefined, video = 0, audio = 0, withAudio = false) {
    if (nativeEdition) {
      this.relay.setDelay?.(video)
      const switched = this.live.screenOwner !== owner
      this.live.setScreenDelay(owner, audio - LIVE_LEAD_MS)
      if (switched && this.view.followLive && this.view.room && this.view.id)
        this.followLiveCenter(this.view.room, this.view.id)
      return
    }
    this.relay.setDelay?.(video + (withAudio ? LIVE_LEAD_MS : 0))
    this.live.setScreenDelay(owner, audio)
  }
  watchShare() {
    const room = this.view.room
    if (!room?.screenOwnerId || room.screenOwnerId === this.view.id) return
    if (room.relayId) {
      this.update({ frame: null, screen: { phase: 'connecting', stream: null, viewers: 0 } })
      this.relay.watch(room.relayId)
      if (nativeEdition) {
        const timing = restoreMonitor(store.get('native.screen.watch'))
        const center = room.screenCenter ?? timing.buffer
        this.relayTiming(
          room.screenOwnerId,
          center + monitorOffset(timing.video, center),
          center + monitorOffset(timing.audio, center),
        )
      }
    } else this.screen.watch(room.screenOwnerId)
  }
  stopShare() {
    if (nativeEdition) this.relayTiming(undefined)
    else this.live.setScreenDelay(undefined, 0)
    if (this.view.screen.phase === 'sharing' || this.view.room?.screenOwnerId === this.view.id)
      this.send({ type: 'screen.stop' })
    this.clearSlide()
    this.update({ frame: undefined })
    this.relay.stop()
    this.screen.stop()
  }
  async connectBluetooth() {
    if (this.view.pairing) return
    this.update({ pairing: true })
    try {
      await this.bluetooth.connect()
    } finally {
      this.update({ pairing: false })
    }
  }

  private read(id: string, signal: AbortSignal) {
    if (!this.auth) throw new Error('请先连接房间')
    return this.platform.files.download(this.auth.token, id, signal)
  }
  private sourceURL(id: string, signal: AbortSignal) {
    if (!this.auth || !this.platform.files.sourceURL) throw new Error('当前设备不支持分段播放')
    return this.platform.files.sourceURL(this.auth.token, id, signal)
  }

  async download(file: FileEntry) {
    if (this.auth && nativeDownload(file, this.auth.token)) return
    const signal = this.lifetime.signal
    if (file.segmented) {
      const address = await this.sourceURL(file.id, signal)
      ensureActive(signal)
      const link = document.createElement('a')
      link.href = address + '?download=1'
      link.download = file.name
      link.rel = 'noreferrer'
      document.body.appendChild(link)
      link.click()
      link.remove()
      return
    }
    const data = await this.read(file.id, signal)
    ensureActive(signal)
    const link = document.createElement('a')
    const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }))
    link.href = url
    link.download = file.name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }

  cancelUpload() {
    this.transfer?.abort()
  }
  async upload(file: File, asTrack = false) {
    if (asTrack) return this.enqueueFiles([file])
    await this.transferFiles([file], false)
  }

  async enqueueFiles(files: readonly File[]) {
    await this.playlistWriter.run(this.lifetime.signal, () => this.transferFiles(files, true))
  }

  private append(tracks: AudioTrack[]) {
    // An automatic boundary may have passed while probing or uploading. Appending
    // can use the latest observed order, without discarding any other member's edits.
    const current = this.view.room?.audio
    if (!current) throw new Error('未连接到房间')
    return this.playlistWriter.append(tracks, current, this.lifetime.signal, (requestId) =>
      this.send({ type: 'audio.enqueue', requestId, tracks, revision: current.revision }),
    )
  }

  private async transferFiles(selected: readonly File[], audio: boolean) {
    if (!selected.length) return
    if (!this.auth || !this.view.room) throw new Error('尚未连接')
    if (this.transfer) throw new Error('请等待上一个文件完成')
    const stored = this.view.room.items.filter((item): item is FileEntry => item.kind === 'file')
    if (selected.length + stored.length > LIMITS.files)
      throw new Error('房间最多保存 24 个文件，目前还能添加 ' + (LIMITS.files - stored.length) + ' 个')
    // Some phone file pickers omit the MIME type. Reuse the original Blob
    // without materialising the bytes. Still probe the content before streaming.
    const files = selected.map((file) => {
      if (file.type.startsWith('audio/')) return file
      const inferred = audioMime(file.name)
      if (
        !audio &&
        (!inferred ||
          (file.type &&
            file.type !== 'application/octet-stream' &&
            !(inferred === 'audio/mp4' && file.type === 'video/mp4')))
      )
        return file
      return new File([file], file.name, {
        type: inferred ?? 'audio/unknown',
        lastModified: file.lastModified,
      })
    })
    const isAudio = (file: File) => file.type.startsWith('audio/')
    for (const file of files) {
      if (file.size < 1 || file.size > (isAudio(file) ? STREAM_AUDIO_BYTES : LIMITS.fileBytes))
        throw new Error(file.name + ' 需大于 0 字节且不超过 ' + (isAudio(file) ? '1 GiB' : '64 MiB'))
    }
    const request = (this.transfer = new AbortController())
    const { signal } = request
    const token = this.auth.token
    const tracks: AudioTrack[] = []
    const durations: number[] = []
    const indexed = new Set<number>()
    const stream = new Set<number>()
    const show = (i: number, stage: string, percent: number) => {
      if (this.transfer !== request || signal.aborted) return
      const prefix = files.length > 1 ? i + 1 + '/' + files.length + ' · ' : ''
      this.update({ task: { name: stage + prefix + files[i]!.name, percent } })
    }
    try {
      // Check all files before making any of them available. Only one probe and
      // one upload run at a time, so a large selection cannot exhaust the device.
      let bytes = stored.reduce((sum, file) => sum + (file.segmented ? 0 : file.size), 0)
      let disk = stored.reduce((sum, file) => sum + (file.segmented ? file.size : 0), 0)
      for (const [i, file] of files.entries()) {
        if (audio || (isAudio(file) && file.size > MAX_AUDIO_BYTES)) {
          show(i, '检查音频 · ', 0)
          try {
            const { durationMs: duration, indexed: precise } = await this.probeTrack(file, signal)
            if (precise) indexed.add(i)
            ensureActive(signal)
            durations[i] = duration
            if (file.size > MAX_AUDIO_BYTES || duration > MAX_AUDIO_MS) stream.add(i)
          } catch (error) {
            ensureActive(signal)
            throw new Error(file.name + ' · ' + friendlyError(error))
          }
        }
        if (stream.has(i)) disk += file.size
        else bytes += file.size
      }
      if (bytes > LIMITS.storageBytes) throw new Error('房间内存不足，请先在共享记录中移除部分文件')
      if (disk > STREAM_ROOM_BYTES) throw new Error('分段音频最多保留 2 GiB，请先移除部分音频')
      if (stream.size && !this.platform.files.uploadSegmented) throw new Error('当前设备不支持分段上传')
      for (const [i, file] of files.entries()) {
        ensureActive(signal)
        show(i, '', 0)
        const meta = stream.has(i)
          ? await this.platform.files.uploadSegmented!(
              token,
              file,
              durations[i]!,
              (percent) => show(i, '分段上传 · ', percent),
              signal,
            )
          : await this.platform.files.upload(token, file, (percent) => show(i, '', percent), signal)
        if (audio)
          tracks.push({
            trackId: meta.id,
            durationMs: durations[i]!,
            ...(meta.segmented || indexed.has(i) ? { segmented: true } : {}),
          })
        ensureActive(signal)
      }
      if (audio) {
        // A sent command can no longer be cancelled by an upload abort.
        this.update({ task: undefined })
        await this.append(tracks)
      } else this.notify('文件已分享到房间')
    } catch (error) {
      if (
        tracks.length &&
        !this.lifetime.signal.aborted &&
        this.view.phase === 'online' &&
        this.auth?.token === token
      ) {
        const message = tracks.length + ' 个文件已保存，可从房间音频添加'
        if (signal.aborted) this.notify('已取消 · ' + message)
        else throw new Error(friendlyError(error) + '。' + message)
      }
      throw error
    } finally {
      if (this.transfer === request) {
        this.transfer = undefined
        this.update({ task: undefined })
      }
    }
  }

  async chooseTrack(file: FileEntry) {
    const signal = this.lifetime.signal
    await this.playlistWriter.run(signal, () => this.appendFile(file, signal))
  }

  // Only the duration probe shares the player's network deadline. An ordinary
  // file download has no reason to block the queue or inherit this limit.
  private async readForProbe(id: string, signal: AbortSignal) {
    ensureActive(signal)
    const request = new AbortController()
    const cancel = () => request.abort(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    const timer = window.setTimeout(() => {
      request.abort(new Error('读取房间音频超时，请检查网络连接后重试'))
    }, AUDIO_TRANSFER_TIMEOUT_MS)
    try {
      const aborted = new Promise<never>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
      return await Promise.race([this.read(id, request.signal), aborted])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
  }

  private async probeTrack(
    file: Blob,
    signal: AbortSignal,
  ): Promise<{ durationMs: number; indexed?: boolean }> {
    if (this.platform.files.sourceURL && this.platform.probeDuration === browserPlatform.probeDuration) {
      const exact = await probeIndexedM4a(file, signal)
      if (exact !== undefined) return { durationMs: exact, indexed: true }
    }
    const probe = this.platform.probeStreamDuration ?? browserPlatform.probeStreamDuration
    // Long compressed files may be much smaller than 32 MiB. Check metadata
    // first so decoding a small container never forces hours of PCM into RAM.
    if (file.size > MAX_AUDIO_BYTES || this.platform.probeDuration === browserPlatform.probeDuration) {
      const duration = await probe(file, signal)
      if (file.size > MAX_AUDIO_BYTES || duration > MAX_AUDIO_MS) return { durationMs: duration }
    }
    return {
      durationMs: await (this.platform.probeDuration ?? browserPlatform.probeDuration)(file, signal),
    }
  }

  private async appendFile(file: FileEntry, signal: AbortSignal) {
    const room = this.view.room
    if (!room || room.audio.playlist?.some((track) => track.trackId === file.id)) return
    if (file.size > STREAM_AUDIO_BYTES) throw new Error('同播音频最大 1 GiB')
    let durationMs = file.durationMs
    let indexed = false
    if (durationMs === undefined) {
      if (file.size > MAX_AUDIO_BYTES)
        durationMs = await (this.platform.probeStreamDuration ?? browserPlatform.probeStreamDuration)(
          await this.sourceURL(file.id, signal),
          signal,
        )
      else {
        const result = await this.probeTrack(
          new Blob([await this.readForProbe(file.id, signal)], { type: file.mime }),
          signal,
        )
        durationMs = result.durationMs
        indexed = !!result.indexed
      }
    }
    if (durationMs > STREAM_AUDIO_MS) throw new Error('同播时长最多 2 小时')
    ensureActive(signal)
    if (!this.view.room?.audio.playlist?.some((track) => track.trackId === file.id))
      await this.append([{ trackId: file.id, durationMs, ...(indexed ? { segmented: true } : {}) }])
  }
}
