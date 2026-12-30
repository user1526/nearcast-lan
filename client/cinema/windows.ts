import { adts } from '../audio/m4a.ts'
import { ensureActive } from '../cancel.ts'
import { indexWindowsMovie } from './windows-index.ts'

export class MovieReadError extends Error {}

export interface WindowsMovie {
  readonly durationMs: number
  readonly videoStartMs: number
  readonly audioStartMs: number
  /** Original movie time, integer milliseconds. Always exactly durationMs * 48 stereo frames. */
  read(startMs: number, durationMs: number, signal?: AbortSignal): Promise<Int16Array>
  close(): void
}

type Index = Awaited<ReturnType<typeof indexWindowsMovie>>
const HZ = 48000
const AAC = 1024
const PREROLL = 4
const TAPS = 16

function sample(value: number) {
  return Math.min(32767, Math.max(-32768, Math.round(value * 32768)))
}

// 44.1 and 32 kHz both map to an integral frame step in units of 1/480.
// Interpolate using the same phase at a seek as during continuous playback.
// The overlap from AAC preroll also covers the filter's left/right support.
function interpolation(rate: number) {
  if (rate === HZ) return
  const sinc = (x: number) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x))
  return Array.from({ length: 480 }, (_, phase) => {
    const weights = new Float32Array(TAPS)
    let total = 0
    for (let j = 0; j < TAPS; j++) {
      const x = j - TAPS / 2 + 1 - phase / 480
      total += weights[j] = sinc(x) * sinc(x / (TAPS / 2))
    }
    for (let j = 0; j < TAPS; j++) weights[j] = weights[j]! / total
    return weights
  })
}

// Gather only indexed AAC payloads, even when separated by large video samples.
// A single Blob read avoids a chain of round trips to an SMB-mounted file.
async function gather(file: File, index: Index, first: number, limit: number, prefix: number) {
  const parts: Blob[] = []
  const offsets = new Uint32Array(limit - first + 1)
  let start = index.offsets[first]!
  let end = start
  for (let i = first; i < limit; i++) {
    if (index.offsets[i] !== end) {
      parts.push(file.slice(start, end))
      start = index.offsets[i]!
    }
    end = index.offsets[i]! + index.lengths[i]!
    offsets[i - first + 1] = offsets[i - first]! + index.lengths[i]!
  }
  parts.push(file.slice(start, end))
  const data = await new Blob(parts).arrayBuffer()
  if (data.byteLength !== offsets[offsets.length - 1]) throw new RangeError()
  return adts(
    { channels: 2, frequency: index.frequency, offsets },
    new DataView(data),
    0,
    limit - first,
    prefix,
  )
}

/** The caller owns a muted video element and its local object URL. Audio
 * never comes from that element, system capture, a room file or a real sink.
 * Read a bounded window ahead; discarding the cache does not change timing. */
export async function openWindowsMovie(file: File, signal?: AbortSignal): Promise<WindowsMovie> {
  const index = await indexWindowsMovie(file, signal)
  ensureActive(signal)
  const { durationMs, videoStartMs, audioStartMs, rate, trim, frames } = index
  if (
    typeof OfflineAudioContext !== 'function' ||
    !document.createElement('video').canPlayType('video/mp4; codecs="' + index.codec + ', mp4a.40.2"')
  )
    throw new Error('本机无法解码 H.264 / AAC，请检查浏览器或系统媒体功能。')
  let resources: { file: File; index: Index; decoder: OfflineAudioContext } | undefined = {
    file,
    index,
    decoder: new OfflineAudioContext(2, 1, rate),
  }
  const filter = interpolation(rate)
  const start = Math.round(audioStartMs * 48)
  const end = Math.min(durationMs * 48, start + Math.round((frames * HZ) / rate))
  const cache = new Map<number, Promise<Int16Array>>()
  function check(current?: AbortSignal) {
    ensureActive(current)
    if (!resources) throw new DOMException('影片已关闭', 'AbortError')
    return resources
  }

  async function decode(second: number) {
    const { file, index, decoder } = check()
    const pcm = new Int16Array(HZ * 2)
    const from = Math.max(second * HZ, start)
    const to = Math.min((second + 1) * HZ, end)
    if (from >= to) return pcm
    const source = trim + Math.floor(((from - start) * rate) / HZ)
    const first = Math.max(0, Math.floor(source / AAC) - PREROLL)
    const limit = Math.min(
      index.offsets.length,
      Math.ceil((trim + ((to - start) * rate) / HZ) / AAC) + 1,
    )
    // Decoders may trim 2112 samples automatically. Keep overlap at the
    // beginning too, without introducing any time into the movie clock.
    const prefix = source - first * AAC < 2112 + TAPS ? 3 : 0
    const payload = await gather(file, index, first, limit, prefix).catch(() => {
      throw new MovieReadError('读取影片失败，请检查文件是否改变或 NAS 连接是否中断。')
    })
    check()
    const decoded = await decoder.decodeAudioData(payload).catch(() => {
      throw new Error('无法解码影片中的 AAC 音轨，请检查文件和本机的 AAC 解码支持。')
    })
    check()
    const removed = (limit - first + prefix) * AAC - decoded.length
    if (
      decoded.sampleRate !== rate ||
      decoded.numberOfChannels !== 2 ||
      (removed !== 0 && removed !== 2112)
    )
      throw new Error('无法定位 AAC 音轨的准确起点。')
    const base = trim + (prefix - first) * AAC - removed
    const left = decoded.getChannelData(0)
    const right = decoded.getChannelData(1)
    let out = (from - second * HZ) * 2
    for (let i = from - start; i < to - start; i++) {
      if (!filter) {
        pcm[out++] = sample(left[base + i]!)
        pcm[out++] = sample(right[base + i]!)
      } else {
        const phase = i * (rate / 100)
        const weights = filter[phase % 480]!
        const center = base + Math.floor(phase / 480)
        let l = 0,
          r = 0
        for (let t = 0, j = center - TAPS / 2 + 1; t < TAPS; t++, j++) {
          l += (left[j] ?? 0) * weights[t]!
          r += (right[j] ?? 0) * weights[t]!
        }
        pcm[out++] = sample(l)
        pcm[out++] = sample(r)
      }
    }
    return pcm
  }

  function block(second: number) {
    const existing = cache.get(second)
    if (existing) return existing
    while (cache.size >= 3) cache.delete(cache.keys().next().value!)
    const pending = decode(second).catch((error) => {
      if (cache.get(second) === pending) cache.delete(second)
      throw error
    })
    cache.set(second, pending)
    return pending
  }
  // Fail before opening a room session if the installed runtime cannot
  // independently decode this audio track, even with a long initial edit.
  await block(Math.floor(start / HZ))
  check(signal)
  return {
    durationMs,
    videoStartMs,
    audioStartMs,
    async read(startMs, length, current) {
      check(current)
      if (
        !Number.isSafeInteger(startMs) ||
        !Number.isInteger(length) ||
        startMs < 0 ||
        startMs > durationMs ||
        length < 1 ||
        length > 2000
      )
        throw new RangeError('读取位置或时长超出范围。')
      const result = new Int16Array(length * 96)
      for (let ms = startMs; ms < startMs + length && ms < durationMs;) {
        const pcm = await block(Math.floor(ms / 1000))
        check(current)
        const offset = ms % 1000
        const count = Math.min(1000 - offset, startMs + length - ms)
        result.set(pcm.subarray(offset * 96, (offset + count) * 96), (ms - startMs) * 96)
        ms += count
      }
      return result
    },
    close() {
      resources = undefined
      cache.clear()
    },
  }
}
