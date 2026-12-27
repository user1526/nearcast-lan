import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { AUDIO_PART_BYTES, STREAM_AUDIO_BYTES } from '../shared/media.ts'
import { UnsupportedRange, type SegmentedFile } from '../client/audio/block-reader.ts'
import { StreamTransferError } from '../client/audio/stream.ts'
import { openM4a, probeM4a } from '../client/audio/m4a.ts'

function u32(...numbers: number[]) {
  const data = Buffer.alloc(numbers.length * 4)
  numbers.forEach((n, i) => data.writeUInt32BE(n, i * 4))
  return data
}
function atom(tag: string, ...parts: Buffer[]) {
  const body = Buffer.concat(parts)
  return Buffer.concat([u32(body.length + 8), Buffer.from(tag), body])
}
function full(tag: string, ...parts: Buffer[]) {
  return atom(tag, u32(0), ...parts)
}
function descriptor(tag: number, ...parts: Buffer[]) {
  const body = Buffer.concat(parts)
  assert.ok(body.length < 128)
  return Buffer.concat([Buffer.from([tag, 128, 128, 128, body.length]), body])
}
function hex(n: number, width = 8) {
  return n.toString(16).toUpperCase().padStart(width, '0')
}

interface Options {
  rate?: number
  channels?: number
  priming?: number
  edit?: 'none' | 'v0' | 'v1' | 'both'
  smpb?: boolean
  lastShort?: boolean
  tailMovie?: boolean
  extraTrack?: boolean
  wide?: boolean
  fixed?: boolean
  roll?: boolean
  extension?: boolean
  movieScale?: number
  extraFrames?: number
  external?: boolean
  protection?: boolean
}

/** Small, synthetic ISO BMFF samples. The fake packet payload encodes its
 * own packet number so the independent decoder can report source positions. */
function fixture(options: Options = {}) {
  const {
    rate = 48000,
    channels = 2,
    priming = 2112,
    edit = 'none',
    smpb = edit === 'none' || edit === 'both',
    lastShort = false,
    tailMovie = false,
    extraTrack = false,
    wide = false,
    fixed = false,
    roll = false,
    extension = false,
    movieScale = rate,
    extraFrames = 0,
    external = false,
    protection = false,
  } = options
  const frames = rate * 19.5 + extraFrames
  const count = Math.ceil((frames + priming) / 1024)
  const padding = count * 1024 - frames - priming
  const mediaDuration = lastShort ? frames + priming : count * 1024
  const movieDuration = Math.round(((edit === 'none' ? mediaDuration : frames) * movieScale) / rate)
  const ftyp = atom('ftyp', Buffer.from('M4A '), u32(0), Buffer.from('M4A mp42isom'))
  const packets = Array.from({ length: count }, (_, i) =>
    Buffer.concat([u32(i + 1), Buffer.alloc(fixed ? 0 : i % 4)]),
  )
  const payload = Buffer.concat(packets)
  const mdat = wide
    ? Buffer.concat([u32(1), Buffer.from('mdat'), u32(0, payload.length + 16), payload])
    : atom('mdat', payload)
  const frequency = rate === 48000 ? 3 : rate === 44100 ? 4 : 5
  const asc = Buffer.from([
    16 | (frequency >> 1),
    ((frequency & 1) << 7) | (channels << 3),
    ...(extension ? [86, 229, 0] : []),
  ])
  const config = descriptor(4, Buffer.from([64, 21]), Buffer.alloc(11), descriptor(5, asc))
  const esds = full(
    'esds',
    descriptor(3, Buffer.from([0, 1, 0]), config, descriptor(6, Buffer.from([2]))),
  )
  const mp4a = Buffer.alloc(28)
  mp4a.writeUInt16BE(1, 6)
  mp4a.writeUInt16BE(2, 16)
  mp4a.writeUInt16BE(16, 18)
  mp4a.writeUInt32BE(rate * 65536, 24)
  const stsd = full(
    'stsd',
    u32(1),
    atom('mp4a', mp4a, esds, protection ? atom('sinf') : atom('btrt', Buffer.alloc(12))),
  )
  const stts = full('stts', lastShort ? u32(2, count - 1, 1024, 1, 1024 - padding) : u32(1, count, 1024))
  const stsz = full(
    'stsz',
    fixed ? u32(4, count) : u32(0, count, ...packets.map((packet) => packet.length)),
  )
  const chunkSize = 128
  const chunks = Math.ceil(count / chunkSize)
  const stsc = full('stsc', u32(2, 1, chunkSize, 1, chunks, count - (chunks - 1) * chunkSize, 1))
  const dref = full('dref', u32(1), atom('url ', u32(external ? 0 : 1)))
  const mdhd = full('mdhd', u32(0, 0, rate, mediaDuration, 0))
  const hdlr = full('hdlr', u32(0), Buffer.from('soun'), Buffer.alloc(16))
  const tkhd = atom('tkhd', u32(7, 0, 0, 1, 0, movieDuration), Buffer.alloc(60))
  const mvhd = full('mvhd', u32(0, 0, movieScale, movieDuration), Buffer.alloc(80))
  const edits =
    edit === 'v1'
      ? atom('elst', u32(0x01000000, 1, 0, movieDuration, 0, priming, 65536))
      : full('elst', u32(1, movieDuration, priming, 65536))
  const udta = atom(
    'udta',
    full(
      'meta',
      atom(
        'ilst',
        atom(
          '----',
          full('mean', Buffer.from('com.apple.iTunes')),
          full('name', Buffer.from('iTunSMPB')),
          atom(
            'data',
            u32(1, 0),
            Buffer.from([' 00000000', hex(priming), hex(padding), hex(frames, 16)].join(' ')),
          ),
        ),
      ),
    ),
  )
  const sgpd = atom('sgpd', u32(0x1000000), Buffer.from('roll'), u32(2, 1), Buffer.from([255, 255]))
  const sbgp = full('sbgp', Buffer.from('roll'), u32(1, count, 1))
  function movie(offset: number) {
    const points: number[] = []
    for (const [i, packet] of packets.entries()) {
      if (i % chunkSize === 0) points.push(offset)
      offset += packet.length
    }
    const positions = wide
      ? full('co64', u32(points.length, ...points.flatMap((n) => [0, n])))
      : full('stco', u32(points.length, ...points))
    const stbl = atom('stbl', stsd, stts, stsc, stsz, positions, ...(roll ? [sgpd, sbgp] : []))
    const minf = atom('minf', full('smhd', u32(0)), atom('dinf', dref), stbl)
    const mdia = atom('mdia', mdhd, hdlr, minf)
    const track = atom('trak', tkhd, ...(edit === 'none' ? [] : [atom('edts', edits)]), mdia)
    return atom('moov', mvhd, track, ...(extraTrack ? [track] : []), ...(smpb ? [udta] : []))
  }
  const free = atom('free', Buffer.alloc(128))
  const start = ftyp.length + free.length + (tailMovie ? 0 : movie(0).length) + (wide ? 16 : 8)
  const moov = movie(start)
  const bytes = Buffer.concat([ftyp, free, ...(tailMovie ? [mdat, moov] : [moov, mdat])])
  const end = start + payload.length
  const offsets = [start]
  for (const packet of packets) offsets.push(offsets.at(-1)! + packet.length)
  return { bytes, frames, rate, channels, priming, start, end, offsets, count }
}

function view(data: Buffer, start: number, length: number) {
  return new DataView(data.buffer, data.byteOffset + start, length)
}

function fileFor(f: ReturnType<typeof fixture>) {
  const ranges: { start: number; length: number }[] = []
  const file: SegmentedFile = {
    size: f.bytes.length,
    durationMs: Math.round((f.frames * 1000) / f.rate),
    header: view(f.bytes, 0, 20),
    async read(start, length, signal) {
      assert.ok(!signal.aborted)
      assert.ok(
        start >= 0 && length > 0 && length <= AUDIO_PART_BYTES && start + length <= f.bytes.length,
      )
      ranges.push({ start, length })
      return view(f.bytes, start, length)
    },
  }
  return { file, ranges }
}

function samples(channels: number, n: number, rate: number) {
  const data = Array.from({ length: channels }, () => new Float32Array(n))
  return {
    duration: n / rate,
    length: n,
    sampleRate: rate,
    numberOfChannels: channels,
    getChannelData(c: number) {
      return data[c]!
    },
  }
}

function audio(t: TestContext) {
  const controls = {
    trim: 0,
    rateDelta: 0,
    channelDelta: 0,
    decoderCount: 0,
    starts: [] as number[],
    allocated: 0,
    onDecode: () => {},
  }
  class Decoder {
    channels: number
    rate: number
    constructor(channels: number, length: number, rate: number) {
      controls.decoderCount++
      assert.equal(length, 1)
      this.rate = rate
      this.channels = channels
    }
    async decodeAudioData(input: ArrayBuffer) {
      const data = new DataView(input)
      const starts: number[] = []
      for (let pos = 0; pos < data.byteLength;) {
        assert.equal(data.getUint16(pos), 0xfff1)
        assert.equal(data.getUint8(pos + 2) >> 6, 1)
        const frequency = (data.getUint8(pos + 2) >> 2) & 15
        assert.equal([48000, 44100, 32000][frequency - 3], this.rate)
        assert.equal(data.getUint8(pos + 3) >> 6, this.channels)
        const length =
          ((data.getUint8(pos + 3) & 3) << 11) |
          (data.getUint8(pos + 4) << 3) |
          (data.getUint8(pos + 5) >> 5)
        assert.ok(length > 7 && pos + length <= input.byteLength)
        const tag = data.getUint32(pos + 7)
        starts.push(tag > 500000 ? -1 : tag - 1)
        pos += length
      }
      controls.starts.push(starts.find((n) => n >= 0)!)
      const result = samples(
        this.channels + controls.channelDelta,
        starts.length * 1024 - controls.trim,
        this.rate + controls.rateDelta,
      )
      for (let c = 0; c < result.numberOfChannels; c++) {
        const plane = result.getChannelData(c)
        for (let i = 0; i < plane.length; i++) {
          const source = controls.trim + i
          const value = starts[Math.floor(source / 1024)]! * 1024 + (source % 1024)
          plane[i] = c === 0 ? value : -value
        }
      }
      controls.onDecode()
      return result
    }
  }
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext')
  Object.defineProperty(globalThis, 'OfflineAudioContext', { configurable: true, value: Decoder })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'OfflineAudioContext', descriptor)
    else Reflect.deleteProperty(globalThis, 'OfflineAudioContext')
  })
  const context = {
    createBuffer(channels: number, n: number, rate: number) {
      controls.allocated++
      return samples(channels, n, rate)
    },
  } as unknown as AudioContext
  return { controls, context }
}

const active = new AbortController().signal
test('M4A · metadata probe skips payloads for head/tail moov, extended sizes, iTunes and edit-list variants', async () => {
  for (const options of [
    {},
    { rate: 44100, channels: 1, tailMovie: true, wide: true, edit: 'v1', roll: true, priming: 1024 },
    { edit: 'v0', movieScale: 1000, lastShort: true, extraFrames: 17, extension: true },
    { edit: 'both', fixed: true, rate: 32000, priming: 1024 },
  ] as const) {
    const f = fixture(options)
    let total = 0
    const file = {
      size: f.bytes.length,
      slice(start: number, end: number) {
        assert.ok(start >= 0 && end <= f.bytes.length && (end <= f.start || start >= f.end))
        total += end - start
        return new Blob([f.bytes.subarray(start, end)])
      },
    } as unknown as Blob
    assert.equal(await probeM4a(file), Math.round((f.frames * 1000) / f.rate))
    assert.ok(total <= AUDIO_PART_BYTES)
  }
})

test('M4A · random two-second windows keep exact first, adjacent and final samples under both decoder trims', async (t) => {
  const { controls, context } = audio(t)
  for (const [rate, channels, priming] of [
    [48000, 2, 2112],
    [44100, 1, 1024],
    [32000, 2, 1024],
  ] as const) {
    for (const trim of [0, 2112]) {
      controls.trim = trim
      const f = fixture({ rate, channels, priming, edit: 'v1', wide: true, tailMovie: true, roll: true })
      const { file, ranges } = fileFor(f)
      const reader = await openM4a(file, active)
      assert.equal(reader?.format, 'AAC')
      assert.equal(reader.durationMs, 19500)
      assert.ok(ranges.every((r) => r.start + r.length <= f.start || r.start >= f.end))
      for (const block of [9, 0, 1, 4, 3, 7, 2]) {
        const frame = block * 2 * rate
        const count = Math.min(2 * rate, f.frames - frame)
        const output = await reader.read(context, block, 2000, active)
        assert.equal(output.sampleRate, rate)
        assert.equal(output.length, count)
        assert.equal(output.numberOfChannels, channels)
        for (let c = 0; c < channels; c++) {
          const samples = output.getChannelData(c)
          const sign = c === 0 ? 1 : -1
          assert.equal(samples[0], sign * (frame + priming))
          assert.equal(samples.at(-1), sign * (frame + priming + count - 1))
        }
        const first = Math.max(0, Math.floor((frame + priming) / 1024) - 4)
        const last = Math.min(f.count, Math.ceil((frame + priming + count) / 1024) + 1)
        assert.equal(controls.starts.at(-1), first)
        assert.deepEqual(ranges.at(-1), {
          start: f.offsets[first],
          length: f.offsets[last]! - f.offsets[first]!,
        })
      }
    }
  }
  assert.equal(controls.decoderCount, 6)
})

test('M4A · unsupported formats, protected content, multiple tracks and ambiguous trim never invoke the decoder', async (t) => {
  const { controls } = audio(t)
  const invalid = [
    fixture({ protection: true }),
    fixture({ extraTrack: true }),
    fixture({ smpb: false }),
    fixture({ external: true }),
    fixture({ priming: 0 }),
    fixture({ channels: 6 }),
  ]
  for (const [from, to] of [
    ['M4A ', 'M4P '],
    ['mp4a', 'enca'],
    ['soun', 'vide'],
    ['mp4a', 'alac'],
    ['esds', 'sinf'],
    ['stsz', 'senc'],
    ['free', 'moof'],
    ['free', 'pssh'],
    ['mdat', 'free'],
    ['stts', 'ctts'],
    ['roll', 'seig'],
    ['iTunSMPB', 'missing_'],
    ['00000840', '00000841'],
  ]) {
    const f = fixture({ roll: true })
    const p = f.bytes.indexOf(from!)
    assert.ok(p >= 0)
    f.bytes.write(to!, p)
    invalid.push(f)
  }
  for (const [tag, relative, value] of [
    ['stts', 16, 960],
    ['stts', 12, 0xffffffff],
    ['stsc', 12, 2],
    ['stsc', 16, 0xffffffff],
    ['stsc', 20, 2],
    ['stco', 12, 42],
    ['stco', 16, 0xffffffff],
    ['stsz', 12, 0xffffffff],
    ['stsz', 16, 0],
    ['stsz', 20, 4097],
    ['esds', -4, 0x7fffffff],
    ['stsd', 8, 2],
    ['mdhd', 16, 44100],
    ['moov', -4, 0],
    ['elst', 8, 2],
    ['elst', 16, 0xffffffff],
    ['elst', 16, 1024],
    ['elst', 20, 32768],
    ['mp4a', 12, 0x10000],
  ] as const) {
    const f = fixture({ edit: 'both' })
    const at = f.bytes.indexOf(tag)
    assert.ok(at >= 4)
    f.bytes.writeUInt32BE(value, at + relative)
    invalid.push(f)
  }
  const he = fixture({ extension: true })
  const extension = he.bytes.indexOf(Buffer.from([86, 229, 0]))
  assert.ok(extension > 0)
  he.bytes[extension + 2] = 128
  invalid.push(he)
  for (const [i, f] of invalid.entries()) {
    const { file, ranges } = fileFor(f)
    assert.equal(await openM4a(file, active), undefined, 'case ' + i)
    assert.equal(await probeM4a(new Blob([f.bytes])), undefined, 'case ' + i)
    assert.ok(ranges.every((r) => r.start + r.length <= f.start || r.start >= f.end))
  }
  assert.equal(controls.decoderCount, 0)
})

test('M4A · cap both metadata bytes and top-level scans before reading untrusted lengths', async () => {
  const first = atom('ftyp', Buffer.from('M4A '), u32(0))
  const large = Buffer.concat([first, u32(AUDIO_PART_BYTES + 8), Buffer.from('moov')])
  let calls = 0
  function virtual(size: number, data: Buffer) {
    return {
      size,
      slice(start: number, end: number) {
        calls++
        assert.ok(end <= data.length && end - start <= AUDIO_PART_BYTES)
        return new Blob([Uint8Array.from(data.subarray(start, end))])
      },
    } as unknown as Blob
  }
  assert.equal(await probeM4a(virtual(STREAM_AUDIO_BYTES + 1, large)), undefined)
  assert.equal(calls, 0)
  assert.equal(await probeM4a(virtual(STREAM_AUDIO_BYTES, large)), undefined)
  assert.equal(calls, 3)
  calls = 0
  const many = Buffer.concat([first, ...Array.from({ length: 50 }, () => atom('free'))])
  assert.equal(await probeM4a(virtual(many.length, many)), undefined)
  assert.ok(calls <= 17)
  for (const end of [0, 4, 20, 64, 512, 1024, 3600]) {
    const piece = fixture().bytes.subarray(0, end)
    assert.equal(await probeM4a(new Blob([piece])), undefined)
  }
})

test('M4A · strict room duration, invalid block numbers and unexpected decoder output trigger fallback', async (t) => {
  const { controls, context } = audio(t)
  const { file, ranges } = fileFor(fixture())
  assert.equal(await openM4a({ ...file, durationMs: file.durationMs + 63 }, active), undefined)
  const reader = await openM4a(file, active)
  assert.ok(reader)
  const before = ranges.length
  for (const [index, ms] of [
    [-1, 2000],
    [0, 0],
    [10, 2000],
    [2.1, 2000],
    [0, 3000],
    [Infinity, 1],
  ] as const) {
    await assert.rejects(reader.read(context, index, ms, active), UnsupportedRange)
  }
  assert.equal(ranges.length, before)
  controls.trim = 50
  await assert.rejects(reader.read(context, 0, 2000, active), UnsupportedRange)
  controls.trim = 0
  controls.rateDelta = -1
  await assert.rejects(reader.read(context, 2, 2000, active), UnsupportedRange)
  controls.rateDelta = 0
  controls.channelDelta = -1
  await assert.rejects(reader.read(context, 9, 2000, active), UnsupportedRange)
  assert.equal(controls.allocated, 0)
})

test('M4A · transport errors stay retryable, cancellation prevents decoding or publishing stale samples', async (t) => {
  const { controls, context } = audio(t)
  const f = fixture()
  const { file, ranges } = fileFor(f)
  await assert.rejects(openM4a(file, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(probeM4a(new Blob([f.bytes]), AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(ranges.length, 0)
  const failed = async () => {
    throw new StreamTransferError()
  }
  await assert.rejects(openM4a({ ...file, read: failed }, active), StreamTransferError)
  const reader = await openM4a(file, active)
  assert.ok(reader)
  const original = file.read
  file.read = failed
  await assert.rejects(reader.read(context, 0, 2000, active), StreamTransferError)
  const seek = new AbortController()
  file.read = async (start, n, signal) => {
    const response = await original(start, n, signal)
    seek.abort()
    return response
  }
  await assert.rejects(reader.read(context, 0, 2000, seek.signal), { name: 'AbortError' })
  assert.equal(controls.decoderCount, 0)
  file.read = async (start, n, signal) => original(start, n - 1, signal)
  await assert.rejects(reader.read(context, 1, 2000, active), UnsupportedRange)
  file.read = original
  const stopped = new AbortController()
  controls.onDecode = () => stopped.abort()
  await assert.rejects(reader.read(context, 2, 2000, stopped.signal), { name: 'AbortError' })
  assert.equal(controls.decoderCount, 1)
  assert.equal(controls.allocated, 0)
})

test('M4A · an exact one-sample edit at source timescale takes precedence over packet padding', async (t) => {
  const { context } = audio(t)
  const f = fixture({ edit: 'v0', extraFrames: 895 })
  assert.equal(f.count * 1024 - f.priming - f.frames, 1)
  const reader = await openM4a(fileFor(f).file, active)
  assert.ok(reader)
  const output = await reader.read(context, 9, 2000, active)
  assert.equal(output.length, f.frames - 18 * f.rate)
  assert.equal(output.getChannelData(0).at(-1), f.count * 1024 - 2)
})

test('M4A · direct seek to the last two seconds of a sparse 1,012 MB virtual source', async (t) => {
  const { context } = audio(t)
  const f = fixture({ fixed: true })
  const header = f.bytes.subarray(0, f.start)
  const frames = f.rate * 7200
  const count = Math.ceil((frames + f.priming) / 1024)
  const coded = count * 1024
  const padding = coded - f.priming - frames
  const packetSize = 3000
  const size = f.start + count * packetSize
  const at = (tag: string) => header.indexOf(tag)
  for (const tag of ['mdhd', 'mvhd']) header.writeUInt32BE(coded, at(tag) + 20)
  header.writeUInt32BE(coded, at('tkhd') + 24)
  header.writeUInt32BE(count, at('stts') + 12)
  header.writeUInt32BE(packetSize, at('stsz') + 8)
  header.writeUInt32BE(count, at('stsz') + 12)
  header.writeUInt32BE(count * packetSize + 8, at('mdat') - 4)
  const chunks = header.readUInt32BE(at('stco') + 8)
  const perChunk = Math.floor(count / chunks)
  header.writeUInt32BE(perChunk, at('stsc') + 16)
  header.writeUInt32BE(count - perChunk * (chunks - 1), at('stsc') + 28)
  for (let i = 0; i < chunks; i++)
    header.writeUInt32BE(f.start + i * perChunk * packetSize, at('stco') + 12 + i * 4)
  header.write(
    ' 00000000 ' + hex(f.priming) + ' ' + hex(padding) + ' ' + hex(frames, 16),
    at('data') + 12,
  )
  const calls: number[][] = []
  const file: SegmentedFile = {
    size,
    durationMs: 7200000,
    header: view(header, 0, header.length),
    async read(start, length) {
      assert.ok(length <= AUDIO_PART_BYTES)
      assert.equal((start - f.start) % packetSize, 0)
      assert.equal(length % packetSize, 0)
      calls.push([start, length])
      const data = Buffer.alloc(length)
      for (let i = 0; i < length; i += packetSize)
        data.writeUInt32BE((start + i - f.start) / packetSize + 1, i)
      return view(data, 0, data.length)
    },
  }
  assert.ok(size > 1_000_000_000 && size <= STREAM_AUDIO_BYTES)
  const reader = await openM4a(file, active)
  assert.ok(reader)
  assert.equal(reader.durationMs, 7200000)
  assert.equal(calls.length, 0)
  const result = await reader.read(context, 3599, 2000, active)
  const first = Math.floor((frames - 2 * f.rate + f.priming) / 1024) - 4
  assert.deepEqual(calls, [[f.start + first * packetSize, (count - first) * packetSize]])
  assert.equal(result.length, 2 * f.rate)
  assert.equal(result.getChannelData(0).at(-1), Math.fround(frames + f.priming - 1))
})
