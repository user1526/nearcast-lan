import { probeM4a } from './m4a.ts'
import { ensureActive } from '../cancel.ts'
import {
  MAX_AUDIO_BYTES,
  isM4aAudio,
  PCM_WINDOW_MS,
  MAX_AUDIO_MS,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
} from '../../shared/media.ts'

function checkBytes(length: number): void {
  if (!length) throw new Error('音频文件为空')
  if (length > MAX_AUDIO_BYTES)
    throw new Error('音频大小不能超过 ' + MAX_AUDIO_BYTES / 1024 / 1024 + ' MiB')
}

export function durationMs(seconds: number, maxMs = MAX_AUDIO_MS): number {
  const ms = Math.round(seconds * 1000)
  if (!Number.isFinite(ms) || ms < 1) throw new Error('无法读取音频时长，请换用 MP3 或 WAV 文件')
  if (ms > maxMs) throw new Error('同播音频时长不能超过 ' + maxMs / 60_000 + ' 分钟')
  return ms
}

export function sameOriginMedia(url: string): string {
  if (!url) throw new Error('分段播放地址为空')
  if (typeof location !== 'undefined') {
    const target = new URL(url, location.href)
    if (target.origin !== location.origin || !['http:', 'https:'].includes(target.protocol)) {
      throw new Error('仅支持本房间的同源分段播放地址')
    }
    return target.href
  }
  return url
}

// Validate the container before a full decode, including when the file was
// selected by a different device and may expand considerably in memory.
async function metadata(file: Blob | string, maxMs: number, signal?: AbortSignal): Promise<number> {
  ensureActive(signal)
  if (typeof Audio === 'undefined') throw new Error('此浏览器不支持音频信息读取')
  const audio = new Audio()
  const url = typeof file === 'string' ? sameOriginMedia(file) : URL.createObjectURL(file)
  let timeout: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      timeout = setTimeout(() => reject(new Error('读取音频信息超时，请换用其他文件')), 10_000)
      audio.onloadedmetadata = () => resolve()
      audio.onerror = () => reject(new Error('浏览器无法读取此音频，请换用 MP3 或 WAV 文件'))
      audio.preload = 'metadata'
      audio.src = url
    })
    ensureActive(signal)
    return durationMs(audio.duration, maxMs)
  } finally {
    clearTimeout(timeout)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    audio.onloadedmetadata = null
    audio.onerror = null
    audio.removeAttribute('src')
    audio.load()
    if (typeof file !== 'string') URL.revokeObjectURL(url)
  }
}

/** Supported AAC edits have an explicit sample count and bounded encoder
 * padding. Require a playable container and corroborating native metadata. */
export async function probeIndexedM4a(file: Blob, signal: AbortSignal): Promise<number | undefined> {
  if (!isM4aAudio(file.type) || typeof OfflineAudioContext === 'undefined') return
  ensureActive(signal)
  const exact = await probeM4a(file, signal)
  if (!exact || exact <= PCM_WINDOW_MS || exact > STREAM_AUDIO_MS) return
  const raw = await metadata(file, STREAM_AUDIO_MS + 200, signal)
  return Math.abs(raw - exact) <= 200 ? exact : undefined
}

/** Only inspect native media metadata. Never read a large File into memory. */
export async function probeStreamDuration(file: Blob | string, signal?: AbortSignal): Promise<number> {
  ensureActive(signal)
  if (typeof file !== 'string') {
    if (!file.size) throw new Error('音频文件为空')
    if (file.size > STREAM_AUDIO_BYTES) throw new Error('分段音频大小不能超过 1 GiB')
  }
  return metadata(file, STREAM_AUDIO_MS, signal)
}

async function decode(
  context: BaseAudioContext,
  bytes: ArrayBuffer,
  signal?: AbortSignal,
): Promise<AudioBuffer> {
  ensureActive(signal)
  let buffer: AudioBuffer
  try {
    buffer = await context.decodeAudioData(bytes)
  } catch {
    ensureActive(signal)
    throw new Error('无法解码此音频，请换用当前浏览器支持的 MP3 或 WAV 文件')
  }
  ensureActive(signal)
  durationMs(buffer.duration)
  return buffer
}

/** Decode locally to validate the file and determine its duration in integer ms. */
export async function probeAudioDuration(file: Blob, signal?: AbortSignal): Promise<number> {
  ensureActive(signal)
  checkBytes(file.size)
  if (typeof OfflineAudioContext === 'undefined') throw new Error('此浏览器不支持音频解码')
  if (typeof Audio !== 'undefined') await metadata(file, MAX_AUDIO_MS, signal)
  const bytes = await file.arrayBuffer()
  // A low, fixed sample rate is sufficient for duration probing. No live
  // AudioContext or output permission is required when only uploading a file.
  const buffer = await decode(new OfflineAudioContext(1, 1, 16_000), bytes, signal)
  return durationMs(buffer.duration)
}

export async function decodeTrack(
  context: AudioContext,
  bytes: ArrayBuffer,
  signal: AbortSignal,
): Promise<AudioBuffer> {
  ensureActive(signal)
  checkBytes(bytes.byteLength)
  if (typeof Audio !== 'undefined') await metadata(new Blob([bytes]), MAX_AUDIO_MS, signal)
  const decoder =
    context.sampleRate > 48_000 && typeof OfflineAudioContext !== 'undefined'
      ? new OfflineAudioContext(1, 1, 48_000)
      : context
  return decode(decoder, bytes, signal)
}
