import * as z from 'zod'
import { cinemaCommands, cinemaState } from './cinema.ts'
import { volumeCommands, volumeState } from './room-volume.ts'
import { SPEAKER_ROLES, type SpeakerState } from './speakers.ts'
import type { AudioTimeline, AudioTrack, LoopMode, ScreenSignal } from './media.ts'
import { LIVE_HISTORY_MS, LIVE_ROOM_MAX, type LiveSource } from './live.ts'
import { STREAM_AUDIO_MS } from './media.ts'

export const VERSION = 3
export const LIMITS = {
  members: 16,
  texts: 80,
  files: 24,
  textChars: 4000,
  nameChars: 24,
  fileBytes: 64 * 1024 * 1024,
  storageBytes: 256 * 1024 * 1024,
  keepMs: 60 * 60 * 1000,
  resumeMs: 90 * 1000,
  leadMs: 1500,
} as const
const id = z.string().uuid()
const token = z.string().regex(/^[a-zA-Z0-9_-]{43}$/)
export const deviceName = z
  .string()
  .trim()
  .min(1)
  .max(LIMITS.nameChars)
  .regex(/^[^\p{Cc}\u202a-\u202e\u2066-\u2069]+$/u)
const name = deviceName
const kind = z.enum(['desktop', 'phone', 'tablet'])
const ms = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
const revision = z.number().int().nonnegative()
const requestId = z.number().int().positive().optional()
const trackDuration = ms.int().min(1).max(STREAM_AUDIO_MS)
const audioTrack = z
  .object({ trackId: id, durationMs: trackDuration, segmented: z.boolean().optional() })
  .strict() satisfies z.ZodType<AudioTrack>
const loopMode = z.enum(['off', 'all', 'one']) satisfies z.ZodType<LoopMode>
const sdp = z
  .string()
  .min(1)
  .max(48 * 1024)
const sessionId = z.string().regex(/^[0-9a-f]{24}$/)
const signal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('watch'), sessionId }).strict(),
  z.object({ kind: z.literal('leave'), sessionId }).strict(),
  z.object({ kind: z.literal('offer'), sessionId, sdp }).strict(),
  z.object({ kind: z.literal('answer'), sessionId, sdp }).strict(),
  z
    .object({
      kind: z.literal('ice'),
      sessionId,
      candidate: z
        .object({
          candidate: z.string().max(2048).optional(),
          sdpMid: z.string().max(128).nullable().optional(),
          sdpMLineIndex: z.number().int().min(0).max(65535).nullable().optional(),
          usernameFragment: z.string().max(256).nullable().optional(),
        })
        .strict(),
    })
    .strict(),
]) satisfies z.ZodType<ScreenSignal>
export const restoreRequest = z.object({ name, kind }).strict()
export const joinRequest = z
  .object({
    name,
    kind,
    code: z.string().regex(/^\d{6}$/),
    host: z.boolean().optional(),
    remember: z.boolean().optional(),
    permanent: z.literal(true).optional(),
  })
  .strict()
export type JoinRequest = z.infer<typeof joinRequest>
export const credentials = z.object({ id, token })
export type Credentials = z.infer<typeof credentials>
export const serverInfo = z.object({
  version: z.literal(VERSION),
  roomId: id.optional(),
  local: z.boolean(),
  tls: z.boolean(),
  lan: z.boolean(),
  addresses: z.array(z.string()),
  /** Host-only signal. Some private interface is outside the active certificate. */
  uncoveredAddress: z.boolean().optional(),
  android: z.boolean().optional(),
  tv: z.boolean().optional(),
  speakers: z.boolean().optional(),
  certificate: z
    .object({
      port: z.number().int().min(1).max(65535),
      path: z.string().regex(/^\/nearcast-[a-z0-9]+\.cer$/),
      fingerprint: z.string().regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/),
    })
    .optional(),
  code: z.string().optional(),
  locked: z.boolean(),
  deviceMemory: z.enum(['room', 'month']).optional(),
  remembered: z.boolean().optional(),
  nativeSync: z.boolean().optional(),
  musicSync: z.boolean().optional(),
  macMusic: z.boolean().optional(),
  cinema: z.boolean().optional(),
  canRememberPermanently: z.boolean().optional(),
  deviceStorageFailed: z.boolean().optional(),
  permanent: z.boolean().optional(),
  leafFingerprint: z
    .string()
    .regex(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/)
    .optional(),
  publicOrigin: z.string().max(100).optional(),
})
export type ServerInfo = z.infer<typeof serverInfo>
export const hello = z
  .object({ type: z.literal('session.hello'), version: z.literal(VERSION), token })
  .strict()
const streamId = id.refine((value) => value === value.toLowerCase())
const liveKind = z.enum(['tab', 'app', 'system'])
const centerMs = z.union([z.literal(1000), z.literal(3000), z.literal(5000)])
const liveSource = z.object({
  id: streamId,
  ownerId: id,
  label: name,
  source: liveKind,
  music: z.literal(true).optional(),
  centerMs: centerMs.optional(),
  listeners: z.array(id).max(LIMITS.members),
  followers: z.array(id).max(LIMITS.members).optional(),
}) satisfies z.ZodType<LiveSource>
const role = z.enum(SPEAKER_ROLES)
const speaker = z.object({
  role,
  allowHost: z.boolean(),
  assigned: role.optional(),
}) satisfies z.ZodType<SpeakerState>
export const command = z.discriminatedUnion('type', [
  ...cinemaCommands,
  ...volumeCommands,
  z.object({ type: z.literal('speaker.configure'), role, allowHost: z.boolean() }).strict(),
  z.object({ type: z.literal('speaker.assign'), id, role: role.nullable() }).strict(),
  z
    .object({
      type: z.literal('live.publish'),
      id: streamId,
      label: name,
      source: liveKind,
      music: z.literal(true).optional(),
      centerMs: centerMs.optional(),
    })
    .strict(),
  z
    .object({ type: z.literal('sync.window'), scope: z.enum(['screen', 'live', 'both']), centerMs })
    .strict(),
  z.object({ type: z.literal('live.stop'), id: streamId }).strict(),
  z
    .object({ type: z.literal('live.follow'), centerMs, ids: z.array(streamId).max(LIVE_ROOM_MAX) })
    .strict(),
  z
    .object({
      type: z.literal('live.listen'),
      id: streamId,
      enabled: z.boolean(),
      bufferMs: z.number().int().min(0).max(LIVE_HISTORY_MS).optional(),
      monitor: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal('clock.ping'), sentAt: ms }).strict(),
  z.object({ type: z.literal('member.rename'), name }).strict(),
  z.object({ type: z.literal('session.leave') }).strict(),
  z
    .object({ type: z.literal('board.post'), text: z.string().trim().min(1).max(LIMITS.textChars) })
    .strict(),
  z.object({ type: z.literal('board.delete'), id }).strict(),
  z.object({ type: z.literal('board.clear') }).strict(),
  z.object({ type: z.literal('room.rotate') }).strict(),
  z.object({ type: z.literal('room.lock'), locked: z.boolean() }).strict(),
  z.object({ type: z.literal('room.kick'), id }).strict(),
  z
    .object({
      type: z.literal('screen.start'),
      mode: z.enum(['direct', 'relay']).optional(),
      centerMs: centerMs.optional(),
    })
    .strict(),
  z.object({ type: z.literal('screen.stop') }).strict(),
  z.object({ type: z.literal('screen.signal'), to: id, signal }).strict(),
  z
    .object({
      type: z.literal('audio.status'),
      listening: z.boolean(),
      startLeadMs: z.number().int().min(400).max(7000).optional(),
      readyFor: id.nullable(),
      nextReadyFor: id.nullable().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('audio.select'),
      trackId: id,
      durationMs: trackDuration,
      revision,
    })
    .strict(),
  z
    .object({
      type: z.literal('audio.enqueue'),
      requestId,
      tracks: z.array(audioTrack).min(1).max(LIMITS.files),
      revision,
    })
    .strict(),
  z
    .object({
      type: z.literal('audio.reorder'),
      trackIds: z.array(id).min(1).max(LIMITS.files),
      revision,
    })
    .strict(),
  z.object({ type: z.literal('audio.remove'), trackId: id, revision }).strict(),
  z.object({ type: z.literal('audio.jump'), trackId: id, revision }).strict(),
  z.object({ type: z.literal('audio.loop'), mode: loopMode, revision }).strict(),
  z.object({ type: z.literal('audio.play'), revision }).strict(),
  z.object({ type: z.literal('audio.pause'), revision }).strict(),
  z.object({ type: z.literal('audio.seek'), positionMs: ms.max(STREAM_AUDIO_MS), revision }).strict(),
  z.object({ type: z.literal('audio.clear'), revision }).strict(),
])
export type Command = z.infer<typeof command>
const member = z.object({
  id,
  name,
  kind,
  speaker: speaker.optional(),
  volume: volumeState.optional(),
  host: z.boolean(),
  listening: z.boolean(),
  readyFor: id.nullable(),
  nextReadyFor: id.nullable().optional(),
})
export type Member = z.infer<typeof member>
const baseItem = { id, authorId: id, authorName: name, createdAt: ms }
export const fileEntry = z.object({
  ...baseItem,
  kind: z.literal('file'),
  name: z.string(),
  size: ms.int(),
  mime: z.string(),
  segmented: z.boolean().optional(),
  durationMs: trackDuration.optional(),
})
const item = z.discriminatedUnion('kind', [
  z.object({ ...baseItem, kind: z.literal('text'), text: z.string() }),
  fileEntry,
])
export type FileEntry = z.infer<typeof fileEntry>
export type BoardItem = z.infer<typeof item>
const audio = z.object({
  revision,
  trackId: id.nullable(),
  durationMs: ms,
  segmented: z.boolean().optional(),
  positionMs: ms,
  anchorMs: ms,
  running: z.boolean(),
  playlist: z.array(audioTrack).max(LIMITS.files).optional(),
  loop: loopMode.optional(),
}) satisfies z.ZodType<AudioTimeline>
export const roomState = z.object({
  members: z.array(member),
  cinema: cinemaState.optional(),
  live: z.array(liveSource).max(LIVE_ROOM_MAX).optional(),
  items: z.array(item),
  screenOwnerId: id.nullable(),
  screenCenter: centerMs.optional(),
  relayId: id.nullable().default(null),
  audio,
  locked: z.boolean(),
})
export type RoomState = z.infer<typeof roomState>
export const serverEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('room.state'), room: roomState }),
  z.object({ type: z.literal('clock.pong'), sentAt: ms, receivedAtServer: ms, sentAtServer: ms }),
  z.object({ type: z.literal('screen.signal'), from: id, signal }),
  z.object({ type: z.literal('room.code'), code: z.string().regex(/^\d{6}$/) }),
  z.object({
    type: z.literal('error'),
    code: z.string(),
    message: z.string(),
    request: z.string().optional(),
    liveId: id.optional(),
    requestId,
  }),
])
export type ServerEvent = z.infer<typeof serverEvent>
