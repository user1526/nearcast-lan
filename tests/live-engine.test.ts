import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { LiveController } from '../client/live/controller.ts'
import { LiveEngine } from '../client/live/engine.ts'
import { browserLivePlatform, type LivePlatform } from '../client/live/runtime.ts'
import { LiveRoom } from '../server/live.ts'
import type { Command, Member } from '../shared/protocol.ts'
import {
  LIVE_BYTES,
  LIVE_BURST_FRAMES,
  LIVE_BURST_MS,
  LIVE_FRAMES,
  LIVE_RATE,
  LIVE_FRAME_MS,
  LIVE_LEAD_MS,
  encodeLiveFrame,
  decodeLiveFrame,
} from '../shared/live.ts'

class Track {
  enabled = true
  muted = false
  readyState = 'live'
  surface?: string
  onended?: () => void
  onmute?: () => void
  onunmute?: () => void
  getSettings() {
    return { displaySurface: this.surface }
  }
  stop() {
    this.readyState = 'ended'
  }
}

function display(surface = 'browser', withAudio = true) {
  const audio = new Track()
  const video = new Track()
  video.surface = surface
  const audioTracks = withAudio ? [audio] : []
  const stream = {
    getAudioTracks: () => audioTracks,
    getVideoTracks: () => [video],
    getTracks: () => [video, ...audioTracks],
  } as unknown as MediaStream
  return { stream, audio, video }
}

class NodeStub {
  target?: unknown
  connect(node: unknown) {
    this.target = node
  }
  disconnect() {
    this.target = undefined
  }
}
class Processor extends NodeStub {
  onprocessorerror?: () => void
  messages: unknown[] = []
  closed = false
  port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onmessageerror: null,
    postMessage: (data: unknown) => this.messages.push(data),
    close: () => {
      this.closed = true
    },
  }
  send(at: number, epoch = 0) {
    this.port.onmessage?.({ data: { at, epoch, pcm: new Uint8Array(LIVE_BYTES).fill(11) } })
  }
}
class Source extends NodeStub {
  stopped = false
  when = -1
  offset = -1
  buffer!: AudioBuffer
  onended?: () => void
  playbackRate = { value: 1 }
  start(when: number, offset: number) {
    this.when = when
    this.offset = offset
  }
  stop() {
    this.stopped = true
  }
}
class Context {
  sampleRate = LIVE_RATE
  currentTime = 3
  baseLatency = 0.004
  outputLatency = 0.006
  state = 'running'
  destination = {}
  onstatechange?: () => void
  sources: Source[] = []
  input = new NodeStub()
  worklet = new Processor()
  volume: number[] = []
  audioWorklet = {
    addModule: async (path: string) => {
      assert.equal(path, '/live-processor.js')
    },
  }
  createMediaStreamSource() {
    return this.input
  }
  createBuffer(channels: number, frames: number, rate: number) {
    assert.deepEqual([channels, frames, rate], [2, 1920, 48000])
    const data = [new Float32Array(frames), new Float32Array(frames)]
    return { getChannelData: (i: number) => data[i]! }
  }
  createGain() {
    return Object.assign(new NodeStub(), {
      gain: { value: 1, setTargetAtTime: (value: number) => this.volume.push(value) },
    })
  }
  createBufferSource() {
    const source = new Source()
    this.sources.push(source)
    return source
  }
  // A single stream schedules a bounded group of nodes. Web Audio calls
  // onended even if no further packet arrives to advance the render queue.
  renderUntil(time: number, inspect: (source: Source) => void) {
    while (this.sources.length) {
      assert.ok(this.sources.length <= 20, '单路预排节点超出上限')
      const source = this.sources[0]!
      const end = source.when + (LIVE_FRAME_MS / 1000 - source.offset) / source.playbackRate.value
      if (end > time) break
      this.sources.shift()
      assert.equal(source.stopped, false)
      assert.ok(source.onended)
      this.currentTime = end
      inspect(source)
      source.onended()
      assert.equal(source.target, undefined)
    }
    if (Number.isFinite(time)) this.currentTime = time
  }
  resume = async (): Promise<void> => {}
  async close() {
    this.state = 'closed'
  }
}

function setup() {
  const clock = { now: 10000 }
  const contexts: Context[] = []
  const displays: ReturnType<typeof display>[] = []
  const recordings: Array<[string, number]> = []
  const ended: string[] = []
  const errors: string[] = []
  const onlyAudio: unknown[] = []
  const platform: LivePlatform = {
    canCapture: () => true,
    requestDisplay: async (options) => {
      assert.equal((options as { systemAudio?: string }).systemAudio, 'exclude')
      assert.equal((options as { windowAudio?: string }).windowAudio, 'window')
      assert.equal((options as { monitorTypeSurfaces?: string }).monitorTypeSurfaces, 'exclude')
      assert.equal(
        (options.audio as { suppressLocalAudioPlayback?: boolean }).suppressLocalAudioPlayback,
        true,
      )
      return displays.shift()!.stream
    },
    createContext: () => {
      const context = new Context()
      contexts.push(context)
      return context as unknown as AudioContext
    },
    audioOnly: (track) => {
      onlyAudio.push(track)
      return {} as MediaStream
    },
    createProcessor: (context, name, options) => {
      assert.equal(name, 'nearcast-live-pcm')
      assert.equal(options.processorOptions.frames, 1920)
      return (context as unknown as Context).worklet as unknown as AudioWorkletNode
    },
  }
  const engine = new LiveEngine({
    platform,
    now: () => clock.now,
    onEnded: (id) => ended.push(id),
    onError: (message) => errors.push(message),
    onFrame: (id, pcm) => recordings.push([id, pcm[0]!]),
  })
  return { engine, clock, contexts, displays, ended, errors, onlyAudio, recordings, platform }
}

function closeTo(value: number, expected: number) {
  assert.ok(Math.abs(value - expected) < 0.000001, `${value} !== ${expected}`)
}
const zero = new Uint8Array(LIVE_BYTES)

async function subscribed(t: TestContext, ids = ['a']) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const contexts: Context[] = []
  t.mock.method(browserLivePlatform, 'createContext', () => {
    const context = new Context()
    contexts.push(context)
    return context as unknown as AudioContext
  })
  const commands: Command[] = []
  const errors: string[] = []
  const live = new LiveController({
    now: () => Date.now(),
    binary: () => assert.fail('恢复收听不能发起采集'),
    error: (message) => errors.push(message),
    send(command) {
      commands.push(command)
      return true
    },
  })
  t.after(() => live.dispose())
  const observe = (...active: string[]) =>
    live.observe(
      ids.map((id) => ({
        id,
        ownerId: 'publisher',
        label: id,
        source: 'app',
        listeners: active.includes(id) ? ['self'] : [],
      })),
      'self',
    )
  observe()
  for (const id of ids) await live.listen(id)
  observe(...ids)
  for (const id of ids) assert.equal(live.receiving(id), 'active')
  return { live, observe, contexts, commands, errors, timers: t.mock.timers }
}

test('实时收听从首次断线起只保留两分钟，连续重试不能延长或重开过期输出', async (t) => {
  const { live, observe, contexts, commands, errors, timers } = await subscribed(t, ['a', 'b'])
  live.suspend(0)
  timers.tick(60_000)
  observe()
  live.reconnect(40)
  assert.equal(live.receiving('a'), 'sent')
  live.suspend(40)
  timers.tick(50_000)
  live.suspend()
  timers.tick(9999)
  assert.equal(live.receiving('a'), 'opening')
  assert.equal(contexts[0]!.state, 'running')
  timers.tick(1)
  assert.equal(live.receiving('a'), undefined)
  assert.equal(live.receiving('b'), undefined)
  assert.equal(contexts[0]!.state, 'closed')
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /重新收听/)
  observe()
  live.reconnect(0)
  timers.tick(900_000)
  assert.equal(commands.length, 4)
  assert.equal(errors.length, 1)
  assert.equal(contexts.length, 1)
})

test('实时重连仅取消已确认声道的期限，同时到期的未确认订阅只撤销一次', async (t) => {
  const { live, observe, contexts, commands, errors, timers } = await subscribed(t, ['a', 'b'])
  live.suspend(0)
  timers.tick(118_000)
  observe()
  live.reconnect(0)
  observe('a')
  timers.tick(2000)
  assert.equal(live.receiving('a'), 'active')
  assert.equal(live.receiving('b'), undefined)
  assert.deepEqual(commands.at(-1), { type: 'live.listen', id: 'b', enabled: false })
  timers.tick(240_000)
  assert.equal(contexts[0]!.state, 'running', '已确认但没有声音的节目不能被超时关闭')
  assert.equal(errors.length, 1)
  assert.equal(commands.length, 5)
  live.suspend(0)
  timers.tick(119_999)
  assert.equal(live.receiving('a'), 'opening')
  timers.tick(1)
  assert.equal(contexts[0]!.state, 'closed')
  assert.equal(errors.length, 2)
})

test('WebView 冻结期间计时器延迟，过期后的确认不能恢复声音', async (t) => {
  const { live, observe, contexts, timers, commands, errors } = await subscribed(t)
  live.suspend(0)
  timers.tick(119_000)
  observe()
  live.reconnect(0)
  timers.setTime(Date.now() + 2000)
  observe('a')
  assert.equal(live.receiving('a'), undefined)
  assert.equal(contexts[0]!.state, 'closed')
  assert.deepEqual(commands.at(-1), { type: 'live.listen', id: 'a', enabled: false })
  timers.tick(10_000)
  assert.equal(errors.length, 1)
})

test('断线后退出、主动取消、拒绝和声源消失都会清除等待，不影响再次手动收听', async (t) => {
  const { live, observe, contexts, timers, errors } = await subscribed(t)
  for (const stop of [
    () => live.unlisten('a'),
    () => live.reset(),
    () => live.reject('a', 'live.listen'),
    () => live.observe([], 'self'),
  ]) {
    live.suspend(0)
    stop()
    assert.equal(contexts.at(-1)!.state, 'closed')
    observe()
    await live.listen('a')
    observe('a')
    timers.tick(121_000)
    assert.equal(contexts.at(-1)!.state, 'running')
    assert.equal(live.receiving('a'), 'active')
    assert.deepEqual(errors, [])
  }
})

test('采集仅保留单个应用音轨。并行来源、静音边界和外部停止相互独立', async () => {
  const { engine, contexts, displays, onlyAudio, ended, errors, recordings } = setup()
  const a = display()
  const b = display('window')
  displays.push(a, b)
  const opening = engine.capture('a')
  assert.equal(displays.length, 1, '选择器须在手势内立即启动')
  await Promise.all([opening, engine.capture('b')])
  await assert.rejects(engine.capture('b'), /已打开/)
  assert.equal(a.video.readyState, 'ended')
  assert.equal(b.video.readyState, 'ended')
  assert.deepEqual(onlyAudio, [a.audio, b.audio])
  const first = contexts[0]!.worklet
  const second = contexts[1]!.worklet
  first.send(3)
  first.send(2.6)
  a.audio.muted = true
  a.audio.onmute!()
  first.send(3)
  first.send(3, 1)
  a.audio.muted = false
  a.audio.onunmute!()
  first.send(3, 1)
  first.send(3, 2)
  second.send(3)
  assert.deepEqual(recordings, [
    ['a', 11],
    ['a', 0],
    ['a', 11],
    ['b', 11],
  ])
  assert.equal(first.messages.filter((x) => x === 'ack').length, 6)
  const old = a.audio.onended!
  old()
  old()
  assert.equal(first.closed, true)
  assert.equal(a.audio.readyState, 'ended')
  assert.equal(contexts[0]!.state, 'closed')
  assert.equal(b.audio.readyState, 'live')
  assert.deepEqual(ended, ['a'])
  second.onprocessorerror!()
  assert.deepEqual(ended, ['a', 'b'])
  assert.equal(errors.length, 1)
  assert.equal(contexts[1]!.state, 'closed')
  engine.dispose()
})

test('拒绝整屏、未知共享类型、系统混音及无音轨，回收所有轨和上下文', async () => {
  const { engine, contexts, displays, onlyAudio } = setup()
  const invalidAudio = display()
  invalidAudio.audio.surface = 'monitor'
  const invalid = [display('monitor'), display(''), invalidAudio, display('browser', false)]
  for (const item of invalid) {
    displays.push(item)
    await assert.rejects(engine.capture('x'), /窗口|混音|音轨/)
    for (const track of item.stream.getTracks()) assert.equal(track.readyState, 'ended')
  }
  assert.equal(onlyAudio.length, 0)
  assert.ok(contexts.every((c) => c.state === 'closed'))
  engine.dispose()
})

test('停止和重置立即取消在途选择，旧选择器迟到的授权不会影响同名新来源', async () => {
  const { engine, platform, displays, contexts, ended } = setup()
  const old = display()
  const replacement = display()
  let choose!: (stream: MediaStream) => void
  const picker = new Promise<MediaStream>((resolve) => {
    choose = resolve
  })
  const select = platform.requestDisplay
  platform.requestDisplay = () => picker
  const opening = engine.capture('source')
  engine.reset()
  await assert.rejects(opening, { name: 'AbortError' })
  platform.requestDisplay = select
  displays.push(replacement)
  await engine.capture('source')
  choose(old.stream)
  await setImmediate()
  assert.equal(old.audio.readyState, 'ended')
  assert.equal(old.video.readyState, 'ended')
  assert.equal(replacement.audio.readyState, 'live')
  engine.stopCapture('source')
  assert.equal(replacement.audio.readyState, 'ended')
  assert.ok(contexts.every((c) => c.state === 'closed'))
  assert.deepEqual(ended, [])
  engine.dispose()
  assert.equal(engine.canCapture(), false)
  await assert.rejects(engine.capture('x'))
  await assert.rejects(engine.listen('x'))
})

test('局域网 HTTP 可独立收听，无需采集权限，按小端双声道转换并补偿输出延迟', async () => {
  const { engine, platform, contexts, errors } = setup()
  platform.canCapture = () => false
  await assert.rejects(engine.capture('x'))
  engine.receive('a', 10650, zero)
  assert.equal(contexts.length, 0)
  await Promise.all([engine.listen('a'), engine.listen('b'), engine.listen('a')])
  const context = contexts[0]!
  assert.equal(contexts.length, 1)
  const bytes = new Uint8Array(LIVE_BYTES + 7).subarray(7)
  bytes.set([0, 128, 255, 127, 0, 64, 0, 192])
  engine.receive('a', 10650, bytes)
  engine.receive('b', 10650, zero)
  const [a, b] = context.sources
  closeTo(a!.when, 3.64)
  closeTo(b!.when, 3.64)
  assert.notEqual(a!.target, b!.target)
  assert.deepEqual([...a!.buffer.getChannelData(0).slice(0, 2)], [-1, 0.5])
  assert.deepEqual([...a!.buffer.getChannelData(1).slice(0, 2)], [32767 / 32768, -0.5])
  engine.setVolume('b', -0.5)
  assert.equal((b!.target as GainNode).gain.value, 0, '首次静音必须立即生效')
  assert.deepEqual(context.volume, [])
  engine.setVolume('b', 2)
  engine.setVolume('b', 0.4)
  engine.setVolume('a', NaN)
  assert.deepEqual(context.volume, [1, 0.4])
  engine.stopListening('a')
  assert.ok(a!.stopped && !b!.stopped)
  assert.equal(context.state, 'running')
  engine.dispose()
  assert.equal(context.state, 'closed')
  assert.ok(b!.stopped)
  assert.deepEqual(errors, [])
})

test('安卓按 4360 帧成批更新音频时钟时不反复切断 40 ms 声音块，真正跳时仍要重排', async () => {
  const { engine, contexts, clock } = setup()
  try {
    await engine.listen('a')
    // Keep the target inside the rolling scheduling window for this per-packet check.
    engine.setDelay(-800)
    const c = contexts[0]!
    c.baseLatency = 4360 / 48000
    c.outputLatency = 0
    const count = 160
    for (let i = 0; i < count; i++) {
      const elapsed = i * 40 + (i === 0 ? 0 : i % 2 ? -5 : 5)
      clock.now = 10000 + elapsed
      c.currentTime = 3 + Math.floor(elapsed / (1000 * c.baseLatency)) * c.baseLatency
      engine.receive('a', 11500 + i * 40, zero)
    }
    assert.equal(c.sources.length, count, '连续接收只需为每块声音创建一个播放节点')
    for (let i = 1; i < count; i++) {
      const prev = c.sources[i - 1]!
      const current = c.sources[i]!
      assert.ok(!current.stopped)
      closeTo(current.offset, 0)
      closeTo(prev.when + 0.04 / prev.playbackRate.value, current.when)
    }
    const last = c.sources.at(-1)!
    clock.now += 450
    engine.receive('a', 11500 + count * 40, zero)
    assert.ok(last.stopped)
    assert.ok(c.sources.length > count + 1)
  } finally {
    engine.dispose()
  }
})

test('安卓大缓冲 · 默认与十秒窗口在成批更新的声卡时钟上无需定时器也能播完尾帧', async (t) => {
  for (const delay of [0, 8500]) {
    const { engine, contexts, clock, errors } = setup()
    t.after(() => engine.dispose())
    engine.setDelay(delay)
    await engine.listen('a')
    const c = contexts[0]!
    c.baseLatency = 4360 / 48000
    c.outputLatency = 0
    const count = 500
    let played = 0
    let next = 3 + (LIVE_LEAD_MS + delay) / 1000 - c.baseLatency
    const check = (source: Source) => {
      closeTo(source.when, next)
      closeTo(source.offset, 0)
      next += 0.04 / source.playbackRate.value
      played++
    }
    for (let i = 0; i < count; i++) {
      const elapsed = i * LIVE_FRAME_MS + (i === 0 ? 0 : i % 2 ? -5 : 5)
      clock.now = 10000 + elapsed
      c.renderUntil(3 + Math.floor(elapsed / (1000 * c.baseLatency)) * c.baseLatency, check)
      engine.receive('a', 11500 + i * LIVE_FRAME_MS, zero)
    }
    assert.ok(played + c.sources.length < count, '结束接收时应仍有尚未创建播放节点的声音')
    c.renderUntil(Infinity, check)
    assert.equal(played, count)
    assert.deepEqual(errors, [])
  }
})

test('安卓大缓冲 · 短暂停住后恢复时不清空队列，持续偏差仍重排', async () => {
  for (const recovered of [true, false]) {
    const { engine, contexts, clock } = setup()
    try {
      await engine.listen('a')
      const c = contexts[0]!
      c.baseLatency = 4360 / 48000
      c.outputLatency = 0
      for (let i = 0; i < 9; i++) {
        const elapsed = i * 40
        clock.now = 10000 + elapsed
        c.currentTime = 3 + (i < 5 ? 0 : elapsed - (recovered ? 0 : 160)) / 1000
        engine.receive('a', 11500 + elapsed, zero)
        if (i <= 6 || recovered) assert.equal(c.sources.length, Math.min(i + 1, 6))
      }
      assert.equal(c.sources[0]!.stopped, !recovered)
      if (!recovered) {
        const cancelled = c.sources.splice(0, 6)
        assert.ok(cancelled.every((source) => source.stopped))
      }
      let played = 0
      c.renderUntil(Infinity, () => played++)
      assert.equal(played, 9, '恢复或重排后每个音频块只播放一次')
    } finally {
      engine.dispose()
    }
  }
})

test('每 40 ms 的连续音频块平滑衔接，双向时钟小漂移只微调播放速率', async () => {
  const { engine, contexts, clock } = setup()
  await engine.listen('a')
  const context = contexts[0]!
  for (let index = 0; index < 120; index++) {
    const jitter = index % 2 ? 8 : -8
    context.currentTime = 3 + index * 0.04
    clock.now = 10000 + index * 40 + (index ? jitter : 0)
    engine.receive('a', 10650 + index * 40, zero)
    if (index) {
      const previous = context.sources[index - 1]!
      const next = context.sources[index]!
      closeTo(previous.when + 0.04 / previous.playbackRate.value, next.when)
      closeTo(next.offset, 0)
      assert.ok(Math.abs(next.playbackRate.value - 1) <= 0.00501)
    }
  }
  assert.equal(context.sources.length, 120)
  assert.ok(context.sources.some((s) => s.playbackRate.value < 1))
  assert.ok(context.sources.some((s) => s.playbackRate.value > 1))
  assert.ok(context.sources.filter((s) => s.target).length < 20)
  engine.dispose()
})

test('十分钟双端同播 · 连续十帧成批到达，快慢声卡、最小与最大补偿都不丢块或累计漂移', async (t) => {
  const start = 1_800_000_000_000
  let now = start
  t.mock.method(Date, 'now', () => now)
  const room = new LiveRoom()
  const id = '9732a7b9-71db-4be7-80af-08f6c6739a8b'
  const owner: Member = {
    id: 'sender',
    name: '电脑',
    kind: 'desktop',
    host: true,
    listening: false,
    readyFor: null,
  }
  room.change(owner, { type: 'live.publish', id, label: '连续测试', source: 'tab' }, now)
  const peers = [-1000, 8500].map((delay, i) => ({
    ...setup(),
    delay,
    speed: i ? 1.0002 : 0.9998,
    receiver: 'phone' + i,
    count: 0,
    played: 0,
    previousEnd: 0,
    largestError: 0,
  }))
  for (const p of peers) {
    p.engine.setDelay(p.delay)
    await p.engine.listen(id)
    assert.equal(p.engine.bufferMs(id), LIVE_LEAD_MS + p.delay)
    room.change(
      { ...owner, host: false, id: p.receiver },
      { type: 'live.listen', id, enabled: true },
      now,
    )
  }
  const render = (p: (typeof peers)[number], until: number) =>
    p.contexts[0]!.renderUntil(until, (source) => {
      const target = start + p.played * LIVE_FRAME_MS + LIVE_LEAD_MS
      assert.equal(source.buffer.getChannelData(0)[0]! * 32768, p.played)
      if (p.played) closeTo(source.when, p.previousEnd)
      p.played++
      closeTo(source.offset, 0)
      p.previousEnd = source.when + 0.04 / source.playbackRate.value
      const audibleAt = start + ((source.when - 3) / p.speed) * 1000 + 10
      p.largestError = Math.max(p.largestError, Math.abs(audibleAt - p.delay - target))
    })
  const total = 600_000 / LIVE_FRAME_MS
  const pcm = new Uint8Array(LIVE_BYTES)
  const marker = new DataView(pcm.buffer)
  for (let i = 0; i < total; i++) {
    // First frame anchors the clock. Subsequent bursts incur up to 360 ms
    // of uplink jitter, plus 30–39 ms on the downlink.
    const last = Math.min(total - 1, Math.ceil(i / 10) * 10)
    now = start + last * LIVE_FRAME_MS
    marker.setInt16(0, i, true)
    const packet = encodeLiveFrame({ id, pcm, sequence: i, playAt: 0 })
    room.forward(owner.id, packet, now, (to, bytes) => {
      const p = peers.find((peer) => peer.receiver === to)!
      const frame = decodeLiveFrame(bytes)!
      const target = start + i * LIVE_FRAME_MS + LIVE_LEAD_MS
      assert.equal(frame.playAt, target)
      assert.equal(frame.sequence, p.count++)
      p.clock.now = now + 30 + ((last / 10) % 10)
      render(p, 3 + ((p.clock.now - start) / 1000) * p.speed)
      p.engine.receive(id, frame.playAt, frame.pcm)
    })
  }
  for (const p of peers) {
    render(p, Infinity)
    assert.deepEqual(p.errors, [])
    assert.equal(p.count, total)
    assert.equal(p.played, total)
    assert.ok(p.largestError < 6, '最大软件时差 ' + p.largestError + ' ms')
    p.engine.dispose()
  }
})

test('开头的一批 18 块可连续排程，随后按主机每秒 1 ms 的时钟调整平滑跟随', async () => {
  const { engine, contexts, clock } = setup()
  await engine.listen('x')
  const context = contexts[0]!
  const initial = clock.now
  const total = LIVE_BURST_FRAMES + 500
  let previousEnd = 0
  let played = 0
  const targetAt = (i: number) => initial + LIVE_LEAD_MS + i * LIVE_FRAME_MS - Math.floor(i / 25)
  const check = (block: Source) => {
    if (played) closeTo(block.when, previousEnd)
    closeTo(block.offset, 0)
    previousEnd = block.when + 0.04 / block.playbackRate.value
    assert.ok(Math.abs(initial + 10 + (block.when - 3) * 1000 - targetAt(played)) < 6)
    played++
  }
  for (let i = 0; i < total; i++) {
    const elapsed = Math.max(0, i - LIVE_BURST_FRAMES + 1) * LIVE_FRAME_MS
    clock.now = initial + elapsed
    context.renderUntil(3 + elapsed / 1000, check)
    engine.receive('x', targetAt(i), zero)
  }
  context.renderUntil(Infinity, check)
  assert.equal(played, total)
  engine.dispose()
})

test('整块迟到、重复、乱序和畸形帧直接丢弃，部分迟到仅播剩余采样，异常未来块有界', async () => {
  const { engine, contexts } = setup()
  await engine.listen('x')
  const c = contexts[0]!
  for (const bad of [NaN, Infinity, 30000, 9970, 9000]) engine.receive('x', bad, zero)
  engine.receive('x', 10300, zero.subarray(1))
  assert.equal(c.sources.length, 0)
  engine.receive('x', 9990, zero)
  engine.receive('x', 9990, zero)
  engine.receive('x', 9980, zero)
  assert.equal(c.sources.length, 1)
  closeTo(c.sources[0]!.when, 3)
  closeTo(c.sources[0]!.offset, 0.02)
  for (let i = 0; i < 3000; i++) engine.receive('x', 10010 + i, zero)
  assert.ok(c.sources.length <= Math.ceil((LIVE_LEAD_MS + LIVE_BURST_MS + 240) / LIVE_FRAME_MS) + 2)
  engine.reset()
  assert.ok(c.sources.every((s) => s.stopped))
})

test('本机正负延迟立即重排已排程的块，时钟跳变时重新锚定，系统中断时保留订阅并清理过期队列', async () => {
  const { engine, contexts, clock, errors } = setup()
  await engine.listen('x')
  const c = contexts[0]!
  engine.receive('x', 11500, zero)
  engine.setDelay(9999)
  assert.equal(c.sources[0]!.stopped, true)
  closeTo(c.sources.at(-1)!.when, 12.99)
  engine.setDelay(-9999)
  closeTo(c.sources.at(-1)!.when, 3.49)
  clock.now += 100
  engine.receive('x', 11540, zero)
  closeTo(c.sources.at(-2)!.when, 3.39)
  closeTo(c.sources.at(-1)!.when, 3.43)
  c.state = 'suspended'
  c.onstatechange!()
  assert.equal(c.state, 'suspended')
  assert.ok(c.sources.every((s) => s.stopped))
  assert.equal(errors.length, 0)
  c.resume = async () => {
    c.state = 'running'
  }
  engine.wake()
  await setImmediate()
  engine.receive('x', 11620, zero)
  closeTo(c.sources.at(-1)!.when, 3.51)
  assert.equal(c.sources.at(-1)!.stopped, false)
  engine.dispose()
})

test('用户在浏览器解锁前停止或启动超时，不残留渲染和待处理操作', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine, platform } = setup()
  const c = new Context()
  c.resume = () => new Promise(() => {})
  platform.createContext = () => c as unknown as AudioContext
  const opening = engine.listen('a')
  engine.stopListening('a')
  await assert.rejects(opening, { name: 'AbortError' })
  assert.equal(c.state, 'closed')
  const stalled = engine.listen('b')
  t.mock.timers.tick(5000)
  await assert.rejects(stalled, /收听/)
  engine.dispose()
})

test('真实 Worklet 代码处理任意渲染分块、单双声道、静音切换与主线程积压上限', () => {
  type Post = { pcm: Uint8Array; epoch: number; at: number }
  type ProcessorStub = {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
    port: { onmessage(event: { data: unknown }): void }
  }
  const sent: Post[] = []
  let processor!: ProcessorStub
  const runtime = {
    currentTime: 1,
    sampleRate: LIVE_RATE,
    AudioWorkletProcessor: class {
      port = {
        postMessage: (packet: Post, transfers: ArrayBuffer[]) => {
          assert.equal(transfers[0], packet.pcm.buffer)
          sent.push(structuredClone(packet, { transfer: transfers }))
        },
      }
    },
    registerProcessor(name: string, implementation: new (options: unknown) => ProcessorStub) {
      assert.equal(name, 'nearcast-live-pcm')
      processor = new implementation({ processorOptions: { frames: LIVE_FRAMES } })
    },
  }
  runInNewContext(readFileSync('public/live-processor.js', 'utf8'), runtime)
  function feed(frames: number, left?: number, right?: number) {
    const input = [left, right]
      .filter((x): x is number => x !== undefined)
      .map((x) => new Float32Array(frames).fill(x))
    const silent = new Float32Array(frames)
    assert.equal(processor.process([input], [[silent]]), true)
    assert.ok(silent.every((x) => x === 0))
    runtime.currentTime += frames / LIVE_RATE
  }
  feed(127, -2, 2)
  feed(LIVE_FRAMES - 127, 0.25)
  const first = sent[0]!
  closeTo(first.at, 1.04)
  assert.equal(first.pcm.length, LIVE_BYTES)
  assert.deepEqual([...first.pcm.subarray(0, 4)], [0, 128, 255, 127])
  assert.deepEqual([...first.pcm.subarray(-4)], [0, 32, 0, 32])
  feed(128, 1)
  processor.port.onmessage({ data: { epoch: 1, muted: true } })
  feed(LIVE_FRAMES, 1)
  assert.equal(sent[1]!.epoch, 1)
  assert.ok(sent[1]!.pcm.every((x) => x === 0))
  processor.port.onmessage({ data: { epoch: 2, muted: false } })
  feed(LIVE_FRAMES * 7, 0.5)
  assert.equal(sent.length, 4)
  processor.port.onmessage({ data: 'ack' })
  feed(LIVE_FRAMES)
  assert.equal(sent.length, 5)
  assert.ok(sent[4]!.pcm.every((x) => x === 0))
})

test('中转配套声单独延后 5.5 秒，其他来源维持原来的时间和容量，归零释放原排程', async () => {
  const { engine, contexts } = setup()
  await engine.listen('paired')
  await engine.listen('unrelated')
  const context = contexts[0]!
  engine.setTrackDelay('paired', 5500)
  engine.receive('paired', 10650, zero)
  engine.receive('unrelated', 10650, zero)
  assert.equal(context.sources.length, 2)
  closeTo(context.sources[0]!.when - context.sources[1]!.when, 5.5)
  engine.setTrackDelay('paired', 0)
  assert.ok(context.sources[0]!.stopped)
  assert.ok(!context.sources[1]!.stopped)
  closeTo(context.sources[1]!.when, context.sources[2]!.when)
  engine.dispose()
})

test('应用声音与投屏校准隔离，零延迟的配套声也不继承应用声音偏移', async () => {
  const { engine, contexts } = setup()
  await engine.listen('paired')
  await engine.listen('other')
  const c = contexts[0]!
  engine.setTrackDelay('paired', 0)
  engine.setDelay(1000)
  for (const id of ['paired', 'other']) engine.receive(id, 11500, zero)
  closeTo(c.sources[0]!.when, 4.49)
  closeTo(c.sources[1]!.when, 5.49)
  engine.setDelay(-1000)
  assert.ok(!c.sources[0]!.stopped)
  assert.equal(engine.bufferMs('other'), 500)
  engine.setTrackDelay('paired', 7000)
  assert.equal(engine.bufferMs('paired'), 8500)
  closeTo(c.sources.at(-1)!.when, 11.49)
  engine.setTrackDelay('paired', 9999)
  assert.equal(engine.bufferMs('paired'), 10000)
  closeTo(c.sources.at(-1)!.when, 12.99)
  engine.setTrackDelay('paired', undefined)
  closeTo(c.sources.at(-1)!.when, 3.49)
  engine.dispose()
})
