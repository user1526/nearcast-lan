import * as z from 'zod'
import { LIVE_BYTES, LIVE_FRAME_MS } from './live.ts'

// A room transports one selected audio track, never the file, its URL or a NAS credential.
export const MOVIE_MAX_MS = 24 * 60 * 60 * 1000
export const MOVIE_PREROLL = 1650
export const MOVIE_STEP = LIVE_FRAME_MS
export const MOVIE_ADVANCE = 2200
export const MOVIE_ROLES = ['stereo', 'left', 'right'] as const
export type MovieRole = (typeof MOVIE_ROLES)[number]
const id = z
  .string()
  .uuid()
  .refine((value) => value === value.toLowerCase())
const position = z.number().int().min(0).max(MOVIE_MAX_MS)
const offset = z.number().int().min(-5000).max(5000)
const epoch = z.number().int().min(0).max(0xffffffff)
const role = z.enum(MOVIE_ROLES)
const tailMs = z.number().int().min(0).max(5015).optional()
const hold = z.enum(['paused', 'late']).optional()
const leadMs = z.number().int().min(120).max(1200).optional()
export const cinemaCommands = [
  z.object({ type: z.literal('cinema.offer'), id, durationMs: position.min(1) }).strict(),
  z
    .object({
      type: z.literal('cinema.listen'),
      id,
      role: role.nullable(),
      audioMs: offset,
      tailMs,
      leadMs,
      hold,
      preload: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({ type: z.literal('cinema.play'), id, epoch, positionMs: position, videoMs: offset })
    .strict(),
  z.object({ type: z.literal('cinema.pause'), id, epoch, positionMs: position }).strict(),
  z.object({ type: z.literal('cinema.close'), id }).strict(),
] as const

export const cinemaState = z.object({
  id,
  ownerId: id,
  durationMs: position.min(1),
  epoch,
  positionMs: position,
  anchorMs: z.number().int().nonnegative(),
  running: z.boolean(),
  listeners: z.array(z.object({ id, role, audioMs: offset, tailMs, leadMs, hold })).max(16),
})
export type MovieState = z.infer<typeof cinemaState>
export function moviePosition(movie: MovieState, now: number) {
  return Math.min(
    movie.durationMs,
    movie.positionMs + (movie.running ? Math.max(0, Math.round(now - movie.anchorMs)) : 0),
  )
}
export function movieAdvance(movie: MovieState) {
  return Math.max(0, ...movie.listeners.map((item) => -item.audioMs))
}
/** A larger advance would leave less than half a second of prepared audio.
 * The player and the speaker must agree that a new timeline is required. */
export function needsMoviePreroll(movie: MovieState, advanceMs: number) {
  return advanceMs > movieAdvance(movie) + MOVIE_ADVANCE - 500
}
export function movieTail(movie: MovieState, videoMs: number) {
  return Math.max(0, videoMs, ...movie.listeners.map((item) => item.audioMs + (item.tailMs ?? 0)))
}

// NCC1. A 48-byte header and one interleaved stereo PCM16LE frame. Every PTS is
// relative to the original media, not to the sender's clock or packet arrival.
const signature = 0x4e434331
const headerBytes = 48
export const MOVIE_PACKET = headerBytes + LIVE_BYTES
export function isMoviePacket(bytes: Uint8Array) {
  return (
    bytes.length === MOVIE_PACKET &&
    new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) === signature
  )
}
export function moviePacket(source: string, epoch: number, positionMs: number, pcm: Uint8Array) {
  if (
    source.length !== 36 ||
    !Number.isInteger(epoch) ||
    epoch < 1 ||
    epoch > 0xffffffff ||
    !Number.isInteger(positionMs) ||
    positionMs < 0 ||
    positionMs >= MOVIE_MAX_MS ||
    pcm.length !== LIVE_BYTES
  )
    throw new Error('影片音频帧不完整')
  const bytes = new Uint8Array(MOVIE_PACKET)
  const header = new DataView(bytes.buffer)
  header.setUint32(0, signature)
  for (let i = 0; i < 36; i++) bytes[i + 4] = source.charCodeAt(i)
  header.setUint32(40, epoch)
  header.setUint32(44, positionMs)
  bytes.set(pcm, headerBytes)
  return bytes
}
export function readMovie(bytes: Uint8Array, movie?: MovieState) {
  if (!movie?.running || !isMoviePacket(bytes)) return
  const header = new DataView(bytes.buffer, bytes.byteOffset, headerBytes)
  if (header.getUint32(40) !== movie.epoch || String.fromCharCode(...bytes.subarray(4, 40)) !== movie.id)
    return
  const positionMs = header.getUint32(44)
  if (
    positionMs < movie.positionMs ||
    positionMs >= movie.durationMs ||
    (positionMs - movie.positionMs) % MOVIE_STEP !== 0
  )
    return
  return {
    positionMs,
    at: movie.anchorMs + positionMs - movie.positionMs,
    pcm: bytes.subarray(headerBytes),
  }
}
