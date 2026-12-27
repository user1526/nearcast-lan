import { STREAM_AUDIO_MS, PCM_BLOCK_MS, PCM_BLOCK_COUNT, PCM_WINDOW_MS } from '../../shared/media.ts'
import { ensureActive } from '../cancel.ts'
import {
  openSegmentedFile,
  StreamTransferError,
  UnsupportedRange,
  type SegmentedFile,
  type BlockReader,
} from './block-reader.ts'
import { openM4a } from './m4a.ts'
import { openFlac } from './flac.ts'
import { sameOriginMedia } from './decode.ts'
export { PCM_BLOCK_MS, PCM_BLOCK_COUNT } from '../../shared/media.ts'

interface Format {
  channels: number
  rate: number
  bits: number
  stride: number
}

interface Wave extends Format {
  size: number
  firstByte: number
  frames: number
}

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset, 4))
}

/** Accept classic little-endian integer PCM only. Unknown containers and
 * non-canonical headers stay with the browser's native demuxer. */
function waveHeader(view: DataView, size: number, durationMs: number): Wave | undefined {
  if (
    view.byteLength < 44 ||
    fourCC(view, 0) !== 'RIFF' ||
    view.getUint32(4, true) + 8 !== size ||
    fourCC(view, 8) !== 'WAVE'
  )
    return

  let format: Format | undefined
  let cursor = 12
  while (cursor + 8 <= view.byteLength) {
    const tag = fourCC(view, cursor)
    const length = view.getUint32(cursor + 4, true)
    const start = cursor + 8
    const end = start + length
    if (end > size) return
    if (tag === 'fmt ') {
      if (
        format ||
        end > view.byteLength ||
        (length !== 16 && !(length === 18 && view.getUint16(start + 16, true) === 0)) ||
        view.getUint16(start, true) !== 1
      )
        return
      const channels = view.getUint16(start + 2, true)
      const rate = view.getUint32(start + 4, true)
      const byteRate = view.getUint32(start + 8, true)
      const stride = view.getUint16(start + 12, true)
      const bits = view.getUint16(start + 14, true)
      if (
        (channels !== 1 && channels !== 2) ||
        (bits !== 16 && bits !== 24) ||
        rate < 8000 ||
        rate > 96_000 ||
        stride !== channels * (bits / 8) ||
        byteRate !== rate * stride
      )
        return
      format = { channels, rate, stride, bits }
    } else if (tag === 'data') {
      if (!format || !length || length % format.stride) return
      const frames = length / format.stride
      const ms = (frames * 1000) / format.rate
      // A segmented file must be long enough to use a rolling window.
      // A header inconsistent with the host's validated metadata cannot
      // safely be used as a byte-position index.
      if (
        ms <= PCM_WINDOW_MS ||
        ms > STREAM_AUDIO_MS ||
        !Number.isFinite(durationMs) ||
        Math.abs(ms - durationMs) > 1
      )
        return
      return { ...format, size, firstByte: start, frames }
    }
    cursor = end + (length % 2)
  }
}

function decodeBlock(context: AudioContext, view: DataView, format: Format): AudioBuffer {
  const { channels, rate, bits, stride } = format
  const frames = view.byteLength / stride
  const buffer = context.createBuffer(channels, frames, rate)
  for (let channel = 0; channel < channels; channel++) {
    const output = buffer.getChannelData(channel)
    let offset = channel * (bits / 8)
    if (bits === 16) {
      for (let i = 0; i < frames; i++, offset += stride) {
        output[i] = view.getInt16(offset, true) / 32768
      }
    } else {
      for (let i = 0; i < frames; i++, offset += stride) {
        // Sign-extend the high byte before joining the low two bytes.
        output[i] = ((view.getInt8(offset + 2) << 16) | view.getUint16(offset, true)) / 8388608
      }
    }
  }
  return buffer
}

function openWave(file: SegmentedFile): BlockReader | undefined {
  const wave = waveHeader(file.header, file.size, file.durationMs)
  if (!wave) return
  const { firstByte, frames, rate, stride } = wave
  return {
    format: 'WAV',
    durationMs: (frames * 1000) / rate,
    async read(context, index, blockMs, signal) {
      const perBlock = (rate * blockMs) / 1000
      const frame = index * perBlock
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= frames) throw new UnsupportedRange()
      const view = await file.read(
        firstByte + frame * stride,
        Math.min(perBlock, frames - frame) * stride,
        signal,
      )
      ensureActive(signal)
      return decodeBlock(context, view, wave)
    },
  }
}

/** One of the two playback slots. Blocks are indexed by whole source
 * seconds, so a seek does not scan or decode preceding bytes. */
export class PcmAsset {
  readonly durationMs: number
  readonly format: BlockReader['format']
  nativeFallback = false
  private readonly context: AudioContext
  private readonly reader: BlockReader
  private readonly blocks = new Map<number, AudioBuffer>()

  private constructor(context: AudioContext, reader: BlockReader) {
    this.context = context
    this.reader = reader
    this.format = reader.format
    this.durationMs = reader.durationMs
  }

  static async tryOpen(
    context: AudioContext,
    url: string,
    durationMs: number,
    positionMs: () => number,
    signal: AbortSignal,
  ): Promise<PcmAsset | undefined> {
    ensureActive(signal)
    if (
      typeof context.createBuffer !== 'function' ||
      typeof context.createBufferSource !== 'function' ||
      typeof fetch !== 'function' ||
      typeof ReadableStream === 'undefined'
    )
      return
    const originURL = sameOriginMedia(url)
    try {
      const file = await openSegmentedFile(originURL, durationMs, signal)
      const reader = openWave(file) ?? (await openFlac(file, signal)) ?? (await openM4a(file, signal))
      if (!reader) return
      const asset = new PcmAsset(context, reader)
      const target = Math.max(0, Math.min(positionMs(), asset.durationMs - 1))
      await asset.read(Math.floor(target / PCM_BLOCK_MS), signal)
      ensureActive(signal)
      return asset
    } catch (error) {
      ensureActive(signal)
      if (error instanceof StreamTransferError) throw error
      // Browsers with unsupported sample rates or Range semantics can
      // continue with HTMLMediaElement, including during preloading.
      return
    }
  }

  cached(index: number): AudioBuffer | undefined {
    const hit = this.blocks.get(index)
    if (hit) {
      this.blocks.delete(index)
      this.blocks.set(index, hit)
    }
    return hit
  }

  async read(index: number, signal: AbortSignal): Promise<void> {
    ensureActive(signal)
    if (!Number.isSafeInteger(index) || index < 0 || index * PCM_BLOCK_MS >= this.durationMs)
      throw new UnsupportedRange()
    let buffer: AudioBuffer
    try {
      buffer = await this.reader.read(this.context, index, PCM_BLOCK_MS, signal)
      ensureActive(signal)
      const expected = Math.min(PCM_BLOCK_MS, this.durationMs - index * PCM_BLOCK_MS)
      if (!Number.isFinite(buffer.duration) || Math.abs(buffer.duration * 1000 - expected) > 0.05)
        throw new UnsupportedRange()
    } catch (error) {
      // Let the next explicit retry use the native demuxer for an unsupported
      // later frame. A timeout, seek or network failure must not change modes.
      if (!signal.aborted && !(error instanceof StreamTransferError)) this.nativeFallback = true
      throw error
    }
    this.blocks.set(index, buffer)
    if (this.blocks.size > PCM_BLOCK_COUNT) {
      const oldest = this.blocks.keys().next().value
      if (oldest !== undefined) this.blocks.delete(oldest)
    }
  }

  retire(): void {
    // Already scheduled nodes hold their own buffers through an audible tail.
    this.blocks.clear()
  }
}
