import { AUDIO_PART_BYTES, STREAM_AUDIO_BYTES } from '../../shared/media.ts'
import { ensureActive } from '../cancel.ts'
export class StreamTransferError extends Error {}

const HEADER_BYTES = 64 * 1024
/** A same-origin, bounded, single-file range reader, shared by the format adapters.
 * Readers must never keep credentials in the playlist or materialize a whole file. */
export interface SegmentedFile {
  readonly header: DataView
  readonly size: number
  readonly durationMs: number
  read(start: number, length: number, signal: AbortSignal): Promise<DataView>
}

/** One source-rate audio window. The final window may be shorter than blockMs. */
export interface BlockReader {
  readonly format: 'WAV' | 'FLAC' | 'AAC'
  readonly durationMs: number
  read(context: AudioContext, index: number, blockMs: number, signal: AbortSignal): Promise<AudioBuffer>
}

export class UnsupportedRange extends Error {}

/** Never convert an unchecked response to an ArrayBuffer. An ignored or
 * incorrect Range must be cancelled before its body enters the PCM cache. */
async function readRange(
  url: string,
  start: number,
  length: number,
  signal: AbortSignal,
  expectedSize?: number,
): Promise<{ view: DataView; size: number }> {
  ensureActive(signal)
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > AUDIO_PART_BYTES ||
    (expectedSize !== undefined && start >= expectedSize)
  )
    throw new UnsupportedRange()
  const end = start + length - 1
  let response: Response
  try {
    response = await fetch(url, {
      mode: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { Range: 'bytes=' + start + '-' + end },
      signal,
    })
  } catch {
    ensureActive(signal)
    throw new StreamTransferError()
  }
  const reader = response.body?.getReader()
  let complete = false
  try {
    ensureActive(signal)
    if (!response.ok && response.status !== 416) throw new StreamTransferError()
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')
    const size = Number(range?.[3])
    const encoding = response.headers.get('Content-Encoding')
    if (
      !reader ||
      response.status !== 206 ||
      !range ||
      (encoding && encoding !== 'identity') ||
      !Number.isSafeInteger(size) ||
      size <= start ||
      size > STREAM_AUDIO_BYTES ||
      (expectedSize !== undefined && size !== expectedSize) ||
      Number(range[1]) !== start ||
      Number(range[2]) !== Math.min(end, size - 1)
    )
      throw new UnsupportedRange()
    const bytes = Math.min(length, size - start)
    if (Number(response.headers.get('Content-Length')) !== bytes) throw new UnsupportedRange()
    const data = new Uint8Array(bytes)
    let read = 0
    for (;;) {
      const chunk = await reader.read()
      ensureActive(signal)
      if (chunk.done) break
      if (read + chunk.value.byteLength > bytes) throw new UnsupportedRange()
      data.set(chunk.value, read)
      read += chunk.value.byteLength
    }
    if (read !== bytes) throw new StreamTransferError()
    complete = true
    return { view: new DataView(data.buffer), size }
  } catch (error) {
    ensureActive(signal)
    if (error instanceof UnsupportedRange) throw error
    throw new StreamTransferError()
  } finally {
    if (!complete) void reader?.cancel().catch(() => {})
    reader?.releaseLock()
  }
}

export async function openSegmentedFile(
  url: string,
  durationMs: number,
  signal: AbortSignal,
): Promise<SegmentedFile> {
  const { view: header, size } = await readRange(url, 0, HEADER_BYTES, signal)
  return {
    header,
    size,
    durationMs,
    async read(start, length, signal) {
      return (await readRange(url, start, length, signal, size)).view
    },
  }
}
