// Run with Node 24. All media, clocks and native messages are test doubles.
// No networking, system audio, browser, real credentials or external devices.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'
import { RoomClock } from '../client/audio/clock.ts'
import { setupNative } from '../client/native.ts'
import {
  NativeSink,
  sinkStatus,
  scriptBlockSize,
  reserveForScript,
  reserveForWorklet,
} from '../client/audio/native-sink.ts'
import { PlaybackOutput, playbackPaused, resumeLocalPlayback } from '../client/audio/playback-session.ts'
import { SyncPlayer } from '../client/audio/player.ts'
import { LiveEngine } from '../client/live/engine.ts'
import { nativeVideoDelay, playoutDelay, relayReserve } from '../client/links/playout.ts'

test('AudioWorklet compensates large render bursts while preserving the native timing window', () => {
  assert.equal(reserveForWorklet(undefined), 0)
  assert.equal(reserveForWorklet(NaN), 0)
  assert.equal(reserveForWorklet(0.005), 0)
  assert.equal(reserveForWorklet(0.02), 0)
  assert.equal(reserveForWorklet(0.037), 50)
  assert.equal(reserveForWorklet(4360 / 48000), 150)
  assert.ok(200 + reserveForWorklet(4360 / 48000) - 40 - (2 * 4360) / 48 >= 120)
  assert.equal(reserveForWorklet(1), 300)
  assert.ok(1200 + reserveForWorklet(1) + 100 <= 1600)
})
test('Legacy WebView block and scheduling reserve follow the real render burst', () => {
  assert.equal(scriptBlockSize(48000, undefined), 1024)
  assert.equal(reserveForScript(48000, Number.NaN), 0)
  assert.equal(scriptBlockSize(48000, 0.0908333), 8192)
  assert.equal(reserveForScript(48000, 0.0908333), 300)
  assert.ok(1200 + reserveForScript(48000, 4360 / 48000) + 100 <= 1600)
  assert.equal(scriptBlockSize(44100, 0.037), 2048)
  assert.equal(reserveForScript(44100, 0.037), 50)
  assert.equal(reserveForScript(44100, 1), 300)
})
let event
const messages = []
globalThis.window = globalThis
window.top = window
window.chrome = {
  webview: {
    addEventListener(name, handler) {
      if (name === 'message') event = handler
    },
    postMessage(s) {
      messages.push(JSON.parse(s))
    },
  },
}
setupNative()
function packet(data) {
  event({ data: { v: 1, ...data } })
}
function ready(leadMs, enabled = true) {
  packet({ type: 'ready', platform: 'windows', leadMs, enabled, outputs: enabled ? 2 : 0 })
}
function next() {
  return new Promise((resolve) => setImmediate(resolve))
}
function mockContext() {
  const mock = {
    sampleRate: 48000,
    state: 'running',
    currentTime: 0,
    destination: {},
    count: 0,
    onstatechange: null,
    createScriptProcessor: audioNode,
    createChannelSplitter: audioNode,
    createGain: audioNode,
    createBuffer: () => ({ getChannelData: () => new Float32Array(1920) }),
    async decodeAudioData() {
      return { duration: 20 }
    },
    createBufferSource() {
      return {
        ...audioNode(),
        start() {
          mock.count++
        },
        stop() {},
        playbackRate: { value: 1, setValueAtTime() {} },
      }
    },
    async resume() {
      mock.state = 'running'
    },
    async close() {
      mock.state = 'closed'
    },
  }
  function audioNode() {
    return { context: mock, connect() {}, disconnect() {}, gain: { value: 1, setTargetAtTime() {} } }
  }
  return mock
}

test('Clock accepts the first pong without Array.prototype.at', () => {
  const clock = new RoomClock()
  const at = Array.prototype.at
  try {
    Array.prototype.at = undefined
    clock.observe(0, 1, 1, 2)
  } finally {
    Array.prototype.at = at
  }
  assert.equal(clock.stats().samples, 1)
})

test('A delayed WebView handshake cannot leak to the default speakers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctx = mockContext()
  const browser = ctx.createGain()
  const sink = new NativeSink(ctx, ctx.createGain(), browser, 'live')
  try {
    sink.play(true)
    assert.equal(browser.gain.value, 0)
    assert.equal(sinkStatus(), 'opening')
    t.mock.timers.tick(5010)
    assert.equal(sinkStatus(), 'blocked')
    assert.equal(browser.gain.value, 0)
    ready(200)
    await next()
    packet({ type: 'active', id: 'live' })
    assert.equal(sinkStatus(), 'active')
    assert.equal(browser.gain.value, 0)
    ready(200, false)
    assert.equal(browser.gain.value, 1)
  } finally {
    sink.dispose()
  }
})

test('A selected native output stays private through opening, reconfiguration, failure and recovery', async () => {
  ready(200)
  const ctx = mockContext()
  const browser = ctx.createGain()
  const sink = new NativeSink(ctx, ctx.createGain(), browser, 'live')
  try {
    sink.play(true)
    await next()
    const opening = browser.gain.value
    packet({ type: 'active', id: 'live' })
    const active = browser.gain.value
    packet({ type: 'ready', platform: 'windows', enabled: false, leadMs: 200, reconfiguring: true })
    await next()
    assert.equal(browser.gain.value, 0)
    assert.equal(sinkStatus(), 'opening')
    ready(1200)
    await next()
    const changed = browser.gain.value
    packet({ type: 'active', id: 'live' })
    packet({ type: 'error', id: 'live', message: 'Route interrupted' })
    assert.equal(browser.gain.value, 0)
    assert.equal(sinkStatus(), 'blocked')
    ready(300)
    await next()
    packet({ type: 'active', id: 'live' })
    assert.equal(sinkStatus(), 'active')
    assert.equal(browser.gain.value, 0)
    ready(1200, false)
    const disabled = browser.gain.value
    assert.deepEqual(
      { opening, active, changed, disabled },
      { opening: 0, active: 0, changed: 0, disabled: 1 },
    )
  } finally {
    sink.dispose()
  }
})

test('Live ScriptProcessor flush drops both a partial packet and a buffered old callback', async (t) => {
  ready(200)
  const ctx = mockContext()
  let node
  ctx.createScriptProcessor = () => (node = ctx.createGain())
  const sink = new NativeSink(ctx, ctx.createGain(), ctx.createGain(), 'live')
  t.after(() => sink.dispose())
  sink.play(true)
  await next()
  packet({ type: 'active', id: 'live' })
  const start = messages.length
  t.mock.method(Date, 'now', () => 10000 + ctx.currentTime * 1000)
  function input(value, length = 960) {
    const samples = new Float32Array(length).fill(value)
    return { inputBuffer: { length, getChannelData: () => samples } }
  }
  function push(value) {
    ctx.currentTime += 0.02
    node.onaudioprocess(input(value))
  }
  push(0.5)
  push(0.5)
  push(0.5)
  const old = node.onaudioprocess
  sink.flush()
  old(input(0.5, 1920))
  push(0)
  assert.deepEqual(
    messages.slice(start).map((m) => m.type),
    ['pcm', 'flush'],
  )
  push(0)
  push(0.25)
  push(0.25)
  const [before, flush, silence, after] = messages.slice(start)
  assert.equal(flush.id, 'live')
  assert.ok(Buffer.from(silence.pcm, 'base64').every((n) => n === 0))
  assert.ok(silence.seq > before.seq + 1)
  assert.equal(silence.at - before.at, 60)
  assert.equal(after.seq, silence.seq + 1)
  assert.equal(after.at - silence.at, 40)
  assert.equal(Buffer.from(after.pcm, 'base64').readInt16LE(), 8192)
  assert.equal(sinkStatus(), 'active')
})

test('Live Worklet flush rejects queued PCM until the latest reset and keeps its burst clock', async (t) => {
  ready(1200)
  const ctx = mockContext()
  const toUI = [],
    toWorklet = []
  let receiver, port
  const scope = {
    currentFrame: 0,
    sampleRate: ctx.sampleRate,
    AudioWorkletProcessor: class {
      port = {
        postMessage(data, transfer) {
          toUI.push(structuredClone(data, { transfer }))
        },
      }
    },
    registerProcessor(_, Receiver) {
      receiver = new Receiver()
    },
  }
  ctx.audioWorklet = {
    async addModule() {
      const source = readFileSync(
        new URL('../client/audio/receiver-processor.ts', import.meta.url),
        'utf8',
      )
      runInNewContext(transformSync(source, { loader: 'ts', format: 'iife' }).code, scope)
    },
  }
  const previous = globalThis.AudioWorkletNode
  globalThis.AudioWorkletNode = class {
    constructor() {
      port = this.port = { postMessage: (data) => toWorklet.push(data), close() {} }
    }
    connect() {}
    disconnect() {}
  }
  const sink = new NativeSink(ctx, ctx.createGain(), ctx.createGain(), 'live')
  t.after(() => {
    sink.dispose()
    if (previous === undefined) delete globalThis.AudioWorkletNode
    else globalThis.AudioWorkletNode = previous
  })
  sink.play(true)
  await next()
  packet({ type: 'active', id: 'live' })
  const start = messages.length
  t.mock.method(Date, 'now', () => 10000 + ctx.currentTime * 1000)
  function push(frames, value) {
    const left = new Float32Array(frames).fill(value)
    receiver.process([[left, left.map((v) => -v)]])
  }
  function drainUI() {
    for (const data of toUI.splice(0)) port.onmessage({ data })
  }
  function drainWorklet() {
    for (const data of toWorklet.splice(0)) receiver.port.onmessage({ data })
  }
  // Three packets in one Android render burst. The second is queued when the
  // first reset is requested and the third precedes a second reset.
  push(1920, 0.5)
  drainUI()
  drainWorklet()
  push(1920, 0.5)
  sink.flush()
  drainWorklet()
  push(1920, 0.5)
  sink.flush()
  drainUI()
  assert.deepEqual(
    messages.slice(start).map((m) => m.type),
    ['pcm', 'flush', 'flush'],
  )
  scope.currentFrame = 5760
  ctx.currentTime = 0.12
  push(960, 0.5)
  drainWorklet()
  push(960, 0)
  drainUI()
  assert.equal(messages.length - start, 3)
  push(960, 0)
  drainUI()
  const silence = messages.at(-1)
  assert.ok(Buffer.from(silence.pcm, 'base64').every((n) => n === 0))
  assert.equal(silence.at - messages[start].at, 140)
  // All eight slots must be usable again, including those held by discarded packets.
  drainWorklet()
  for (let i = 0; i < 8; i++) {
    scope.currentFrame = 8640 + i * 1920
    push(1920, 0.25)
  }
  ctx.currentTime = 0.5
  drainUI()
  const resumed = messages.slice(start + 4)
  assert.equal(resumed.length, 8)
  for (const [i, m] of resumed.entries()) {
    assert.equal(m.seq, silence.seq + i + 1)
    assert.equal(m.at, silence.at + (i + 1) * 40)
    const samples = Buffer.from(m.pcm, 'base64')
    assert.equal(samples.readInt16LE(), 8192)
    assert.equal(samples.readInt16LE(2), -8192)
  }
})

test('Direct video follows native render lead while preserving user offsets', () => {
  for (const buffer of [0, 50, 500, 1500, 5000]) {
    for (const audio of [0, 50, 750, 2000]) {
      for (const video of [0, 50, 400, 2000]) {
        for (const lead of [0, 200, 1200, 1500]) {
          const delay = playoutDelay({ buffer, audio, video })
          assert.equal(nativeVideoDelay(delay, lead) - Math.max(lead, delay.audio), video - audio)
        }
      }
    }
  }
})

test('Companion sound with a 1 s output advance also leaves headroom for relay video', () => {
  for (const lead of [0, 200, 1200, 1350, 1450, 1500]) {
    for (const buffer of [0, 50, 150, 5000]) {
      for (const audio of [0, 50, 2000]) {
        const delay = playoutDelay({ buffer, audio, video: 2000 })
        const extra = relayReserve(delay.audio, lead)
        assert.equal(extra, Math.max(0, lead + 100 - 1500 - delay.audio))
        assert.ok(delay.audio + extra + 1500 - lead >= 100)
        assert.ok(delay.video + extra <= 7000)
        assert.equal(delay.video + extra - (delay.audio + extra), 2000 - audio)
      }
    }
  }
})

for (const [leadMs, delayMs] of [
  [200, -1000],
  [1200, 0],
  [1200, -1000],
]) {
  test('100/100 live frames scheduled, lead=' + leadMs + ', delay=' + delayMs, async () => {
    ready(leadMs)
    const ctx = mockContext()
    let now = 10000
    let error
    const engine = new LiveEngine({
      now: () => now,
      platform: { createContext: () => ctx },
      onFrame() {},
      onEnded() {},
      onError: (message) => {
        error = message
      },
    })
    try {
      engine.setDelay(delayMs)
      await engine.listen('a')
      await next()
      assert.ok(messages.some((m) => m.type === 'open' && m.id === 'live'))
      packet({ type: 'active', id: 'live' })
      const pcm = new Uint8Array(7680).fill(1)
      for (let n = 0; n < 100; n++, now += 40) {
        ctx.currentTime = n * 0.04
        engine.receive('a', now + 1500, pcm)
      }
      assert.equal(error, undefined)
      assert.equal(ctx.count, 100)
    } finally {
      engine.dispose()
    }
  })
}

test('Local pause gates all active buses, closes none and clears after disposal', async () => {
  ready(200)
  const prev = messages.length
  const a = new PlaybackOutput(mockContext(), undefined, 'playlist')
  const b = new PlaybackOutput(mockContext(), undefined, 'live')
  try {
    await next()
    for (const id of ['playlist', 'live']) packet({ type: 'active', id })
    assert.equal(sinkStatus(), 'active')
    packet({ type: 'action', action: 'pause' })
    assert.equal(playbackPaused(), true)
    assert.deepEqual([a.destination.gain.value, b.destination.gain.value], [0, 0])
    assert.equal(messages.slice(prev).filter((m) => m.type === 'close').length, 0)
    resumeLocalPlayback()
    assert.equal(playbackPaused(), false)
    assert.deepEqual([a.destination.gain.value, b.destination.gain.value], [1, 1])
    packet({ type: 'action', action: 'pause' })
  } finally {
    a.dispose()
    b.dispose()
  }
  assert.equal(playbackPaused(), false)
  assert.equal(sinkStatus(), 'idle')
  assert.equal(messages.slice(prev).filter((m) => m.type === 'close').length, 2)
})

test('Windows releases the native playlist output on room pause and restarts it on resume', async () => {
  ready(200)
  const prev = messages.length
  const ctx = mockContext()
  const player = new SyncPlayer({
    createContext: () => ctx,
    load: async () => new ArrayBuffer(4),
    onChange() {},
    clock: new RoomClock(() => 3500),
  })
  try {
    const snapshot = { trackId: 'file', durationMs: 20000, positionMs: 0, anchorMs: 2500 }
    player.sync({ ...snapshot, running: true, revision: 1 })
    await player.enable()
    await next()
    packet({ type: 'active', id: 'playlist' })
    player.sync({ ...snapshot, running: false, revision: 2, positionMs: 1000 })
    await next()
    player.sync({ ...snapshot, running: true, revision: 3, positionMs: 1000, anchorMs: 5000 })
    await next()
    const ops = messages
      .slice(prev)
      .filter((m) => m.id === 'playlist')
      .map((m) => m.type)
    assert.deepEqual(ops, ['open', 'close', 'open'])
  } finally {
    player.dispose()
  }
})

test('A local pause survives a room pause or reconnect, and is reasserted when outputs change', async () => {
  ready(200)
  const out = new PlaybackOutput(mockContext(), undefined, 'playlist')
  try {
    await next()
    packet({ type: 'active', id: 'playlist' })
    packet({ type: 'action', action: 'pause' })
    out.setPlaying(false, true)
    assert.equal(playbackPaused(), true)
    assert.equal(out.destination.gain.value, 0)
    out.setPlaying(true)
    await next()
    packet({ type: 'active', id: 'playlist' })
    assert.equal(playbackPaused(), true)
    assert.equal(out.destination.gain.value, 0)
    assert.equal(messages.at(-1).action, 'pause')
    ready(450)
    await next()
    packet({ type: 'active', id: 'playlist' })
    assert.equal(messages.at(-1).action, 'pause')
    assert.equal(out.destination.gain.value, 0)
    resumeLocalPlayback()
    assert.equal(out.destination.gain.value, 1)
    out.setPlaying(false, true)
    packet({ type: 'action', action: 'pause' })
    out.setPlaying(true)
    assert.equal(out.destination.gain.value, 0)
    assert.equal(playbackPaused(), true)
  } finally {
    out.dispose()
  }
  assert.equal(playbackPaused(), false)
})
