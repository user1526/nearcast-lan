/** Node 24 integration example. Receives live PCM only, never opens a system output. */
import WebSocket from 'ws'
import { EventEmitter } from 'node:events'
import { privateV4 } from '../server/transport.ts'
import { RoomClock } from '../client/audio/clock.ts'
import { command, credentials, joinRequest, serverEvent, VERSION } from './protocol.ts'
import {
  decodeLiveFrame,
  LIVE_CHANNELS,
  LIVE_FRAME_MS,
  LIVE_LEAD_MS,
  LIVE_RATE,
  MUSIC_TARGET_MS,
  type LiveFrame,
  type LiveSource,
} from './live.ts'
import type { SpeakerRole, SpeakerState } from './speakers.ts'

export interface ReceiverOptions {
  address: string
  name: string
  code: string
  role?: SpeakerRole
  allowHost?: boolean
  allowHttp?: boolean
}
export type LiveMeta = Pick<LiveSource, 'music' | 'centerMs'>
export interface ReceiverSnapshot {
  sources: ReadonlyArray<LiveMeta & { id: string; label: string; ownerId: string; listening: boolean }>
  speaker: SpeakerState
}
export interface ReceivedPCM extends LiveFrame, LiveMeta {
  /** Packet playAt converted to local Unix ms, without adjusting the source buffer. */
  localAtMs: number
  /** Suggested local Unix ms before hardware compensation. Legacy frames may omit it. */
  targetAtMs?: number
  /** Recommended mix. The two channels in pcm remain untouched. */
  role: SpeakerRole
}
export type ReceiverEvents = {
  state: [ReceiverSnapshot]
  frame: [ReceivedPCM & { targetAtMs: number }]
  notice: [string]
  close: [number]
}

function liveMeta({ music, centerMs }: LiveMeta): LiveMeta {
  if (music) return { music }
  return centerMs ? { centerMs } : {}
}

export async function connectReceiver(options: ReceiverOptions) {
  const url = new URL(options.address)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.href !== url.origin + '/' ||
    !(privateV4(url.hostname) || url.hostname === '127.0.0.1')
  )
    throw new Error('请使用局域网 IPv4 主机地址')
  if (url.protocol === 'http:' && !options.allowHttp) throw new Error('仅在受信任的网络中明确允许 HTTP')
  const join = joinRequest.safeParse({
    kind: 'desktop',
    name: options.name,
    code: options.code,
    host: false,
  })
  if (!join.success) throw new Error('请检查设备名和六位配对码')
  const setup = command.parse({
    type: 'speaker.configure',
    role: options.role ?? 'stereo',
    allowHost: options.allowHost ?? false,
  })
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(url.origin + path, {
      headers: { Origin: url.origin, 'X-Nearcast': '1', 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(7000),
      redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('接入请求失败 HTTP ' + response.status)
    }
    return response.json()
  }
  const caps = await request('/api/v1/capabilities')
  if (
    caps?.version !== 1 ||
    caps.protocol !== VERSION ||
    caps.live?.sampleRate !== LIVE_RATE ||
    caps.live?.channels !== LIVE_CHANNELS ||
    caps.live?.encoding !== 'pcm_s16le' ||
    caps.live.frameMs !== LIVE_FRAME_MS ||
    caps.live.clock !== 'server-unix-ms' ||
    !caps.speakers?.commands?.includes('speaker.configure')
  )
    throw new Error('主机未提供兼容的实时接收接口')
  const ticket = credentials.parse(await request('/api/join', join.data))
  const socket = new WebSocket(url.origin.replace(/^http/, 'ws') + '/ws', {
    origin: url.origin,
    followRedirects: false,
    perMessageDeflate: false,
    maxPayload: 4 * 1024 * 1024,
    handshakeTimeout: 6000,
  })
  const events = new EventEmitter<ReceiverEvents>()
  const now = () => performance.timeOrigin + performance.now()
  const clock = new RoomClock(now)
  let accept!: () => void, reject!: (error: Error) => void, finish!: (code: number) => void
  const admission = new Promise<void>((resolve, fail) => {
    accept = resolve
    reject = fail
  })
  const stopped = new Promise<number>((resolve) => {
    finish = resolve
  })
  let snapshot: ReceiverSnapshot | undefined
  let requested = false,
    admitted = false,
    closing = false
  const subscriptions = new Set<string>()
  const send = (packet: unknown) => {
    if (socket.readyState !== WebSocket.OPEN || closing) throw new Error('连接已关闭')
    socket.send(JSON.stringify(command.parse(packet)))
  }
  const ping = () => send({ type: 'clock.ping', sentAt: now() })
  const interval = setInterval(() => {
    if (requested && !closing && socket.readyState === WebSocket.OPEN) ping()
  }, 3000)
  const fail = (message: string) => {
    if (closing) return
    closing = true
    reject(new Error(message))
    socket.terminate()
    if (admitted) events.emit('notice', message)
  }
  const timeout = setTimeout(() => fail('等待房间确认超时'), 9000)
  const check = () => {
    if (!admitted && snapshot && clock.stats().samples) {
      admitted = true
      clearTimeout(timeout)
      accept()
    }
  }
  socket.once('close', (code) => {
    clearInterval(interval)
    clearTimeout(timeout)
    closing = true
    subscriptions.clear()
    reject(new Error('连接已关闭 ' + code))
    finish(code)
    events.emit('close', code)
  })
  socket.on('error', () => fail('房间连接中断'))
  socket.once('open', () =>
    socket.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: ticket.token })),
  )
  socket.on('message', (data, binary) => {
    if (closing) return
    if (binary) {
      if (!admitted || !snapshot || !Buffer.isBuffer(data)) return
      const frame = decodeLiveFrame(data)
      if (!frame?.playAt || !subscriptions.has(frame.id)) return
      const source = snapshot.sources.find((s) => s.id === frame.id && s.listening)
      if (!source) return
      const localAtMs = frame.playAt + clock.nativeTime().offset
      const targetMs = source.music ? MUSIC_TARGET_MS : (source.centerMs ?? LIVE_LEAD_MS)
      const speaker = snapshot.speaker
      events.emit('frame', {
        ...frame,
        ...liveMeta(source),
        localAtMs,
        targetAtMs: localAtMs + (targetMs - LIVE_LEAD_MS),
        role: speaker.assigned ?? speaker.role,
      })
      return
    }
    let event
    try {
      event = serverEvent.parse(JSON.parse(data.toString()))
    } catch {
      return fail('房间事件格式不匹配')
    }
    if (event.type === 'clock.pong') {
      clock.observe(event.sentAt, event.receivedAtServer, event.sentAtServer, now())
      check()
    } else if (event.type === 'room.state') {
      const self = event.room.members.find((m) => m.id === ticket.id)
      if (!self) return fail('当前设备已离开房间')
      if (!requested) {
        requested = true
        send(setup)
        ping()
        return
      }
      if (!self.speaker) return
      const sources = (event.room.live ?? []).map((source) => ({
        id: source.id,
        label: source.label,
        ownerId: source.ownerId,
        listening: source.listeners.includes(self.id),
        ...liveMeta(source),
      }))
      for (const id of subscriptions) if (!sources.some((s) => s.id === id)) subscriptions.delete(id)
      snapshot = { speaker: self.speaker, sources }
      if (admitted) events.emit('state', structuredClone(snapshot))
      check()
    } else if (event.type === 'error') {
      if (!admitted) return fail('设备注册失败 ' + event.code)
      events.emit('notice', event.code)
    }
  })
  await admission
  return {
    id: ticket.id,
    events,
    snapshot: () => structuredClone(snapshot!),
    clock: () => clock.stats(),
    configure: (role: SpeakerRole, allowHost = false) =>
      send({ type: 'speaker.configure', role, allowHost }),
    listen(id: string, enabled = true, bufferMs = 0) {
      if (enabled && !snapshot?.sources.some((source) => source.id === id))
        throw new Error('声音源不在线')
      send({ type: 'live.listen', id, enabled, ...(enabled && { bufferMs }) })
      if (enabled) subscriptions.add(id)
      else subscriptions.delete(id)
    },
    async close() {
      if (!closing && socket.readyState === WebSocket.OPEN) {
        send({ type: 'session.leave' })
        closing = true
        const force = setTimeout(() => socket.terminate(), 1800)
        try {
          return await stopped
        } finally {
          clearTimeout(force)
        }
      }
      return stopped
    },
  }
}
