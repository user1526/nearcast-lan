import { randomUUID } from 'node:crypto'
import { isScreenJpeg } from '../shared/jpeg.ts'
import type { ScreenSignal } from '../shared/media.ts'
import { RateLimit, RoomError } from './errors.ts'

interface Relay {
  id: string
  seq: number
  last: Buffer | null
  updated: number
  limit: RateLimit
}

/** Room-scoped screen ownership, independent of the transport and socket lifetime. */
export class ScreenRoom {
  center?: 1000 | 3000 | 5000
  private publisher: string | null = null
  private relay: Relay | null = null
  private readonly views = new Map<string, string>()

  get owner() {
    return this.publisher
  }
  get relayId() {
    return this.relay?.id ?? null
  }

  begin(id: string, mode: 'direct' | 'relay' = 'direct') {
    if (this.publisher) throw new RoomError('sharing', '已有设备共享屏幕')
    this.publisher = id
    if (mode === 'relay')
      this.relay = {
        id: randomUUID(),
        seq: 0,
        last: null,
        updated: Date.now(),
        limit: new RateLimit(4, 6),
      }
  }
  remove(id: string) {
    this.views.delete(id)
    if (this.publisher === id) this.clear()
  }
  clear() {
    this.center = undefined
    this.publisher = null
    this.views.clear()
    this.relay = null
  }
  verifyPublisher(from: string, relayId: string): Relay {
    if (!this.relay || this.relay.id !== relayId || this.publisher !== from)
      throw new RoomError('relay', '中转已结束或尚未授权', 403)
    return this.relay
  }
  publish(from: string, relayId: string, bytes: Buffer): void {
    const relay = this.verifyPublisher(from, relayId)
    if (!relay.limit.take()) throw new RoomError('rate', '画面更新过于频繁', 429)
    if (!isScreenJpeg(bytes)) throw new RoomError('frame', '无法读取画面', 415)
    relay.seq++
    relay.updated = Date.now()
    relay.last = bytes
  }
  expire(now: number) {
    if (this.relay && now - this.relay.updated > 5000) this.relay.last = null
  }
  get updatedAt() {
    return this.relay?.updated ?? 0
  }
  read(relayId: string, after: number) {
    const relay = this.relay
    if (!relay || relay.id !== relayId) throw new RoomError('relay', '本次画面中转已结束', 404)
    this.expire(Date.now())
    return relay.last && relay.seq > after ? { seq: relay.seq, bytes: relay.last } : null
  }

  // A viewer must request a unique session. Neither late SDP nor an old leave
  // message can mutate a replacement session for the same member.
  accept(from: string, to: string, signal: ScreenSignal): void {
    if (
      !this.publisher ||
      this.relay ||
      from === to ||
      (this.publisher !== from && this.publisher !== to)
    ) {
      throw new RoomError('screen_peer', '对方已下线或共享已结束')
    }
    const sending = this.publisher === from
    const viewer = sending ? to : from
    if (signal.kind === 'watch' && !sending) {
      this.views.set(viewer, signal.sessionId)
      return
    }
    if (
      signal.kind === 'watch' ||
      this.views.get(viewer) !== signal.sessionId ||
      (signal.kind === 'offer' && !sending) ||
      (signal.kind === 'answer' && sending)
    ) {
      throw new RoomError('signal', '观看连接已变化，请重新连接')
    }
    if (signal.kind === 'leave') this.views.delete(viewer)
  }
}
