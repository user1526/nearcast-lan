import { AUDIO_PART_BYTES, STREAM_AUDIO_BYTES, STREAM_AUDIO_MS } from '../../shared/media.ts'
import { ensureActive } from '../cancel.ts'

/** Only single-track, unfragmented AAC-LC with an unambiguous trim. */
export interface M4aIndex {
  channels: number
  rate: number
  frequency: number
  priming: number
  frames: number
  offsets: Uint32Array
}

export interface M4aSource {
  size: number
  read(start: number, length: number): Promise<DataView>
}

type Atom = { tag: string; body: DataView }
type Trim = { priming: number; frames: number }
const MAX_PACKETS = Math.ceil((STREAM_AUDIO_MS * 48000) / 1024000) + 8
const MAX_METADATA = AUDIO_PART_BYTES
const MAX_TOP_LEVEL = 16

class UnsupportedM4a extends Error {}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new UnsupportedM4a()
}

function section(data: DataView, offset: number, length = data.byteLength - offset): DataView {
  requireValid(offset >= 0 && length >= 0 && offset + length <= data.byteLength)
  return new DataView(data.buffer, data.byteOffset + offset, length)
}

export function text(data: DataView, start: number, count: number): string {
  const block = section(data, start, count)
  return String.fromCharCode(...new Uint8Array(block.buffer, block.byteOffset, count))
}

function uint64(data: DataView, offset: number): number {
  // The supported file size, duration and sample timeline all fit in uint32.
  requireValid(data.getUint32(offset) === 0)
  return data.getUint32(offset + 4)
}

/** Iterate a single level only. Limit box counts even inside small metadata. */
export function children(data: DataView, skip = 0): Atom[] {
  const result: Atom[] = []
  for (let pos = skip; pos < data.byteLength;) {
    const length = data.getUint32(pos)
    requireValid(length >= 8 && result.length < 128)
    const tag = text(data, pos + 4, 4)
    result.push({ tag, body: section(data, pos + 8, length - 8) })
    pos += length
  }
  return result
}

export function optional(list: Atom[], tag: string): DataView | undefined {
  const matches = list.filter((box) => box.tag === tag)
  requireValid(matches.length <= 1)
  return matches[0]?.body
}

export function one(list: Atom[], tag: string): DataView {
  const data = optional(list, tag)
  requireValid(data)
  return data
}

function only(list: Atom[], allowed: string[]): void {
  requireValid(list.every((box) => allowed.includes(box.tag)))
}

function descriptor(data: DataView, at: number, expectedTag: number): DataView {
  requireValid(data.getUint8(at++) === expectedTag)
  let length = 0
  for (let i = 0; i < 4; i++) {
    const next = data.getUint8(at++)
    length = length * 128 + (next & 127)
    if (!(next & 128)) return section(data, at, length)
  }
  throw new UnsupportedM4a()
}

export function aacFormat(stsd: DataView) {
  requireValid(stsd.getUint32(0) === 0 && stsd.getUint32(4) === 1)
  const entries = children(stsd, 8)
  requireValid(entries.length === 1)
  const mp4a = one(entries, 'mp4a')
  requireValid(mp4a.getUint16(6) === 1 && mp4a.getUint16(8) === 0 && mp4a.getUint16(18) === 16)
  const inner = children(mp4a, 28)
  only(inner, ['esds', 'btrt', 'sbtd', 'chan'])
  const esds = one(inner, 'esds')
  requireValid(esds.getUint32(0) === 0)
  const stream = descriptor(esds, 4, 3)
  requireValid((stream.getUint8(2) & 0xe0) === 0)
  const config = descriptor(stream, 3, 4)
  requireValid(config.getUint8(0) === 0x40 && config.getUint8(1) >> 2 === 5)
  const asc = descriptor(config, 13, 5)
  // AudioSpecificConfig: AAC-LC, no 960-frame flag, no extension or
  // explicit sync extension declaring SBR absent.
  requireValid(
    asc.byteLength === 2 ||
      (asc.byteLength === 5 && asc.getUint16(2) === 0x56e5 && asc.getUint8(4) === 0),
  )
  const fields = asc.getUint16(0)
  const frequency = (fields >> 7) & 15
  const channels = (fields >> 3) & 15
  const rate = [48000, 44100, 32000][frequency - 3]
  requireValid(fields >> 11 === 2 && !(fields & 7) && rate && (channels === 1 || channels === 2))
  // Older Apple muxers store two in the sample entry even for mono.
  requireValid(mp4a.getUint32(24) === rate * 65536 && [channels, 2].includes(mp4a.getUint16(16)))
  return { rate, channels, frequency }
}

export function mediaClock(header: DataView, baseSize: number) {
  const version = header.getUint32(0)
  requireValid(version === 0 || version === 0x01000000)
  requireValid(header.byteLength >= baseSize + (version ? 12 : 0))
  const at = version ? 20 : 12
  const timescale = header.getUint32(at)
  const duration = version ? uint64(header, at + 4) : header.getUint32(at + 4)
  requireValid(timescale > 0 && timescale <= 1_000_000 && duration > 0)
  return { timescale, duration }
}

function appleTrim(udta: DataView | undefined, coded: number): Trim | undefined {
  const meta = udta && optional(children(udta), 'meta')
  if (!meta) return
  const ilst = optional(children(meta, 4), 'ilst')
  if (!ilst) return
  let trim: Trim | undefined
  for (const item of children(ilst)) {
    if (item.tag !== '----') continue
    const tags = children(item.body)
    const name = one(tags, 'name')
    if (name.byteLength !== 12 || text(name, 4, 8) !== 'iTunSMPB') continue
    const mean = one(tags, 'mean')
    const data = one(tags, 'data')
    requireValid(!trim && mean.byteLength === 20 && text(mean, 4, 16) === 'com.apple.iTunes')
    requireValid(data.byteLength <= 512 && data.getUint32(0) === 1)
    const fields = text(data, 8, data.byteLength - 8)
      .trim()
      .split(/\s+/)
    requireValid(
      fields[0] === '00000000' &&
        /^[a-f\d]{8}$/i.test(fields[1] ?? '') &&
        /^[a-f\d]{8}$/i.test(fields[2] ?? '') &&
        /^[a-f\d]{16}$/i.test(fields[3] ?? ''),
    )
    const priming = Number.parseInt(fields[1]!, 16)
    const padding = Number.parseInt(fields[2]!, 16)
    const frames = Number.parseInt(fields[3]!, 16)
    requireValid(priming + frames + padding === coded)
    trim = { priming, frames }
  }
  return trim
}

function editTrim(
  edts: DataView,
  movie: ReturnType<typeof mediaClock>,
  rate: number,
  available: number,
): Trim {
  const edits = children(edts)
  requireValid(edits.length === 1)
  const edit = one(edits, 'elst')
  const version = edit.getUint32(0)
  requireValid((version === 0 || version === 0x01000000) && edit.getUint32(4) === 1)
  requireValid(edit.byteLength === (version ? 28 : 20) && edit.getUint32(edit.byteLength - 4) === 65536)
  const duration = version ? uint64(edit, 8) : edit.getUint32(8)
  const priming = version ? uint64(edit, 16) : edit.getUint32(12)
  requireValid(duration > 0 && Math.abs(movie.duration - duration) <= 1)
  const frames = Math.round((duration * rate) / movie.timescale)
  const remaining = available - priming
  // A muxer may round to the nearest movie tick but retain the exact count
  // in the abbreviated last stts entry.
  if (
    movie.timescale < rate &&
    (available % 1024 !== 0 || remaining < frames) &&
    Math.abs(remaining - frames) <= Math.ceil(rate / movie.timescale)
  )
    return { priming, frames: remaining }
  return { priming, frames }
}

function validateRoll(table: Atom[], count: number): void {
  const group = optional(table, 'sgpd')
  const map = optional(table, 'sbgp')
  if (!group && !map) return
  requireValid(group && map && group.byteLength === 18 && map.byteLength === 20)
  requireValid(
    group.getUint32(0) === 0x01000000 &&
      text(group, 4, 4) === 'roll' &&
      group.getUint32(8) === 2 &&
      group.getUint32(12) === 1 &&
      group.getInt16(16) >= -4 &&
      group.getInt16(16) < 0,
  )
  requireValid(
    map.getUint32(0) === 0 &&
      text(map, 4, 4) === 'roll' &&
      map.getUint32(8) === 1 &&
      map.getUint32(12) === count &&
      map.getUint32(16) === 1,
  )
}

function packetCount(table: Atom[], duration: number): number {
  const time = one(table, 'stts')
  const runs = time.getUint32(4)
  requireValid(time.getUint32(0) === 0 && (runs === 1 || runs === 2) && time.byteLength === 8 + 8 * runs)
  const full = time.getUint32(8)
  requireValid(full > 0 && full <= MAX_PACKETS && time.getUint32(12) === 1024)
  const tail = runs === 2 ? time.getUint32(20) : 0
  if (runs === 2) requireValid(time.getUint32(16) === 1 && tail > 0 && tail < 1024)
  requireValid(full * 1024 + tail === duration)
  const count = full + runs - 1
  validateRoll(table, count)
  return count
}

function packetOffsets(table: Atom[], count: number, mediaStart: number, mediaEnd: number): Uint32Array {
  const sizes = one(table, 'stsz')
  const fixed = sizes.getUint32(4)
  requireValid(
    sizes.getUint32(0) === 0 &&
      sizes.getUint32(8) === count &&
      sizes.byteLength === 12 + (fixed ? 0 : 4 * count),
  )
  const short = optional(table, 'stco')
  const wide = optional(table, 'co64')
  requireValid(!!short !== !!wide)
  const chunks = short ?? wide!
  const chunkCount = chunks.getUint32(4)
  requireValid(
    chunks.getUint32(0) === 0 &&
      chunkCount > 0 &&
      chunkCount <= count &&
      chunks.byteLength === 8 + chunkCount * (short ? 4 : 8),
  )
  const mapping = one(table, 'stsc')
  const runs = mapping.getUint32(4)
  requireValid(
    mapping.getUint32(0) === 0 &&
      runs > 0 &&
      runs <= chunkCount &&
      mapping.byteLength === 8 + runs * 12 &&
      mapping.getUint32(8) === 1,
  )

  const offsets = new Uint32Array(count + 1)
  let sample = 0
  let end = mediaStart
  for (let i = 0; i < runs; i++) {
    const at = 8 + 12 * i
    const first = mapping.getUint32(at)
    const next = i + 1 < runs ? mapping.getUint32(at + 12) : chunkCount + 1
    const perChunk = mapping.getUint32(at + 4)
    requireValid(
      first < next &&
        next <= chunkCount + 1 &&
        mapping.getUint32(at + 8) === 1 &&
        perChunk > 0 &&
        perChunk <= count &&
        sample + (next - first) * perChunk <= count,
    )
    for (let c = first - 1; c < next - 1; c++) {
      const pos = short ? chunks.getUint32(8 + c * 4) : uint64(chunks, 8 + c * 8)
      requireValid(pos === end)
      for (let j = 0; j < perChunk; j++) {
        const size = fixed || sizes.getUint32(12 + sample * 4)
        requireValid(size > 0 && size <= 4096 && end + size <= mediaEnd)
        offsets[sample++] = end
        end += size
      }
    }
  }
  requireValid(sample === count && end === mediaEnd)
  offsets[count] = end
  return offsets
}

function indexMovie(data: DataView, start: number, end: number): M4aIndex {
  const moov = children(data)
  only(moov, ['mvhd', 'trak', 'udta', 'meta', 'free'])
  const movie = mediaClock(one(moov, 'mvhd'), 100)
  const track = children(one(moov, 'trak'))
  only(track, ['tkhd', 'edts', 'mdia', 'udta', 'free'])
  const tkhd = one(track, 'tkhd')
  const version = tkhd.getUint8(0)
  requireValid(version <= 1 && tkhd.byteLength >= (version ? 96 : 84) && (tkhd.getUint32(0) & 1) === 1)
  const trackDuration = version ? uint64(tkhd, 28) : tkhd.getUint32(20)
  requireValid(tkhd.getUint32(version ? 20 : 12) > 0 && Math.abs(trackDuration - movie.duration) <= 1)
  const mdia = children(one(track, 'mdia'))
  only(mdia, ['mdhd', 'hdlr', 'minf', 'elng'])
  const handler = one(mdia, 'hdlr')
  requireValid(handler.byteLength >= 24 && text(handler, 8, 4) === 'soun')
  const media = mediaClock(one(mdia, 'mdhd'), 24)
  const info = children(one(mdia, 'minf'))
  only(info, ['dinf', 'smhd', 'stbl', 'hdlr'])
  requireValid(one(info, 'smhd').byteLength === 8)
  const dref = one(children(one(info, 'dinf')), 'dref')
  requireValid(dref.getUint32(0) === 0 && dref.getUint32(4) === 1)
  const ref = children(dref, 8)
  requireValid(
    ref.length === 1 && one(ref, 'url ').byteLength === 4 && one(ref, 'url ').getUint32(0) === 1,
  )
  const table = children(one(info, 'stbl'))
  only(table, ['stsd', 'stts', 'stsz', 'stsc', 'stco', 'co64', 'sgpd', 'sbgp', 'free'])
  const format = aacFormat(one(table, 'stsd'))
  const { rate } = format
  requireValid(rate === media.timescale && movie.timescale >= 1000)
  const count = packetCount(table, media.duration)
  const smpb = appleTrim(optional(moov, 'udta'), count * 1024)
  const edits = optional(track, 'edts')
  const edit = edits && editTrim(edits, movie, rate, media.duration)
  if (edit && smpb)
    requireValid(
      edit.priming === smpb.priming &&
        Math.abs(edit.frames - smpb.frames) <= Math.ceil(rate / movie.timescale),
    )
  const trim = smpb ?? edit
  requireValid(
    trim &&
      trim.priming >= 1024 &&
      trim.priming <= 4096 &&
      trim.frames * 1000 >= rate &&
      trim.frames * 1000 <= STREAM_AUDIO_MS * rate &&
      trim.priming + trim.frames <= media.duration &&
      count * 1024 - trim.frames - trim.priming <= 2048,
  )
  if (!edits) {
    const total = (movie.duration * rate) / movie.timescale
    requireValid(
      Math.min(Math.abs(total - media.duration), Math.abs(total - trim.frames)) <=
        Math.ceil(rate / movie.timescale),
    )
  }
  return { ...format, ...trim, offsets: packetOffsets(table, count, start, end) }
}

/** Walk top-level headers, skipping mdat and padding even for tail moov.
 * Only the small brand list, atom headers and bounded moov are inspected. */
export async function indexM4a(file: M4aSource, signal?: AbortSignal): Promise<M4aIndex | undefined> {
  ensureActive(signal)
  let budget = MAX_METADATA
  async function read(at: number, n: number): Promise<DataView> {
    ensureActive(signal)
    requireValid(n > 0 && n <= budget && at >= 0 && at + n <= file.size)
    budget -= n
    const bytes = await file.read(at, n)
    ensureActive(signal)
    requireValid(bytes.byteLength === n)
    return bytes
  }
  try {
    requireValid(Number.isSafeInteger(file.size) && file.size >= 32 && file.size <= STREAM_AUDIO_BYTES)
    let pos = 0
    let mediaStart = 0,
      mediaEnd = 0
    let movie: DataView | undefined
    for (let i = 0; pos < file.size; i++) {
      requireValid(i < MAX_TOP_LEVEL)
      const header = await read(pos, 8)
      const tag = text(header, 4, 4)
      let size = header.getUint32(0)
      let body = pos + 8
      if (size === 1) {
        size = uint64(await read(body, 8), 0)
        body += 8
      }
      const end = pos + size
      requireValid(end >= body && end <= file.size)
      if (i === 0) {
        requireValid(tag === 'ftyp' && end - body >= 8 && end - body <= 4096 && (end - body) % 4 === 0)
        const brands = await read(body, end - body)
        requireValid(['M4A ', 'isom', 'iso2', 'mp41', 'mp42'].includes(text(brands, 0, 4)))
        for (let j = 8; j < brands.byteLength; j += 4) {
          requireValid(!['M4P ', 'M4V ', 'avc1', 'hvc1', 'dash'].includes(text(brands, j, 4)))
        }
      } else if (tag === 'moov') {
        requireValid(!movie)
        movie = await read(body, end - body)
      } else if (tag === 'mdat') {
        requireValid(!mediaStart && end > body)
        mediaStart = body
        mediaEnd = end
      } else requireValid(['free', 'skip', 'wide'].includes(tag))
      pos = end
    }
    requireValid(movie && mediaStart)
    return indexMovie(movie, mediaStart, mediaEnd)
  } catch (error) {
    ensureActive(signal)
    if (error instanceof UnsupportedM4a || error instanceof RangeError) return
    throw error
  }
}
