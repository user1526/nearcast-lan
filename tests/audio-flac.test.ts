import assert from 'node:assert/strict'
import test from 'node:test'
import { AUDIO_PART_BYTES, STREAM_AUDIO_BYTES } from '../shared/media.ts'
import type { SegmentedFile } from '../client/audio/block-reader.ts'
import { openFlac } from '../client/audio/flac.ts'

const signal = new AbortController().signal

// Constant test values only. An independent, bit-at-a-time CRC checks the
// browser input without reusing the adapter's parser or framing code.
function checksum(bytes: Buffer, width: 8 | 16): number {
  const polynomial = width === 8 ? 0x107 : 0x18005
  let value = 0
  for (const byte of bytes) {
    value ^= byte << (width - 8)
    for (let n = 0; n < 8; n++) {
      value <<= 1
      if (value & (1 << width)) value ^= polynomial
    }
  }
  return value
}

function diagnostic(n: number, ch: number): number {
  return ((n % 127) + 1) * (ch ? -1 : 1)
}

function fixture({
  rate = 48000,
  bits = 16,
  channels = 1,
  block = 4096,
  seconds = 14,
  padding = 0,
  verbatim = 0,
} = {}) {
  const samples = rate * seconds + 37
  const first = padding ? 46 + padding : 42
  const info = Buffer.alloc(first)
  info.write('fLaC')
  info[4] = padding ? 0 : 128
  info[7] = 34
  info.writeUInt16BE(block, 8)
  info.writeUInt16BE(block, 10)
  info.writeUInt32BE(rate * 4096 + (channels - 1) * 512 + (bits - 1) * 16, 18)
  info.writeUInt32BE(samples, 22)
  info.fill(0xac, 26, 42) // deliberately unrelated to the standalone segment
  if (padding) {
    info[42] = 129
    info.writeUIntBE(padding, 43, 3)
  }
  const parts = [info]
  const positions: number[] = []
  let size = first
  for (let n = 0; n < Math.ceil(samples / block); n++) {
    positions.push(size)
    const count = Math.min(block, samples - block * n)
    const id = Buffer.from(String.fromCodePoint(n))
    const repeat = n < verbatim ? count : 1
    const frame = Buffer.alloc(4 + id.length + 3 + channels * (1 + (repeat * bits) / 8) + 2)
    frame.set([255, 248, 0x70, (channels - 1) * 16 + bits / 2], 0)
    frame.set(id, 4)
    let p = 4 + id.length
    p = frame.writeUInt16BE(count - 1, p)
    frame[p] = checksum(frame.subarray(0, p), 8)
    p++
    for (let ch = 0; ch < channels; ch++) {
      frame[p++] = repeat === 1 ? 0 : 2
      for (let i = 0; i < repeat; i++) p = frame.writeIntBE(diagnostic(n, ch), p, bits / 8)
    }
    frame.writeUInt16BE(checksum(frame.subarray(0, p), 16), p)
    parts.push(frame)
    size += frame.length
  }
  // Exercise nonzero byteOffset on the header and each returned range.
  const src = Buffer.concat([Buffer.alloc(7), ...parts]).subarray(7)
  const view = (start: number, length: number) =>
    new DataView(src.buffer, src.byteOffset + start, length)
  const requests: { start: number; length: number }[] = []
  const file: SegmentedFile = {
    header: view(0, Math.min(65536, size)),
    size,
    durationMs: Math.round((samples * 1000) / rate),
    async read(start, length, signal) {
      assert(!signal.aborted)
      assert(start >= 0 && length > 0 && start + length <= size && length <= AUDIO_PART_BYTES)
      requests.push({ start, length })
      return view(start, length)
    },
  }
  return { file, positions, first, src, samples, rate, bits, channels, block, requests }
}

function pcm(channels: number, length: number, sampleRate: number): AudioBuffer {
  const data = Array.from({ length: channels }, () => new Float32Array(length))
  return {
    length,
    sampleRate,
    numberOfChannels: channels,
    getChannelData: (ch: number) => data[ch]!,
  } as AudioBuffer
}

// Parse only the exact test fixture subset. Verify that the new stream starts
// with frame zero, contains complete frames, and no stale seek table or MD5.
async function decodeFixture(input: ArrayBuffer): Promise<AudioBuffer> {
  const src = Buffer.from(input)
  assert(src.length <= AUDIO_PART_BYTES)
  assert.equal(src.readUInt32BE(), 0x664c6143)
  assert.equal(src.readUInt32BE(4), 0x80000022)
  assert(src.subarray(12, 18).every((b) => b === 0))
  assert(src.subarray(26, 42).every((b) => b === 0))
  const packed = src.readUInt32BE(18)
  const channels = 1 + ((packed >>> 9) & 7)
  const depth = 1 + ((packed >>> 4) & 31)
  const length = src.readUInt32BE(22)
  const out = pcm(channels, length, packed >>> 12)
  let pos = 42,
    done = 0
  for (let n = 0; pos < src.length; n++) {
    const first = pos
    assert.equal(src.readUIntBE(pos, 3), 0xfff870)
    const id = Buffer.from(String.fromCodePoint(n))
    pos += 4
    assert.deepEqual(src.subarray(pos, pos + id.length), id)
    pos += id.length
    const count = src.readUInt16BE(pos) + 1
    pos += 3
    assert.equal(checksum(src.subarray(first, pos), 8), 0)
    for (let ch = 0; ch < channels; ch++) {
      const code = src[pos++]
      assert(code === 0 || code === 2)
      const level = src.readIntBE(pos, depth / 8)
      out.getChannelData(ch).fill(level / 2 ** (depth - 1), done, done + count)
      pos += ((code === 2 ? count : 1) * depth) / 8
    }
    done += count
    pos += 2
    assert.equal(checksum(src.subarray(first, pos), 16), 0)
  }
  assert.equal(pos, src.length)
  assert.equal(done, length)
  return out
}
function context(sampleRate: number, decodeAudioData = decodeFixture): AudioContext {
  return { sampleRate, decodeAudioData, createBuffer: pcm } as AudioContext
}

async function check(source: ReturnType<typeof fixture>, indices: number[]) {
  const { file, rate, samples, channels, bits, block } = source
  const reader = await openFlac(file, signal)
  assert(reader)
  assert.equal(reader.format, 'FLAC')
  assert.equal(reader.durationMs, (samples * 1000) / rate)
  for (const index of indices) {
    const audio = await reader.read(context(rate), index, 2000, signal)
    const start = index * 2 * rate
    assert.equal(audio.sampleRate, rate)
    assert.equal(audio.numberOfChannels, channels)
    assert.equal(audio.length, Math.min(2 * rate, samples - start))
    for (let channel = 0; channel < channels; channel++) {
      const values = audio.getChannelData(channel)
      for (let i = 0; i < values.length;) {
        const frame = Math.floor((i + start) / block)
        const stop = Math.min((frame + 1) * block - start, values.length)
        const expected = diagnostic(frame, channel) / 2 ** (bits - 1)
        assert.equal(values[i], expected)
        assert.equal(values[stop - 1], expected)
        i = stop
      }
    }
  }
}

test('FLAC · 跨过大元数据，不依赖定位表，随机远跳、连续播放、末尾 37 个样本都按源采样率裁切', async () => {
  const f = fixture({ padding: 300000, rate: 44100, bits: 24, channels: 2, seconds: 1800 })
  await check(f, [833, 834, 0, 1, 124, 899, 900])
  assert.deepEqual(f.requests[0], { start: f.first, length: 16 })
  assert(f.requests.every((r) => r.start >= f.first))
  assert(f.requests[1]!.start > f.first + 100000)
  assert(f.requests.length < 15)
})

test('FLAC · 强烈变化的压缩率和缺失帧字节数提示不会导致从头扫描', async () => {
  const f = fixture({ seconds: 850, verbatim: 320 })
  await check(f, [347, 11, 13, 399])
  assert(f.requests.length <= 40)
  assert(f.requests[0]!.start > f.file.size / 2)
  assert(f.requests.every((r) => r.length <= AUDIO_PART_BYTES))
})

test('FLAC · 高采样率小块窗口超过 128 帧，重排多字节帧号和双 CRC 仍然准确', async () => {
  await check(fixture({ block: 256, rate: 96000, channels: 2, bits: 24 }), [3, 4, 7])
})

test('FLAC · 不支持的容器、变长块、无效采样数、首帧、越界标签及时间轴留给原生回退', async () => {
  const f = fixture()
  const original = Buffer.from(f.src)
  for (const corrupt of [
    () => f.src.write('OggS'),
    () => f.src.writeUInt32BE(0x80000023, 4),
    () => f.src.writeUInt16BE(512, 8),
    () => f.src.writeUIntBE(0xffffff, 15, 3),
    () => f.src.writeUInt32BE(0, 22),
    () => f.src.writeUInt32BE(192000 * 4096 + 240, 18),
    () => f.src.writeUInt32BE(48000 * 4096 + 2048 + 240, 18),
    () => f.src.writeUInt32BE(48000 * 4096 + 112, 18),
    () => f.src.writeUInt8(249, 43),
    () => f.src.writeUInt8(255, 46),
    () => f.src.writeUInt8(255, 49),
    () => {
      f.src[4] = 0
      f.src.writeUInt32BE(0x81ffffff, 42)
    },
  ]) {
    original.copy(f.src)
    corrupt()
    assert.equal(await openFlac(f.file, signal), undefined)
  }
  original.copy(f.src)
  for (const durationMs of [0, NaN, f.file.durationMs + 3])
    assert.equal(await openFlac({ ...f.file, durationMs }, signal), undefined)
  assert.equal(await openFlac({ ...f.file, size: STREAM_AUDIO_BYTES + 1 }, signal), undefined)
  assert.equal(
    await openFlac({ ...f.file, header: new DataView(new ArrayBuffer(18)) }, signal),
    undefined,
  )
  assert.equal(await openFlac(fixture({ seconds: 4 }).file, signal), undefined)
})

test('FLAC · CRC、截断、错误序号、非法窗口、错误解码长度在进入调度前失败', async () => {
  const f = fixture()
  const reader = await openFlac(f.file, signal)
  assert(reader)
  const ctx = context(f.rate)
  for (const index of [-1, 0.5, 8, Infinity])
    await assert.rejects(reader.read(ctx, index, 2000, signal), /位置/)
  for (const length of [0, 2001, NaN]) await assert.rejects(reader.read(ctx, 0, length, signal), /位置/)
  for (const pos of [f.first + 9, f.positions[3]! + 4, f.src.length - 1]) {
    const before = f.src[pos]!
    f.src[pos] = before ^ 1
    await assert.rejects(reader.read(ctx, pos === f.src.length - 1 ? 7 : 0, 2000, signal), /FLAC/)
    f.src[pos] = before
  }
  await assert.rejects(
    reader.read(
      context(f.rate, async () => pcm(1, 32, f.rate)),
      0,
      2000,
      signal,
    ),
    /准确/,
  )
  const large = fixture({ padding: 90000 })
  await assert.rejects(
    openFlac({ ...large.file, read: async () => new DataView(new ArrayBuffer(1)) }, signal),
    /长度/,
  )
  assert.equal((await reader.read(ctx, 0, 2000, signal)).length, 96000)
})

test('FLAC · 探测或解码过程中取消立即释放调用方，未完成片段不进入缓存', async () => {
  const f = fixture({ padding: 100000 })
  const a = new AbortController()
  const reason = new DOMException('跳转', 'AbortError')
  const aborting = {
    ...f.file,
    async read(start: number, size: number, signal: AbortSignal) {
      const r = await f.file.read(start, size, signal)
      a.abort(reason)
      return r
    },
  }
  await assert.rejects(openFlac(aborting, a.signal), (e) => e === reason)
  await assert.rejects(openFlac(f.file, a.signal), (e) => e === reason)
  const reader = await openFlac(f.file, signal)
  assert(reader)
  const b = new AbortController()
  let start!: () => void
  let finish!: (buffer: AudioBuffer) => void
  const entered = new Promise<void>((resolve) => {
    start = resolve
  })
  const late = new Promise<AudioBuffer>((resolve) => {
    finish = resolve
  })
  const pending = reader.read(
    context(f.rate, async () => {
      start()
      return late
    }),
    0,
    2000,
    b.signal,
  )
  await entered
  b.abort(reason)
  await assert.rejects(pending, (e) => e === reason)
  finish(pcm(1, 31, f.rate))
  assert.equal((await reader.read(context(f.rate), 0, 2000, signal)).length, 96000)
})

test('FLAC · 硬件采样率不同时复用源采样率的 OfflineAudioContext，不独立重采样各片段', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext')
  let created = 0
  class Offline {
    constructor(channels: number, length: number, rate: number) {
      assert.deepEqual([channels, length, rate], [2, 1, 44100])
      created++
    }
    decodeAudioData = decodeFixture
  }
  Object.defineProperty(globalThis, 'OfflineAudioContext', { configurable: true, value: Offline })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'OfflineAudioContext', descriptor)
    else Reflect.deleteProperty(globalThis, 'OfflineAudioContext')
  })
  const f = fixture({ rate: 44100, channels: 2 })
  const reader = await openFlac(f.file, signal)
  assert(reader)
  const output = context(48000, async () => assert.fail('不得在 48 kHz 解码 44.1 kHz 源'))
  for (const i of [2, 3]) {
    const audio = await reader.read(output, i, 2000, signal)
    assert.equal(audio.sampleRate, 44100)
    assert.equal(audio.length, 88200)
  }
  assert.equal(created, 1)
})

test('FLAC · 相邻完整帧拼接的校验余数也为零，仍要在浏览器解码前拒绝重复帧', async () => {
  const { src, positions, file, first, rate } = fixture()
  for (const [insert, start, end, index] of [
    [positions[1]!, first, positions[1]!, 0],
    [src.length, positions.at(-1)!, src.length, 7],
  ] as const) {
    const modified = Buffer.concat([
      src.subarray(0, insert),
      src.subarray(start, end),
      src.subarray(insert),
    ])
    const header = new DataView(modified.buffer, modified.byteOffset, modified.length)
    const reader = await openFlac({ ...file, size: modified.length, header }, signal)
    assert(reader)
    let calls = 0
    const ctx = context(rate, async (input) => {
      calls++
      return decodeFixture(input)
    })
    await assert.rejects(reader.read(ctx, index, 2000, signal), /额外帧/)
    assert.equal(calls, 0)
  }
})
