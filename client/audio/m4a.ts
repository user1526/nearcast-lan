import { AUDIO_PART_BYTES } from '../../shared/media.ts'
import { ensureActive } from '../cancel.ts'
import { UnsupportedRange, type BlockReader, type SegmentedFile } from './block-reader.ts'
import { indexM4a, type M4aIndex } from './m4a-index.ts'

const PACKET_FRAMES = 1024
const PREROLL = 4
const AUTOMATIC_TRIM = 2112
const ADTS_HEADER = 7

/** Probe authoritative sample duration without loading media payloads. */
export async function probeM4a(file: Blob, signal?: AbortSignal): Promise<number | undefined> {
  const index = await indexM4a(
    {
      size: file.size,
      async read(start, length) {
        return new DataView(await file.slice(start, start + length).arrayBuffer())
      },
    },
    signal,
  )
  return index && Math.round((index.frames * 1000) / index.rate)
}

/** Build a complete, bounded ADTS stream from raw AAC-LC packets.
 * The extra silent packets are discarded, never inserted in room time.
 * They protect the very first frame on engines that trim 2112 samples
 * automatically when the file's own encoder delay is shorter. */
export function adts(
  index: Pick<M4aIndex, 'channels' | 'frequency' | 'offsets'>,
  bytes: DataView,
  first: number,
  limit: number,
  prefix: number,
): ArrayBuffer {
  const { channels, frequency, offsets } = index
  // One AAC-LC silent packet per layout, encoded from synthetic zeros.
  const silent =
    channels === 1 ? new Uint8Array([0, 208, 64, 7]) : new Uint8Array([33, 32, 3, 64, 104, 28])
  const total = bytes.byteLength + (limit - first + prefix) * ADTS_HEADER + prefix * silent.length
  if (total > AUDIO_PART_BYTES) throw new UnsupportedRange()
  const output = new Uint8Array(total)
  let pos = 0
  function write(payload: Uint8Array) {
    const n = payload.length + ADTS_HEADER
    output.set(
      [
        255,
        241,
        64 | (frequency << 2),
        (channels << 6) | (n >> 11),
        (n >> 3) & 255,
        ((n & 7) << 5) | 31,
        252,
      ],
      pos,
    )
    output.set(payload, pos + ADTS_HEADER)
    pos += n
  }
  for (let i = 0; i < prefix; i++) write(silent)
  for (let i = first; i < limit; i++) {
    const start = offsets[i]! - offsets[first]!
    const length = offsets[i + 1]! - offsets[i]!
    write(new Uint8Array(bytes.buffer, bytes.byteOffset + start, length))
  }
  return output.buffer
}

/** Native AAC decoding, also available on ordinary LAN HTTP pages. Only the
 * selected sample window survives. The rolling player owns the cache. */
export async function openM4a(
  file: SegmentedFile,
  signal: AbortSignal,
): Promise<BlockReader | undefined> {
  ensureActive(signal)
  if (typeof OfflineAudioContext === 'undefined' || !Number.isFinite(file.durationMs)) return
  const index = await indexM4a(
    {
      size: file.size,
      async read(start, length) {
        if (start + length <= file.header.byteLength) {
          return new DataView(file.header.buffer, file.header.byteOffset + start, length)
        }
        return file.read(start, length, signal)
      },
    },
    signal,
  )
  ensureActive(signal)
  if (!index) return
  const { rate, channels, frames, priming, offsets } = index
  const durationMs = (frames * 1000) / rate
  if (Math.abs(file.durationMs - durationMs) > 1) return
  let decoder: OfflineAudioContext | undefined
  return {
    format: 'AAC',
    durationMs,
    async read(context, block, blockMs, signal) {
      ensureActive(signal)
      const step = (rate * blockMs) / 1000
      const frame = block * step
      if (
        !Number.isSafeInteger(step) ||
        step <= 0 ||
        blockMs > 2000 ||
        !Number.isSafeInteger(block) ||
        block < 0 ||
        !Number.isSafeInteger(frame) ||
        frame >= frames
      )
        throw new UnsupportedRange()
      const n = Math.min(step, frames - frame)
      const source = frame + priming
      const first = Math.max(0, Math.floor(source / PACKET_FRAMES) - PREROLL)
      const limit = Math.min(offsets.length - 1, Math.ceil((source + n) / PACKET_FRAMES) + 1)
      const start = offsets[first]!
      const length = offsets[limit]! - start
      if (length <= 0 || length > AUDIO_PART_BYTES) throw new UnsupportedRange()
      const bytes = await file.read(start, length, signal)
      ensureActive(signal)
      if (bytes.byteLength !== length) throw new UnsupportedRange()
      const trim = source - first * PACKET_FRAMES
      const prefix = trim < AUTOMATIC_TRIM ? 3 : 0
      const payload = adts(index, bytes, first, limit, prefix)
      decoder ??= new OfflineAudioContext(channels, 1, rate)
      const decoded = await decoder.decodeAudioData(payload)
      ensureActive(signal)
      const removed = (limit - first + prefix) * PACKET_FRAMES - decoded.length
      const offset = trim + prefix * PACKET_FRAMES - removed
      if (
        decoded.sampleRate !== rate ||
        decoded.numberOfChannels !== channels ||
        (removed !== 0 && removed !== AUTOMATIC_TRIM) ||
        offset < 0 ||
        offset + n > decoded.length
      )
        throw new UnsupportedRange()
      const result = context.createBuffer(channels, n, rate)
      for (let c = 0; c < channels; c++)
        result.getChannelData(c).set(decoded.getChannelData(c).subarray(offset, offset + n))
      return result
    },
  }
}
