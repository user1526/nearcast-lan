// Run in a separate Node test worker. The fake Android port reflects monitor
// state just like the app. No network, microphone or physical output is used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { LiveController } = await import('../client/live/controller.ts')
const { LivePlayout } = await import('../client/live/playout.ts')
const { setupNative } = await import('../client/native.ts')
const { LiveRoom } = await import('../server/live.ts')
const { fastLiveBuffer, liveDelayForOutput, LIVE_LEAD_MS } = await import('../shared/timing.ts')
const { decodeLiveFrame, encodeLiveFrame, LIVE_BYTES, LIVE_FRAME_MS } = await import('../shared/live.ts')

test('独立低延迟按路由选择下限，不改变直播时钟与普通收听下限', () => {
  for (const lead of [0, 120, 200, 250, 500, 1200, 1500]) {
    const floor = Math.max(300, lead + 100)
    assert.equal(fastLiveBuffer(lead), floor)
    assert.equal(fastLiveBuffer(lead, 50), floor + 50)
    assert.equal(fastLiveBuffer(lead, 1050), floor + 1050)
    assert.equal(fastLiveBuffer(lead, -1000), floor)
    assert.equal(fastLiveBuffer(lead, 10000), floor + 5000)
    assert.equal(LIVE_LEAD_MS + liveDelayForOutput(-LIVE_LEAD_MS, lead), Math.max(500, lead + 100))
  }
})

let receive
const native = []
const prefs = new Map()
let resume
class Output {
  destination = {}
  state = 'running'
  currentTime = 0
  slots = new Set()
  createGain() {
    return {
      connect() {},
      disconnect() {},
      gain: {
        value: 1,
        setTargetAtTime(value) {
          this.value = value
        },
      },
    }
  }
  createBuffer() {
    return { getChannelData: () => new Float32Array(1920) }
  }
  createBufferSource() {
    const slots = this.slots
    return {
      connect() {},
      disconnect() {
        slots.delete(this)
      },
      stop() {
        slots.delete(this)
      },
      playbackRate: {},
      start(when) {
        this.when = when
        slots.add(this)
      },
    }
  }
  async resume() {
    await resume
  }
  async close() {
    this.state = 'closed'
  }
}

// Prime with the first packet and one second at 25 Hz.
const epoch = 10000
const warmup = 1 + 1000 / LIVE_FRAME_MS
function relay(t) {
  // The server's rate limiter reads Date.now() independently of forward().
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const room = new LiveRoom()
  const owner = { id: randomUUID() }
  const listener = { id: randomUUID() }
  const id = randomUUID()
  const pcm = new Uint8Array(LIVE_BYTES)
  room.change(owner, { type: 'live.publish', id, source: 'app', label: 'test' }, epoch)
  room.change(listener, { type: 'live.listen', id, enabled: true }, epoch)
  return (sequence, elapsed = sequence * LIVE_FRAME_MS) => {
    t.mock.timers.tick(epoch + elapsed - Date.now())
    const packet = encodeLiveFrame({ id, sequence, playAt: 0, pcm })
    let frame
    room.forward(owner.id, packet, Date.now(), (to, data) => {
      assert.equal(to, listener.id)
      assert.equal(frame, undefined)
      frame = decodeLiveFrame(data)
    })
    assert.equal(frame?.sequence, sequence)
    return frame
  }
}

function verifyRecovery(t, gapAt) {
  const send = relay(t)
  const output = new Output()
  const lead = 200
  output.outputLatency = lead / 1000
  const audio = new LivePlayout(output)
  t.after(() => audio.dispose())
  const delay = fastLiveBuffer(lead) - LIVE_LEAD_MS
  const deadline = gapAt + 1200 / LIVE_FRAME_MS
  let previous
  for (let seq = 0; seq < deadline + 2000 / LIVE_FRAME_MS; seq++) {
    // No burst or sequence gap will make up the 13 lost capture periods.
    const elapsed = seq * LIVE_FRAME_MS + (seq >= gapAt ? 520 : 0)
    const { playAt, pcm } = send(seq, elapsed)
    output.currentTime = elapsed / 1000
    const before = Array.from(output.slots).at(-1)
    audio.push(playAt, pcm, Date.now(), delay)
    if (seq >= gapAt && seq < deadline) {
      previous = undefined
      continue
    }
    const slot = Array.from(output.slots).at(-1)
    const late = Date.now() + LIVE_LEAD_MS - playAt
    assert.ok(slot && slot !== before, '无法排程第 ' + seq + ' 包，当前包落后 ' + late + ' ms')
    if (previous) {
      assert.equal(playAt - previous.playAt, LIVE_FRAME_MS)
      assert.ok(Math.abs((slot.when - previous.when) * 1000 - LIVE_FRAME_MS) < 1e-6)
    }
    previous = { playAt, when: slot.when }
  }
}

test('采集中断 520 ms 后序号仍连续，低延迟收听在恢复上行 1.2 秒内重新排程并保持节拍', (t) => {
  verifyRecovery(t, warmup)
})

test('在校时窗口中途发生同样的采集中断，低延迟收听仍在恢复上行 1.2 秒内重新排程', (t) => {
  verifyRecovery(t, warmup + 7)
})

for (const gap of [360, 680]) {
  test('上行积压 ' + gap + ' ms 后一次补齐，保留原采样时间且后续不跳时', (t) => {
    const send = relay(t)
    for (let seq = 0; seq < 100; seq++) {
      const due = seq * LIVE_FRAME_MS
      const arrived = seq < warmup ? due : Math.max(due, warmup * LIVE_FRAME_MS + gap)
      assert.equal(send(seq, arrived).playAt, epoch + due + LIVE_LEAD_MS)
    }
  })
}

test('采集端已跳过 520 ms 对应的序号，主机不重复补偿', (t) => {
  const send = relay(t)
  for (let seq = 0; seq < 100; seq++) {
    if (seq >= warmup && seq < warmup + 520 / LIVE_FRAME_MS) continue
    assert.equal(send(seq).playAt, epoch + seq * LIVE_FRAME_MS + LIVE_LEAD_MS)
  }
})

globalThis.AudioContext = Output
globalThis.localStorage = {
  getItem: (key) => prefs.get(key) ?? null,
  setItem: (key, value) => prefs.set(key, value),
  removeItem: (key) => prefs.delete(key),
}
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'NearcastAndroid' },
  configurable: true,
})
globalThis.window = {
  addEventListener(type, listener) {
    if (type === 'message') receive = listener
  },
}
window.top = window
setupNative()
let monitored = []
const port = {
  postMessage(data) {
    const packet = JSON.parse(data)
    native.push(packet)
    if (packet.type === 'liveSources') report(monitored)
  },
}
receive({ source: null, isTrusted: true, data: 'nearcast.android', ports: [port] })
function ready(leadMs) {
  port.onmessage({ data: { v: 1, type: 'ready', platform: 'android', enabled: true, leadMs } })
}
function report(ids) {
  monitored = ids
  port.onmessage({ data: { v: 1, type: 'senderMonitor', ids } })
}
function fixture(t) {
  prefs.clear()
  native.length = 0
  ready(200)
  report([])
  const sent = []
  const live = new LiveController({
    now: () => 10000,
    error: assert.fail,
    binary: assert.fail,
    send: (message) => {
      sent.push(message)
      return true
    },
  })
  t.after(() => live.dispose())
  const sources = [0, 1, 2].map(() => ({
    id: randomUUID(),
    ownerId: randomUUID(),
    listeners: [],
    source: 'app',
    label: 'test',
  }))
  const self = randomUUID()
  const observe = (...ids) =>
    live.observe(
      sources.map((s) => ({ ...s, listeners: ids.includes(s.id) ? [self] : [] })),
      self,
    )
  observe()
  const reports = () => native.filter((p) => p.type === 'liveSources').map((p) => p.ids)
  const [a, b, c] = sources.map((s) => s.id)
  return { live, engine: live.engine, sources, observe, sent, reports, a, b, c }
}

test('首包、补偿和输出切换都遵守低延迟，画面伴音和本机回听沿用各自档位', async (t) => {
  const { live, engine, sources, observe, sent, a, b, c } = fixture(t)
  live.setDelay(3000 - LIVE_LEAD_MS)
  live.setScreenDelay(sources[1].ownerId, 4950 - LIVE_LEAD_MS)
  live.setFast(true)
  assert.equal(prefs.get('nearcast.native.live.fast'), '1')
  await live.listen(a)
  await live.listen(b)
  observe(a, b)
  await engine.listen(c, true)
  assert.deepEqual(
    sent.map((p) => p.bufferMs),
    [300, 4950],
  )
  const targets = () => [a, b, c].map((id) => engine.bufferMs(id))
  assert.deepEqual(targets(), [300, 4950, 3000])
  for (const id of [a, b, c]) engine.receive(id, 10000 + LIVE_LEAD_MS, new Uint8Array(LIVE_BYTES))
  const slots = () => Array.from(engine.output.slots).sort((p, q) => p.when - q.when)
  const [first, monitor, picture] = slots()
  assert.equal(first.when, 0.3)
  for (const adjustment of [50, 1050, 1000, 0]) {
    live.setFastDelay(adjustment)
    assert.deepEqual(targets(), [300 + adjustment, 4950, 3000])
    assert.ok(Math.abs(slots()[0].when * 1000 - (300 + adjustment)) < 1e-6)
    assert.equal(slots()[1], monitor)
    assert.equal(slots()[2], picture)
  }
  ready(1200)
  assert.deepEqual(targets(), [1300, 4950, 3000])
  live.setFastDelay(50)
  assert.deepEqual(targets(), [1350, 4950, 3000])
  live.setScreenDelay(undefined, 0)
  assert.deepEqual(targets(), [1350, 1350, 3000])
  live.setFast(false)
  assert.deepEqual(targets(), [3000, 3000, 3000])
  assert.equal(prefs.get('nearcast.native.live.fast'), '0')
})

test('手动停听保留同源音量和静音，换源或退出房间回到 80%', async (t) => {
  const { live, engine, observe, sources, a, b } = fixture(t)
  await live.listen(a)
  observe(a)
  for (const volume of [0.37, 0]) {
    live.setVolume(a, volume)
    live.unlisten(a)
    observe()
    await live.listen(a)
    observe(a)
    assert.equal(live.volume(a), volume)
    assert.equal(engine.listeners.get(a).audio.gain.gain.value, volume)
    assert.equal(live.volume(b), 0.8)
  }
  live.unlisten(a)
  sources[0].ownerId = randomUUID()
  observe()
  assert.equal(live.volume(a), 0.8)
  await live.listen(a)
  live.setVolume(a, 0)
  live.reset()
  assert.equal(live.volume(a), 0.8)
})

test('发送端抢先回听时，撤销订阅、禁止再次收听且相同通知不会回环', async (t) => {
  const { live, observe, sent, reports, a, b } = fixture(t)
  assert.deepEqual(reports(), [[]])
  await live.listen(a)
  await live.listen(b)
  observe(a, b)
  report([a])
  assert.equal(live.receiving(a), undefined)
  assert.equal(live.monitoredBySender(a), true)
  assert.equal(live.receiving(b), 'active')
  assert.deepEqual(sent.at(-1), { type: 'live.listen', id: a, enabled: false })
  const expected = [[], [a], [a, b].sort(), [b]]
  assert.deepEqual(reports(), expected)
  report([a])
  await live.listen(a)
  assert.deepEqual(reports(), expected)
  assert.equal(sent.length, 3)
  report([])
  await live.listen(a)
  assert.equal(live.receiving(a), 'sent')
  const beforeReset = reports().length
  live.reset()
  assert.equal(reports().length, beforeReset + 1)
  assert.deepEqual(reports().at(-1), [])
  const count = reports().length
  live.reset()
  assert.equal(reports().length, count)
})

test('待解锁的订阅也报告给发送端，迟到的取消不会误停新一代', async (t) => {
  const { live, reports, sent, a } = fixture(t)
  const pending = Promise.withResolvers()
  resume = pending.promise
  const task = live.listen(a)
  assert.deepEqual(reports().at(-1), [a])
  report([a])
  report([])
  resume = undefined
  await live.listen(a)
  pending.resolve()
  await task
  assert.equal(live.receiving(a), 'sent')
  assert.equal(sent.filter((p) => p.enabled).length, 1)
  assert.deepEqual(reports(), [[], [a], [], [a]])
})
