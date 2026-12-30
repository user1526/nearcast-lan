import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  AUDIO_TRANSFER_TIMEOUT_MS,
  RoomClock,
  SyncPlayer,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
  probeStreamDuration,
  type AudioTimeline,
  type AudioTrack,
  type PlayerOptions,
  type PlayerStatus,
} from '../client/audio/index.ts'

function override(t: TestContext, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  })
}

class Element {
  duration = 1200
  preload = ''
  url = ''
  currentTime = 0
  playbackRate = 1
  seeking = false
  readyState = 0
  paused = true
  ended = false
  unloaded = false
  starts: number[] = []
  events: string[] = []
  error?: { code: number }
  onloadedmetadata?: () => void
  oncanplay?: () => void
  onplaying?: () => void
  onpause?: () => void
  onwaiting?: () => void
  onended?: () => void
  onerror?: () => void
  auto = true
  allowed = true

  set src(value: string) {
    this.url = value
    this.events.push(this.preload)
    if (value.startsWith('blob:')) this.duration = 3
    if (this.auto) queueMicrotask(() => this.ready())
  }
  ready() {
    this.readyState = 1
    this.onloadedmetadata?.()
    this.events.push(this.preload)
    this.readyState = 3
    this.oncanplay?.()
  }
  async play() {
    if (!this.allowed) throw new DOMException('blocked', 'NotAllowedError')
    this.starts.push(this.currentTime)
    this.paused = false
    this.onplaying?.()
  }
  pause() {
    this.paused = true
  }
  removeAttribute(key: string) {
    assert.equal(key, 'src')
    this.url = ''
  }
  load() {
    this.unloaded = true
  }
}

function mockMedia(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const elements: Element[] = []
  const behavior = { auto: true, duration: 1200, allowed: true }
  override(t, 'location', new URL('https://room.example/'))
  override(
    t,
    'Audio',
    class extends Element {
      constructor() {
        super()
        Object.assign(this, behavior)
        elements.push(this)
      }
    },
  )
  return { elements, behavior }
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

class Gain extends NodeStub {
  schedule: number[][] = []
  gain = {
    value: 1,
    setValueAtTime: (value: number, time: number) => this.schedule.push([value, time]),
    setTargetAtTime: (value: number) => {
      this.gain.value = value
    },
  }
}

class Source extends NodeStub {
  stopped = false
  starts: number[][] = []
  onended?: () => void
  playbackRate = { setValueAtTime() {} }
  start(...args: number[]) {
    this.starts.push(args)
  }
  stop() {
    this.stopped = true
  }
}

class Context {
  currentTime = 0
  baseLatency = 0
  outputLatency = 0
  state = 'running'
  sampleRate = 48_000
  destination = {}
  onstatechange?: () => void
  gains: Gain[] = []
  buffers: Source[] = []
  media = new Map<Element, NodeStub>()
  decoded = 0
  createGain() {
    const node = new Gain()
    this.gains.push(node)
    return node
  }
  createBufferSource() {
    const node = new Source()
    this.buffers.push(node)
    return node
  }
  async decodeAudioData() {
    this.decoded++
    return { duration: 3 }
  }
  createMediaElementSource(audio: Element) {
    assert.ok(!this.media.has(audio), '不可重复连接同一原生播放器')
    const source = new NodeStub()
    this.media.set(audio, source)
    return source
  }
  async close() {
    this.state = 'closed'
  }
}

const big: AudioTrack = { trackId: 'long', durationMs: 1200000, segmented: true }
const small: AudioTrack = { trackId: 'short', durationMs: 3000 }

function timeline(
  revision: number,
  first: AudioTrack = big,
  changes: Partial<AudioTimeline> = {},
): AudioTimeline {
  return { revision, ...first, positionMs: 0, anchorMs: 1000, running: true, ...changes }
}

function fixture(t: TestContext, options: Partial<PlayerOptions> = {}) {
  const { elements, behavior } = mockMedia(t)
  const context = new Context()
  const loaded: string[] = []
  const urls: { id: string; signal: AbortSignal }[] = []
  let now = 0
  const clock = new RoomClock(() => now)
  const statuses: PlayerStatus[] = []
  const player = new SyncPlayer({
    clock,
    createContext: () => context as unknown as AudioContext,
    load: async (id) => {
      loaded.push(id)
      return new ArrayBuffer(4)
    },
    sourceURL: async (id, signal) => {
      urls.push({ id, signal })
      return '/audio/' + id
    },
    onChange: (status) => statuses.push(status),
    ...options,
  })
  t.after(() => player.dispose())
  function move(ms: number) {
    const delta = ms - now
    now = ms
    context.currentTime = now / 1000
    t.mock.timers.tick(delta)
  }
  function correct() {
    clock.reset()
    clock.observe(now, now, now, now)
  }
  return {
    player,
    context,
    loaded,
    urls,
    elements,
    behavior,
    move,
    correct,
    status: () => statuses.at(-1)!,
  }
}

test('stream · metadata probe never decodes the file or reads a full ArrayBuffer and cleans object URLs', async (t) => {
  const { elements, behavior } = mockMedia(t)
  const revoke = t.mock.method(URL, 'revokeObjectURL')
  const file = new Blob(['silent'])
  const full = t.mock.method(file, 'arrayBuffer', async () => {
    throw new Error('unexpected')
  })
  assert.equal(await probeStreamDuration(file), 3000)
  assert.equal(full.mock.callCount(), 0)
  assert.equal(revoke.mock.callCount(), 1)
  assert.ok(elements[0]!.unloaded)
  assert.equal(elements[0]!.events[0], 'metadata')
  assert.equal(elements[0]!.starts.length, 0)
  behavior.duration = STREAM_AUDIO_MS / 1000
  assert.equal(await probeStreamDuration('/audio/test'), STREAM_AUDIO_MS)
  assert.equal(revoke.mock.callCount(), 1)
  behavior.duration += 0.01
  await assert.rejects(probeStreamDuration('/audio/test'), /时长/)
  await assert.rejects(probeStreamDuration('https://other.example/not-a-room'), /同源/)
  await assert.rejects(probeStreamDuration(new Blob()), /为空/)
  await assert.rejects(probeStreamDuration({ size: STREAM_AUDIO_BYTES + 1 } as Blob), /大小不能/)
  await assert.rejects(probeStreamDuration(file, AbortSignal.abort()), { name: 'AbortError' })
})

test('stream · metadata timeout and cancellation release the element and detach late events', async (t) => {
  const { elements, behavior } = mockMedia(t)
  behavior.auto = false
  const cancel = new AbortController()
  const pending = probeStreamDuration('/test', cancel.signal)
  cancel.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  const stalled = probeStreamDuration('/test')
  t.mock.timers.tick(10000)
  await assert.rejects(stalled, /超时/)
  for (const element of elements) {
    assert.ok(element.unloaded)
    assert.equal(element.onloadedmetadata, null)
    assert.equal(element.onerror, null)
  }
})

test('stream · opt in, prebuffer native data, compensate speaker latency, pause, seek, and reconnect', async (t) => {
  const { player, context, loaded, urls, elements, move, status } = fixture(t)
  context.baseLatency = 0.005
  context.outputLatency = 0.015
  player.setDelay(100)
  player.sync(timeline(1))
  assert.equal(urls.length, 0)
  await player.enable()
  await setImmediate()
  assert.equal(status().phase, 'scheduled')
  assert.equal(urls.length, 1)
  const audio = elements[0]!
  assert.deepEqual(audio.events, ['metadata', 'metadata'])
  assert.equal(audio.preload, 'metadata')
  assert.deepEqual(loaded, [])
  assert.equal(context.decoded, 0)
  const gate = context.gains[1]!
  assert.equal(context.media.get(audio)!.target, gate)
  assert.equal(gate.target, context.gains[0])
  assert.deepEqual(gate.schedule, [
    [1, 1.08],
    [0, 1201.08],
  ])
  player.setVolume(0.3)
  assert.equal(context.gains[0]!.gain.value, 0.3)
  move(1079)
  assert.deepEqual(audio.starts, [])
  move(1080)
  await setImmediate()
  assert.deepEqual(audio.starts, [0])
  player.sync(timeline(2, big, { positionMs: 640000, running: false }))
  assert.ok(audio.paused)
  assert.equal(gate.target, undefined)
  assert.equal(status().phase, 'ready')
  player.sync(timeline(3, big, { positionMs: 640000, anchorMs: 2000 }))
  move(2280)
  await setImmediate()
  assert.deepEqual(audio.starts, [0, 640.2])
  assert.equal(urls.length, 1)
  assert.equal(context.media.size, 1)
  player.suspend()
  assert.ok(audio.paused && audio.unloaded)
  assert.equal(context.state, 'running')
  move(4280)
  player.sync(timeline(3, big, { positionMs: 640000, anchorMs: 2000 }))
  await setImmediate()
  assert.deepEqual(elements[1]!.starts, [642.2])
  player.reset()
  assert.ok(elements[1]!.unloaded)
  assert.equal(context.state, 'closed')
})

test('stream · adding a large track leaves a small source intact, transfers the prepared player at the boundary', async (t) => {
  const { player, context, loaded, urls, elements, move, status } = fixture(t)
  await player.enable()
  player.sync(timeline(1, small))
  await setImmediate()
  const first = context.buffers[0]!
  player.sync(timeline(2, small, { playlist: [small, big] }))
  await setImmediate()
  assert.deepEqual(loaded, ['short'])
  assert.equal(urls.length, 1)
  assert.equal(context.decoded, 1)
  assert.equal(context.buffers.length, 1)
  assert.equal(first.stopped, false)
  assert.deepEqual(first.starts, [[1, 0, 3]])
  assert.equal(status().preload?.phase, 'scheduled')
  const native = elements.at(-1)!
  assert.deepEqual(context.gains[1]!.schedule[0], [1, 4])
  move(4000)
  await setImmediate()
  assert.deepEqual(native.starts, [0])
  player.sync(timeline(3, big, { playlist: [small, big], anchorMs: 4000 }))
  await setImmediate()
  assert.equal(first.stopped, true)
  assert.equal(native.paused, false)
  assert.equal(native.starts.length, 1)
  assert.equal(urls.length, 1)
  assert.equal(status().phase, 'playing')
})

test('stream · delayed large tail survives host promotion to a sample-scheduled small file', async (t) => {
  const { player, context, move, elements, status } = fixture(t)
  player.setDelay(500)
  await player.enable()
  player.sync(timeline(1, big, { positionMs: 1198000, playlist: [big, small] }))
  await setImmediate()
  const native = elements.find((e) => e.url.endsWith('long'))!
  assert.equal(status().preload?.phase, 'scheduled')
  assert.deepEqual(context.buffers[0]!.starts, [[3.5, 0, 3]])
  move(1500)
  await setImmediate()
  assert.deepEqual(native.starts, [1198])
  move(3000)
  player.sync(timeline(2, small, { anchorMs: 3000, playlist: [big, small] }))
  assert.equal(native.unloaded, false)
  assert.equal(native.paused, false)
  move(3500)
  assert.ok(native.unloaded && native.paused)
  assert.equal(context.buffers.length, 1)
  assert.equal(context.buffers[0]!.stopped, false)
})

test('stream · repeating a segmented track uses a second independent cursor and reuses the first on the following lap', async (t) => {
  const { player, context, urls, elements, move, correct } = fixture(t)
  await player.enable()
  player.sync(timeline(1, big, { positionMs: 1190000, loop: 'one' }))
  await setImmediate()
  const [first, second] = elements
  assert.equal(urls.length, 2)
  assert.equal(context.media.size, 2)
  move(1000)
  await setImmediate()
  assert.deepEqual(first!.starts, [1190])
  assert.equal(second!.starts.length, 0)
  move(11000)
  await setImmediate()
  player.sync(timeline(2, big, { anchorMs: 11000, loop: 'one' }))
  assert.deepEqual(second!.starts, [0])
  assert.equal(first!.paused, true)
  move(1192000)
  second!.currentTime = 1181
  correct()
  assert.equal(urls.length, 2)
  assert.equal(first!.currentTime, 0)
  assert.equal(context.media.size, 2)
  assert.deepEqual(context.gains.at(-1)!.schedule[0], [1, 1211])
  move(1211000)
  await setImmediate()
  assert.deepEqual(first!.starts, [1190, 0])
  assert.equal(second!.paused, true)
})

test('stream · in-place drift correction and stalled seeks never restart or duplicate media requests', async (t) => {
  const { player, elements, move, correct, urls, status } = fixture(t)
  await player.enable()
  player.sync(timeline(1))
  await setImmediate()
  move(1000)
  await setImmediate()
  const audio = elements[0]!
  move(2000)
  audio.currentTime = 1.025
  correct()
  assert.equal(status().driftMs, 25)
  assert.equal(audio.playbackRate, 0.995)
  move(3000)
  audio.currentTime = 1.5
  correct()
  assert.equal(audio.currentTime, 2)
  move(3250)
  audio.seeking = true
  audio.readyState = 1
  audio.onwaiting!()
  correct()
  assert.equal(status().phase, 'loading')
  assert.equal(audio.currentTime, 2)
  move(4500)
  audio.seeking = false
  audio.readyState = 3
  audio.onplaying!()
  correct()
  assert.equal(audio.currentTime, 3.5)
  assert.equal(urls.length, 1)
  assert.equal(audio.starts.length, 1)
  audio.onerror!()
  assert.equal(status().phase, 'error')
  assert.ok(audio.unloaded)
  await player.enable()
  await setImmediate()
  assert.equal(urls.length, 2)
  assert.deepEqual(elements[1]!.starts, [3.5])
})

test('stream · an in-flight preload becomes current once, catching up after a slow first range', async (t) => {
  const { player, elements, behavior, move, urls, status } = fixture(t)
  await player.enable()
  player.sync(timeline(1, small))
  await setImmediate()
  behavior.auto = false
  player.sync(timeline(2, small, { playlist: [small, big] }))
  await setImmediate()
  const audio = elements.at(-1)!
  assert.equal(status().preload?.phase, 'loading')
  move(4200)
  player.sync(timeline(3, big, { anchorMs: 4000, playlist: [small, big] }))
  assert.equal(status().phase, 'loading')
  move(4800)
  audio.ready()
  await setImmediate()
  assert.deepEqual(audio.starts, [0.8])
  assert.equal(urls.length, 1)
  assert.equal(urls[0]!.signal.aborted, false)
})

test('stream · stale URL requests and outstanding metadata release on replace, timeout, or dispose', async (t) => {
  const { player, elements, behavior, move, urls, status } = fixture(t)
  behavior.auto = false
  await player.enable()
  player.sync(timeline(1))
  await setImmediate()
  player.sync(timeline(2, { ...big, trackId: 'next' }))
  await setImmediate()
  assert.ok(urls[0]!.signal.aborted)
  assert.ok(elements[0]!.unloaded)
  elements[0]!.ready()
  move(AUDIO_TRANSFER_TIMEOUT_MS)
  await setImmediate()
  assert.ok(urls[1]!.signal.aborted)
  assert.ok(elements[1]!.unloaded)
  assert.match(status().error!, /超时/)
  await player.enable()
  await setImmediate()
  player.dispose()
  await setImmediate()
  assert.ok(urls[2]!.signal.aborted)
  assert.ok(elements[2]!.unloaded)
  assert.ok(elements.every((a) => a.starts.length === 0))
})

test('stream · blocked play and unsupported media fail without falling back to a whole-file download', async (t) => {
  const { player, elements, behavior, move, status, loaded } = fixture(t)
  await player.enable()
  behavior.allowed = false
  player.sync(timeline(1))
  await setImmediate()
  move(1000)
  await setImmediate()
  assert.match(status().error!, /允许声音/)
  assert.ok(elements[0]!.unloaded)
  behavior.allowed = true
  behavior.duration = Infinity
  await player.enable()
  await setImmediate()
  assert.match(status().error!, /时长/)
  assert.ok(elements[1]!.unloaded)
  assert.deepEqual(loaded, [])
})

test('stream · absent Range adapter is explicit and never invokes the small-file transport', async (t) => {
  const { player, loaded, status } = fixture(t, { sourceURL: undefined })
  await player.enable()
  player.sync(timeline(1))
  await setImmediate()
  assert.match(status().error!, /分段音频播放地址/)
  assert.deepEqual(loaded, [])
})

test('stream · recurring decoder delay is bounded, isolated stalls do not bias the next target', async (t) => {
  const { player, elements, move, correct, status } = fixture(t)
  await player.enable()
  player.sync(timeline(1))
  await setImmediate()
  move(1000)
  await setImmediate()
  const audio = elements[0]!
  move(1250)
  audio.currentTime = 0
  correct()
  assert.equal(audio.currentTime, 0, 'allow initial decoder warmup')
  move(2000)
  audio.currentTime = 0.7
  correct()
  assert.equal(audio.currentTime, 1, 'first seek is exact')
  move(2600)
  audio.currentTime = 1.3
  correct()
  assert.equal(audio.currentTime, 1.3, 'a pending correction gets time to settle')
  move(3000)
  audio.currentTime = 1.7
  correct()
  assert.equal(audio.currentTime, 2.3, 'second equal deficit predicts one seek cost')
  move(4000)
  audio.currentTime = 2.7
  correct()
  assert.equal(audio.currentTime, 3.35, 'compensation never exceeds 350ms')
  move(6800)
  audio.currentTime = 4
  correct()
  assert.equal(audio.currentTime, 5.8, 'an independent stall gets an exact seek')
  audio.paused = true
  audio.onpause!()
  assert.match(status().error!, /系统暂停/)
  assert.ok(audio.unloaded)
})

test('手机原生分段播放在锁屏时暂停，后台被拒后，回到前台按房间进度恢复', async (t) => {
  const page = { hidden: true }
  override(t, 'document', page)
  const { player, elements, move, status } = fixture(t)
  await player.enable()
  player.sync(timeline(1))
  await setImmediate()
  move(1000)
  await setImmediate()
  const audio = elements[0]!
  move(2250)
  audio.pause()
  audio.onpause!()
  await setImmediate()
  assert.deepEqual(audio.starts, [0, 1.25])
  move(4000)
  audio.allowed = false
  audio.pause()
  audio.onpause!()
  await setImmediate()
  assert.equal(audio.unloaded, false)
  assert.equal(status().error, null)
  move(52000)
  page.hidden = false
  audio.allowed = true
  player.wake()
  await setImmediate()
  assert.deepEqual(audio.starts, [0, 1.25, 51])
  player.disable()
  player.wake()
  assert.equal(audio.starts.length, 3)
  assert.ok(audio.unloaded)
})

test('stream · a metadata-only mobile browser can schedule after the bounded fallback', async (t) => {
  const { player, elements, move, behavior, status } = fixture(t)
  behavior.auto = false
  await player.enable()
  player.sync(timeline(1, big, { anchorMs: 3000 }))
  await setImmediate()
  const audio = elements[0]!
  audio.readyState = 1
  audio.onloadedmetadata!()
  move(1499)
  await setImmediate()
  assert.equal(status().phase, 'loading')
  move(1500)
  await setImmediate()
  assert.equal(status().phase, 'scheduled')
  assert.equal(audio.preload, 'metadata')
  assert.equal(audio.starts.length, 0)
  move(3000)
  await setImmediate()
  assert.deepEqual(audio.starts, [0])
  move(48000)
  await setImmediate()
  assert.match(status().error!, /缓冲超时/)
  assert.ok(audio.unloaded)
})

test('stream · paused, replaced and disposed voices ignore delayed play rejections', async (t) => {
  const { player, elements, move, status } = fixture(t)
  await player.enable()
  player.sync(timeline(1))
  await setImmediate()
  const audio = elements[0]!
  let fail!: (error: Error) => void
  audio.play = () =>
    new Promise<void>((_, reject) => {
      fail = reject
    })
  move(1000)
  player.sync(timeline(2, big, { running: false }))
  assert.ok(audio.paused)
  fail(new Error('superseded'))
  await setImmediate()
  assert.equal(status().phase, 'ready')
  assert.equal(status().error, null)
  player.sync(timeline(3, big, { anchorMs: 2000 }))
  move(2000)
  player.dispose()
  fail(new Error('disposed'))
  await setImmediate()
  assert.equal(status().error, null)
  assert.ok(audio.unloaded)
})
