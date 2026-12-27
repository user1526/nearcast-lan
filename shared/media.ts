export interface AudioTrack {
  trackId: string
  durationMs: number
  segmented?: boolean
}

export function isM4aAudio(type: string): boolean {
  return /^audio\/(?:mp4|m4a|x-m4a)$/i.test(type)
}

export type LoopMode = 'off' | 'all' | 'one'
export const PRELOAD_MS = 20_000

/** A revision describes one immutable room timeline. All times are milliseconds. */
export interface AudioTimeline {
  revision: number
  trackId: string | null
  durationMs: number
  segmented?: boolean
  positionMs: number
  anchorMs: number
  running: boolean
  /** Ordered, unique file IDs including the selected track. Optional for single-track adapters. */
  playlist?: AudioTrack[]
  loop?: LoopMode
}

export function trackEndAt(timeline: AudioTimeline): number {
  return timeline.anchorMs + timeline.durationMs - timeline.positionMs
}

export function getNextTrack(timeline: AudioTimeline): AudioTrack | null {
  if (!timeline.trackId) return null
  if (timeline.loop === 'one')
    return {
      trackId: timeline.trackId,
      durationMs: timeline.durationMs,
      ...(timeline.segmented ? { segmented: true } : {}),
    }
  const list = timeline.playlist ?? []
  const index = list.findIndex((item) => item.trackId === timeline.trackId)
  if (index < 0) return null
  return list[index + 1] ?? (timeline.loop === 'all' ? (list[0] ?? null) : null)
}

export type ScreenSignal = { sessionId: string } & (
  | { kind: 'watch' }
  | { kind: 'leave' }
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
)

/** Native shells may implement these in place of the browser adapters. */
export interface CaptureSource {
  capture(options: { audio: boolean; fps: number }): Promise<MediaStream>
}

export interface BluetoothPeer {
  id: string
  name: string
  battery: number | null
}

export interface BluetoothAdapter {
  supported(): boolean
  connect(): Promise<BluetoothPeer>
  disconnect(): void
  dispose(): void
}
export const STREAM_AUDIO_BYTES = 1024 * 1024 * 1024
export const STREAM_AUDIO_MS = 2 * 60 * 60 * 1000
export const STREAM_ROOM_BYTES = 2 * STREAM_AUDIO_BYTES
export const AUDIO_PART_BYTES = 2 * 1024 * 1024
// One rolling window. Small, trimmed AAC files may also opt in once
// there is more than one window of source audio.
export const PCM_BLOCK_MS = 2000
export const PCM_BLOCK_COUNT = 3
export const PCM_WINDOW_MS = PCM_BLOCK_MS * PCM_BLOCK_COUNT
export const MAX_AUDIO_MS = 10 * 60 * 1000
export const MAX_AUDIO_BYTES = 32 * 1024 * 1024

export function positionAt(timeline: AudioTimeline, serverNow: number): number {
  if (!timeline.trackId) return 0
  const elapsed = timeline.running ? Math.max(0, serverNow - timeline.anchorMs) : 0
  return Math.min(timeline.durationMs, Math.max(0, timeline.positionMs + elapsed))
}
export const MAX_FRAME_BYTES = 512 * 1024
