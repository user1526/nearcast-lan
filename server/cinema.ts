import {
  MOVIE_ADVANCE,
  MOVIE_PREROLL,
  movieAdvance,
  readMovie,
  type MovieState,
} from '../shared/cinema.ts'
import type { Member, Command } from '../shared/protocol.ts'
import { RateLimit, RoomError } from './errors.ts'

type CinemaCommand = Extract<Command, { type: `cinema.${string}` }>
export function isCinemaCommand(request: Command): request is CinemaCommand {
  return request.type.startsWith('cinema.')
}

/** Every play/seek gets a new epoch. Only its owner may supply the selected
 * soundtrack. No attachment, URL, PIN, share token or audio history in a snapshot. */
export class CinemaRoom {
  state?: MovieState
  private lastFrame = -1
  private upcoming: { at: number; packet: Uint8Array }[] = []
  private frames = new RateLimit(230, 32)
  private epoch = 0
  private nextEpoch() {
    return (this.epoch = this.epoch >= 0xffffffff ? 1 : this.epoch + 1)
  }
  change(member: Member, request: CinemaCommand, now: number) {
    const movie = this.state
    if (request.type === 'cinema.offer') {
      if (movie) throw new RoomError('cinema_busy', '房间已有一部影片，请先结束当前观影', 409)
      this.state = {
        id: request.id,
        ownerId: member.id,
        durationMs: request.durationMs,
        epoch: this.nextEpoch(),
        positionMs: 0,
        anchorMs: 0,
        running: false,
        listeners: [],
      }
      return true
    }
    if (!movie || movie.id !== request.id) {
      if (request.type === 'cinema.close' || (request.type === 'cinema.listen' && !request.role))
        return false
      throw new RoomError('cinema_ended', '观影已结束，请重新选择', 409)
    }
    if (request.type === 'cinema.listen') {
      const current = movie.listeners.find((x) => x.id === member.id)
      if (!request.role) {
        if (!current) return false
        movie.listeners = movie.listeners.filter((x) => x !== current)
        if (!movie.listeners.length) this.upcoming = []
      } else if (current) {
        if (
          current.audioMs === request.audioMs &&
          current.role === request.role &&
          current.tailMs === request.tailMs &&
          current.hold === request.hold &&
          current.leadMs === request.leadMs
        )
          return false
        current.role = request.role
        current.audioMs = request.audioMs
        if (request.hold) current.hold = request.hold
        else delete current.hold
        if (request.leadMs) current.leadMs = request.leadMs
        else delete current.leadMs
        if (request.tailMs) current.tailMs = request.tailMs
        else delete current.tailMs
      } else
        movie.listeners.push({
          id: member.id,
          role: request.role,
          audioMs: request.audioMs,
          ...(request.tailMs ? { tailMs: request.tailMs } : {}),
          ...(request.leadMs ? { leadMs: request.leadMs } : {}),
          ...(request.hold ? { hold: request.hold } : {}),
        })
      return true
    }
    if (member.id !== movie.ownerId && !(member.host && request.type === 'cinema.close'))
      throw new RoomError('role', '请在播放影片的设备上操作', 403)
    if (request.type === 'cinema.close') {
      this.clear()
      return true
    }
    if (
      movie.epoch !== request.epoch ||
      request.positionMs > movie.durationMs ||
      (request.type === 'cinema.play' && request.positionMs === movie.durationMs)
    )
      throw new RoomError('cinema_epoch', '进度已改变，请重试', 409)
    movie.epoch = this.nextEpoch()
    movie.positionMs = request.positionMs
    movie.running = request.type === 'cinema.play'
    // A slow route or an early output can require additional preroll. Apply
    // only the largest requirement, never sum buffers across the listeners.
    movie.anchorMs =
      request.type === 'cinema.play'
        ? now +
          Math.max(
            MOVIE_PREROLL + Math.max(-request.videoMs, movieAdvance(movie)),
            ...movie.listeners.map((l) => (l.leadMs ?? 200) + 520 - l.audioMs),
          )
        : 0
    this.lastFrame = -1
    this.upcoming = []
    return true
  }
  forward(
    owner: string,
    bytes: Uint8Array,
    now: number,
    send: (id: string, packet: Uint8Array) => void,
  ) {
    const movie = this.state
    if (!movie || movie.ownerId !== owner || !this.frames.take()) return
    const frame = readMovie(bytes, movie)
    if (
      !frame ||
      frame.positionMs <= this.lastFrame ||
      frame.at < now - 500 ||
      frame.at > now + MOVIE_ADVANCE + 5000 + 250
    )
      return
    this.lastFrame = frame.positionMs
    // Keep only not-yet-presented frames, bounded even if the room clock is adjusted.
    // On mid-film join they must follow the listener's admission snapshot on the same socket.
    if (movie.listeners.length && frame.at > now) {
      this.upcoming.push({ at: frame.at, packet: bytes })
      while (this.upcoming.length > 188 || (this.upcoming[0] && this.upcoming[0].at <= now))
        this.upcoming.shift()
    }
    for (const listener of movie.listeners) send(listener.id, bytes)
  }
  preload(id: string, now: number, send: (packet: Uint8Array) => boolean) {
    const listener = this.state?.listeners.find((l) => l.id === id)
    if (!this.state?.running || !listener) return
    const first = now + Math.max(0, -listener.audioMs)
    for (const { at, packet } of this.upcoming) {
      if (at > first && !send(packet)) break
    }
  }
  drop(id: string) {
    if (this.state?.ownerId === id) this.clear()
    else if (this.state) {
      this.state.listeners = this.state.listeners.filter((l) => l.id !== id)
      if (!this.state.listeners.length) this.upcoming = []
    }
  }
  clear() {
    this.state = undefined
    this.upcoming = []
  }
}
