import {
  LIVE_BURST_MS,
  LIVE_FRAME_MS,
  LIVE_HISTORY_MS,
  LIVE_PACKET,
  type LiveSource,
} from '../shared/live.ts'

interface Frame {
  packet: Uint8Array
  at: number
}
interface Track {
  windowMs: number
  frames: Frame[]
}

/** Keep control frames and live audio flowing while a listener joins multiple
 * long-buffer tracks. Only retain references to already encoded packets.
 * Never enqueue a new packet ahead of an unfinished history for the same ID. */
export class LiveBackfill {
  private readonly tracks = new Map<string, Track>()
  private timer?: ReturnType<typeof setTimeout>
  private readonly buffered: () => number
  private readonly write: (data: Uint8Array) => void
  constructor(buffered: () => number, write: (data: Uint8Array) => void) {
    this.buffered = buffered
    this.write = write
  }
  request(id: string, windowMs: number) {
    this.tracks.set(id, { windowMs: Math.min(LIVE_HISTORY_MS, windowMs), frames: [] })
    this.schedule(0)
  }
  append(id: string, packet: Uint8Array, at: number) {
    const track = this.tracks.get(id)
    if (!track) return false
    const frames = track.frames
    if (
      frames.length &&
      (at - frames[frames.length - 1]!.at > 2 * LIVE_FRAME_MS || at < frames[frames.length - 1]!.at)
    )
      frames.length = 0
    frames.push({ packet, at })
    while (frames.length > Math.ceil((track.windowMs + LIVE_BURST_MS) / LIVE_FRAME_MS) + 1)
      frames.shift()
    return true
  }
  prune(sources: LiveSource[], memberId: string) {
    for (const id of this.tracks.keys())
      if (!sources.some((source) => source.id === id && source.listeners.includes(memberId)))
        this.tracks.delete(id)
    if (!this.tracks.size) this.close()
  }
  close() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.tracks.clear()
  }
  private schedule(wait: number) {
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.drain()
    }, wait)
    this.timer.unref()
  }
  private drain() {
    const now = Date.now()
    for (const [id, track] of this.tracks) {
      while (track.frames[0] && track.frames[0].at < now - track.windowMs - LIVE_FRAME_MS)
        track.frames.shift()
      if (!track.frames.length) this.tracks.delete(id)
    }
    // A single transport drains round-robin, leaving bounded headroom for
    // real-time packets. At saturation retain only the newest playable tail.
    let budget = 16
    while (this.tracks.size && budget-- > 0 && this.buffered() + LIVE_PACKET <= 144 * 1024) {
      const [id, track] = this.tracks.entries().next().value!
      this.tracks.delete(id)
      const frame = track.frames.shift()!
      if (track.frames.length) this.tracks.set(id, track)
      this.write(frame.packet)
    }
    if (this.tracks.size) this.schedule(this.buffered() >= 128 * 1024 ? 15 : 4)
  }
}
