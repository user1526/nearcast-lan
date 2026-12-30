import {
  AUDIO_PART_BYTES,
  PCM_WINDOW_MS,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
} from '../../shared/media.ts'
import { ensureActive } from '../cancel.ts'
import type { BlockReader, SegmentedFile } from './block-reader.ts'
import {
  collectFlacFrames,
  flacFrameHeader,
  flacStreamInfo,
  wrapFlacFrames,
  type FlacInfo,
} from './flac-frames.ts'

interface Point {
  frame: number
  offset: number
}
interface Located {
  offset: number
  prefix?: Uint8Array
}

function bytes(view: DataView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
}

async function range(
  file: SegmentedFile,
  start: number,
  length: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  ensureActive(signal)
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length < 1 ||
    length > AUDIO_PART_BYTES ||
    start + length > file.size
  )
    throw new Error('FLAC 读取范围无效')
  if (start + length <= file.header.byteLength) return bytes(file.header).subarray(start, start + length)
  const view = await file.read(start, length, signal)
  ensureActive(signal)
  if (view.byteLength !== length) throw new Error('FLAC 数据长度不符')
  return bytes(view)
}

/** Skip art, padding and other metadata by declared size, including large
 * pictures. Only metadata headers and the first frame header are inspected. */
async function audioStart(
  file: SegmentedFile,
  info: FlacInfo,
  signal: AbortSignal,
): Promise<number | undefined> {
  let offset = 42
  let last = (file.header.getUint8(4) & 128) !== 0
  let probes = 0
  for (let n = 0; !last; n++) {
    if (n >= 64 || offset + 4 > file.size || (offset + 4 > file.header.byteLength && ++probes > 8))
      return
    const head = await range(file, offset, 4, signal)
    const type = head[0]! & 127
    const length = head[1]! * 65536 + head[2]! * 256 + head[3]!
    if (type === 0 || type > 6 || (type === 3 && length % 18)) return
    last = (head[0]! & 128) !== 0
    offset += 4 + length
  }
  const dataBytes = file.size - offset
  if (dataBytes < info.frames * info.minBytes || dataBytes > info.frames * info.maxBytes) return
  const first = await range(file, offset, Math.min(16, dataBytes), signal)
  if (flacFrameHeader(first, 0, info)?.number !== 0) return
  return offset
}

/** Native decoding can't be interrupted. Release the caller on abort and
 * discard a late result without writing seek hints or PCM to a new track. */
async function decode(
  decoder: BaseAudioContext,
  data: ArrayBuffer,
  signal: AbortSignal,
): Promise<AudioBuffer> {
  ensureActive(signal)
  let onAbort: () => void
  const cancel = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('操作已取消', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([decoder.decodeAudioData(data), cancel])
  } finally {
    signal.removeEventListener('abort', onAbort!)
  }
}

class FlacReader implements BlockReader {
  readonly format = 'FLAC' as const
  readonly durationMs: number
  private readonly file: SegmentedFile
  private readonly info: FlacInfo
  private readonly first: number
  private readonly hints = new Map<number, number>()
  private offline?: OfflineAudioContext

  constructor(file: SegmentedFile, info: FlacInfo, first: number) {
    this.file = file
    this.info = info
    this.first = first
    this.durationMs = (info.samples * 1000) / info.rate
  }

  private remember(frame: number, offset: number) {
    if (frame === 0 || frame >= this.info.frames) return
    this.hints.set(frame, offset)
    if (this.hints.size > 96) this.hints.delete(this.hints.keys().next().value!)
  }

  /** Interpolate byte offsets between confirmed sample positions. For skewed
   * VBR, switch to byte bisection to guarantee progress. No global index or
   * SEEKTABLE is required. Only the final validated frame run seeds later reads. */
  private async locate(frame: number, signal: AbortSignal): Promise<Located> {
    if (!frame) return { offset: this.first }
    const known = this.hints.get(frame)
    if (known !== undefined) return { offset: known }
    let lower: Point = { frame: 0, offset: this.first }
    let upper: Point = { frame: this.info.frames, offset: this.file.size }
    for (const [n, offset] of this.hints) {
      if (n < frame && n > lower.frame) lower = { frame: n, offset }
      if (n > frame && n < upper.frame) upper = { frame: n, offset }
    }
    const width = Math.max(32 * 1024, this.info.maxBytes + 32)
    for (let attempt = 0; attempt < 20; attempt++) {
      const span = upper.offset - lower.offset
      const fraction = attempt < 3 ? (frame - lower.frame) / (upper.frame - lower.frame) : 0.5
      const guess = lower.offset + Math.floor(span * fraction)
      const start = Math.max(lower.offset, Math.min(upper.offset - width, guess - Math.floor(width / 2)))
      const data = await range(this.file, start, Math.min(width, span), signal)
      let before = lower,
        after = upper
      for (let i = 0; i + 6 <= data.length; i++) {
        if (data[i] !== 255) continue
        const header = flacFrameHeader(data, i, this.info)
        if (!header || header.number <= before.frame || header.number >= after.frame) continue
        const offset = start + i
        if (header.number === frame) return { offset, prefix: data.subarray(i) }
        if (header.number < frame) before = { frame: header.number, offset }
        else {
          after = { frame: header.number, offset }
          break
        }
      }
      if (after.offset - before.offset >= span) break
      lower = before
      upper = after
    }
    throw new Error('无法在限定范围内定位 FLAC 帧')
  }

  private async segment(first: number, until: number, signal: AbortSignal) {
    const { file, info } = this
    const { offset, prefix } = await this.locate(first, signal)
    const remaining = file.size - offset
    const limit = Math.min(remaining, AUDIO_PART_BYTES - 42, (until - first) * info.maxBytes + 16)
    const estimate = Math.ceil(((file.size - this.first) / info.frames) * (until - first) * 1.25) + 16
    let data = prefix ?? bytes(file.header).subarray(offset)
    data = data.subarray(0, limit)
    let length = Math.min(limit, Math.max(32 * 1024, estimate, data.length))
    for (;;) {
      if (length > data.length) {
        const extra = await range(file, offset + data.length, length - data.length, signal)
        if (!data.length) data = extra
        else {
          const joined = new Uint8Array(length)
          joined.set(data)
          joined.set(extra, data.length)
          data = joined
        }
      }
      ensureActive(signal)
      const frames = collectFlacFrames(data, info, first, until, length === remaining)
      if (frames) return { data, offset, frames }
      if (length >= limit) throw new Error('FLAC 片段超出读取限制')
      length = Math.min(limit, length * 2)
    }
  }

  async read(
    context: AudioContext,
    index: number,
    blockMs: number,
    signal: AbortSignal,
  ): Promise<AudioBuffer> {
    ensureActive(signal)
    const { info } = this
    const count = (info.rate * blockMs) / 1000
    const start = index * count
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      !Number.isSafeInteger(count) ||
      count <= 0 ||
      blockMs > 2000 ||
      start >= info.samples
    )
      throw new Error('FLAC 播放位置无效')
    const end = Math.min(info.samples, start + count)
    const first = Math.floor(start / info.block)
    const until = Math.ceil(end / info.block)
    const origin = first * info.block
    const samples = Math.min(until * info.block, info.samples) - origin
    const { data, offset, frames } = await this.segment(first, until, signal)
    ensureActive(signal)
    // Decode at source rate. Resampling individual windows would round each
    // length independently and compromise exact trimming at the two edges.
    const decoder =
      context.sampleRate === info.rate
        ? context
        : (this.offline ??= new OfflineAudioContext(info.channels, 1, info.rate))
    const decoded = await decode(
      decoder,
      wrapFlacFrames(this.file.header, data, frames, samples),
      signal,
    )
    ensureActive(signal)
    if (
      decoded.length !== samples ||
      decoded.sampleRate !== info.rate ||
      decoded.numberOfChannels !== info.channels
    )
      throw new Error('浏览器未能准确解码 FLAC 片段')
    const result = context.createBuffer(info.channels, end - start, info.rate)
    for (let channel = 0; channel < info.channels; channel++) {
      result
        .getChannelData(channel)
        .set(decoded.getChannelData(channel).subarray(start - origin, end - origin))
    }
    const last = frames[frames.length - 1]!
    this.remember(first, offset)
    this.remember(last.number, offset + last.offset)
    this.remember(until, offset + last.end)
    return result
  }
}

export async function openFlac(
  file: SegmentedFile,
  signal: AbortSignal,
): Promise<BlockReader | undefined> {
  ensureActive(signal)
  if (
    !Number.isSafeInteger(file.size) ||
    file.size < 42 ||
    file.size > STREAM_AUDIO_BYTES ||
    file.header.byteLength > Math.min(file.size, 65536) ||
    !Number.isFinite(file.durationMs)
  )
    return
  const info = flacStreamInfo(file.header)
  if (!info) return
  const duration = (info.samples * 1000) / info.rate
  if (
    duration <= PCM_WINDOW_MS ||
    duration > STREAM_AUDIO_MS ||
    Math.abs(file.durationMs - duration) > 1
  )
    return
  const first = await audioStart(file, info, signal)
  ensureActive(signal)
  if (first === undefined) return
  return new FlacReader(file, info, first)
}
