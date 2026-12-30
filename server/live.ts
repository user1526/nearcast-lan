import {
  decodeLiveFrame,
  encodeLiveFrame,
  LIVE_BURST_FRAMES,
  LIVE_BURST_MS,
  LIVE_FRAME_MS,
  LIVE_HISTORY_MS,
  LIVE_LEAD_MS,
  LIVE_PER_DEVICE,
  LIVE_ROOM_MAX,
  type LiveSource,
} from '../shared/live.ts'
import type { Command, Member } from '../shared/protocol.ts'
import { LIVE_MIN_BUFFER_MS } from '../shared/timing.ts'
import { nativeEdition } from '../shared/edition.ts'
import { RateLimit, RoomError } from './errors.ts'

interface Source {
  meta: LiveSource
  rate: RateLimit
  last: number
  playAt: number
  sequence?: number
  windowCount: number
  bestLead: number
  delayed?: { since: number; count: number; least: number }
  history: { at: number; packet: Uint8Array }[]
}

const HISTORY_FRAMES = Math.ceil((LIVE_HISTORY_MS + (nativeEdition ? LIVE_BURST_MS : 0)) / LIVE_FRAME_MS)
// Use the lead to absorb queued uploads before shifting every listener's clock.
// Leave at least the minimum target buffer for downstream transport at default delay.
const JITTER_MS = LIVE_LEAD_MS - LIVE_MIN_BUFFER_MS
const DRIFT_WINDOW = Math.round(1000 / LIVE_FRAME_MS)
// Native fast listeners reserve at least 100 ms after their output lead.
// A persistent deficit of two packets consumes almost all of that margin.
const LATE_MS = 2 * LIVE_FRAME_MS

type LiveCommand = Extract<Command, { type: `live.${string}` }>

/** Only explicit listeners receive PCM. A snapshot never contains audio or a capability token. */
export class LiveRoom {
  private sources = new Map<string, Source>()

  snapshot(): LiveSource[] {
    return Array.from(this.sources.values(), ({ meta }) => ({
      ...meta,
      listeners: [...meta.listeners],
      ...(meta.followers && { followers: [...meta.followers] }),
    }))
  }

  setCenter(ownerId: string, center: NonNullable<LiveSource['centerMs']>) {
    let changed = false
    for (const { meta } of this.sources.values()) {
      if (!meta.music && meta.ownerId === ownerId && meta.centerMs !== center) {
        meta.centerMs = center
        // A new preset must be applied by the receiver before we count it again.
        if (nativeEdition) meta.followers = []
        changed = true
      }
    }
    return changed
  }

  change(member: Member, request: LiveCommand, now: number): boolean {
    if (request.type === 'live.follow') {
      if (!nativeEdition) return false
      // Replace this member's report only. A report never grants a subscription
      // or triggers PCM backfill, and stale reports cannot follow a new preset.
      let changed = false
      for (const { meta } of this.sources.values()) {
        if (!meta.followers || meta.ownerId === member.id) continue
        const following =
          meta.centerMs === request.centerMs &&
          meta.listeners.includes(member.id) &&
          request.ids.includes(meta.id)
        if (meta.followers.includes(member.id) === following) continue
        if (following) meta.followers.push(member.id)
        else meta.followers = meta.followers.filter((id) => id !== member.id)
        changed = true
      }
      return changed
    }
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
        meta: {
          id,
          ownerId: member.id,
          label: request.label,
          source: request.source,
          listeners: [],
          ...(request.music
            ? { music: true as const }
            : nativeEdition && request.centerMs && { centerMs: request.centerMs, followers: [] }),
        },
        rate: new RateLimit(LIVE_BURST_FRAMES, 30),
        last: now,
        playAt: 0,
        windowCount: 0,
        bestLead: -Infinity,
        history: [],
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
    if (request.enabled && (meta.ownerId === member.id) !== !!request.monitor)
      throw new RoomError('role', '收听自己分享的声音请明确开启本机同播', 403)
    if (meta.listeners.includes(member.id) === request.enabled) return false
    if (request.enabled) meta.listeners.push(member.id)
    else this.unlisten(meta, member.id)
    return true
  }

  forward(
    ownerId: string,
    bytes: Uint8Array,
    now: number,
    deliver: (memberId: string, data: Uint8Array, sourceId: string, at: number) => void,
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
    if (
      source.sequence !== undefined &&
      expected >= target - JITTER_MS &&
      expected <= target + LIVE_BURST_MS
    ) {
      source.playAt = expected
      // An interrupted capture may resume with the next sequence number,
      // even though no samples exist for the missing wall time. With just
      // the 1 ms/s drift correction fast listeners could be silent for
      // minutes. Wait out a full legal burst in samples AND wall time. Use
      // only the deficit common to all packets, preserving queued history
      // and one presentation clock for every listener including the sender.
      if (nativeEdition && target - expected >= LATE_MS) {
        const late = (source.delayed ??= { since: now, count: 0, least: Infinity })
        late.least = Math.min(late.least, target - expected)
        if (++late.count >= LIVE_BURST_FRAMES && now - late.since >= LIVE_BURST_MS) {
          source.playAt += late.least
          source.delayed = undefined
          source.windowCount = 0
          source.bestLead = -Infinity
        }
      } else source.delayed = undefined
      // A delayed batch can arrive together. Only its most punctual packet
      // reflects sender clock drift. Slew by at most 1 ms per second of audio.
      source.bestLead = Math.max(source.bestLead, source.playAt - target)
      if (++source.windowCount >= DRIFT_WINDOW) {
        if (Math.abs(source.bestLead) > 15) source.playAt -= Math.sign(source.bestLead)
        source.windowCount = 0
        source.bestLead = -Infinity
      }
    } else {
      // A gap in sequence numbers must not reuse timestamps already in flight.
      // A backwards host clock step starts a separate timeline.
      const next = now < source.last ? target : Math.max(target, source.playAt + LIVE_FRAME_MS)
      if (next > target + LIVE_BURST_MS) return
      source.playAt = next
      source.delayed = undefined
      source.history.length = 0
      source.windowCount = 0
      source.bestLead = -Infinity
    }
    source.last = now
    source.sequence = frame.sequence
    const packet = encodeLiveFrame({ ...frame, playAt: source.playAt })
    source.history.push({ at: source.playAt - LIVE_LEAD_MS, packet })
    this.trim(source, now)
    for (const id of source.meta.listeners)
      deliver(id, packet, source.meta.id, source.playAt - LIVE_LEAD_MS)
  }

  private trim(source: Source, now: number) {
    while (
      source.history.length > HISTORY_FRAMES ||
      (source.history[0] && source.history[0].at <= now - LIVE_HISTORY_MS)
    )
      source.history.shift()
  }

  /** Only send the requested, still playable window after the listener's state acknowledgement. */
  backfill(
    id: string,
    memberId: string,
    now: number,
    ms: number,
    send: (data: Uint8Array, at: number) => boolean,
  ) {
    const source = this.sources.get(id)
    if (!source?.meta.listeners.includes(memberId)) return
    this.trim(source, now)
    const cutoff = now - Math.min(ms, LIVE_HISTORY_MS)
    for (const { at, packet } of source.history) {
      if (at >= cutoff && !send(packet, at)) break
    }
  }

  private unlisten(meta: LiveSource, memberId: string) {
    meta.listeners = meta.listeners.filter((id) => id !== memberId)
    if (meta.followers) meta.followers = meta.followers.filter((id) => id !== memberId)
  }

  drop(memberId: string) {
    for (const [id, { meta }] of this.sources) {
      if (meta.ownerId === memberId) this.sources.delete(id)
      else this.unlisten(meta, memberId)
    }
  }
  sweep(now: number): boolean {
    let changed = false
    for (const [id, source] of this.sources) {
      this.trim(source, now)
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
