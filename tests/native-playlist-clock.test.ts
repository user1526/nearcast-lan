// In its own node --test worker, opt into the same feature switch as the EXE and APK.
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { AudioTimeline, AudioTrack } from '../shared/media.ts'
import type { PlayerOptions } from '../client/audio/player.ts'

Object.defineProperty(globalThis, '__NEARCAST_NATIVE_PREVIEW__', { value: true, configurable: true })
const { SyncPlayer } = await import('../client/audio/player.ts')
const { RoomClock } = await import('../client/audio/clock.ts')
const { trackAt } = await import('../client/audio/playlist-clock.ts')
const { advanceAudio } = await import('../server/timeline.ts')
const { trackEndAt } = await import('../shared/media.ts')

function start(durations: number[], changes: Partial<AudioTimeline> = {}): AudioTimeline {
  const playlist: AudioTrack[] = durations.map((durationMs, index) => ({
    durationMs,
    trackId: String.fromCharCode(97 + index),
  }))
  return {
    playlist,
    ...playlist[0]!,
    loop: 'off',
    running: true,
    anchorMs: 5400,
    positionMs: 0,
    revision: 1,
    ...changes,
  }
}

class SilentSource {
  buffer!: AudioBuffer & { id: string }
  onended?: () => void
  playbackRate = { setValueAtTime() {} }
  when = 0
  offset = 0
  until = 0
  stopped = false
  connect() {}
  disconnect() {}
  start(when: number, offset: number, duration: number) {
    this.when = when * 1000
    this.offset = offset * 1000
    this.until = (when + duration) * 1000
  }
  stop() {
    this.stopped = true
  }
}

async function setup(
  t: TestContext,
  delay: number,
  playlist = start([2000, 2000, 2000, 2000, 2000]),
  outputMs = 200,
  options: { sourceURL?: PlayerOptions['sourceURL']; native?: boolean; waitForClock?: boolean } = {},
) {
  let now = 0
  let room = playlist
  const clock = new RoomClock(() => now)
  const sources: SilentSource[] = []
  const loaded: string[] = []
  const context = {
    currentTime: 0,
    state: 'running',
    ...(options.native && {
      sampleRate: 48000,
      createChannelSplitter() {},
      createScriptProcessor: () => ({ connect() {}, disconnect() {} }),
    }),
    outputLatency: outputMs / 1000,
    baseLatency: 0,
    createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
    createBufferSource: () => {
      const node = new SilentSource()
      sources.push(node)
      return node
    },
    async decodeAudioData(data: ArrayBuffer) {
      const id = String.fromCharCode(new Uint8Array(data)[0]!)
      const duration = playlist.playlist!.find((s) => s.trackId === id)!.durationMs / 1000
      return { id, duration }
    },
    async close() {
      this.state = 'closed'
    },
  }
  const active = () => sources.filter((s) => !s.stopped)
  const player = new SyncPlayer({
    clock,
    createContext: () => context as unknown as AudioContext,
    sourceURL: options.sourceURL,
    waitForClock: options.waitForClock,
    load: async (id) => {
      loaded.push(id)
      return Uint8Array.of(id.charCodeAt(0)).buffer
    },
    onChange: () => {},
  })
  t.after(() => player.dispose())
  player.setDelay(delay)
  await player.enable()
  player.sync(room)
  await setImmediate()
  async function advance(until: number, hostUpdates = true) {
    while (now < until) {
      now = Math.min(until, now + 50)
      context.currentTime = now / 1000
      if (hostUpdates && room.running && now >= trackEndAt(room)) {
        room = advanceAudio(room, now)
        player.sync(room)
      }
      for (const source of active()) {
        if (source.until <= now + 1e-6) source.onended?.()
      }
      if (now % 250 === 0) {
        clock.reset()
        clock.observe(now, now, now, now)
      }
      await setImmediate()
      assert.ok(active().length <= 2, 'Only the current and next local files may be scheduled')
    }
  }
  return { player, advance, active, sources, loaded, snapshot: () => room }
}

for (const delay of [-5000, -3000, -50, 0, 50, 3000, 5000]) {
  test('原生播放列表 · 五首两秒短曲，补偿 ' + delay + ' ms 时首尾完整且只播放一次', async (t) => {
    const { advance, sources, loaded, active } = await setup(t, delay)
    await advance(21000)
    assert.deepEqual(loaded, ['a', 'b', 'c', 'd', 'e'])
    assert.deepEqual(
      sources.map((node) => node.buffer.id),
      loaded,
    )
    for (const [i, source] of sources.entries()) {
      assert.equal(source.offset, 0)
      assert.ok(Math.abs(source.when - (5400 + delay - 200 + 2000 * i)) < 1e-6)
      assert.ok(Math.abs(source.until - source.when - 2000) < 1e-6)
    }
    assert.equal(active().length, 0)
  })
}

test('原生播放列表 · 超出范围的补偿按前后各五秒限幅', async (t) => {
  for (const delay of [-9000, 9000]) {
    const { sources, player } = await setup(t, delay)
    assert.ok(Math.abs(sources[0]!.when - (5200 + Math.sign(delay) * 5000)) < 1e-6)
    player.disable()
  }
})

test('原生播放列表 · 按本地时刻切曲后仍尊重暂停、定位、手动跳转、删除、断线和过期消息', async (t) => {
  const { player, advance, snapshot, active } = await setup(t, -5000)
  await advance(4500)
  assert.equal(snapshot().trackId, 'a')
  assert.deepEqual(
    active().map((s) => s.buffer.id),
    ['c', 'd'],
  )
  const paused = { ...snapshot(), revision: 2, running: false, anchorMs: 4500 }
  player.sync(paused)
  await setImmediate()
  assert.equal(active().length, 0)
  player.sync(snapshot())
  assert.equal(active().length, 0)
  const seek = { ...snapshot(), revision: 3, anchorMs: 10100, positionMs: 900 }
  player.sync(seek)
  await setImmediate()
  assert.equal(active()[0]?.buffer.id, 'a')
  assert.equal(active()[0]?.offset, 900)
  const jump = { ...seek, revision: 4, anchorMs: 10200, positionMs: 0, trackId: 'd' }
  player.sync(jump)
  await setImmediate()
  assert.deepEqual(
    active().map((s) => s.buffer.id),
    ['d', 'e'],
  )
  player.sync({ ...jump, revision: 5, playlist: jump.playlist!.slice(0, 4) })
  assert.deepEqual(
    active().map((s) => s.buffer.id),
    ['d'],
  )
  player.suspend()
  assert.equal(active().length, 0)
  player.sync({ ...snapshot(), anchorMs: 10500 })
  await setImmediate()
  assert.deepEqual(
    active().map((s) => s.buffer.id),
    ['a', 'b'],
  )
})

test('原生播放列表 · 跨多首实时前后调节，未按主机当前曲号重播', async (t) => {
  const { player, advance, snapshot, active } = await setup(t, 5000)
  await advance(10500)
  assert.equal(snapshot().trackId, 'c')
  assert.equal(active()[0]?.buffer.id, 'a')
  player.setDelay(-3000)
  await setImmediate()
  assert.equal(active()[0]?.buffer.id, 'e')
  assert.ok(Math.abs(active()[0]!.offset - 300) < 1e-5)
  player.setDelay(0)
  await setImmediate()
  assert.equal(active()[0]?.buffer.id, 'c')
  player.setDelay(5000)
  await setImmediate()
  assert.equal(active()[0]?.buffer.id, 'a')
  assert.ok(Math.abs(active()[0]!.offset - 300) < 1e-5)
})

test('原生播放列表 · 超长睡眠、变长曲目和循环推演与权威时间线一致', () => {
  for (const loop of ['one', 'all', 'off'] as const) {
    const initial = start([250, 2000, 500, 3100], { positionMs: 90, loop })
    initial.playlist![1]!.segmented = true
    for (const now of [100, 5400, 5559, 5560, 5700, 7560, 8059, 8060, 9000, 12300, 100000050, 1e12]) {
      const expected = advanceAudio(initial, now)
      assert.deepEqual(trackAt(initial, now), { ...expected, revision: initial.revision })
    }
  }
})

test('原生播放列表 · 单曲与列表循环均只预载下一首且不断档', async (t) => {
  for (const loop of ['one', 'all'] as const) {
    for (const delay of [-5000, 5000]) {
      const initial = start([500, 1000, 250], { loop })
      const { advance, active, sources, player } = await setup(t, delay, initial)
      await advance(18000)
      assert.equal(active().length, 2)
      assert.ok(sources.length >= 12)
      for (let index = 1; index < sources.length; index++) {
        const source = sources[index]!
        assert.equal(source.offset, 0)
        assert.ok(Math.abs(source.when - sources[index - 1]!.until) < 1e-5)
        assert.equal(source.buffer.id, loop === 'one' ? 'a' : 'abc'[index % 3])
      }
      player.disable()
      assert.equal(active().length, 0)
    }
  }
})

test('原生播放列表 · 流式预载在本机切曲时直接接续，主机跨曲不重发请求', async (t) => {
  for (const delay of [-5000, 5000]) {
    const initial = start([2000, 2000, 2000, 2000, 2000])
    initial.playlist![1]!.segmented = true
    const requests: AbortSignal[] = []
    const { player, advance, loaded, snapshot } = await setup(t, delay, initial, 200, {
      sourceURL: (id, signal) => {
        assert.equal(id, 'b')
        requests.push(signal)
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }),
        )
      },
    })
    await advance(7250 + delay)
    assert.equal(snapshot().trackId, delay < 0 ? 'a' : 'd')
    assert.deepEqual(loaded, ['a', 'c'])
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.aborted, false)
    player.suspend()
    assert.equal(requests[0]!.aborted, true)
  }
})

test('原生播放列表 · 先等首次校时，之后即使暂时没有主机更新也能平滑切换', async (t) => {
  const { advance, loaded, sources } = await setup(t, -3000, undefined, 200, { waitForClock: true })
  assert.deepEqual(loaded, [])
  await advance(12500, false)
  assert.deepEqual(loaded, ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(
    sources.map((s) => s.buffer.id),
    loaded,
  )
  assert.ok(sources.every((s) => s.offset === 0))
})

test('原生播放列表 · 极短片段重复不会在主机更新前无限创建节点', async (t) => {
  const { advance, sources } = await setup(t, 0, start([1], { loop: 'one' }))
  await advance(6000, false)
  assert.equal(sources.length, 2)
})

test('原生播放列表 · 自然结束保留尾包到最后一个设备，主动停止立即清空', async (t) => {
  const { setupNative } = await import('../client/native.ts')
  const events: string[] = []
  let receive!: (e: { data: unknown }) => void
  const window = {
    get top() {
      return this
    },
    setTimeout() {},
    chrome: {
      webview: {
        addEventListener(_: string, cb: typeof receive) {
          receive = cb
        },
        postMessage(data: string) {
          const { type, id } = JSON.parse(data)
          if (type === 'open') {
            events.push(type)
            queueMicrotask(() => receive({ data: { v: 1, type: 'active', id } }))
          } else if (type === 'close') events.push(type)
        },
      },
    },
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
  })
  setupNative()
  receive({
    data: {
      v: 1,
      type: 'ready',
      platform: 'windows',
      enabled: true,
      leadMs: 200,
      outputs: 2,
      tailMs: 1000,
    },
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const immediate of [false, true]) {
    events.length = 0
    const { advance, player } = await setup(t, 0, start([2000]), 0, { native: true })
    await advance(7400)
    assert.deepEqual(events, ['open'])
    if (immediate) player.suspend(false)
    else {
      t.mock.timers.tick(1199)
      assert.deepEqual(events, ['open'])
      t.mock.timers.tick(101)
    }
    assert.deepEqual(events, ['open', 'close'])
    player.dispose()
  }
  events.length = 0
  const initial = start([2000, 2000])
  const { advance, player } = await setup(t, 0, initial, 0, { native: true })
  await advance(7250)
  assert.deepEqual(events, ['open'], 'A natural promotion keeps the PCM route open')
  const jump = { ...initial, anchorMs: 8500, positionMs: 500, revision: 2 }
  player.sync(jump)
  await setImmediate()
  assert.deepEqual(events, ['open', 'close', 'open'], 'A seek flushes stale queued PCM')
  player.sync({ ...jump, running: false, revision: 3 })
  assert.deepEqual(events, ['open', 'close', 'open', 'close'])
})
