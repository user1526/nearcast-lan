import { adjustedMs, LIVE_LEAD_MS } from './timing.ts'

/** Offsets are local to a player. A zero offset means the middle of the chosen window. */
export const centers = [1000, 3000, 5000] as const
export type Center = (typeof centers)[number]
export function monitorCenter(value?: unknown): Center {
  return value === 1000 || value === 5000 ? value : 3000
}
export function monitorRange(center: Center) {
  return { min: -center, max: center }
}
export function monitorOffset(value: unknown, center: Center) {
  return adjustedMs(value, center, -center)
}
export function monitorTarget(value: unknown, center: Center) {
  return center + monitorOffset(value, center)
}
/** NCL1 packets already include a fixed server lead. Apply it only once. */
export function liveOffset(value: unknown, center: Center) {
  return monitorTarget(value, center) - LIVE_LEAD_MS
}

export interface MonitorTiming {
  buffer: Center
  video: number
  audio: number
}
export function monitorTiming(value?: Partial<MonitorTiming>): MonitorTiming {
  const buffer = monitorCenter(value?.buffer)
  return {
    buffer,
    video: monitorOffset(value?.video, buffer),
    audio: monitorOffset(value?.audio, buffer),
  }
}
export function restoreMonitor(serialized: string | null) {
  try {
    return monitorTiming(JSON.parse(serialized ?? 'null'))
  } catch {
    return monitorTiming()
  }
}
