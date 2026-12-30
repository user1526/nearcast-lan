import { nativeEdition } from './edition.ts'
/** Public controls are in milliseconds. The audio clock keeps sub-millisecond precision. */
export const FINE_MS = 50
export const COARSE_MS = 1000
export const LIVE_LEAD_MS = 1500
export const LIVE_HISTORY_MS = nativeEdition ? 10000 : 5000
export const LIVE_MIN_BUFFER_MS = 500
// Fixed to the source's room timestamps. Independent listeners and the local
// monitor must agree even if they normally listen with different presets.
export const MUSIC_TARGET_MS = 1000
export const musicRange = { min: LIVE_MIN_BUFFER_MS - MUSIC_TARGET_MS, max: 1000 }
export function musicBuffer(leadMs: number, adjustment = 0) {
  return (
    LIVE_LEAD_MS +
    liveDelayForOutput(
      MUSIC_TARGET_MS + adjustedMs(adjustment, musicRange.max, musicRange.min) - LIVE_LEAD_MS,
      leadMs,
    )
  )
}
export const FAST_LIVE_MIN_MS = 300
export const FAST_LIVE_EXTRA_MS = 5000

/** The optional independent live receiver has its own floor. Never move
 * this into liveRange: screen tracks, local monitors and the server use 500. */
export function fastLiveBuffer(leadMs: number, extraMs = 0) {
  return Math.min(
    LIVE_HISTORY_MS,
    Math.max(FAST_LIVE_MIN_MS, leadMs + 100) + adjustedMs(extraMs, FAST_LIVE_EXTRA_MS),
  )
}
export const liveRange = { min: LIVE_MIN_BUFFER_MS - LIVE_LEAD_MS, max: LIVE_HISTORY_MS - LIVE_LEAD_MS }
export const audioRange = nativeEdition ? { min: -5000, max: 5000 } : liveRange
export const timingMax = { buffer: 5000, audio: 2000, video: 2000 } as const
export const SCREEN_AUDIO_MAX = nativeEdition
  ? LIVE_HISTORY_MS - LIVE_LEAD_MS
  : timingMax.buffer + timingMax.audio
export const RELAY_VIDEO_MAX = nativeEdition
  ? LIVE_HISTORY_MS
  : timingMax.buffer + timingMax.video + LIVE_LEAD_MS

/** A route with a negative device delay needs audio in advance. Do not
 * shrink another page's preference or overwrite the user's saved value. */
export function liveDelayForOutput(preferred: number, leadMs = 0) {
  return Math.min(liveRange.max, Math.max(liveRange.min, preferred, leadMs + 100 - LIVE_LEAD_MS))
}

export function adjustedMs(value: unknown, max: number, min = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(max, Math.max(min, Math.round(value / FINE_MS) * FINE_MS)) || 0
}
