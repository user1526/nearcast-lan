import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  RoomClock,
  SyncPlayer,
  getNextTrack,
  trackEndAt,
  probeAudioDuration,
  MAX_AUDIO_BYTES,
  type AudioTimeline,
  type PlayerOptions,
  type PlayerStatus,
} from '../client/audio/index.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

function track(revision: number, changes: Partial<AudioTimeline> = {}): AudioTimeline {
  return {
    revision,
    trackId: 'file',
    durationMs: 10_000,
    positionMs: 0,
    anchorMs: 1_000,
    running: true,
    ...changes,
  }
}

class SilentSource {
  buffer?: AudioBuffer
  onended?: () => void
  playbackRate = {
    setValueAtTime: (rate: number) => {
      this.rate = rate
    },
  }
  rate = 1
  startArgs: number[] = []
  stopped = false
  disconnected = false
  connect() {}
  disconnect() {
    this.disconnected = true
  }
  start(...args: number[]) {
    this.startArgs = args
  }
  stop() {
    this.stopped = true
  }
}

function buffer(duration = 10): AudioBuffer {
  return { duration } as AudioBuffer
}

class SilentContext {
  currentTime = 0
  state: AudioContextState = 'suspended'
  baseLatency = 0
  outputLatency = 0
  onstatechange?: () => void
  gain = {
    value: 0,
    setTargetAtTime: (level: number) => {
      this.gain.value = level
    },
  }
  sources: SilentSource[] = []
  createGain() {
    return { gain: this.gain, connect() {}, disconnect() {} }
  }
  createBufferSource() {
    const source = new SilentSource()
    this.sources.push(source)
    return source
  }
  async decodeAudioData(_bytes: ArrayBuffer) {
    return buffer()
  }
  async resume() {
    this.state = 'running'
  }
  async close() {
    this.state = 'closed'
  }
  currentSource() {
    return this.sources.at(-1)!
  }
}

function fixture(t: TestContext, changes: Partial<PlayerOptions> = {}) {
  const audio = new SilentContext()
  const local = { now: 0 }
  const clock = new RoomClock(() => local.now)
  const statuses: PlayerStatus[] = []
  const requests: { id: string; signal: AbortSignal }[] = []
  const player = new SyncPlayer({
    clock,
    createContext: () => audio as unknown as AudioContext,
    load: async (id, signal) => {
      requests.push({ id, signal })
      return new ArrayBuffer(1)
    },
    onChange: (status) => statuses.push(status),
    ...changes,
  })
  t.after(() => player.dispose())
  return { player, audio, local, clock, requests, statuses, status: () => statuses.at(-1)! }
}

function close(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 0.000001, String(actual) + ' ≠ ' + expected)
}

test('audio · opt in before loading, cache the file across controls, ignore stale revisions', async (t) => {
  const { player, audio, requests, status } = fixture(t)
  player.sync(track(1, { running: false }))
  assert.equal(requests.length, 0)
  await player.enable()
  await setImmediate()
  assert.equal(requests.length, 1)
  assert.equal(status().phase, 'ready')
  player.sync(track(2))
  assert.equal(status().phase, 'scheduled')
  const first = audio.currentSource()
  assert.deepEqual(first.startArgs, [1, 0, 10])
  player.sync(track(2))
  player.sync(track(1, { running: false }))
  assert.equal(audio.sources.length, 1)
  assert.equal(first.stopped, false)
  player.sync(track(3, { running: false, positionMs: 500 }))
  assert.equal(status().phase, 'ready')
  assert.ok(first.stopped && first.disconnected)
  player.sync(track(4, { positionMs: 6_000 }))
  assert.deepEqual(audio.currentSource().startArgs, [1, 6, 4])
  assert.equal(requests.length, 1)
  player.sync(track(5, { trackId: null, running: false }))
  assert.equal(status().phase, 'idle')
  assert.equal(audio.currentSource().stopped, true)
  player.disable()
  assert.equal(audio.state, 'closed')
  assert.equal(status().phase, 'disabled')
})

test('audio · different host offsets and speaker latency produce the same scheduled wall time', async (t) => {
  const peers = [fixture(t), fixture(t)]
  for (const [index, { player, clock, audio, local }] of peers.entries()) {
    const offset = index ? 1_500 : -2_500
    local.now = 10_000 - offset
    clock.observe(local.now, 10_005, 10_005, local.now + 10)
    audio.currentTime = 1 + index
    audio.baseLatency = 0.01
    audio.outputLatency = index ? 0.15 : 0.035
    await player.enable()
    player.sync(track(1, { anchorMs: 11_500 }))
    await setImmediate()
    const [at] = audio.currentSource().startArgs
    const wait = at! - audio.currentTime + audio.baseLatency + audio.outputLatency
    close(local.now + offset + wait * 1000, 11_500)
  }
})

test('audio · late join, bounded local delay, gain, re-sync after early clock correction', async (t) => {
  const { player, audio, local, clock, status } = fixture(t)
  local.now = 15_000 // Bad local clock initially puts this device beyond the end.
  player.setVolume(1.4)
  await player.enable()
  player.sync(track(1, { positionMs: 500 }))
  await setImmediate()
  assert.equal(audio.gain.value, 1)
  assert.equal(status().phase, 'ready')
  assert.equal(audio.sources.length, 0)
  clock.observe(15_000, 2_000, 2_000, 15_000)
  assert.equal(status().phase, 'playing')
  assert.deepEqual(audio.currentSource().startArgs, [0, 1.5, 8.5])
  player.setDelay(900)
  assert.deepEqual(audio.currentSource().startArgs, [0, 0.6, 9.4])
  player.setDelay(9999)
  assert.deepEqual(audio.currentSource().startArgs, [4, 0.5, 9.5])
  player.setDelay(-9999)
  assert.deepEqual(audio.currentSource().startArgs, [0, 6.5, 3.5])
  player.setDelay(Number.NaN)
  assert.deepEqual(audio.currentSource().startArgs, [0, 6.5, 3.5])
  player.setVolume(-1)
  player.setVolume(Infinity)
  assert.equal(audio.gain.value, 0)
})

test('audio · small drift trims the rate, large drift repositions, interruptions and end release audio', async (t) => {
  const { player, audio, local, clock, status } = fixture(t)
  const tick = () => {
    clock.reset()
    clock.observe(local.now, local.now, local.now, local.now)
  }
  await player.enable()
  player.sync(track(1))
  await setImmediate()
  const original = audio.currentSource()
  audio.currentTime = 1.02
  local.now = 1_000
  tick()
  assert.equal(status().driftMs, 20)
  assert.equal(original.rate, 0.995)
  local.now = 2_000
  audio.currentTime = 2.02
  tick()
  assert.equal(status().driftMs, 15)
  local.now = 2_700
  tick()
  assert.ok(original.stopped && original.disconnected)
  assert.deepEqual(audio.currentSource().startArgs, [2.02, 1.7, 8.3])
  audio.state = 'suspended'
  audio.onstatechange?.()
  assert.equal(status().phase, 'error')
  assert.ok(audio.currentSource().stopped)
  local.now = 3_500
  audio.state = 'running'
  audio.onstatechange?.()
  assert.equal(status().phase, 'playing')
  assert.deepEqual(audio.currentSource().startArgs, [2.02, 2.5, 7.5])
  audio.currentSource().onended?.()
  assert.equal(status().phase, 'ready')
  tick()
  assert.equal(status().phase, 'ready')
  assert.ok(audio.currentSource().disconnected)
})

test('audio · update a pending load without duplication, abort stale download and stale decode', async (t) => {
  const pending = deferred<ArrayBuffer>()
  const decoding = deferred<AudioBuffer>()
  const signals: AbortSignal[] = []
  const { player, audio, status } = fixture(t, {
    load: async (_id, signal) => {
      signals.push(signal)
      return signals.length === 1 ? pending.promise : new ArrayBuffer(1)
    },
  })
  audio.decodeAudioData = async () => decoding.promise
  await player.enable()
  player.sync(track(1))
  player.sync(track(2, { running: false }))
  assert.equal(signals.length, 1)
  player.sync(track(3, { trackId: 'second' }))
  assert.equal(signals[0]?.aborted, true)
  pending.reject(new Error('ignored stale request'))
  await setImmediate()
  assert.equal(status().phase, 'loading')
  audio.decodeAudioData = async () => buffer()
  player.sync(track(4))
  player.sync(track(5, { running: false }))
  assert.equal(signals[1]?.aborted, true)
  await setImmediate()
  assert.equal(status().phase, 'ready')
  assert.equal(audio.sources.length, 0)
  decoding.resolve(buffer(0.1))
  await setImmediate()
  player.sync(track(6, { positionMs: 250 }))
  assert.equal(signals.length, 3)
  assert.deepEqual(audio.currentSource().startArgs, [1, 0.25, 9.75])
})

test('audio · dispose while enabling or waiting for bytes prevents stale callbacks', async (t) => {
  const resume = deferred<void>()
  const one = fixture(t)
  one.audio.resume = async () => resume.promise
  const enabling = one.player.enable()
  one.player.dispose()
  resume.resolve()
  await enabling
  assert.equal(one.audio.state, 'closed')
  assert.equal(one.statuses.length, 0)

  const pending = deferred<ArrayBuffer>()
  const two = fixture(t, { load: () => pending.promise })
  await two.player.enable()
  two.player.sync(track(1))
  two.player.dispose()
  two.player.dispose()
  pending.resolve(new ArrayBuffer(1))
  await setImmediate()
  assert.equal(two.audio.state, 'closed')
  assert.equal(two.audio.sources.length, 0)
  assert.equal(two.status().phase, 'loading')
  await assert.rejects(two.player.enable(), /释放/)
})

test('audio · recover after permission, download and decoder failures and reset revisions', async (t) => {
  const denied = fixture(t, {
    createContext: () => {
      throw new Error()
    },
  })
  await assert.rejects(denied.player.enable(), /允许播放/)
  assert.equal(denied.status().phase, 'error')

  let tries = 0
  const { player, audio, status } = fixture(t, {
    load: async () => {
      if (!tries++) throw new Error('offline')
      return new ArrayBuffer(1)
    },
  })
  await player.enable()
  player.sync(track(20))
  await setImmediate()
  assert.match(status().error!, /下载音频失败/)
  audio.decodeAudioData = async () => {
    throw new Error()
  }
  await player.enable()
  await setImmediate()
  assert.match(status().error!, /解码/)
  audio.decodeAudioData = async () => buffer()
  await player.enable()
  await setImmediate()
  assert.equal(status().phase, 'scheduled')
  player.reset()
  audio.state = 'suspended'
  await player.enable()
  player.sync(track(1, { running: false }))
  await setImmediate()
  assert.equal(status().phase, 'ready')
})

test('audio · explicit output routing never changes the room and ignores stale chooser', async (t) => {
  const routed: string[] = []
  const selection = deferred<{ deviceId: string; label: string }>()
  let calls = 0
  const { player, status } = fixture(t, {
    output: {
      supported: () => true,
      choose: async () => (calls++ === 0 ? { deviceId: 'bt', label: '蓝牙音箱' } : selection.promise),
      route: async (_context, id) => {
        routed.push(id)
      },
    },
  })
  await assert.rejects(player.selectOutput(), /启用/)
  await player.enable()
  assert.equal(await player.selectOutput(), '蓝牙音箱')
  assert.equal(status().outputLabel, '蓝牙音箱')
  await player.useDefaultOutput()
  assert.equal(status().outputLabel, '系统默认')
  const choosing = player.selectOutput()
  await assert.rejects(player.selectOutput(), /已在选择/)
  player.disable()
  selection.resolve({ deviceId: 'late', label: '已失效' })
  await assert.rejects(choosing, /停止/)
  assert.deepEqual(routed, ['bt', ''])
})

test('audio · local probe guards empty, oversized, unsupported and canceled files', async () => {
  await assert.rejects(probeAudioDuration(new Blob()), /为空/)
  await assert.rejects(probeAudioDuration({ size: MAX_AUDIO_BYTES + 1 } as Blob), /大小不能/)
  await assert.rejects(probeAudioDuration(new Blob(['a'])), /不支持/)
  await assert.rejects(probeAudioDuration(new Blob(['a']), AbortSignal.abort()), { name: 'AbortError' })
})

test('audio · network suspend keeps output permission but same revision must reload and catch up', async (t) => {
  const { player, requests, audio, status, local } = fixture(t)
  player.suspend()
  await player.enable()
  player.setDelay(80)
  player.setVolume(0.4)
  player.sync(track(8))
  player.suspend()
  assert.equal(status().phase, 'idle')
  assert.ok(requests[0]?.signal.aborted)
  await setImmediate()
  assert.equal(audio.sources.length, 0)
  player.sync(track(8))
  await setImmediate()
  const previous = audio.currentSource()
  assert.equal(status().phase, 'scheduled')
  player.suspend()
  assert.ok(previous.stopped && previous.disconnected)
  assert.equal(audio.state, 'running')
  assert.equal(status().phase, 'idle')
  local.now = 3_080
  player.sync(track(8))
  await setImmediate()
  assert.equal(requests.length, 3)
  assert.equal(audio.gain.value, 0.4)
  assert.deepEqual(audio.currentSource().startArgs, [0, 2, 8])
  assert.equal(status().phase, 'playing')
})

test('audio · preserve the delayed tail on natural end but stop on explicit seek-to-end', async (t) => {
  const { player, audio, local, status } = fixture(t)
  player.setDelay(350)
  await player.enable()
  player.sync(track(1))
  await setImmediate()
  const source = audio.currentSource()
  local.now = 11_005
  audio.currentTime = 11.005
  player.sync(track(2, { running: false, positionMs: 10_000, anchorMs: local.now }))
  assert.equal(source.stopped, false)
  source.onended?.()
  assert.equal(status().phase, 'ready')
  player.sync(track(3, { anchorMs: 12_000 }))
  const replacement = audio.currentSource()
  player.sync(track(4, { running: false, positionMs: 10_000, anchorMs: 14_000 }))
  assert.equal(replacement.stopped, true)
})

test('audio · simulated ten-minute sessions compensate both fast and slow local oscillators', async (t) => {
  for (const partsPerMillion of [-350, 350]) {
    const { player, audio, clock, local, status } = fixture(t)
    audio.decodeAudioData = async () => buffer(600)
    await player.enable()
    player.sync(track(1, { anchorMs: 0, durationMs: 600_000 }))
    await setImmediate()
    let largestError = 0
    for (let sample = 1; sample < 2400; sample++) {
      local.now = sample * 250
      audio.currentTime = sample * 0.25 * (1 + partsPerMillion / 1_000_000)
      // Notify synchronously without depending on real timer accuracy or waiting ten minutes.
      clock.reset()
      clock.observe(local.now, local.now, local.now, local.now)
      largestError = Math.max(largestError, Math.abs(status().driftMs ?? 0))
    }
    assert.equal(audio.sources.length, 1, 'slow drift should not require audible jumps')
    assert.ok(largestError >= 5 && largestError <= 6)
    assert.equal(status().phase, 'playing')
  }
})

test('audio · reject decoded streams with nonfinite or excessive length before scheduling', async (t) => {
  const { player, audio, status } = fixture(t)
  await player.enable()
  for (const [index, seconds] of [Number.NaN, 601].entries()) {
    audio.decodeAudioData = async () => buffer(seconds)
    player.sync(track(index + 1, { trackId: 'bad' + index }))
    await setImmediate()
    assert.equal(status().phase, 'error')
    assert.match(status().error!, /时长/)
    assert.equal(audio.sources.length, 0)
  }
})

// Playlist cases use the same silent Web Audio doubles. Advancing the two
// clocks and firing ended separately exposes races in either callback order.
function queue(revision: number, ids: string[], changes: Partial<AudioTimeline> = {}): AudioTimeline {
  return track(revision, {
    playlist: ids.map((trackId) => ({ trackId, durationMs: 10_000 })),
    ...changes,
  })
}

function advance(timeline: AudioTimeline): AudioTimeline {
  const next = getNextTrack(timeline)
  assert.ok(next)
  return {
    ...timeline,
    ...next,
    revision: timeline.revision + 1,
    anchorMs: trackEndAt(timeline),
    positionMs: 0,
    running: true,
  }
}

function sampleAt(room: ReturnType<typeof fixture>, serverMs: number, contextMs = serverMs): void {
  room.audio.currentTime = contextMs / 1000
  room.local.now = serverMs
  room.clock.reset()
  room.clock.observe(serverMs, serverMs, serverMs, serverMs)
}

test('playlist · queue edits replace only the next source, with at most two retained files', async (t) => {
  const { player, audio, requests, status } = fixture(t)
  player.sync(queue(1, ['file', 'second', 'third']))
  assert.equal(requests.length, 0)
  await player.enable()
  await setImmediate()
  assert.deepEqual(
    requests.map((req) => req.id),
    ['file', 'second'],
  )
  assert.deepEqual(status().preload, { trackId: 'second', phase: 'scheduled' })
  const [first, second] = audio.sources
  assert.deepEqual(first!.startArgs, [1, 0, 10])
  assert.deepEqual(second!.startArgs, [11, 0, 10])
  player.sync(queue(2, ['file', 'second'], { loop: 'all' }))
  assert.equal(audio.sources.length, 2)
  player.sync(queue(3, ['file', 'third', 'second']))
  assert.equal(status().preload?.phase, 'loading')
  assert.ok(second!.stopped && second!.disconnected)
  assert.equal(first!.stopped, false)
  await setImmediate()
  const third = audio.currentSource()
  assert.deepEqual(third.startArgs, [11, 0, 10])
  player.sync(queue(2, ['file', 'second']))
  assert.equal(third.stopped, false)
  player.sync(queue(4, ['file']))
  assert.equal(status().preload, null)
  assert.ok(third.stopped && !first!.stopped)
  player.sync(queue(5, ['file', 'second']))
  await setImmediate()
  assert.deepEqual(
    requests.map((req) => req.id),
    ['file', 'second', 'third', 'second'],
  )
  assert.equal(first!.stopped, false)
  assert.equal(audio.sources.filter((node) => !node.stopped).length, 2)
})

for (const delay of [-500, 500]) {
  test(
    'playlist · adopt the pre-scheduled source without cutting the tail or replaying at ' +
      delay +
      ' ms',
    async (t) => {
      const room = fixture(t)
      const { player, audio, requests, status } = room
      const list = queue(1, ['file', 'second', 'third'])
      audio.baseLatency = 0.01
      audio.outputLatency = 0.04
      player.setDelay(delay)
      await player.enable()
      player.sync(list)
      await setImmediate()
      const first = audio.sources[0]!
      const second = audio.sources[1]!
      const boundaryMs = 11_000 + delay - 50
      close(first.startArgs[0]! + first.startArgs[2]!, second.startArgs[0]!)
      close(second.startArgs[0]!, boundaryMs / 1000)
      const stale = first.onended
      if (delay < 0) {
        sampleAt(room, boundaryMs + 1)
        first.onended?.()
        assert.equal(status().phase, 'playing')
        assert.equal(second.stopped, false)
      }
      sampleAt(room, 11_075)
      player.sync(advance(list))
      if (delay > 0) {
        assert.equal(first.stopped, false)
        assert.equal(requests.length, 2, 'do not retain three decoded tracks during a delayed tail')
        sampleAt(room, boundaryMs + 1)
        first.onended?.()
      }
      await setImmediate()
      stale?.()
      player.sync(list)
      assert.equal(first.stopped, true)
      assert.equal(second.stopped, false)
      assert.equal(audio.sources.length, 3)
      assert.deepEqual(
        requests.map((req) => req.id),
        ['file', 'second', 'third'],
      )
      assert.equal(status().preload?.trackId, 'third')
      assert.equal(status().preload?.phase, 'scheduled')
      close(audio.currentSource().startArgs[0]!, boundaryMs / 1000 + 10)
    },
  )
}

test('playlist · wait for the final 20 s, pin a corrected native boundary and replan after a large jump', async (t) => {
  const room = fixture(t)
  const { player, audio, requests, status } = room
  let decodes = 0
  audio.decodeAudioData = async () => buffer(++decodes === 1 ? 30 : 10)
  await player.enable()
  player.sync(queue(1, ['file', 'second'], { durationMs: 30_000 }))
  await setImmediate()
  sampleAt(room, 10_999)
  assert.equal(requests.length, 1)
  assert.equal(status().preload?.phase, 'waiting')
  sampleAt(room, 11_000, 11_020)
  assert.equal(status().preload?.phase, 'loading')
  await setImmediate()
  const first = audio.sources[0]!
  const second = audio.sources[1]!
  const join = 11.02 + (30 - 10.02) / first.rate
  close(second.startArgs[0]!, join)
  close(join, 31.02)
  const locked = first.rate
  sampleAt(room, 12_000, 12_030)
  assert.equal(first.rate, locked)
  assert.equal(audio.sources.length, 2)
  sampleAt(room, 13_000, 13_180)
  assert.ok(first.stopped && second.stopped)
  assert.equal(audio.sources.length, 4)
  close(audio.sources[2]!.startArgs[1]!, 12)
  close(audio.sources[3]!.startArgs[0]!, 31.18)
  assert.equal(requests.length, 2)
})

test('预载时抗单次输出延迟跳变，持续时钟偏差只平滑调整切点，保留正在播放的节点', async (t) => {
  const room = fixture(t)
  const { player, audio, requests } = room
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  const [playing, next] = audio.sources
  sampleAt(room, 2000, 2070)
  sampleAt(room, 2250, 2251)
  assert.equal(audio.sources.length, 2)
  sampleAt(room, 2500, 2520)
  sampleAt(room, 2750, 2770)
  assert.equal(playing!.stopped, false)
  assert.ok(playing!.rate < 1 && playing!.rate >= 0.995)
  assert.equal(next!.stopped, true)
  assert.equal(audio.sources.length, 3)
  const following = audio.currentSource()
  close(following.startArgs[0]!, 2.77 + (10 - 1.77) / playing!.rate)
  assert.equal(requests.length, 2)
  sampleAt(room, 3000, 3080)
  assert.equal(playing!.stopped, false)
  sampleAt(room, 3250, 3330)
  assert.equal(playing!.stopped, true)
})

test('playlist · pause, seek, local delay and manual jump cancel old starts but reuse decodes', async (t) => {
  const { player, audio, requests, status } = fixture(t)
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  const prior = [...audio.sources]
  const [oldFirst, oldSecond] = prior.map((s) => s.onended)
  player.sync({ ...list, revision: 2, running: false, positionMs: 4_000 })
  assert.ok(prior.every((n) => n.stopped && n.disconnected))
  assert.equal(status().phase, 'ready')
  assert.equal(status().preload?.phase, 'ready')
  player.sync({ ...list, revision: 3, positionMs: 6_000, anchorMs: 1_500 })
  assert.deepEqual(audio.sources[2]!.startArgs, [1.5, 6, 4])
  assert.deepEqual(audio.sources[3]!.startArgs, [5.5, 0, 10])
  player.setDelay(300)
  assert.ok(audio.sources[2]!.stopped && audio.sources[3]!.stopped)
  close(audio.sources[4]!.startArgs[0]!, 1.8)
  close(audio.sources[5]!.startArgs[0]!, 5.8)
  player.sync({ ...list, revision: 4, trackId: 'second', anchorMs: 2_000 })
  oldFirst?.()
  oldSecond?.()
  assert.equal(requests.length, 2)
  assert.equal(audio.sources.filter((n) => !n.stopped).length, 1)
  assert.deepEqual(audio.currentSource().startArgs, [2.3, 0, 10])
  assert.equal(audio.currentSource().buffer, prior[1]!.buffer)
  assert.equal(status().preload, null)
})

test('playlist · promote an in-flight download and join at the actual late offset only once', async (t) => {
  const gate = deferred<ArrayBuffer>()
  const downloads: AbortSignal[] = []
  const room = fixture(t, {
    load: async (id, signal) => {
      if (id === 'file') return new ArrayBuffer(1)
      downloads.push(signal)
      return gate.promise
    },
  })
  const { audio, player, status } = room
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  assert.equal(status().preload?.phase, 'loading')
  sampleAt(room, 11_025)
  audio.currentSource().onended?.()
  player.sync(advance(list))
  assert.equal(status().phase, 'loading')
  sampleAt(room, 11_750)
  gate.resolve(new ArrayBuffer(1))
  await setImmediate()
  assert.equal(downloads.length, 1)
  assert.equal(downloads[0]?.aborted, false)
  assert.deepEqual(audio.currentSource().startArgs, [11.75, 0.75, 9.25])
  assert.equal(status().phase, 'playing')
  assert.equal(audio.sources.length, 2)
})

test('playlist · failed preloads never stop playback and may be retried independently', async (t) => {
  let attempts = 0
  const room = fixture(t, {
    load: async (id) => {
      if (id === 'second' && ++attempts === 1) throw new Error('temporary failure')
      return new ArrayBuffer(1)
    },
  })
  const { audio, player, status } = room
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  sampleAt(room, 3_000)
  const original = audio.currentSource()
  assert.equal(status().phase, 'playing')
  assert.equal(status().error, null)
  assert.equal(status().preload?.phase, 'error')
  assert.equal(attempts, 1)
  player.retryPreload()
  player.retryPreload()
  assert.equal(status().preload?.phase, 'loading')
  await setImmediate()
  assert.equal(original.stopped, false)
  assert.equal(attempts, 2)
  assert.equal(status().preload?.phase, 'scheduled')
  assert.deepEqual(audio.currentSource().startArgs, [11, 0, 10])
})

test('playlist · discard stale preload decoder results and abort both slots across suspend', async (t) => {
  const decoding = deferred<AudioBuffer>()
  const { audio, player, status, requests } = fixture(t)
  let count = 0
  audio.decodeAudioData = async () => (++count === 2 ? decoding.promise : buffer())
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  assert.equal(status().preload?.phase, 'loading')
  player.sync(queue(2, ['file', 'third']))
  assert.ok(requests[1]?.signal.aborted)
  await setImmediate()
  decoding.resolve(buffer(0.01))
  await setImmediate()
  assert.equal(status().preload?.trackId, 'third')
  assert.deepEqual(audio.currentSource().startArgs, [11, 0, 10])
  player.suspend()
  assert.equal(status().phase, 'idle')
  assert.equal(status().preload, null)
  assert.ok(audio.sources.every((n) => n.stopped && n.disconnected))
  player.sync(queue(2, ['file', 'third']))
  player.suspend()
  assert.ok(requests[3]?.signal.aborted && requests[4]?.signal.aborted)
  await setImmediate()
  assert.equal(audio.sources.length, 2)
  player.sync(queue(2, ['file', 'third']))
  await setImmediate()
  assert.equal(audio.sources.length, 4)
  player.disable()
  assert.ok(audio.sources.every((n) => n.stopped && n.disconnected))
  assert.equal(status().preload, null)
})

test('playlist · single and list loops recycle buffers and adopt exact-boundary promotions', async (t) => {
  for (const loop of ['one', 'all'] as const) {
    const room = fixture(t)
    const { player, audio, requests } = room
    let list = queue(1, ['file', 'second'], { loop })
    await player.enable()
    player.sync(list)
    await setImmediate()
    for (let pass = 0; pass < 4; pass++) {
      const [prior, upcoming] = audio.sources.slice(-2)
      close(upcoming!.startArgs[0]!, trackEndAt(list) / 1000)
      sampleAt(room, trackEndAt(list) + 1)
      prior!.onended?.()
      list = advance(list)
      player.sync(list)
      await setImmediate()
      assert.equal(upcoming!.stopped, false)
      assert.equal(audio.sources.length, pass + 3)
      assert.equal(requests.length, loop === 'one' ? 1 : 2)
    }
    player.sync({ ...list, loop: 'off', playlist: [], revision: list.revision + 1 })
    assert.equal(audio.sources.filter((n) => !n.stopped).length, 1)
  }
})

test('playlist · a sub-100 ms repeat cannot create unbounded sources while waiting for the server', async (t) => {
  const room = fixture(t)
  const { player, audio, requests } = room
  audio.decodeAudioData = async () => buffer(0.001)
  await player.enable()
  const list = queue(1, ['file'], { durationMs: 1, loop: 'one' })
  player.sync(list)
  await setImmediate()
  assert.equal(audio.sources.length, 2)
  sampleAt(room, 1_010)
  audio.sources[0]!.onended?.()
  audio.sources[1]!.onended?.()
  for (let i = 0; i < 100; i++) sampleAt(room, 1_020 + i)
  assert.equal(audio.sources.length, 2)
  assert.equal(requests.length, 1)
  player.sync({ ...list, revision: 2, anchorMs: 1_200 })
  assert.equal(audio.sources.length, 4)
})

test('playlist · a first clock fix cancels incorrect look-ahead playback before restarting the pair', async (t) => {
  const { player, audio, requests, local, clock } = fixture(t)
  local.now = 12_000
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  const ahead = audio.currentSource()
  assert.deepEqual(ahead.startArgs, [0, 1, 9])
  clock.observe(12_000, 0, 0, 12_000)
  assert.ok(ahead.stopped && ahead.disconnected)
  assert.deepEqual(
    audio.sources.filter((n) => !n.stopped).map((n) => n.startArgs),
    [
      [1, 0, 10],
      [11, 0, 10],
    ],
  )
  assert.equal(requests.length, 2)
})

test('playlist · two early promotions preserve a 250 ms middle clip on an output delayed by 500 ms', async (t) => {
  const room = fixture(t)
  const { audio, player, requests } = room
  let decodeCount = 0
  audio.decodeAudioData = async () => buffer(++decodeCount === 2 ? 0.25 : 10)
  const first = queue(1, ['file', 'second', 'third'])
  first.playlist![1]!.durationMs = 250
  const middle = advance(first)
  const last = advance(middle)
  player.setDelay(500)
  await player.enable()
  player.sync(first)
  await setImmediate()
  const [a, b] = audio.sources
  assert.deepEqual(a!.startArgs, [1.5, 0, 10])
  assert.deepEqual(b!.startArgs, [11.5, 0, 0.25])
  sampleAt(room, 11_005)
  player.sync(middle)
  sampleAt(room, 11_260)
  player.sync(last)
  assert.ok(!a!.stopped && !b!.stopped)
  assert.equal(requests.length, 2, 'third slot must wait for the first to be released')
  sampleAt(room, 11_500)
  a!.onended?.()
  await setImmediate()
  assert.ok(!b!.stopped)
  assert.equal(requests.length, 3)
  assert.deepEqual(audio.currentSource().startArgs, [11.75, 0, 10])
  sampleAt(room, 11_750)
  b!.onended?.()
  assert.equal(audio.sources.length, 3)
})

test('playlist · a native scheduling failure is recoverable and a fractional final sample is retained', async (t) => {
  const { audio, player, requests, status } = fixture(t)
  let calls = 0
  const create = audio.createBufferSource.bind(audio)
  audio.createBufferSource = () => {
    if (++calls === 2) throw new Error('transient scheduling failure')
    return create()
  }
  audio.decodeAudioData = async () => buffer(10.0004)
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  const original = audio.currentSource()
  assert.equal(status().phase, 'scheduled')
  assert.equal(status().preload?.phase, 'error')
  player.retryPreload()
  assert.equal(status().preload?.phase, 'scheduled')
  assert.equal(requests.length, 2)
  assert.equal(original.stopped, false)
  close(original.startArgs[2]!, 10.0004)
  close(audio.currentSource().startArgs[0]!, 11.0004)
})

test('playlist · completion of a paused prefetch cannot start either source before resume', async (t) => {
  const gate = deferred<ArrayBuffer>()
  const { audio, player, status } = fixture(t, {
    load: async (id) => (id === 'file' ? new ArrayBuffer(1) : gate.promise),
  })
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  assert.equal(status().preload?.phase, 'loading')
  player.sync({ ...list, revision: 2, running: false, positionMs: 2_000 })
  gate.resolve(new ArrayBuffer(1))
  await setImmediate()
  assert.equal(status().preload?.phase, 'ready')
  assert.ok(audio.sources.every((source) => source.stopped))
  player.sync({ ...list, revision: 3, anchorMs: 4_000, positionMs: 2_000 })
  assert.deepEqual(
    audio.sources.slice(-2).map((source) => source.startArgs),
    [
      [4, 2, 8],
      [12, 0, 10],
    ],
  )
})

// A fake timeout clock makes retry policy and transport deadlines deterministic.
// The independent room clock can jump forward, as on a sleeping mobile device.
function unreliableRoom(t: TestContext, failureCount: number) {
  let attempts = 0
  const room = fixture(t, {
    load: async (id) => {
      if (id === 'second' && ++attempts <= failureCount) throw new Error('HTTP failure')
      return new ArrayBuffer(1)
    },
  })
  return { ...room, attempts: () => attempts }
}

test('playlist network · retry one failed background transfer after precisely 1.5 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const room = unreliableRoom(t, 1)
  const { player, status, audio, attempts } = room
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  const first = audio.currentSource()
  assert.equal(status().preload?.retryScheduled, true)
  assert.equal(status().error, null)
  t.mock.timers.tick(1499)
  assert.equal(attempts(), 1)
  sampleAt(room, 1500)
  t.mock.timers.tick(1)
  assert.equal(attempts(), 2)
  assert.equal(status().preload?.phase, 'loading')
  await setImmediate()
  assert.equal(status().preload?.phase, 'scheduled')
  assert.equal(first.stopped, false)
  assert.deepEqual(audio.currentSource().startArgs, [11, 0, 10])
})

test('playlist network · failed retry stops automatically, promotion gets one foreground attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const room = unreliableRoom(t, 2)
  const { player, status, attempts, audio } = room
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  t.mock.timers.tick(1500)
  await setImmediate()
  assert.equal(status().preload?.phase, 'error')
  assert.equal(status().preload?.retryScheduled, false)
  for (const wall of [3000, 5000, 7000]) {
    sampleAt(room, wall)
    t.mock.timers.tick(2000)
    await setImmediate()
  }
  assert.equal(attempts(), 2)
  sampleAt(room, 11_125)
  player.sync(advance(list))
  assert.equal(status().phase, 'loading')
  await setImmediate()
  assert.equal(attempts(), 3)
  assert.equal(status().phase, 'playing')
  assert.deepEqual(audio.currentSource().startArgs, [11.125, 0.125, 9.875])
})

test('playlist network · manual retry replaces pending timer and remains available after the limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { player, status, attempts } = unreliableRoom(t, 2)
  await player.enable()
  player.sync(queue(1, ['file', 'second']))
  await setImmediate()
  assert.equal(status().preload?.retryScheduled, true)
  player.retryPreload()
  assert.equal(attempts(), 2)
  await setImmediate()
  assert.equal(status().preload?.retryScheduled, false)
  t.mock.timers.tick(6000)
  assert.equal(attempts(), 2)
  player.retryPreload()
  await setImmediate()
  assert.equal(status().preload?.phase, 'scheduled')
  assert.equal(attempts(), 3)
})

test('playlist network · pause, reorder, replace, suspend, disable and dispose retire old retry timers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const list = queue(1, ['file', 'second'])
  const actions: ((player: SyncPlayer) => void)[] = [
    (p) => p.sync({ ...list, revision: 2, running: false, positionMs: 10 }),
    (p) => p.sync(queue(2, ['file', 'third', 'second'])),
    (p) => p.sync(queue(2, ['third'], { trackId: 'third' })),
    (p) => p.suspend(),
    (p) => p.disable(),
    (p) => p.dispose(),
  ]
  for (const action of actions) {
    const { player, status, attempts } = unreliableRoom(t, 1)
    await player.enable()
    player.sync(list)
    await setImmediate()
    assert.equal(status().preload?.retryScheduled, true)
    t.mock.timers.tick(1200)
    action(player)
    await setImmediate()
    t.mock.timers.tick(2000)
    assert.equal(attempts(), 1)
    player.dispose()
  }
})

test('playlist network · reserve two seconds before the earlier boundary and recheck after sleep', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [wallTime, delay, scheduled] of [
    [7501, 0, false],
    [7501, 500, false],
    [7001, -500, false],
    [7500, 0, true],
  ] as const) {
    const room = unreliableRoom(t, 1)
    const { player, status, attempts } = room
    sampleAt(room, wallTime)
    player.setDelay(delay)
    await player.enable()
    player.sync(queue(1, ['file', 'second']))
    await setImmediate()
    assert.equal(status().preload?.retryScheduled, scheduled)
    sampleAt(room, 9_500)
    t.mock.timers.tick(1_500)
    assert.equal(attempts(), 1)
    assert.equal(status().preload?.retryScheduled, false)
    player.dispose()
  }
})

test('playlist network · corrupt media is not automatically fetched again, even at the boundary', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const room = fixture(t)
  const { audio, player, status, requests } = room
  let decodeCount = 0
  audio.decodeAudioData = async () => {
    if (++decodeCount === 2) throw new Error('invalid media')
    return buffer()
  }
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  assert.match(status().preload?.error ?? '', /解码/)
  assert.equal(status().preload?.retryScheduled, false)
  t.mock.timers.tick(11_100)
  sampleAt(room, 11_100)
  player.sync(advance(list))
  await setImmediate()
  assert.equal(status().phase, 'error')
  assert.equal(requests.length, 2)
  await player.enable()
  await setImmediate()
  assert.equal(requests.length, 3)
  assert.equal(status().phase, 'playing')
})

test('playlist network · promote a slow 19-second download without cancellation or duplication', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred<ArrayBuffer>()
  const signals: AbortSignal[] = []
  const room = fixture(t, {
    load: async (id, signal) => {
      if (id === 'file') return new ArrayBuffer(1)
      signals.push(signal)
      return pending.promise
    },
  })
  const { player, status, audio } = room
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  t.mock.timers.tick(11000)
  sampleAt(room, 11000)
  player.sync(advance(list))
  assert.equal(status().phase, 'loading')
  t.mock.timers.tick(8000)
  sampleAt(room, 19000)
  pending.resolve(new ArrayBuffer(1))
  await setImmediate()
  assert.equal(signals.length, 1)
  assert.equal(signals[0]!.aborted, false)
  assert.equal(status().phase, 'playing')
  assert.deepEqual(audio.currentSource().startArgs, [19, 8, 2])
})

test('playlist network · a stalled transfer times out at 45 s even if the adapter ignores cancellation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hanging = deferred<ArrayBuffer>()
  const signals: AbortSignal[] = []
  const room = fixture(t, {
    load: async (id, signal) => {
      if (id === 'file') return new ArrayBuffer(1)
      signals.push(signal)
      return signals.length === 1 ? hanging.promise : new ArrayBuffer(1)
    },
  })
  const { player, audio, status } = room
  const list = queue(1, ['file', 'second'])
  await player.enable()
  player.sync(list)
  await setImmediate()
  t.mock.timers.tick(11_000)
  sampleAt(room, 11_000)
  player.sync(advance(list))
  t.mock.timers.tick(33_999)
  assert.equal(signals[0]?.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signals[0]?.aborted, true)
  assert.match(status().error ?? '', /下载超时/)
  await player.enable()
  await setImmediate()
  const recovered = audio.currentSource()
  assert.equal(status().phase, 'playing')
  hanging.resolve(new ArrayBuffer(1))
  await setImmediate()
  assert.equal(recovered.stopped, false)
  assert.equal(signals.length, 2)
  assert.equal(audio.currentSource(), recovered)
})

test('playlist network · the transfer deadline stops as soon as the bytes reach the decoder', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const decoder = deferred<AudioBuffer>()
  const { player, audio, requests, status } = fixture(t)
  audio.decodeAudioData = () => decoder.promise
  await player.enable()
  player.sync(track(1, { running: false }))
  await setImmediate()
  t.mock.timers.tick(45_001)
  assert.equal(requests[0]?.signal.aborted, false)
  assert.equal(status().phase, 'loading')
  decoder.resolve(buffer())
  await setImmediate()
  assert.equal(status().phase, 'ready')
})
