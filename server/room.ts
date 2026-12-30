import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocket } from 'ws'
import { getNextTrack, trackEndAt } from '../shared/media.ts'
import {
  LIMITS,
  command,
  hello,
  type BoardItem,
  type Command,
  type Credentials,
  type FileEntry,
  type JoinRequest,
  type Member,
  type RoomState,
  type ServerEvent,
} from '../shared/protocol.ts'
import { LiveRoom } from './live.ts'
import { CinemaRoom, isCinemaCommand } from './cinema.ts'
import { adjustVolume, isVolumeCommand } from './room-volume.ts'
import { isMoviePacket } from '../shared/cinema.ts'
import { LiveBackfill } from './live-backfill.ts'
import { nativeEdition } from '../shared/edition.ts'
import { RememberedDevices } from './devices.ts'
import { SegmentedAudioStore } from './segmented.ts'
import { ScreenRoom } from './screen.ts'
import { MemoryFileStore, ensureSpace, type FileStore } from './files.ts'
import { RateLimit, RoomError } from './errors.ts'
import { advanceAudio, applyAudio, stopped, unlistTrack } from './timeline.ts'

interface Session {
  member: Member
  sender?: boolean
  startLeadMs?: number
  history?: LiveBackfill
  device?: string
  needsPairing?: boolean
  token: string
  socket?: WebSocket
  expires: number
  changes: RateLimit
  transfers: RateLimit
  playbackReports: RateLimit
  liveReports: RateLimit
  mix: RateLimit
  backfills: RateLimit
}

function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

function sendPayload(socket: WebSocket, payload: string): void {
  if (socket.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > 2 * 1024 * 1024) socket.close(4010, 'Slow client')
  else socket.send(payload)
}
function send(socket: WebSocket, event: ServerEvent): void {
  sendPayload(socket, JSON.stringify(event))
}

function deliver(session: Session, event: ServerEvent): void {
  if (session.socket) send(session.socket, event)
}

function makeItem(session: Session) {
  return {
    id: randomUUID(),
    authorId: session.member.id,
    authorName: session.member.name,
    createdAt: Date.now(),
  }
}

export class Room {
  code = newCode()
  locked = false
  private sessions = new Map<string, Session>()
  private resumeChecks = new WeakMap<WebSocket, Promise<void>>()
  private members = new Map<string, Session>()
  private board: BoardItem[] = []
  private readonly files: FileStore
  private audio = stopped()
  private audioTimer?: ReturnType<typeof setTimeout>
  readonly screen = new ScreenRoom()
  readonly segmented = new SegmentedAudioStore()
  private readonly live = new LiveRoom()
  private readonly cinema = new CinemaRoom()
  readonly devices: RememberedDevices
  private joining = new Map<string, { limit: RateLimit; last: number }>()

  constructor(files: FileStore = new MemoryFileStore(), devices = new RememberedDevices()) {
    this.files = files
    this.devices = devices
  }

  join(input: JoinRequest, ip: string, local: boolean, sender = false): Credentials {
    this.sweep()
    const host = Boolean(input.host && local)
    if (input.host && !local) throw new RoomError('role', '只能在主机回环地址管理房间', 403)
    if (this.locked && !host) throw new RoomError('locked', '房间已锁定，请联系主机解锁', 403)
    const now = Date.now()
    const guard = this.joining.get(ip) ?? { limit: new RateLimit(8, 1 / 6), last: now }
    guard.last = now
    this.joining.set(ip, guard)
    if (!guard.limit.take()) throw new RoomError('rate', '尝试过于频繁，请稍后再试', 429)
    if (!timingSafeEqual(Buffer.from(input.code), Buffer.from(this.code))) {
      throw new RoomError('code', '配对码不正确或已更换', 403)
    }
    this.joining.delete(ip)
    return this.admit(input, host, now, undefined, !host && sender)
  }

  rememberDevice(token: string, previous?: string, permanent = false) {
    const session = this.sessions.get(token)
    if (!session || session.member.host) throw new RoomError('role', '仅普通设备可以记住配对', 403)
    if (session.needsPairing)
      throw new RoomError('device', '配对码已更换，请用新码配对后再记住设备', 403)
    if (this.locked) throw new RoomError('locked', '房间已锁定，请联系主机解锁', 403)
    if (session.socket && !session.changes.take())
      throw new RoomError('rate', '操作过于频繁，请稍后再试', 429)
    try {
      const { digest, secret } = this.devices.issue(previous, permanent, session.device)
      session.device = digest
      return secret
    } catch {
      // A failed opt-in during join must not leave an unreachable seat behind.
      if (!session.socket) this.drop(session, 4001)
      throw new RoomError('device', '主机无法保存授权，请检查主机存储或仅本次加入', 503)
    }
  }

  // A force-stopped phone can leave a half-open TLS socket behind for two
  // heartbeat cycles. Probe that specific connection before offering a new
  // ticket. Active pages respond automatically and still get duplicate protection.
  async checkPreviousDevice(secret: string | undefined, sender = false) {
    const device = this.devices.lookup(secret)
    if (!device || this.locked) return
    for (const session of this.sessions.values()) {
      const socket = session.socket
      if (!socket || session.device !== device || !!session.sender !== sender) continue
      const pending = this.resumeChecks.get(socket)
      if (pending) return pending
      const check = new Promise<void>((resolve) => {
        const alive = () => finish(false)
        const closed = () => finish(true)
        const timer = setTimeout(closed, 3500)
        const finish = (stale: boolean) => {
          clearTimeout(timer)
          socket.off('close', closed)
          socket.off('pong', alive)
          socket.off('message', alive)
          if (stale && session.socket === socket) {
            this.drop(session)
            socket.terminate()
          }
          resolve()
        }
        socket.once('close', closed)
        socket.once('pong', alive)
        socket.once('message', alive)
        try {
          socket.ping()
        } catch {
          closed()
        }
      })
      this.resumeChecks.set(socket, check)
      try {
        await check
      } finally {
        this.resumeChecks.delete(socket)
      }
      return
    }
  }

  restoreDevice(
    identity: Pick<JoinRequest, 'name' | 'kind'>,
    secret: string | undefined,
    sender = false,
  ) {
    this.sweep()
    const device = this.devices.lookup(secret)
    if (!device) throw new RoomError('device', '设备授权已失效，请重新配对', 401)
    if (this.locked) throw new RoomError('locked', '房间已锁定，请联系主机解锁', 403)
    for (const existing of this.sessions.values()) {
      // The projection foreground service is a separate connection. Allow
      // one concurrent sender and one receiver, never a second of either.
      if (existing.device !== device || !!existing.sender !== sender) continue
      if (existing.socket) throw new RoomError('connected', '该设备已在其他页面连接', 409)
      // Replace the old short-lived socket ticket without reserving two seats.
      this.drop(existing, 4001)
    }
    return this.admit(identity, false, Date.now(), device, sender)
  }

  private admit(
    input: Pick<JoinRequest, 'name' | 'kind'>,
    host: boolean,
    now: number,
    device?: string,
    sender = false,
  ): Credentials {
    const current = [...this.sessions.values()]
    if (
      current.length >= LIMITS.members ||
      (!host && !current.some((s) => s.member.host) && current.length >= LIMITS.members - 1)
    ) {
      throw new RoomError('full', '房间已满，请稍后再试', 409)
    }
    const id = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const member: Member = {
      id,
      name: input.name,
      kind: input.kind,
      host,
      listening: false,
      readyFor: null,
      nextReadyFor: null,
    }
    const session: Session = {
      member,
      sender,
      device,
      token,
      expires: now + LIMITS.resumeMs,
      changes: new RateLimit(18, 4),
      transfers: new RateLimit(LIMITS.files, 2),
      playbackReports: new RateLimit(12, 5),
      liveReports: new RateLimit(12, 5),
      mix: new RateLimit(22, 10),
      backfills: new RateLimit(8, 1),
    }
    this.sessions.set(token, session)
    this.members.set(id, session)
    return { id, token }
  }

  authenticate(header: string | undefined, local: boolean): Session {
    const session = header?.startsWith('Bearer ') ? this.sessions.get(header.slice(7)) : undefined
    if (
      !session?.socket ||
      session.socket.readyState !== WebSocket.OPEN ||
      (session.member.host && !local)
    ) {
      throw new RoomError('session', '请重新配对后再试', 401)
    }
    return session
  }

  private snapshot(): RoomState {
    return {
      members: [...this.members.values()].filter((s) => s.socket).map((s) => s.member),
      items: this.board,
      live: this.live.snapshot(),
      ...(nativeEdition && this.cinema.state && { cinema: this.cinema.state }),
      audio: this.audio,
      screenOwnerId: this.screen.owner,
      ...(this.screen.center && { screenCenter: this.screen.center }),
      relayId: this.screen.relayId,
      locked: this.locked,
    }
  }

  private broadcast(): void {
    // A new connection or file event can be served before an overdue timer.
    this.updatePlayback(Date.now())
    const event: ServerEvent = { type: 'room.state', room: this.snapshot() }
    const payload = JSON.stringify(event)
    for (const { socket, history, member } of this.sessions.values()) {
      history?.prune(event.room.live ?? [], member.id)
      if (socket) sendPayload(socket, payload)
    }
  }

  private drop(session: Session, code?: number): void {
    session.history?.close()
    session.history = undefined
    const { socket, member } = session
    session.socket = undefined
    session.expires = Date.now() + LIMITS.resumeMs
    member.listening = false
    delete member.speaker
    delete member.volume
    // Remote access belongs to this pair of live connections only.
    if (member.host && socket) {
      for (const { member: listener } of this.members.values()) {
        if (listener.volume?.hostId === member.id) delete listener.volume
        if (!listener.speaker) continue
        listener.speaker.allowHost = false
        delete listener.speaker.assigned
      }
    }
    member.readyFor = null
    member.nextReadyFor = null
    this.screen.remove(member.id)
    this.live.drop(member.id)
    this.cinema.drop(member.id)
    this.segmented.drop(member.id)
    if (code !== undefined) {
      if (code === 1000 || code === 4003) this.devices.revoke(session.device)
      this.sessions.delete(session.token)
      this.members.delete(member.id)
      socket?.close(code, code === 4003 ? 'Removed' : 'Left')
    }
    if (socket) this.broadcast()
  }

  attach(socket: WebSocket, local: boolean): void {
    let session: Session | undefined
    const timeout = setTimeout(() => socket.close(4001, 'Authentication timeout'), 5000)
    const rate = new RateLimit(160, 60)
    const binaryRate = new RateLimit(100, 90)
    const cinemaRate = new RateLimit(260, 46)
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(timeout)
      // A projection ends on disconnection and requires a new system grant.
      // Do not reserve its seat for socket resumption or revoke its device.
      if (session?.socket === socket) this.drop(session, session.sender ? 4001 : undefined)
    })
    socket.on('message', (raw, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return
      if (session && binary) {
        if (session.socket !== socket) return
        if (nativeEdition && Buffer.isBuffer(raw) && isMoviePacket(raw)) {
          if (!cinemaRate.take()) {
            socket.close(4008, 'Movie rate limit')
            return
          }
          this.cinema.forward(session.member.id, raw, Date.now(), (id, packet) => {
            const peer = this.members.get(id)?.socket
            if (peer?.readyState === WebSocket.OPEN && peer.bufferedAmount < 768 * 1024)
              peer.send(packet, { binary: true })
          })
          return
        }
        if (!binaryRate.take()) {
          socket.close(4008, 'Audio rate limit')
          return
        }
        if (Buffer.isBuffer(raw))
          this.live.forward(session.member.id, raw, Date.now(), (id, packet, sourceId, at) => {
            const receiving = this.members.get(id)
            if (receiving?.history?.append(sourceId, packet, at)) return
            const listener = receiving?.socket
            if (listener?.readyState === WebSocket.OPEN && listener.bufferedAmount < 192 * 1024)
              listener.send(packet, { binary: true })
          })
        return
      }
      if (!rate.take()) {
        socket.close(4008, 'Rate limit')
        return
      }
      const now = Date.now()
      let parsed: unknown
      if (!binary) {
        try {
          parsed = JSON.parse(raw.toString())
        } catch {
          /* Invalid input is handled below. */
        }
      }
      if (!session) {
        const first = hello.safeParse(parsed)
        const found = first.success ? this.sessions.get(first.data.token) : undefined
        if (!found || found.expires <= now || (found.member.host && !local)) {
          socket.close(4001, 'Invalid session or protocol')
          return
        }
        if (found.socket) {
          socket.close(4009, 'Already connected')
          return
        }
        session = found
        clearTimeout(timeout)
        session.socket = socket
        session.expires = Infinity
        this.broadcast()
        if (found.member.host) send(socket, { type: 'room.code', code: this.code })
        return
      }
      if (session.socket !== socket) return
      const decoded = command.safeParse(parsed)
      if (!decoded.success) {
        send(socket, { type: 'error', code: 'invalid', message: '命令格式不正确，请检查客户端版本' })
        return
      }
      try {
        this.handle(session, decoded.data, now)
      } catch (error) {
        if (!(error instanceof RoomError)) console.error('Nearcast room error', error)
        send(socket, {
          type: 'error',
          code: error instanceof RoomError ? error.code : 'internal',
          message: error instanceof RoomError ? error.message : '暂时无法完成操作',
          request: decoded.data.type,
          liveId:
            decoded.data.type.startsWith('live.') && 'id' in decoded.data ? decoded.data.id : undefined,
          requestId: decoded.data.type === 'audio.enqueue' ? decoded.data.requestId : undefined,
        })
      }
    })
  }

  private playlistLead() {
    let lead = 400
    if (nativeEdition)
      for (const session of this.sessions.values())
        if (session.socket && session.member.listening) lead = Math.max(lead, session.startLeadMs ?? 0)
    return lead
  }

  private handle(session: Session, request: Command, now: number): void {
    const member = session.member
    if (request.type === 'clock.ping') {
      deliver(session, {
        type: 'clock.pong',
        sentAt: request.sentAt,
        receivedAtServer: now,
        sentAtServer: Date.now(),
      })
      return
    }
    if (request.type === 'screen.signal') {
      const target = this.members.get(request.to)
      if (!target?.socket) throw new RoomError('screen_peer', '对方已下线')
      this.screen.accept(member.id, request.to, request.signal)
      deliver(target, { type: 'screen.signal', from: member.id, signal: request.signal })
      return
    }
    if (request.type === 'session.leave') {
      // Stopping an Android projection is not an explicit sign-out of the
      // authenticated app. The device's forget button and host kicks revoke.
      this.drop(session, session.sender ? 4001 : 1000)
      return
    }
    // Releasing a capture must work even when the member has exhausted the edit budget.
    if (isCinemaCommand(request) || isVolumeCommand(request)) {
      if (!nativeEdition || session.sender) throw new RoomError('mode', '请使用新版原生房间', 403)
      const releasing =
        request.type === 'cinema.close' ||
        request.type === 'cinema.pause' ||
        (request.type === 'cinema.listen' && request.role === null) ||
        request.type === 'volume.revoke'
      if (!releasing && !session.mix.take()) throw new RoomError('rate', '操作过于频繁，请稍后再试', 429)
      const preload =
        request.type === 'cinema.listen' &&
        request.role &&
        request.preload &&
        !this.cinema.state?.listeners.some((listener) => listener.id === member.id)
      const changed = isCinemaCommand(request)
        ? this.cinema.change(member, request, now)
        : adjustVolume(
            member,
            request,
            [...this.members.values()].filter((s) => s.socket).map((s) => s.member),
          )
      if (changed) {
        this.broadcast()
        if (preload)
          this.cinema.preload(member.id, now, (packet) => {
            const peer = session.socket
            if (peer?.readyState !== WebSocket.OPEN || peer.bufferedAmount >= 768 * 1024) return false
            peer.send(packet, { binary: true })
            return true
          })
      }
      return
    }
    if (request.type === 'speaker.configure' && !request.allowHost && member.speaker?.allowHost) {
      member.speaker = { role: request.role, allowHost: false }
      this.broadcast()
      return
    }
    if (request.type === 'live.follow') {
      if (!nativeEdition || session.sender) return
      if (request.ids.length && !session.liveReports.take())
        throw new RoomError('rate', '请稍后更新跟随状态', 429)
      if (this.live.change(member, request, now)) this.broadcast()
      return
    }
    if (request.type === 'live.stop' || (request.type === 'live.listen' && !request.enabled)) {
      if (this.live.change(member, request, now)) this.broadcast()
      return
    }
    if (request.type === 'screen.stop') {
      if (!this.screen.owner) return
      if (!member.host && member.id !== this.screen.owner)
        throw new RoomError('role', '仅分享者或主机可以停止共享', 403)
      this.screen.clear()
      this.broadcast()
      return
    }
    if (request.type.startsWith('audio.') && this.updatePlayback(now)) this.broadcast()
    const limit = request.type === 'audio.status' ? session.playbackReports : session.changes
    if (!limit.take()) throw new RoomError('rate', '操作过于频繁，请稍后再试', 429)
    if ((request.type.startsWith('room.') || request.type === 'board.clear') && !member.host) {
      throw new RoomError('role', '仅主机能执行此操作', 403)
    }
    switch (request.type) {
      case 'speaker.configure': {
        const allowHost = request.allowHost && !member.host
        if (allowHost && ![...this.members.values()].some((s) => s.socket && s.member.host))
          throw new RoomError('speaker_host', '请等待主机上线')
        if (
          !member.speaker?.assigned &&
          member.speaker?.role === request.role &&
          member.speaker.allowHost === allowHost
        )
          return
        member.speaker = { role: request.role, allowHost }
        break
      }
      case 'speaker.assign': {
        if (!member.host) throw new RoomError('role', '仅主机能分配声道', 403)
        const target = this.members.get(request.id)
        if (!target?.socket || !target.member.speaker?.allowHost || target.member.host)
          throw new RoomError('speaker_access', '该设备未授权主机分配声道', 403)
        const speaker = target.member.speaker
        if ((speaker.assigned ?? null) === request.role) return
        if (request.role === null) delete speaker.assigned
        else speaker.assigned = request.role
        break
      }
      case 'live.publish':
        if (!this.live.change(member, request, now)) return
        break
      case 'live.listen': {
        if (this.live.change(member, request, now)) this.broadcast()
        const socket = session.socket
        if (socket && request.enabled && request.bufferMs && session.backfills.take()) {
          if (nativeEdition) {
            const history = (session.history ??= new LiveBackfill(
              () => socket.bufferedAmount,
              (packet) => {
                if (socket.readyState === WebSocket.OPEN) socket.send(packet, { binary: true })
              },
            ))
            history.request(request.id, request.bufferMs)
            this.live.backfill(request.id, member.id, now, request.bufferMs, (packet, at) =>
              history.append(request.id, packet, at),
            )
            return
          }
          this.live.backfill(request.id, member.id, now, request.bufferMs, (packet) => {
            if (
              socket.readyState !== WebSocket.OPEN ||
              socket.bufferedAmount + packet.length > 1024 * 1024
            )
              return false
            socket.send(packet, { binary: true })
            return true
          })
        }
        return
      }
      case 'member.rename':
        member.name = request.name
        break
      case 'board.post': {
        const textItems = this.board.filter((item) => item.kind === 'text')
        if (textItems.length >= LIMITS.texts)
          this.board = this.board.filter((item) => item.id !== textItems[0]?.id)
        this.board.push({ ...makeItem(session), kind: 'text', text: request.text })
        break
      }
      case 'board.delete': {
        const item = this.board.find((entry) => entry.id === request.id)
        if (!item) throw new RoomError('missing', '内容已过期或已被删除', 404)
        if (!member.host && item.authorId !== member.id)
          throw new RoomError('role', '只能删除自己分享的内容', 403)
        this.remove(item.id, now)
        break
      }
      case 'board.clear':
        this.board = []
        this.files.clear()
        this.segmented.clear()
        this.setAudio(stopped(this.audio.revision + 1))
        break
      case 'room.rotate': {
        this.devices.clear()
        let next = newCode()
        while (next === this.code) next = newCode()
        this.code = next
        for (const s of this.members.values()) {
          s.needsPairing = true
          if (s.member.host) deliver(s, { type: 'room.code', code: this.code })
        }
        this.devices.confirmRevocation()
        return
      }
      case 'room.lock':
        this.locked = request.locked
        break
      case 'room.kick': {
        const target = this.members.get(request.id)
        if (!target || target.member.host) throw new RoomError('role', '不能移除该设备', 403)
        this.drop(target, 4003)
        this.devices.confirmRevocation()
        return
      }
      case 'screen.start':
        this.screen.begin(member.id, request.mode)
        if (nativeEdition) this.screen.center = request.centerMs
        break
      case 'sync.window': {
        if (!nativeEdition) return
        let changed = request.scope !== 'screen' && this.live.setCenter(member.id, request.centerMs)
        if (
          request.scope !== 'live' &&
          this.screen.owner === member.id &&
          this.screen.center !== request.centerMs
        ) {
          this.screen.center = request.centerMs
          changed = true
        }
        if (!changed) return
        break
      }
      case 'audio.status': {
        if (nativeEdition) session.startLeadMs = request.listening ? request.startLeadMs : undefined
        // A packet reporting A + preloaded B can cross the boundary into B.
        // Do not demote a listener we have already promoted for this track.
        if (
          request.listening &&
          this.audio.trackId &&
          request.readyFor &&
          request.readyFor !== this.audio.trackId &&
          request.nextReadyFor === this.audio.trackId &&
          member.readyFor === this.audio.trackId
        )
          return
        const ready =
          request.listening && request.readyFor === this.audio.trackId ? this.audio.trackId : null
        const following = getNextTrack(this.audio)?.trackId
        const nextReady = ready && following && request.nextReadyFor === following ? following : null
        if (
          member.listening === request.listening &&
          member.readyFor === ready &&
          member.nextReadyFor === nextReady
        )
          return
        member.listening = request.listening
        member.readyFor = ready
        member.nextReadyFor = nextReady
        break
      }
      case 'audio.play':
      case 'audio.pause':
      case 'audio.seek':
      case 'audio.select':
      case 'audio.enqueue':
      case 'audio.reorder':
      case 'audio.remove':
      case 'audio.jump':
      case 'audio.loop':
      case 'audio.clear':
        this.setAudio(
          applyAudio(
            this.audio,
            request,
            now,
            (id) => this.files.get(id)?.meta ?? this.segmented.get(id),
            this.playlistLead(),
          ),
        )
        break
      default:
        request satisfies never
    }
    this.broadcast()
  }

  private setAudio(next: RoomState['audio']): void {
    if (next === this.audio) return
    const upcoming = getNextTrack(next)?.trackId
    for (const { member } of this.members.values()) {
      if (next.trackId !== this.audio.trackId) {
        member.readyFor = member.nextReadyFor === next.trackId ? next.trackId : null
        member.nextReadyFor = null
      }
      if (!upcoming || member.nextReadyFor !== upcoming) member.nextReadyFor = null
    }
    this.audio = next
    this.scheduleBoundary()
  }

  private updatePlayback(now: number): boolean {
    const advanced = advanceAudio(this.audio, now)
    if (advanced === this.audio) return false
    this.setAudio(advanced)
    return true
  }

  private scheduleBoundary(): void {
    clearTimeout(this.audioTimer)
    const expected = this.audio
    if (!expected.running) return
    // Extremely short clips must not create an unbounded callback loop. This timer
    // updates room metadata only. Clients have already scheduled the actual sound.
    const delay = Math.max(50, trackEndAt(expected) - Date.now())
    this.audioTimer = setTimeout(() => {
      if (this.audio !== expected) return
      if (this.updatePlayback(Date.now())) this.broadcast()
      else this.scheduleBoundary()
    }, delay)
    this.audioTimer.unref()
  }

  private remove(id: string, now: number): void {
    this.updatePlayback(now)
    this.board = this.board.filter((item) => item.id !== id)
    this.files.remove(id)
    this.segmented.remove(id)
    this.setAudio(unlistTrack(this.audio, id, now, this.playlistLead()))
  }

  private checkStorage(session: Session) {
    if (!session.socket || this.sessions.get(session.token) !== session)
      throw new RoomError('session', '设备已离线', 401)
    if (!session.transfers.take()) throw new RoomError('rate', '上传过于频繁', 429)
    if (this.board.filter((item) => item.kind === 'file').length >= LIMITS.files)
      throw new RoomError('capacity', '房间最多保留 24 个文件，请先移除不需要的文件', 409)
  }
  addSegmented(
    session: Session,
    entry: { id: string; name: string; mime: string; size: number; durationMs: number },
  ): FileEntry {
    this.checkStorage(session)
    const meta: FileEntry = { ...makeItem(session), ...entry, kind: 'file', segmented: true }
    this.board.push(meta)
    this.broadcast()
    return meta
  }
  addFile(session: Session, name: string, mime: string, bytes: Buffer): FileEntry {
    this.checkStorage(session)
    ensureSpace(this.files, bytes.length)
    const meta: FileEntry = { ...makeItem(session), kind: 'file', name, mime, size: bytes.length }
    this.files.put(meta, bytes)
    this.board.push(meta)
    this.broadcast()
    return meta
  }

  file(id: string) {
    const file = this.files.get(id)
    if (!file) throw new RoomError('missing', '文件已过期或已被移除', 404)
    return file
  }

  sweep(): void {
    const now = Date.now()
    for (const [ip, guard] of this.joining) if (now - guard.last > 120_000) this.joining.delete(ip)
    for (const session of this.sessions.values()) if (session.expires <= now) this.drop(session, 4001)
    this.screen.expire(now)
    this.segmented.sweep(now)
    let changed = this.live.sweep(now)
    for (const item of this.board) {
      if (item.createdAt + LIMITS.keepMs <= now) {
        if (
          this.audio.running &&
          this.sessions.size &&
          this.audio.playlist?.some((t) => t.trackId === item.id)
        )
          continue
        this.remove(item.id, now)
        changed = true
      }
    }
    if (this.updatePlayback(now) || changed) this.broadcast()
  }

  dispose(): void {
    clearTimeout(this.audioTimer)
    for (const session of this.sessions.values()) {
      session.history?.close()
      const { socket } = session
      session.socket = undefined
      socket?.terminate()
    }
    this.sessions.clear()
    this.members.clear()
    this.joining.clear()
    this.files.clear()
    this.board = []
    this.screen.clear()
    this.live.clear()
    this.cinema.clear()
    this.segmented.dispose()
    this.audio = stopped()
  }
}
