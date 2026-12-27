import { ensureActive } from '../cancel.ts'
import type { AudioTimeline, AudioTrack } from '../../shared/media.ts'
import { decodeTrack } from './decode.ts'
import { PCM_BLOCK_MS, PcmAsset } from './pcm.ts'
import { StreamAsset, StreamTransferError } from './stream.ts'

export const AUDIO_TRANSFER_TIMEOUT_MS = 45_000

interface PendingTrack {
  phase: 'loading'
  positionMs: number
  warmingPcm?: boolean
  request: AbortController
  timeout: ReturnType<typeof setTimeout>
}

export type TrackState =
  | PendingTrack
  | { phase: 'ready'; media: AudioBuffer | StreamAsset | PcmAsset }
  | { phase: 'error'; kind: 'transfer' | 'decode'; error: string }

type Role = 'current' | 'next'
type Selection = AudioTrack

/**
 * Keep two slots at most. Promotion moves the slot itself, including an
 * in-flight request. A native element has a single playback cursor, so the
 * second lap of a streamed repeat needs its own element.
 */
export class TrackCache {
  private readonly nativeOnly = new WeakSet<Selection>()
  private readonly entries = new Map<Selection, TrackState>()
  private readonly load: (id: string, signal: AbortSignal) => Promise<ArrayBuffer>
  private readonly sourceURL?: (id: string, signal: AbortSignal) => Promise<string>
  private readonly onChange: () => void
  private current?: Selection
  private next?: Selection

  constructor(
    load: (id: string, signal: AbortSignal) => Promise<ArrayBuffer>,
    onChange: () => void,
    sourceURL?: (id: string, signal: AbortSignal) => Promise<string>,
  ) {
    this.load = load
    this.sourceURL = sourceURL
    this.onChange = onChange
  }

  select(timeline: AudioTimeline, next: AudioTrack | null, advance: boolean): void {
    const previous = advance ? [this.next, this.current] : [this.current, this.next]
    const reuse = (track: AudioTrack, exclude?: Selection) =>
      previous.find(
        (entry) =>
          entry &&
          entry !== exclude &&
          entry.trackId === track.trackId &&
          !!entry.segmented === !!track.segmented &&
          (!track.segmented || entry.durationMs === track.durationMs),
      ) ?? { ...track }
    const { trackId, durationMs, segmented } = timeline
    this.current = trackId ? reuse({ trackId, durationMs, segmented }) : undefined
    this.next = next ? reuse(next, next.segmented ? this.current : undefined) : undefined
    if (!next?.segmented && next?.trackId === this.current?.trackId) this.next = this.current
    for (const slot of this.entries.keys()) {
      if (slot !== this.current && slot !== this.next) this.release(slot)
    }
  }

  get(role: Role): TrackState | undefined {
    const slot = this[role]
    return slot && this.entries.get(slot)
  }

  clear(): void {
    for (const slot of this.entries.keys()) this.release(slot)
  }

  private release(slot: Selection): void {
    const entry = this.entries.get(slot)
    this.entries.delete(slot)
    if (entry?.phase === 'loading') {
      clearTimeout(entry.timeout)
      entry.request.abort()
    } else if (
      entry?.phase === 'ready' &&
      (entry.media instanceof StreamAsset || entry.media instanceof PcmAsset)
    ) {
      entry.media.retire()
    }
  }

  clearError(role: Role): void {
    const slot = this[role]
    if (slot && this.get(role)?.phase === 'error') this.release(slot)
  }

  /** A deliberate seek can overtake the initial Range. Reuse an in-flight
   * header or same block, but don't wait for a now irrelevant PCM block. */
  retarget(positionMs: number): void {
    const entry = this.get('current')
    if (!this.current?.segmented || entry?.phase !== 'loading') return
    if (
      entry.warmingPcm &&
      Math.floor(entry.positionMs / PCM_BLOCK_MS) !== Math.floor(positionMs / PCM_BLOCK_MS)
    ) {
      this.release(this.current)
    } else entry.positionMs = positionMs
  }

  failStream(role: Role, error: string): void {
    const slot = this[role]
    if (!slot?.segmented) return
    const entry = this.get(role)
    if (entry?.phase === 'ready' && entry.media instanceof PcmAsset && entry.media.nativeFallback)
      this.nativeOnly.add(slot)
    this.release(slot)
    this.entries.set(slot, { phase: 'error', kind: 'decode', error })
  }

  ensure(role: Role, context: AudioContext, positionMs = 0): TrackState {
    const slot = this[role]
    if (!slot) throw new Error('尚未选择曲目')
    const entry = this.entries.get(slot)
    if (entry) return entry
    const pending: PendingTrack = {
      phase: 'loading',
      positionMs,
      request: new AbortController(),
      timeout: setTimeout(() => {
        if (this.entries.get(slot) !== pending) return
        this.entries.set(slot, {
          phase: 'error',
          kind: 'transfer',
          error: '音频下载超时，请检查网络连接后重试',
        })
        pending.request.abort()
        this.onChange()
      }, AUDIO_TRANSFER_TIMEOUT_MS),
    }
    this.entries.set(slot, pending)
    void this.read(slot, context, pending)
    return pending
  }

  private async read(slot: Selection, context: AudioContext, pending: PendingTrack): Promise<void> {
    const { signal } = pending.request
    let result: TrackState
    let transfer = true
    try {
      if (slot.segmented) {
        if (!this.sourceURL) {
          transfer = false
          throw new Error('设备尚未接入分段音频播放地址')
        }
        const url = await this.sourceURL(slot.trackId, signal)
        ensureActive(signal)
        transfer = false
        const target = () => {
          pending.warmingPcm = true
          return pending.positionMs
        }
        const pcm = this.nativeOnly.has(slot)
          ? undefined
          : await PcmAsset.tryOpen(context, url, slot.durationMs, target, signal)
        pending.warmingPcm = false
        const media = pcm ?? (await StreamAsset.open(context, url, pending.positionMs, signal))
        if (signal.aborted) return media.retire()
        result = { phase: 'ready', media }
      } else {
        const bytes = await this.load(slot.trackId, signal)
        ensureActive(signal)
        clearTimeout(pending.timeout)
        transfer = false
        const media = await decodeTrack(context, bytes, signal)
        result = { phase: 'ready', media }
      }
    } catch (error) {
      // Always finish after ensure() returns, including synchronous failures.
      await Promise.resolve()
      transfer ||= error instanceof StreamTransferError
      result = {
        phase: 'error',
        kind: transfer ? 'transfer' : 'decode',
        error: transfer
          ? '下载音频失败，请检查网络连接后重试'
          : error instanceof Error
            ? error.message
            : '音频解码失败',
      }
    } finally {
      clearTimeout(pending.timeout)
    }
    if (signal.aborted) return
    this.entries.set(slot, result)
    this.onChange()
  }
}
