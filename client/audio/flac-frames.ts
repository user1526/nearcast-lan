/** Native FLAC, fixed-block subset. RFC 9639 §§8.2, 9.1, 9.3.
 * All offsets here are relative to the byte window, never its backing buffer. */
export interface FlacInfo {
  rate: number
  channels: number
  bits: number
  block: number
  samples: number
  frames: number
  minBytes: number
  maxBytes: number
}

export function flacStreamInfo(view: DataView): FlacInfo | undefined {
  if (
    view.byteLength < 42 ||
    view.getUint32(0) !== 0x664c6143 ||
    (view.getUint32(4) & 0x7fffffff) !== 34
  )
    return
  const block = view.getUint16(8)
  const minBytes = view.getUint32(12) >>> 8
  const maxBytes = view.getUint32(15) >>> 8
  const packed = view.getUint32(18)
  const rate = packed >>> 12
  const channels = ((packed >>> 9) & 7) + 1
  const bits = ((packed >>> 4) & 31) + 1
  const samples = (packed & 15) * 0x100000000 + view.getUint32(22)
  if (
    block !== view.getUint16(10) ||
    block < 256 ||
    block > 16384 ||
    rate < 8000 ||
    rate > 96000 ||
    channels > 2 ||
    (bits !== 16 && bits !== 24) ||
    !samples ||
    (maxBytes && maxBytes < minBytes) ||
    (maxBytes && maxBytes < 9) ||
    Math.max(minBytes, maxBytes) > 128 * 1024
  )
    return
  return {
    rate,
    channels,
    bits,
    block,
    samples,
    frames: Math.ceil(samples / block),
    minBytes: Math.max(9, minBytes),
    maxBytes: maxBytes || 128 * 1024,
  }
}

const rates = [0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000]
const sizes = [0, 192, 576, 1152, 2304, 4608, 0, 0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768]

function crc8(bytes: Uint8Array, start: number, end: number): number {
  let value = 0
  for (let i = start; i < end; i++) {
    value ^= bytes[i]!
    for (let k = 0; k < 8; k++) value = ((value << 1) ^ (value & 128 ? 7 : 0)) & 255
  }
  return value
}

const crc16Table = Uint16Array.from({ length: 256 }, (_, i) => {
  let value = i << 8
  for (let k = 0; k < 8; k++) value = ((value << 1) ^ (value & 32768 ? 0x8005 : 0)) & 65535
  return value
})
// Two consecutive valid FLAC frames also have a *combined* CRC remainder
// of zero. Reject an embedded frame boundary even if its number, blocking
// strategy or sample format would otherwise exclude it from the index.
function embeddedHeader(bytes: Uint8Array, start: number, end: number): boolean {
  if (start + 6 > end || bytes[start] !== 255 || (bytes[start + 1]! & 254) !== 248) return false
  const block = bytes[start + 2]! >>> 4
  const rate = bytes[start + 2]! & 15
  const lead = bytes[start + 4]!
  let width = 0
  while (width < 8 && lead & (128 >>> width)) width++
  const extraSize = block === 6 ? 1 : block === 7 ? 2 : 0
  const extraRate = rate === 12 ? 1 : rate === 13 || rate === 14 ? 2 : 0
  const position = start + 4 + Math.max(1, width) + extraSize + extraRate
  return position < end && crc8(bytes, start, position) === bytes[position]
}
function crc16(bytes: Uint8Array, start: number, end: number, checkBoundaries = false): number {
  let value = 0
  for (let i = start; i < end; i++) {
    if (checkBoundaries && value === 0 && i >= start + 8 && embeddedHeader(bytes, i, end))
      throw new Error('FLAC 数据含有额外帧')
    value = ((value << 8) ^ crc16Table[(value >>> 8) ^ bytes[i]!]!) & 65535
  }
  return value
}

interface Header {
  offset: number
  number: number
  afterNumber: number
  checksum: number
}

const numberMin = [0, 0, 128, 2048, 65536, 2097152, 67108864]

/** A sync marker alone can also be audio data. Validate every field including
 * the coded number, the short final block and the complete header CRC. */
export function flacFrameHeader(bytes: Uint8Array, offset: number, info: FlacInfo): Header | undefined {
  if (bytes[offset] !== 255 || bytes[offset + 1] !== 248 || offset + 6 > bytes.length) return
  const shape = bytes[offset + 2]!
  const format = bytes[offset + 3]!
  const blockCode = shape >>> 4
  const rateCode = shape & 15
  const channels = format >>> 4
  const depth = (format >>> 1) & 7
  if (
    !blockCode ||
    rateCode === 15 ||
    format & 1 ||
    (info.channels === 1 ? channels !== 0 : channels !== 1 && (channels < 8 || channels > 10)) ||
    (depth !== 0 && depth * 4 !== info.bits)
  )
    return

  let cursor = offset + 4
  const lead = bytes[cursor++]!
  let number = lead
  if (lead >= 128) {
    let count = 0
    while (count < 8 && lead & (128 >>> count)) count++
    if (count < 2 || count > 6 || cursor + count > bytes.length) return
    number = lead & (127 >>> count)
    for (let n = 1; n < count; n++) {
      const tail = bytes[cursor++]!
      if ((tail & 192) !== 128) return
      number = number * 64 + (tail & 63)
    }
    if (number < numberMin[count]!) return
  }
  if (number >= info.frames) return
  const afterNumber = cursor
  let samples = sizes[blockCode]!
  if (blockCode === 6) samples = bytes[cursor++]! + 1
  if (blockCode === 7) samples = bytes[cursor++]! * 256 + bytes[cursor++]! + 1
  if (samples !== Math.min(info.block, info.samples - number * info.block)) return
  let rate = rates[rateCode]
  if (rateCode === 12) rate = bytes[cursor++]! * 1000
  if (rateCode === 13 || rateCode === 14)
    rate = (bytes[cursor++]! * 256 + bytes[cursor++]!) * (rateCode === 14 ? 10 : 1)
  if (
    (rateCode && rate !== info.rate) ||
    cursor >= bytes.length ||
    crc8(bytes, offset, cursor) !== bytes[cursor]
  )
    return
  return { offset, number, afterNumber, checksum: cursor }
}

export interface FlacFrame extends Header {
  end: number
}

/** An incomplete tail requests a larger window. A proven corrupt frame must
 * never be skipped or passed to the decoder as a shorter piece of audio. */
export function collectFlacFrames(
  bytes: Uint8Array,
  info: FlacInfo,
  first: number,
  until: number,
  eof: boolean,
): FlacFrame[] | undefined {
  const frames: FlacFrame[] = []
  let start = 0
  for (let number = first; number < until; number++) {
    const header = flacFrameHeader(bytes, start, info)
    if (header?.number !== number) throw new Error('FLAC 帧头与采样位置不符')
    let end = bytes.length
    if (number + 1 === info.frames) {
      if (!eof) return
    } else {
      const limit = Math.min(bytes.length - 6, start + info.maxBytes)
      let next: Header | undefined
      for (let pos = Math.max(header.checksum + 4, start + info.minBytes); pos <= limit; pos++) {
        if (bytes[pos] !== 255) continue
        next = flacFrameHeader(bytes, pos, info)
        if (next?.number === number + 1) break
        next = undefined
      }
      if (!next) {
        if (!eof && bytes.length < start + info.maxBytes + 16) return
        throw new Error('FLAC 帧不完整或编号不连续')
      }
      end = next.offset
    }
    if (
      end <= header.checksum + 3 ||
      end - start < info.minBytes ||
      end - start > info.maxBytes ||
      crc16(bytes, start, end, true) !== 0
    )
      throw new Error('FLAC 数据帧校验失败')
    frames.push({ ...header, end })
    start = end
  }
  return frames
}

/** Construct a small standalone FLAC for decodeAudioData. Copy subframes
 * unchanged, renumber from zero and recompute the two framing checksums.
 * A 2 s window at 96 kHz with >=256 samples/frame uses < 2048 frames. */
export function wrapFlacFrames(
  stream: DataView,
  bytes: Uint8Array,
  frames: FlacFrame[],
  samples: number,
): ArrayBuffer {
  const length = frames.reduce((n, f, i) => n + f.end - f.afterNumber + 4 + (i < 128 ? 1 : 2), 42)
  const out = new Uint8Array(length)
  out.set(new Uint8Array(stream.buffer, stream.byteOffset, 42))
  out[4] = 128
  out.fill(0, 12, 18)
  out[21] = out[21]! & 240
  new DataView(out.buffer).setUint32(22, samples)
  out.fill(0, 26, 42)
  let cursor = 42
  for (const [number, frame] of frames.entries()) {
    const start = cursor
    out.set(bytes.subarray(frame.offset, frame.offset + 4), cursor)
    cursor += 4
    if (number < 128) out[cursor++] = number
    else {
      out[cursor++] = 192 + (number >>> 6)
      out[cursor++] = 128 + (number & 63)
    }
    out.set(bytes.subarray(frame.afterNumber, frame.checksum), cursor)
    cursor += frame.checksum - frame.afterNumber
    const headerCRC = crc8(out, start, cursor)
    out[cursor++] = headerCRC
    out.set(bytes.subarray(frame.checksum + 1, frame.end - 2), cursor)
    cursor += frame.end - frame.checksum - 3
    const payloadCRC = crc16(out, start, cursor)
    out[cursor++] = payloadCRC >>> 8
    out[cursor++] = payloadCRC & 255
  }
  return out.buffer
}
