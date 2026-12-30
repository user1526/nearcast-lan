// Run with node --test tests/native-live-preview.mjs in its own Node worker.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after } from 'node:test'
import { setImmediate } from 'node:timers/promises'

const previousEdition = Object.getOwnPropertyDescriptor(globalThis, '__NEARCAST_NATIVE_PREVIEW__')
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
after(() => {
  if (previousEdition) Object.defineProperty(globalThis, '__NEARCAST_NATIVE_PREVIEW__', previousEdition)
  else Reflect.deleteProperty(globalThis, '__NEARCAST_NATIVE_PREVIEW__')
})
const { Nearcast } = await import('../client/controller.ts')
const { LivePlayout } = await import('../client/live/playout.ts')
const { LiveRoom } = await import('../server/live.ts')
const { stopped } = await import('../server/timeline.ts')
const { setupNative } = await import('../client/native.ts')
const {
  LIVE_BURST_FRAMES,
  LIVE_FRAME_MS,
  LIVE_BYTES,
  LIVE_FRAMES,
  LIVE_HISTORY_MS,
  LIVE_LEAD_MS,
  LIVE_RATE,
  decodeLiveFrame,
  encodeLiveFrame,
} = await import('../shared/live.ts')

function globals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
}

function audioNode() {
  return { connect() {}, disconnect() {}, gain: { setTargetAtTime() {} } }
}

// The scheduler starts real LivePlayout slots. Only Web Audio and its clock are simulated.
class Context {
  currentTime = 0
  baseLatency = 0
  outputLatency = 0
  sampleRate = LIVE_RATE
  state = 'running'
  destination = {}
  active = new Set()
  finished = []
  created = 0
  createGain = audioNode
  createChannelSplitter = audioNode
  createScriptProcessor() {
    return (this.script = audioNode())
  }
  createBuffer(channels, frames) {
    const data = Array.from({ length: channels }, () => new Float32Array(frames))
    return { getChannelData: (i) => data[i] }
  }
  createBufferSource() {
    this.created++
    const active = this.active
    return {
      playbackRate: {},
      connect() {},
      stop() {
        active.delete(this)
      },
      disconnect() {
        active.delete(this)
      },
      start(when, offset = 0) {
        this.when = when
        this.offset = offset
        this.end = when + (LIVE_FRAME_MS / 1000 - offset) / this.playbackRate.value
        this.marker = Math.round(this.buffer.getChannelData(0)[0] * 32768)
        active.add(this)
      },
    }
  }
  // Complete sources in render order even when the socket has stopped sending.
  // Disconnect/stop removes a source without pretending the listener heard it.
  advance(ms, batchMs = 0) {
    const end = ms / 1000
    for (let i = 0; i < 1000; i++) {
      let next
      for (const source of this.active)
        if (source.end <= end + 1e-8 && (!next || source.end < next.end)) next = source
      if (!next) {
        this.currentTime = end
        return
      }
      const callbackAt = batchMs
        ? (Math.ceil((next.end * 1000 - 1e-6) / batchMs) * batchMs) / 1000
        : next.end
      this.currentTime = Math.max(this.currentTime, Math.min(end, callbackAt))
      this.active.delete(next)
      this.finished.push(next.marker)
      next.onended?.()
    }
    assert.fail('过期播放节点重复排程')
  }
  async resume() {}
  async close() {
    this.state = 'closed'
  }
}

// Enter at the room-state boundary to avoid WebSockets, credentials, permission dialogs and clock probes.
function fixture(t) {
  const ctx = new Context()
  globals(t, {
    location: { href: 'http://127.0.0.1/' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    AudioContext: class {
      constructor() {
        return ctx
      }
    },
  })
  const client = new Nearcast()
  t.after(() => client.dispose())
  const viewer = randomUUID()
  const track = (centerMs) => ({
    id: randomUUID(),
    ownerId: randomUUID(),
    label: 'app',
    source: 'app',
    centerMs,
    listeners: [],
  })
  const a = track(1000),
    b = track(5000)
  const members = [viewer, a.ownerId, b.ownerId].map((id) => ({
    id,
    name: id.slice(0, 8),
    listening: false,
    readyFor: null,
  }))
  const room = {
    members,
    live: [a, b],
    screenOwnerId: b.ownerId,
    screenCenter: 5000,
    items: [],
    audio: stopped(),
    locked: false,
  }
  const sent = []
  client.send = (command) => {
    sent.push(command)
    return true
  }
  client.auth = { id: viewer }
  client.update({ phase: 'online', id: viewer })
  client.live.historyMs = LIVE_HISTORY_MS
  function state(...listening) {
    client.applyState({
      ...room,
      live: room.live.map((source) => ({
        ...source,
        listeners: listening.includes(source) ? [viewer] : [],
      })),
    })
  }
  state()
  const subscriptions = () => sent.filter((entry) => entry.type === 'live.listen' && entry.enabled)
  const target = (source) => client.live.engine.bufferMs(source.id)
  return { client, live: client.live, a, b, state, subscriptions, target, ctx }
}

test('伴音使用画面时间，退出观看后重新计算独立收听档位', async (t) => {
  const { client, live, a, b, state, target } = fixture(t)
  await live.listen(a.id)
  state(a)
  assert.equal(target(a), 1000)
  client.relayTiming(b.ownerId, 5000, 5000, true)
  await live.listen(b.id)
  state(a, b)
  assert.deepEqual([target(a), target(b)], [1000, 5000])
  client.relayTiming(b.ownerId, 5000, 4950, true)
  assert.deepEqual([target(a), target(b)], [1000, 4950])
  // Both tracks remain subscribed. No further room snapshot arrives for this local change.
  client.relayTiming(undefined)
  assert.deepEqual([target(a), target(b)], [3000, 3000])
  client.relayTiming(b.ownerId, 5000, 5000, true)
  assert.deepEqual([target(a), target(b)], [1000, 5000])
  assert.equal(live.receiving(a.id), 'active')
  assert.equal(live.receiving(b.id), 'active')
})

test('迟加入的第一条订阅即申请选中音源的 5 秒历史', async (t) => {
  const { client, live, b, state, subscriptions, target } = fixture(t)
  assert.equal(client.snapshot().liveCenter, 3000)
  await live.listen(b.id)
  assert.equal(live.receiving(b.id), 'sent')
  assert.deepEqual(subscriptions(), [{ type: 'live.listen', id: b.id, enabled: true, bufferMs: 5000 }])
  state(b)
  assert.equal(live.receiving(b.id), 'active')
  assert.equal(target(b), 5000)
  assert.equal(subscriptions().length, 1)
})

test('开头 18 包同时到达后，10 秒回拨和服务器回填仍包含最早可播帧', (t) => {
  assert.equal(LIVE_BURST_FRAMES, 18)
  assert.equal(LIVE_HISTORY_MS, 10000)
  const ctx = new Context()
  const output = new LivePlayout(ctx)
  t.after(() => output.dispose())
  const origin = 100000
  let now = origin
  t.mock.method(Date, 'now', () => now)
  const server = new LiveRoom()
  const owner = { id: randomUUID() },
    viewer = { id: randomUUID() }
  const id = randomUUID()
  server.change(owner, { type: 'live.publish', source: 'app', id, label: 'demo' }, now)
  server.change(viewer, { type: 'live.listen', id, enabled: true }, now)
  const pcm = new Uint8Array(LIVE_BYTES)
  const frames = LIVE_BURST_FRAMES + (2 * LIVE_HISTORY_MS) / LIVE_FRAME_MS
  let received = 0
  for (let sequence = 0; sequence < frames; sequence++) {
    const elapsed = Math.max(0, sequence + 1 - LIVE_BURST_FRAMES) * LIVE_FRAME_MS
    now = origin + elapsed
    ctx.advance(elapsed)
    server.forward(owner.id, encodeLiveFrame({ id, sequence, pcm, playAt: 0 }), now, (_, packet) => {
      received++
      const frame = decodeLiveFrame(packet)
      output.push(frame.playAt, frame.pcm, now, 3000 - LIVE_LEAD_MS)
    })
  }
  assert.equal(received, frames)
  const stamps = []
  server.backfill(id, viewer.id, now, 10000, (_, at) => {
    stamps.push(at)
    return true
  })
  assert.ok(stamps[0] >= now - 10000 && stamps[0] <= now - 10000 + LIVE_FRAME_MS)
  assert.ok(stamps.at(-1) > now, '突发包的时间戳应超前于当前时间')
  assert.ok(stamps.length <= 10000 / LIVE_FRAME_MS + LIVE_BURST_FRAMES)
  output.retime(now, 10000 - LIVE_LEAD_MS, true)
  const first = Math.min(...Array.from(ctx.active, (source) => source.when))
  assert.ok(
    first >= ctx.currentTime && first <= ctx.currentTime + LIVE_FRAME_MS / 1000 + 1e-6,
    '回拨后应在一个音频包内出声，实际等待 ' + Math.round((first - ctx.currentTime) * 1000) + ' ms',
  )
  assert.ok(ctx.active.size <= 24)
  ctx.finished.length = 0
  ctx.advance(now - origin + 11000)
  assert.equal(ctx.finished.length, stamps.length)
  assert.equal(ctx.active.size, 0)
})

// The first sample identifies a decoded packet and its source without requiring speakers.
async function twoTracks(t, center, paired = false) {
  const f = fixture(t)
  const { client, live, a, b, state, ctx } = f
  let correction = 0
  const origin = 100000
  t.mock.method(client.clock, 'now', () => origin + ctx.currentTime * 1000 + correction)
  a.centerMs = b.centerMs = center
  if (!paired) b.ownerId = a.ownerId
  state()
  if (paired) client.relayTiming(b.ownerId, center, center, true)
  await live.listen(a.id)
  state(a)
  await live.listen(b.id)
  state(a, b)
  function frame(sequence, arrivalMs) {
    const before = correction
    if (arrivalMs !== undefined) correction = arrivalMs - ctx.currentTime * 1000
    const playAt = origin + sequence * LIVE_FRAME_MS + LIVE_LEAD_MS
    for (const source of [a, b]) {
      const pcm = new Uint8Array(LIVE_BYTES)
      new DataView(pcm.buffer).setInt16(0, (sequence + 1) * (source === a ? 1 : -1), true)
      live.receive(encodeLiveFrame({ id: source.id, sequence, playAt, pcm }).buffer)
    }
    correction = before
  }
  function feed(count) {
    for (let i = 0; i < count; i++) {
      ctx.advance(i * LIVE_FRAME_MS)
      frame(i)
    }
    ctx.advance(count * LIVE_FRAME_MS)
  }
  function calibrate(ms) {
    correction += ms
    live.calibrate(ms)
  }
  return { ...f, frame, feed, calibrate }
}

test('双路收听从 1 秒跟随到 5 秒，再逐次调至 10 秒，逐帧连续且单路节点有界', async (t) => {
  const { client, a, b, state, ctx, frame, subscriptions } = await twoTracks(t, 1000)
  let target = 1000
  for (let i = 0; i < 725; i++) {
    ctx.advance(i * LIVE_FRAME_MS)
    if (i === 300) {
      a.centerMs = b.centerMs = target = 5000
      state(a, b)
      assert.equal(client.snapshot().liveCenter, 5000)
    }
    if (i >= 450 && i <= 550 && i % 25 === 0) {
      target += 1000
      client.setLiveDelay(target - 5000)
    }
    frame(i)
    const active = [...ctx.active]
    const playing = active.filter((s) => s.when <= ctx.currentTime + 1e-7)
    const marker = i - target / LIVE_FRAME_MS + 1
    const heard = playing.map((source) => source.marker).sort((x, y) => x - y)
    assert.deepEqual(
      heard,
      marker > 0 ? [-marker, marker] : [],
      '音频位置错误，时间 ' + i * LIVE_FRAME_MS + ' ms，目标 ' + target + ' ms',
    )
    for (const sign of [-1, 1])
      assert.ok(
        active.filter((s) => Math.sign(s.marker) === sign).length <= 24,
        '单路原生节点过多，目标 ' + target + ' ms',
      )
  }
  assert.equal(target, 10000)
  assert.equal(subscriptions().length, 2)
  ctx.advance(29000)
  ctx.finished.length = 0
  // From this point onward the renderer has no packets or room clock events to drive it.
  ctx.advance(39100)
  for (const sign of [-1, 1]) {
    const heard = ctx.finished.filter((n) => Math.sign(n) === sign)
    assert.deepEqual(
      heard,
      Array.from({ length: 250 }, (_, i) => sign * (476 + i)),
    )
  }
  assert.equal(ctx.active.size, 0)
})

test('缓冲尚未到期就短暂断流，仅播放已授权的独立音频，丢弃失去画面的伴音', async (t) => {
  const { live, ctx, feed, frame } = await twoTracks(t, 5000, true)
  feed(75)
  assert.equal(ctx.finished.length, 0)
  live.suspend(0)
  frame(75) // Stale socket event after transport loss.
  ctx.advance(8100)
  assert.deepEqual(
    ctx.finished,
    Array.from({ length: 75 }, (_, i) => i + 1),
  )
  assert.equal(ctx.active.size, 0)
})

test('撤销和彻底断开后，旧结束回调和迟到的包均不能恢复被清除的声音', async (t) => {
  const { live, b, state, ctx, feed, frame } = await twoTracks(t, 5000)
  feed(200)
  ctx.finished.length = 0
  const callbacks = (sign) =>
    [...ctx.active]
      .filter((s) => Math.sign(s.marker) === sign)
      .map((s) => s.onended)
      .filter(Boolean)
  const first = callbacks(1)
  assert.ok(first.length > 0)
  state(b)
  for (const cb of first) cb()
  frame(200)
  ctx.advance(9000)
  assert.deepEqual(
    ctx.finished,
    Array.from({ length: 25 }, (_, i) => -(76 + i)),
  )
  const second = callbacks(-1)
  assert.ok(second.length > 0)
  live.suspend()
  for (const cb of second) cb()
  frame(201)
  ctx.advance(20000)
  assert.equal(ctx.finished.length, 25)
  assert.equal(ctx.active.size, 0)
})

test('自动校时只调整未来内容，保留前视范围以外的队列，已播包不重放', async (t) => {
  const { ctx, feed, calibrate } = await twoTracks(t, 5000)
  feed(250)
  ctx.advance(10020)
  assert.equal(ctx.finished.length, 250)
  calibrate(-120)
  for (const marker of [126, -126]) {
    const partial = [...ctx.active].find((s) => s.marker === marker)
    assert.ok(partial && Math.abs(partial.offset - 0.02) < 1e-6, '校时后须从本包已播放的 20 ms 继续')
  }
  ctx.advance(15300)
  for (const sign of [-1, 1]) {
    const heard = ctx.finished.filter((n) => Math.sign(n) === sign)
    assert.deepEqual(
      heard,
      Array.from({ length: 250 }, (_, i) => sign * (i + 1)),
    )
  }
  assert.equal(ctx.active.size, 0)
})

test('后台两路声音每 120 ms 成批收包和派发结束事件，避免反复重建长队列', async (t) => {
  const { ctx, frame } = await twoTracks(t, 5000)
  // The room clock advances continuously while the WebView clock advances in render bursts.
  ctx.baseLatency = 4360 / LIVE_RATE
  const burstMs = ctx.baseLatency * 1000
  for (let i = 0; i < 300; i += 3) {
    const arrivalMs = (i + 3) * LIVE_FRAME_MS
    ctx.advance(Math.floor(arrivalMs / burstMs) * burstMs, 120)
    frame(i, arrivalMs)
    frame(i + 1, arrivalMs)
    frame(i + 2, arrivalMs)
    assert.ok(ctx.active.size <= 48)
  }
  ctx.advance(17100, 120)
  for (const sign of [-1, 1]) {
    const heard = ctx.finished.filter((n) => Math.sign(n) === sign)
    assert.deepEqual(
      heard,
      Array.from({ length: 300 }, (_, i) => sign * (i + 1)),
    )
  }
  assert.ok(ctx.created <= 648, '稳定时间戳下不应反复重建已排程节点')
  assert.equal(ctx.active.size, 0)
})

test('移除一路仅清除 live 混音队列，保留另一路和原生播放会话', async (t) => {
  const messages = []
  let receive
  const webview = {
    addEventListener(_, fn) {
      receive = fn
    },
    postMessage(data) {
      const packet = JSON.parse(data)
      messages.push(packet)
      if (packet.type === 'open')
        queueMicrotask(() => receive({ data: { v: 1, id: packet.id, type: 'active' } }))
    },
  }
  globals(t, {
    window: {
      get top() {
        return this
      },
      chrome: { webview },
      setTimeout() {},
    },
  })
  setupNative()
  receive({
    data: {
      v: 1,
      type: 'ready',
      platform: 'windows',
      enabled: true,
      leadMs: 200,
      tailMs: 1000,
      outputs: 2,
    },
  })
  const { client, live, a, b, state, subscriptions, ctx } = fixture(t)
  a.centerMs = b.centerMs = 1000
  state()
  await live.listen(a.id)
  state(a)
  await live.listen(b.id)
  state(a, b)
  await setImmediate()
  function packet(source, sequence) {
    const pcm = new Uint8Array(LIVE_BYTES).fill(12)
    const playAt = Math.round(client.clock.now()) + LIVE_LEAD_MS - 500 + sequence * LIVE_FRAME_MS
    live.receive(encodeLiveFrame({ id: source.id, sequence, playAt, pcm }).buffer)
  }
  function render() {
    ctx.currentTime += LIVE_FRAME_MS / 1000
    ctx.script.onaudioprocess({
      inputBuffer: {
        length: LIVE_FRAMES,
        getChannelData: () => new Float32Array(LIVE_FRAMES).fill(0.3),
      },
    })
  }
  packet(a, 0)
  packet(b, 0)
  assert.equal(ctx.active.size, 2)
  render()
  assert.equal(messages.at(-1).type, 'pcm')
  messages.length = 0
  state(b)
  await setImmediate()
  assert.deepEqual(
    messages.map(({ type, id }) => [type, id]),
    [['flush', 'live']],
  )
  assert.equal(live.receiving(a.id), undefined)
  assert.equal(live.receiving(b.id), 'active')
  assert.equal(ctx.active.size, 1)
  packet(b, 1)
  assert.equal(ctx.active.size, 2)
  render()
  assert.equal(messages.at(-1).type, 'pcm')
  assert.equal(messages.at(-1).id, 'live')
  assert.equal(subscriptions().length, 2)
  live.unlisten(b.id)
  assert.equal(messages.at(-1).type, 'close')
  assert.equal(messages.at(-1).id, 'live')
})
