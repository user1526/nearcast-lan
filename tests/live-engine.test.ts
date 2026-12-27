import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { LiveEngine } from '../client/live/engine.ts'
import type { LivePlatform } from '../client/live/runtime.ts'
import { LIVE_BYTES, LIVE_FRAMES, LIVE_RATE } from '../shared/live.ts'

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
      gain: { setTargetAtTime: (value: number) => this.volume.push(value) },
    })
  }
  createBufferSource() {
    const source = new Source()
    this.sources.push(source)
    return source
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
  engine.setVolume('b', 2)
  engine.setVolume('b', 0.4)
  engine.setVolume('a', NaN)
  assert.deepEqual(context.volume, [0, 1, 0.4])
  engine.stopListening('a')
  assert.ok(a!.stopped && !b!.stopped)
  assert.equal(context.state, 'running')
  engine.dispose()
  assert.equal(context.state, 'closed')
  assert.ok(b!.stopped)
  assert.deepEqual(errors, [])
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
  assert.ok(c.sources.length <= 37)
  engine.reset()
  assert.ok(c.sources.every((s) => s.stopped))
})

test('本机正负延迟立即重排已排程的块，时钟跳变时重新锚定，暂停系统音频时释放资源', async () => {
  const { engine, contexts, clock, errors } = setup()
  await engine.listen('x')
  const c = contexts[0]!
  engine.receive('x', 10650, zero)
  engine.setDelay(999)
  assert.equal(c.sources[0]!.stopped, true)
  closeTo(c.sources.at(-1)!.when, 4.14)
  engine.setDelay(-999)
  closeTo(c.sources.at(-1)!.when, 3.14)
  clock.now += 100
  engine.receive('x', 10690, zero)
  closeTo(c.sources.at(-2)!.when, 3.04)
  closeTo(c.sources.at(-1)!.when, 3.08)
  c.state = 'suspended'
  c.onstatechange!()
  assert.equal(c.state, 'closed')
  assert.ok(c.sources.every((s) => s.stopped))
  assert.equal(errors.length, 1)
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
