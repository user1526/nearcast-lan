import {
  decodeLiveFrame,
  encodeLiveFrame,
  LIVE_FRAME_MS,
  LIVE_LEAD_MS,
  LIVE_PER_DEVICE,
  LIVE_ROOM_MAX,
  type LiveSource,
} from '../shared/live.ts'
import type { Command, Member } from '../shared/protocol.ts'
import { RateLimit, RoomError } from './errors.ts'

interface Source {
  meta: LiveSource
  rate: RateLimit
  last: number
  playAt: number
  sequence?: number
}

type LiveCommand = Extract<Command, { type: `live.${string}` }>

/** Only explicit listeners receive PCM. A snapshot never contains audio or a capability token. */
export class LiveRoom {
  private sources = new Map<string, Source>()

  snapshot(): LiveSource[] {
    return Array.from(this.sources.values(), ({ meta }) => ({ ...meta, listeners: [...meta.listeners] }))
  }

  change(member: Member, request: LiveCommand, now: number): boolean {
    const { id } = request
    const source = this.sources.get(id)
    if (request.type === 'live.publish') {
      if (source) throw new RoomError('source', '该声音源已存在', 409)
      if (
        this.sources.size >= LIVE_ROOM_MAX ||
        this.snapshot().filter((s) => s.ownerId === member.id).length >= LIVE_PER_DEVICE
      )
        throw new RoomError('limit', '每台设备最多分享 3 路声音，房间最多 8 路', 409)
      this.sources.set(id, {
        meta: { id, ownerId: member.id, label: request.label, source: request.source, listeners: [] },
        rate: new RateLimit(18, 30),
        last: now,
        playAt: 0,
      })
      return true
    }
    if (!source) {
      if (request.type === 'live.stop' || !request.enabled) return false
      throw new RoomError('missing', '该设备已停止分享声音', 404)
    }
    const meta = source.meta
    if (request.type === 'live.stop') {
      if (meta.ownerId !== member.id && !member.host)
        throw new RoomError('role', '只有发送者或主机能停止此路声音', 403)
      return this.sources.delete(id)
    }
    if (meta.ownerId === member.id) throw new RoomError('role', '本机已在播放该声音，无法重复接收', 403)
    if (meta.listeners.includes(member.id) === request.enabled) return false
    if (request.enabled) meta.listeners.push(member.id)
    else meta.listeners = meta.listeners.filter((id) => id !== member.id)
    return true
  }

  forward(
    ownerId: string,
    bytes: Uint8Array,
    now: number,
    deliver: (memberId: string, data: Uint8Array) => void,
  ) {
    const frame = decodeLiveFrame(bytes)
    if (!frame || frame.playAt !== 0) return
    const source = this.sources.get(frame.id)
    if (!source || source.meta.ownerId !== ownerId || !source.rate.take()) return
    const step = source.sequence === undefined ? 1 : (frame.sequence - source.sequence) >>> 0
    if (!step || step >= 0x80000000) return
    // Lock the cadence to sample count. Discontinuities re-anchor on the server clock.
    const target = now + LIVE_LEAD_MS
    const expected = source.playAt + step * LIVE_FRAME_MS
    source.playAt =
      source.sequence !== undefined && Math.abs(expected - target) <= 120 ? expected : target
    source.last = now
    source.sequence = frame.sequence
    if (!source.meta.listeners.length) return
    const packet = encodeLiveFrame({ ...frame, playAt: source.playAt })
    for (const id of source.meta.listeners) deliver(id, packet)
  }

  drop(memberId: string) {
    for (const [id, { meta }] of this.sources) {
      if (meta.ownerId === memberId) this.sources.delete(id)
      else meta.listeners = meta.listeners.filter((id) => id !== memberId)
    }
  }
  sweep(now: number): boolean {
    let changed = false
    for (const [id, source] of this.sources) {
      if (now - source.last < 15_000) continue
      this.sources.delete(id)
      changed = true
    }
    return changed
  }
  clear() {
    this.sources.clear()
  }
}
