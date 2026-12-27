import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { AUDIO_PART_BYTES, type AudioTimeline, type AudioTrack } from '../shared/media.ts'
import {
  AUDIO_TRANSFER_TIMEOUT_MS,
  RoomClock,
  SyncPlayer,
  type PlayerStatus,
} from '../client/audio/index.ts'
import { PcmAsset, PCM_BLOCK_COUNT, PCM_BLOCK_MS } from '../client/audio/pcm.ts'
import { StreamTransferError } from '../client/audio/stream.ts'

const url = 'https://room.example/api/audio/play/test'
const small: AudioTrack = { trackId: 'short', durationMs: 3000 }
const big: AudioTrack = { trackId: 'long', durationMs: 183000, segmented: true }

// Generate just the requested bytes. Even the long-file tests never create
// a full WAV in memory, and the integer test values have no musical content.
function wav(bits = 16, channels = 2, rate = 48_000, extraFrames = 0, junk = false, seconds = 183) {
  const stride = channels * (bits / 8)
  const frames = rate * seconds + extraFrames
  const offset = junk ? 54 : 44
  const dataBytes = frames * stride
  const size = offset + dataBytes + (dataBytes % 2)
  const head = Buffer.alloc(offset)
  head.write('RIFF')
  head.writeUInt32LE(size - 8, 4)
  head.write('WAVE', 8)
  if (junk) {
    head.write('JUNK', 12)
    head.writeUInt32LE(1, 16)
    head[20] = 7
  }
  const fmt = offset - 32
  head.write('fmt ', fmt)
  head.writeUInt32LE(16, fmt + 4)
  head.writeUInt16LE(1, fmt + 8)
  head.writeUInt16LE(channels, fmt + 10)
  head.writeUInt32LE(rate, fmt + 12)
  head.writeUInt32LE(rate * stride, fmt + 16)
  head.writeUInt16LE(stride, fmt + 20)
  head.writeUInt16LE(bits, fmt + 22)
  head.write('data', offset - 8)
  head.writeUInt32LE(dataBytes, offset - 4)
  const scale = 2 ** (bits - 1)
  const blockBytes = (stride * rate * PCM_BLOCK_MS) / 1000
  function reply(start: number, end: number) {
    const last = Math.min(end, size - 1)
    const bytes = Buffer.alloc(last - start + 1)
    if (start === 0) head.copy(bytes)
    else {
      for (const [index, value] of [-scale, scale - 1, -1, 0, 1, -scale / 2].entries()) {
        if (((index + 1) * bits) / 8 <= bytes.length)
          bytes.writeIntLE(value, (index * bits) / 8, bits / 8)
      }
    }
    return new Response(bytes, {
      status: 206,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes ' + start + '-' + last + '/' + size,
        'Content-Length': String(bytes.length),
      },
    })
  }
  return { head, size, frames, offset, blockBytes, scale, reply }
}

interface RequestRecord {
  start: number
  end: number
  signal: AbortSignal
}

function override(t: TestContext, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  })
}

function transport(t: TestContext, file = wav()) {
  const calls: RequestRecord[] = []
  const adapter = {
    file,
    calls,
    async respond({ start, end }: RequestRecord) {
      return this.file.reply(start, end)
    },
  }
  override(t, 'location', new URL('https://room.example/'))
  override(t, 'fetch', async (address: string, init: RequestInit) => {
    assert.equal(address, url)
    assert.equal(init.mode, 'same-origin')
    assert.equal(init.redirect, 'error')
    assert.equal(init.cache, 'no-store')
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('Range')!)
    assert.ok(range)
    const start = Number(range[1])
    const end = Number(range[2])
    assert.ok(end >= start && end - start + 1 <= AUDIO_PART_BYTES)
    assert.ok(init.signal && !init.signal.aborted)
    const request = { start, end, signal: init.signal }
    calls.push(request)
    return adapter.respond(request)
  })
  return adapter
}

class Gain {
  gain = {
    value: 1,
    setTargetAtTime: (v: number) => {
      this.gain.value = v
    },
    setValueAtTime: () => {},
  }
  connect() {}
  disconnect() {}
}

class Source {
  buffer?: AudioBuffer
  when = -1
  offset = -1
  duration = -1
  rate = 1
  loop = false
  stopAt?: number
  rateAt = -1
  output?: Gain
  stopped = false
  onended: (() => void) | null = null
  playbackRate = {
    setValueAtTime: (value: number, at: number) => {
      this.rateAt = at
      this.rate = value
    },
  }
  connect(output: Gain) {
    this.output = output
  }
  disconnect() {
    this.output = undefined
  }
  start(when: number, offset: number, duration = this.buffer!.duration - offset) {
    assert.equal(this.when, -1)
    assert.ok(Number.isFinite(when) && offset >= 0 && duration > 0)
    assert.ok(offset + duration <= this.buffer!.duration + 1e-9)
    this.when = when
    this.offset = offset
    this.duration = duration
  }
  stop(when?: number) {
    this.stopAt = when
    if (when === undefined) this.stopped = true
  }
}

class Context {
  currentTime = 0
  baseLatency = 0
  outputLatency = 0
  state = 'running'
  sampleRate = 48000
  destination = {}
  sources: Source[] = []
  gains: Gain[] = []
  allocations = 0
  native = 0
  fullDecodes = 0
  get audio() {
    return this as unknown as AudioContext
  }
  get live() {
    return this.sources.filter((node) => node.output).sort((a, b) => a.when - b.when)
  }
  createGain() {
    const gain = new Gain()
    this.gains.push(gain)
    return gain
  }
  createBuffer(channels: number, length: number, rate: number) {
    this.allocations++
    const data = Array.from({ length: channels }, () => new Float32Array(length))
    return {
      numberOfChannels: channels,
      length,
      sampleRate: rate,
      duration: length / rate,
      getChannelData(i: number) {
        return data[i]!
      },
    }
  }
  createBufferSource() {
    const source = new Source()
    this.sources.push(source)
    return source
  }
  async decodeAudioData(bytes: ArrayBuffer) {
    this.fullDecodes++
    assert.equal(bytes.byteLength, 4)
    return { duration: small.durationMs / 1000 }
  }
  createMediaElementSource() {
    this.native++
    return new Gain()
  }
  async close() {
    this.state = 'closed'
  }
}

function fixture(t: TestContext, file = wav()) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const network = transport(t, file)
  const context = new Context()
  const clock = new RoomClock(() => context.currentTime * 1000)
  const statuses: PlayerStatus[] = []
  const leases: string[] = []
  const player = new SyncPlayer({
    clock,
    createContext: () => context.audio,
    load: async (id) => {
      assert.equal(id, small.trackId)
      return new ArrayBuffer(4)
    },
    sourceURL: async (id) => {
      leases.push(id)
      return url
    },
    onChange: (status) => statuses.push(status),
  })
  t.after(() => player.dispose())
  let revision = 0
  function sync(update: Partial<AudioTimeline> = {}) {
    const state = {
      ...big,
      positionMs: 0,
      anchorMs: 1000,
      running: true,
      ...update,
      revision: ++revision,
    }
    player.sync(state)
    return state
  }
  function correct(offset = 0) {
    const time = context.currentTime * 1000
    clock.reset()
    clock.observe(time, time + offset, time + offset, time)
  }
  return { player, network, context, leases, sync, correct, status: () => statuses.at(-1)! }
}

function open(
  ctx: Context,
  positionMs = 0,
  durationMs = big.durationMs,
  signal = new AbortController().signal,
) {
  return PcmAsset.tryOpen(ctx.audio, url, durationMs, () => positionMs, signal)
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((resume) => {
    resolve = resume
  })
  return { promise, resolve }
}

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' ≠ ' + expected)
}

test('PCM · 16/24-bit signed samples, endian, mono/stereo, sample rate and padded extra chunk', async (t) => {
  const net = transport(t)
  const ctx = new Context()
  for (const [bits, channels, rate] of [
    [16, 2, 48000],
    [24, 1, 44100],
    [24, 2, 96000],
    [16, 1, 8000],
  ] as const) {
    const file = (net.file = wav(bits, channels, rate, 1, true))
    const asset = await open(ctx)
    assert.ok(asset)
    const pcm = asset.cached(0)!
    assert.equal(pcm.numberOfChannels, channels)
    assert.equal(pcm.length, 2 * rate)
    assert.equal(pcm.sampleRate, rate)
    const samples = [-1, 1 - 1 / file.scale, -1 / file.scale, 0, 1 / file.scale, -0.5]
    for (let i = 0; i < samples.length; i++) {
      assert.equal(pcm.getChannelData(i % channels)[Math.floor(i / channels)], samples[i])
    }
    const range = net.calls.at(-1)!
    assert.equal(range.start, file.offset)
    assert.equal(range.end, file.offset + file.blockBytes - 1)
    near(asset.durationMs, 183000 + 1000 / rate)
    asset.retire()
    assert.equal(asset.cached(0), undefined)
  }
  assert.equal(ctx.fullDecodes, 0)
  assert.equal(ctx.native, 0)
})

test('PCM · disabled for malformed or unsupported headers and inconsistent room duration', async (t) => {
  const net = transport(t)
  const ctx = new Context()
  for (const [offset, value] of [
    [0, 0],
    [4, 0],
    [8, 0],
    [12, 0],
    [16, 0xffff_ffff],
    [20, 3],
    [20, 0xfffe],
    [22, 6],
    [24, 0],
    [24, 384000],
    [28, 1],
    [32, 1],
    [34, 32],
    [36, 0],
    [40, 1],
    [40, 0xffff_ffff],
  ] as const) {
    net.file = wav()
    net.file.head.writeUInt32LE(value, offset)
    assert.equal(await open(ctx), undefined)
  }
  net.file = wav()
  assert.equal(await open(ctx, 0, big.durationMs - 30), undefined)
  assert.equal(ctx.allocations, 0)
  assert.ok(net.calls.every(({ start, end }) => start === 0 && end === 65535))
  await assert.rejects(
    PcmAsset.tryOpen(
      ctx.audio,
      'https://other.example/file',
      183000,
      () => 0,
      new AbortController().signal,
    ),
    /同源/,
  )
  await assert.rejects(open(ctx, 0, 183000, AbortSignal.abort()), { name: 'AbortError' })
})

test('PCM · decline ignored, misaligned, transformed or corrupt byte ranges without an unbounded read', async (t) => {
  const net = transport(t)
  const ctx = new Context()
  let cancelled = 0
  net.respond = async () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++
        },
      }),
      { status: 200 },
    )
  assert.equal(await open(ctx), undefined)
  assert.equal(cancelled, 1)
  for (const [key, value] of [
    ['Content-Range', 'bytes 1-65536/100000'],
    ['Content-Length', '1'],
    ['Content-Encoding', 'gzip'],
  ] as const) {
    net.respond = async ({ start, end }) => {
      const response = net.file.reply(start, end)
      response.headers.set(key, value)
      return response
    }
    assert.equal(await open(ctx), undefined)
  }
  net.respond = async ({ start, end }) => {
    const response = net.file.reply(start, end)
    if (start > 0)
      response.headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + (net.file.size + 4))
    return response
  }
  assert.equal(await open(ctx), undefined)
  net.respond = async () =>
    new Response(new Uint8Array(65537), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-65535/70000', 'Content-Length': '65536' },
    })
  assert.equal(await open(ctx), undefined)
  net.respond = async () =>
    new Response(new Uint8Array(16), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-65535/70000', 'Content-Length': '65536' },
    })
  await assert.rejects(open(ctx), StreamTransferError)
  assert.equal(ctx.allocations, 0)
})

function stubNative(t: TestContext) {
  const addresses: string[] = []
  override(
    t,
    'Audio',
    class {
      currentTime = 0
      duration = 183
      readyState = 3
      onloadedmetadata?: () => void
      set src(address: string) {
        addresses.push(address)
        queueMicrotask(() => this.onloadedmetadata?.())
      }
      pause() {}
      removeAttribute() {}
      load() {}
    },
  )
  return addresses
}

test('PCM · a bad later range drains scheduled blocks and switches to native only on explicit retry', async (t) => {
  const { player, context, network, sync, status, leases } = fixture(t)
  const addresses = stubNative(t)
  const { file } = network
  network.respond = async ({ start, end }) => {
    const response = file.reply(start, end)
    if (start === file.offset + file.blockBytes) response.headers.set('Content-Range', 'invalid')
    return response
  }
  await player.enable()
  sync()
  await setImmediate()
  assert.equal(context.live.length, 1)
  assert.equal(context.native, 0)
  assert.equal(addresses.length, 0)
  context.currentTime = 3
  context.live[0]!.onended!()
  await setImmediate()
  assert.match(status().error!, /浏览器播放器/)
  assert.equal(context.native, 0)
  assert.equal(network.calls.length, 3)
  await player.enable()
  await setImmediate()
  assert.deepEqual(leases, ['long', 'long'])
  assert.deepEqual(addresses, [url])
  assert.equal(context.native, 1)
  assert.equal(network.calls.length, 3)
})

test('PCM · native fallback uses the same lease when the format or sample rate is unsupported', async (t) => {
  const { player, context, network, sync, leases } = fixture(t)
  const addresses = stubNative(t)
  network.file.head.writeUInt16LE(3, 20)
  await player.enable()
  sync()
  await setImmediate()
  assert.equal(context.native, 1)
  assert.equal(network.calls.length, 1)
  player.suspend()
  network.file = wav()
  context.createBuffer = () => {
    throw new DOMException('unsupported', 'NotSupportedError')
  }
  sync()
  await setImmediate()
  assert.equal(context.native, 2)
  assert.equal(context.sources.length, 0)
  assert.deepEqual(leases, ['long', 'long'])
  assert.deepEqual(addresses, [url, url])
})

test('PCM · roll a full 183-second file with only three adjacent blocks per slot', async (t) => {
  const { player, context, network, sync, status, correct } = fixture(t)
  await player.enable()
  sync()
  await setImmediate()
  assert.equal(status().phase, 'scheduled')
  assert.equal(network.calls.length, 1 + PCM_BLOCK_COUNT)
  assert.equal(context.native, 0)
  assert.equal(context.fullDecodes, 0)
  assert.equal(context.live.length, 3)
  let next = 1
  for (let index = 0; index < 92; index++) {
    const [source] = context.live
    assert.ok(source)
    near(source.when, next)
    near(source.offset, 0)
    near(source.duration, index === 91 ? 1 : 2)
    const range = network.calls[index + 1]!
    assert.equal(range.start, network.file.offset + index * network.file.blockBytes)
    assert.equal(range.end, Math.min(network.file.size - 1, range.start + network.file.blockBytes - 1))
    next += source.duration
    context.currentTime = next
    source.onended!()
    source.buffer = undefined
    correct()
    await setImmediate()
    assert.equal(context.live.length, Math.min(91 - index, 3))
    assert.equal(network.calls.length, Math.min(5 + index, 93))
  }
  assert.equal(next, 184)
  assert.equal(status().phase, 'ready')
  assert.equal(context.allocations, 92)
  assert.equal(context.sources.length, 92)
})

test('PCM · a retained slot evicts old blocks and reads a distant 24-bit tail directly', async (t) => {
  const net = transport(t, wav(24, 2, 96000, 1))
  const ctx = new Context()
  const asset = await open(ctx, 182750)
  assert.ok(asset)
  assert.equal(net.calls.length, 2)
  assert.equal(net.calls[1]!.start, net.file.offset + 91 * net.file.blockBytes)
  assert.equal(net.calls[1]!.end, net.file.size - 1)
  assert.equal(asset.cached(91)?.length, 96001)
  for (const index of [0, 1, 2]) await asset.read(index, new AbortController().signal)
  assert.equal(asset.cached(91), undefined)
  assert.ok(asset.cached(0))
  await asset.read(3, new AbortController().signal)
  assert.equal(asset.cached(1), undefined)
  assert.ok(asset.cached(0))
  const first = asset.cached(0)
  await assert.rejects(asset.read(-1, new AbortController().signal))
  await assert.rejects(asset.read(92, new AbortController().signal))
  assert.equal(net.calls.length, 6)
  assert.equal(asset.cached(0), first)
})

test('PCM · small → PCM → small shares the gain, keeps the delayed tail and preserves the last sample', async (t) => {
  const { player, context, leases, sync, status } = fixture(t, wav(24, 2, 44100, 1))
  context.baseLatency = 0.02
  context.outputLatency = 0.03
  player.setDelay(200)
  player.setVolume(0.35)
  await player.enable()
  sync({ ...small, segmented: false, playlist: [small] })
  await setImmediate()
  const initial = context.live[0]!
  near(initial.when, 1.15)
  sync({ ...small, segmented: false, playlist: [small, big] })
  await setImmediate()
  assert.equal(initial.stopped, false)
  assert.equal(status().preload?.phase, 'scheduled')
  assert.equal(context.live.length, 4)
  const prepared = context.live[1]!
  near(prepared.when, initial.when + initial.duration)
  assert.equal(prepared.output, initial.output)
  near(prepared.output!.gain.value, 0.35)
  player.setVolume(0.65)
  near(prepared.output!.gain.value, 0.65)
  context.currentTime = 4
  sync({ anchorMs: 4000, playlist: [small, big] })
  assert.equal(initial.stopped, false)
  assert.equal(context.live[1], prepared)
  assert.deepEqual(leases, ['long'])
  context.currentTime = 4.15
  initial.onended!()
  sync({ anchorMs: 5000, positionMs: 178500, playlist: [big, small] })
  await setImmediate()
  assert.ok(prepared.stopped)
  assert.equal(context.live.length, 4)
  const [a, b, c, d] = context.live
  near(a!.when, 5.15)
  near(a!.offset, 0.5)
  near(b!.when, a!.when + a!.duration)
  near(c!.when, b!.when + b!.duration)
  near(d!.when, c!.when + c!.duration)
  near(d!.when, 9.65 + 1 / 44100)
  context.currentTime = b!.when
  a!.onended!()
  context.currentTime = c!.when
  b!.onended!()
  context.currentTime = 9.5
  sync({ ...small, segmented: false, anchorMs: 9500, playlist: [big, small] })
  assert.deepEqual(context.live, [c, d])
  context.currentTime = d!.when
  c!.onended!()
  await setImmediate()
  assert.deepEqual(context.live, [d])
  assert.equal(context.native, 0)
  assert.equal(context.fullDecodes, 2)
})

test('PCM · repeat allocates a second rolling slot and a late promotion reuses its existing start', async (t) => {
  const { player, context, leases, sync, status } = fixture(t)
  await player.enable()
  sync({ positionMs: 181000, loop: 'one' })
  await setImmediate()
  assert.equal(context.live.length, 5)
  const [tailA, tailB, first] = context.live
  assert.deepEqual(leases, ['long', 'long'])
  near(tailA!.offset, 1)
  near(tailB!.when, 2)
  near(first!.when, 3)
  context.currentTime = 2
  tailA!.onended!()
  context.currentTime = 3
  tailB!.onended!()
  await setImmediate()
  context.currentTime = 3.3
  sync({ anchorMs: 3000, loop: 'one' })
  assert.equal(context.live[0], first)
  assert.equal(first!.stopped, false)
  assert.equal(status().phase, 'playing')
  assert.equal(context.sources.length, 5)
  assert.equal(leases.length, 2)
})

test('PCM · soft drift updates the active rate and only re-arms future blocks, a clock step seeks', async (t) => {
  const { player, context, network, sync, correct } = fixture(t)
  await player.enable()
  sync()
  await setImmediate()
  const [first, b, c] = context.live
  context.currentTime = 1.5
  correct(10)
  assert.equal(first!.stopped, false)
  assert.ok(b!.stopped && c!.stopped)
  const [, second, third] = context.live
  const rate = 1 + 10 / 3000
  near(first!.rate, rate)
  near(second!.when, 1.5 + 1.5 / rate)
  near(third!.when, second!.when + 2 / rate)
  assert.equal(network.calls.length, 4)
  correct(10000)
  await setImmediate()
  assert.ok(first!.stopped)
  assert.equal(context.live.length, 3)
  near(context.live[0]!.when, 1.5)
  near(context.live[0]!.offset, 0.5)
  assert.equal(network.calls[4]!.start, network.file.offset + 5 * network.file.blockBytes)
})

test('PCM · downsampled sources retain the audible tail across speed changes and cancel pending stops', async (t) => {
  const { player, context, sync, correct } = fixture(t, wav(24, 2, 96000))
  await player.enable()
  sync()
  await setImmediate()
  const first = context.live[0]!
  assert.ok(first.loop)
  near(first.stopAt!, 3)
  context.currentTime = 1.5
  correct(-18)
  const [, second, third] = context.live
  near(first.rate, 0.995)
  near(first.stopAt!, 1.5 + 1.5 / 0.995)
  near(first.stopAt!, second!.when)
  near(second!.stopAt!, third!.when)
  near(second!.rateAt, context.currentTime)
  context.currentTime = 2
  correct(10)
  near(first.stopAt!, context.live[1]!.when)
  assert.ok(second!.stopped)
  player.suspend()
  assert.ok(first.stopped)
  assert.equal(context.live.length, 0)
})

test('PCM · pause, seek, suspend and dispose cancel rolling fetches and ignore stale completions', async (t) => {
  const { player, context, network, leases, sync, correct, status } = fixture(t)
  const late = deferred()
  const { file } = network
  network.respond = async ({ start, end }) => {
    if (start === file.offset + file.blockBytes) await late.promise
    return file.reply(start, end)
  }
  await player.enable()
  sync()
  await setImmediate()
  const pending = network.calls.at(-1)!
  const original = context.live[0]!
  const oldEvent = original.onended!
  sync({ positionMs: 120000, running: false })
  assert.ok(pending.signal.aborted)
  assert.ok(original.stopped)
  assert.equal(context.live.length, 0)
  sync({ positionMs: 120000 })
  await setImmediate()
  assert.equal(context.live.length, 3)
  assert.equal(network.calls.at(-3)!.start, file.offset + 60 * file.blockBytes)
  oldEvent()
  late.resolve()
  await setImmediate()
  correct()
  assert.equal(context.live.length, 3)
  assert.equal(context.allocations, 4)
  assert.equal(context.native, 0)
  player.suspend()
  assert.equal(context.state, 'running')
  assert.equal(context.live.length, 0)
  assert.equal(status().phase, 'idle')
  const end = deferred()
  network.respond = async ({ start, end: last }) => {
    if (start > 0) await end.promise
    return file.reply(start, last)
  }
  sync({ positionMs: 170000 })
  await setImmediate()
  const loading = network.calls.at(-1)!
  player.dispose()
  assert.ok(loading.signal.aborted)
  assert.equal(context.state, 'closed')
  assert.equal(leases.length, 2)
  end.resolve()
  await setImmediate()
  assert.equal(context.live.length, 0)
  assert.equal(context.allocations, 4)
})

test('PCM · slow rolling fetch skips stale windows and resumes at the current room position', async (t) => {
  const { player, context, network, sync, status, correct } = fixture(t)
  const late = deferred()
  const { file } = network
  network.respond = async ({ start, end }) => {
    if (start === file.offset + file.blockBytes) await late.promise
    return file.reply(start, end)
  }
  await player.enable()
  sync()
  await setImmediate()
  context.currentTime = 3
  context.live[0]!.onended!()
  correct()
  assert.equal(status().phase, 'loading')
  context.currentTime = 8.25
  late.resolve()
  await setImmediate()
  correct()
  assert.equal(status().phase, 'playing')
  assert.equal(context.live.length, 3)
  near(context.live[0]!.when, 8.25)
  near(context.live[0]!.offset, 1.25)
  near(context.live[1]!.when, 9)
  assert.equal(network.calls[3]!.start, file.offset + 3 * file.blockBytes)
})

test('PCM · transient transfer retries once, a failed slot plays its reserve before surfacing the error', async (t) => {
  const { player, context, network, sync, status } = fixture(t)
  const { file } = network
  let failures = 0
  network.respond = async ({ start, end }) => {
    if (start === file.offset + file.blockBytes && failures++ === 0) throw new TypeError()
    if (start === file.offset + 2 * file.blockBytes) return new Response(null, { status: 503 })
    return file.reply(start, end)
  }
  await player.enable()
  sync()
  await setImmediate()
  assert.equal(network.calls.length, 3)
  t.mock.timers.tick(349)
  assert.equal(network.calls.length, 3)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(context.live.length, 2)
  t.mock.timers.tick(350)
  await setImmediate()
  assert.equal(network.calls.length, 6)
  assert.equal(context.live.length, 2)
  context.currentTime = 3
  context.live[0]!.onended!()
  context.currentTime = 5
  context.live[0]!.onended!()
  await setImmediate()
  assert.match(status().error!, /网络/)
  assert.equal(context.live.length, 0)
  network.respond = async ({ start, end }) => file.reply(start, end)
  await player.enable()
  await setImmediate()
  assert.equal(context.live.length, 3)
  near(context.live[0]!.when, 5)
})

test('PCM · a hung window has a deadline and cannot resurrect stopped audio', async (t) => {
  const { player, context, network, sync, status } = fixture(t)
  const stalled = deferred()
  const { file } = network
  network.respond = async ({ start, end }) => {
    if (start > file.offset) await stalled.promise
    return file.reply(start, end)
  }
  await player.enable()
  sync()
  await setImmediate()
  const call = network.calls.at(-1)!
  context.currentTime = 3
  context.live[0]!.onended!()
  t.mock.timers.tick(AUDIO_TRANSFER_TIMEOUT_MS)
  await setImmediate()
  assert.ok(call.signal.aborted)
  assert.match(status().error!, /超时/)
  stalled.resolve()
  await setImmediate()
  assert.equal(context.live.length, 0)
})

test('PCM · seeking during a header or the first block never waits for the wrong position', async (t) => {
  const { player, context, network, sync, leases } = fixture(t)
  const header = deferred()
  const first = deferred()
  const { file } = network
  network.respond = async ({ start, end }) => {
    if (start === 0) await header.promise
    if (start === file.offset + 10 * file.blockBytes) await first.promise
    return file.reply(start, end)
  }
  await player.enable()
  sync()
  await setImmediate()
  sync({ positionMs: 20500 })
  assert.equal(network.calls.length, 1)
  header.resolve()
  await setImmediate()
  const pending = network.calls[1]!
  assert.equal(pending.start, file.offset + 10 * file.blockBytes)
  sync({ positionMs: 20750 })
  assert.equal(pending.signal.aborted, false)
  sync({ positionMs: 122750 })
  assert.equal(pending.signal.aborted, true)
  await setImmediate()
  assert.equal(leases.length, 2)
  assert.equal(network.calls[3]!.start, file.offset + 61 * file.blockBytes)
  assert.equal(context.live.length, 3)
  near(context.live[0]!.offset, 0.75)
  first.resolve()
  await setImmediate()
  assert.equal(context.allocations, 3)
})

test('PCM · removing a preloading track cancels its header while leaving the foreground node alone', async (t) => {
  const { player, context, network, sync, status } = fixture(t)
  const ready = deferred()
  network.respond = async ({ start, end }) => {
    await ready.promise
    return network.file.reply(start, end)
  }
  await player.enable()
  const track = { ...small, segmented: false }
  sync({ ...track, playlist: [small, big] })
  await setImmediate()
  const foreground = context.live[0]!
  const pending = network.calls[0]!
  assert.equal(status().preload?.phase, 'loading')
  sync({ ...track, playlist: [small] })
  assert.equal(pending.signal.aborted, true)
  ready.resolve()
  await setImmediate()
  assert.equal(context.live[0], foreground)
  assert.equal(context.allocations, 0)
  assert.equal(status().preload, null)
  assert.equal(network.calls.length, 1)
})

test('PCM · two-hour virtual playback never accumulates old nodes or skips source bytes', async (t) => {
  const seconds = 7200
  const { player, context, network, sync, status } = fixture(t, wav(16, 1, 8000, 0, false, seconds))
  await player.enable()
  sync({ durationMs: seconds * 1000 })
  await setImmediate()
  const blocks = (seconds * 1000) / PCM_BLOCK_MS
  let nextByte = network.file.offset
  for (let i = 0; i < blocks; i++) {
    const source = context.sources.shift()!
    const range = network.calls[i + 1]!
    assert.equal(range.start, nextByte)
    nextByte = range.end + 1
    near(source.when, 1 + i * 2)
    near(source.duration, 2)
    context.currentTime = source.when + source.duration
    source.onended!()
    await setImmediate()
    assert.equal(context.sources.length, Math.min(PCM_BLOCK_COUNT, blocks - i - 1))
  }
  assert.equal(context.currentTime, 7201)
  assert.equal(nextByte, network.file.size)
  assert.equal(network.calls.length, 1 + blocks)
  assert.equal(status().phase, 'ready')
})
