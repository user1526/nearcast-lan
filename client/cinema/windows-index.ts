import { aacFormat, children, mediaClock, one, optional, text } from '../audio/m4a-index.ts'
import { ensureActive } from '../cancel.ts'
import { MOVIE_MAX_MS } from '../../shared/cinema.ts'

type Boxes = ReturnType<typeof children>
type Clock = ReturnType<typeof mediaClock>
type Extent = { start: number; end: number }

const MAX_SECONDS = MOVIE_MAX_MS / 1000
const MAX_PACKETS = Math.ceil((MAX_SECONDS * 48000) / 1024) + 8
const MAX_METADATA = 64 * 1024 * 1024

function check(value: unknown): asserts value {
  if (!value) throw new RangeError()
}

function wide(data: DataView, at: number) {
  const value = data.getUint32(at) * 2 ** 32 + data.getUint32(at + 4)
  check(Number.isSafeInteger(value))
  return value
}

// Video clocks at 90 kHz may exceed 32-bit ticks in a long recording.
function clock(header: DataView, size: number): Clock {
  if (header.getUint32(0) !== 0x01000000) return mediaClock(header, size)
  const timescale = header.getUint32(20)
  const duration = wide(header, 24)
  check(header.byteLength >= size + 12 && timescale > 0 && timescale <= 1_000_000 && duration > 0)
  return { timescale, duration }
}

// MP4 edit lists use movie ticks for empty time, media ticks for trim. A
// video edit can discard the leading composition offset of reordered frames.
// Never subtract that trim from the audio track or advance the video twice.
function edits(boxes: Boxes, movie: Clock, media: Clock) {
  const edts = optional(boxes, 'edts')
  if (!edts) return { startMs: 0, trim: 0, durationMs: (media.duration * 1000) / media.timescale }
  const data = one(children(edts), 'elst')
  const version = data.getUint32(0)
  const count = data.getUint32(4)
  const stride = version ? 20 : 12
  check(version === 0 || version === 0x01000000)
  check((count === 1 || count === 2) && data.byteLength === 8 + count * stride)
  let start = 0
  for (let i = 0; i < count; i++) {
    const at = 8 + i * stride
    const duration = version ? wide(data, at) : data.getUint32(at)
    const trim = version ? Number(data.getBigInt64(at + 8)) : data.getInt32(at + 4)
    check(duration > 0 && data.getUint32(at + stride - 4) === 65536)
    if (i + 1 < count) {
      check(trim === -1)
      start = duration
    } else {
      check(trim >= 0 && trim < media.duration && start + duration <= movie.duration + 1)
      return {
        startMs: (start * 1000) / movie.timescale,
        trim,
        durationMs: (duration * 1000) / movie.timescale,
      }
    }
  }
  throw new RangeError()
}

function track(body: DataView, movie: Clock) {
  const boxes = children(body)
  const mdia = children(one(boxes, 'mdia'))
  const type = text(one(mdia, 'hdlr'), 8, 4)
  if (type !== 'soun' && type !== 'vide') return
  const media = clock(one(mdia, 'mdhd'), 24)
  const minf = children(one(mdia, 'minf'))
  const refs = one(children(one(minf, 'dinf')), 'dref')
  check(refs.getUint32(0) === 0 && refs.getUint32(4) === 1)
  const entries = children(refs, 8)
  const ref = one(entries, 'url ')
  check(entries.length === 1 && ref.byteLength === 4 && ref.getUint32(0) === 1)
  const table = children(one(minf, 'stbl'))
  check(!table.some(({ tag }) => ['senc', 'saio', 'saiz'].includes(tag)))
  const enabled = (one(boxes, 'tkhd').getUint32(0) & 1) === 1
  return { type, media, table, enabled, ...edits(boxes, movie, media) }
}

function videoCodec(table: Boxes) {
  const stsd = one(table, 'stsd')
  check(stsd.getUint32(0) === 0 && stsd.getUint32(4) === 1)
  const entries = children(stsd, 8)
  check(entries.length === 1)
  const { tag, body } = entries[0]!
  check((tag === 'avc1' || tag === 'avc3') && body.getUint16(6) === 1)
  check(body.getUint16(24) && body.getUint16(26))
  const detail = children(body, 78)
  const avc = one(detail, 'avcC')
  check(!optional(detail, 'sinf') && avc.byteLength >= 7 && avc.getUint8(0) === 1)
  return tag + '.' + [1, 2, 3].map((i) => avc.getUint8(i).toString(16).padStart(2, '0')).join('')
}

// AAC-LC packets are 1024 frames each. Only the last may be abbreviated.
// Keep a compact offset/length table. Adjacent AAC chunks generally have
// interleaved video between them and may start beyond the 4 GiB boundary.
function packets(table: Boxes, duration: number, extents: Extent[]) {
  const sizes = one(table, 'stsz')
  const fixed = sizes.getUint32(4)
  const count = sizes.getUint32(8)
  check(count > 0 && count <= MAX_PACKETS && sizes.getUint32(0) === 0)
  check(sizes.byteLength === 12 + (fixed ? 0 : count * 4))
  const time = one(table, 'stts')
  const runs = time.getUint32(4)
  check(!optional(table, 'ctts') && time.getUint32(0) === 0 && (runs === 1 || runs === 2))
  check(
    time.byteLength === 8 + runs * 8 &&
      time.getUint32(8) === count - runs + 1 &&
      time.getUint32(12) === 1024,
  )
  const tail = runs === 2 ? time.getUint32(20) : 1024
  check((runs === 1 || time.getUint32(16) === 1) && tail > 0 && tail <= 1024)
  check(duration === (count - 1) * 1024 + tail)

  const narrow = optional(table, 'stco')
  const large = optional(table, 'co64')
  check(!!narrow !== !!large)
  const chunks = narrow ?? large!
  const total = chunks.getUint32(4)
  check(chunks.getUint32(0) === 0 && total > 0 && total <= count)
  check(chunks.byteLength === 8 + total * (narrow ? 4 : 8))
  const mapping = one(table, 'stsc')
  const groups = mapping.getUint32(4)
  check(mapping.getUint32(0) === 0 && groups > 0 && groups <= total)
  check(mapping.byteLength === 8 + groups * 12 && mapping.getUint32(8) === 1)

  const offsets = new Float64Array(count)
  const lengths = new Uint16Array(count)
  let cursor = 0,
    lastEnd = 0,
    extent = 0
  for (let i = 0; i < groups; i++) {
    const at = 8 + i * 12
    const from = mapping.getUint32(at) - 1
    const to = i + 1 === groups ? total : mapping.getUint32(at + 12) - 1
    const samples = mapping.getUint32(at + 4)
    check(from < to && to <= total && mapping.getUint32(at + 8) === 1)
    check(samples > 0 && (to - from) * samples <= count - cursor)
    for (let chunk = from; chunk < to; chunk++) {
      let pos = narrow ? chunks.getUint32(8 + chunk * 4) : wide(chunks, 8 + chunk * 8)
      check(pos >= lastEnd)
      while (extent < extents.length && pos >= extents[extent]!.end) extent++
      const range = extents[extent]
      check(range && pos >= range.start)
      for (let j = 0; j < samples; j++) {
        const size = fixed || sizes.getUint32(12 + cursor * 4)
        check(size > 0 && size <= 4096 && pos + size <= range.end)
        offsets[cursor] = pos
        lengths[cursor++] = size
        pos += size
      }
      lastEnd = pos
    }
  }
  check(cursor === count)
  return { offsets, lengths }
}

function parseMovie(moov: DataView, extents: Extent[]) {
  const boxes = children(moov)
  check(!optional(boxes, 'mvex'))
  const movie = clock(one(boxes, 'mvhd'), 100)
  check(movie.duration <= movie.timescale * MAX_SECONDS)
  const tracks = boxes.filter(({ tag }) => tag === 'trak').map(({ body }) => track(body, movie))
  const video = tracks.find((t) => t?.type === 'vide' && t.enabled)
  const audio = tracks.find((t) => t?.type === 'soun' && t.enabled)
  check(video && audio)
  const format = aacFormat(one(audio.table, 'stsd'))
  check(format.channels === 2 && format.rate === audio.media.timescale)
  return {
    ...format,
    ...packets(audio.table, audio.media.duration, extents),
    codec: videoCodec(video.table),
    durationMs: Math.round((movie.duration * 1000) / movie.timescale),
    videoStartMs: video.startMs,
    audioStartMs: audio.startMs,
    trim: audio.trim,
    frames: Math.min(
      audio.media.duration - audio.trim,
      Math.round((audio.durationMs * format.rate) / 1000),
    ),
  }
}

/** Skip media payloads, including large mdat boxes before a trailing moov. */
export async function indexWindowsMovie(file: Blob, signal?: AbortSignal) {
  async function read(at: number, size: number) {
    ensureActive(signal)
    check(size > 0 && at + size <= file.size)
    const result = await file.slice(at, at + size).arrayBuffer()
    ensureActive(signal)
    check(result.byteLength === size)
    return new DataView(result)
  }
  try {
    check(Number.isSafeInteger(file.size))
    const extents: Extent[] = []
    let moov: DataView | undefined
    for (let i = 0, pos = 0; pos < file.size; i++) {
      check(i < 128)
      const header = await read(pos, 8)
      const tag = text(header, 4, 4)
      let start = pos + 8
      let size = header.getUint32(0)
      if (size === 1) {
        size = wide(await read(start, 8), 0)
        start += 8
      } else if (!size) size = file.size - pos
      const end = pos + size
      check(end >= start && end <= file.size)
      if (i === 0) check(tag === 'ftyp' && end - start >= 8 && end - start <= 4096)
      else if (tag === 'moov') {
        check(!moov && end - start <= MAX_METADATA)
        moov = await read(start, end - start)
      } else if (tag === 'mdat') extents.push({ start, end })
      else check(['free', 'skip', 'wide', 'uuid'].includes(tag))
      pos = end
    }
    check(moov && extents.length)
    return parseMovie(moov, extents)
  } catch (error) {
    ensureActive(signal)
    if (error instanceof DOMException) throw new Error('无法读取影片，请检查本机文件或 NAS 映射盘连接。')
    throw new Error('请选择可定位、未加密的 H.264 / AAC-LC 双声道 MP4 影片。')
  }
}
