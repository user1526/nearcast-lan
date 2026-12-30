import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { FileMusic } from '../client/live/file.ts'
import { observeNative } from '../client/native.ts'
import { LIVE_BURST_MS, LIVE_BYTES, LIVE_FRAME_MS } from '../shared/live.ts'
import { MUSIC_TARGET_MS, musicRange } from '../shared/timing.ts'

class Media {
  src = ''
  currentTime = 0
  duration = 90
  paused = true
  ended = false
  seeking = false
  onloadedmetadata?: () => void
  onpause?: () => void
  onseeked?: () => void
  onended?: () => void
  load() {
    this.onloadedmetadata?.()
  }
  removeAttribute() {
    this.src = ''
  }
  pause() {
    this.paused = true
  }
  async play() {
    this.paused = false
  }
}

function override(t: TestContext, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  })
}

// Exercise the real tap and packet encoder with synthetic input. The worklet
// port can deliver an old message between separate park and wake acknowledgements.
async function fixture(t: TestContext, script = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  function tick(ms: number) {
    now += ms
    t.mock.timers.tick(ms)
  }
  const media = new Media()
  const frames: { pcm: Uint8Array; skipped: number }[] = []
  const notices: string[] = []
  const ends: (string | undefined)[] = []
  t.after(
    observeNative((event) => {
      if (event.type === 'notice') notices.push(event.message)
    }),
  )
  const markers: string[] = []
  const port = {
    onmessage: undefined as undefined | ((e: { data: unknown }) => void),
    postMessage(data: string | number) {
      if (typeof data === 'string' && data !== 'end') markers.push(data)
    },
    close() {},
  }
  function acknowledge() {
    while (markers.length) {
      markers.shift()
      port.onmessage!({ data: 'flushed' })
    }
  }
  class Script {
    onaudioprocess?: (e: { inputBuffer: { length: number; getChannelData(): Float32Array } }) => void
    bufferSize = 1024
    connect() {}
    disconnect() {}
  }
  const nodes: Script[] = []
  const context = {
    state: 'running',
    destination: {},
    sampleRate: script ? 48000 : 44100,
    baseLatency: 0,
    currentTime: 0,
    audioWorklet: script ? undefined : { async addModule() {} },
    createMediaElementSource() {
      return { connect() {}, disconnect() {} }
    },
    createScriptProcessor() {
      const node = new Script()
      nodes.push(node)
      return node
    },
    async resume() {
      this.state = 'running'
    },
    async suspend() {
      this.state = 'suspended'
    },
    async close() {
      this.state = 'closed'
    },
  }
  override(t, 'Audio', function () {
    return media
  })
  override(t, 'AudioContext', function () {
    return context
  })
  override(t, 'AudioWorkletNode', function () {
    return { port, connect() {}, disconnect() {} }
  })
  const file = new File(['synthetic'], 'private-signal.wav', { type: 'audio/wav' })
  const player = new FileMusic(file, {
    frame(pcm, skipped = 0) {
      frames.push({ pcm, skipped })
    },
    ended(message) {
      ends.push(message)
      player.stop()
    },
    change() {},
  })
  t.after(() => player.stop())
  await player.start()
  function packet(at: number, value = 1, age = LIVE_FRAME_MS) {
    context.currentTime = (at + age) / 1000
    const bytes = new Uint8Array(LIVE_BYTES).fill(value).buffer
    port.onmessage!({ data: { frame: (at * context.sampleRate) / 1000, bytes } })
  }
  function block(value: number, process = nodes.at(-1)!.onaudioprocess!) {
    const samples = new Float32Array(1024).fill(value)
    context.currentTime += samples.length / context.sampleRate
    process({ inputBuffer: { length: samples.length, getChannelData: () => samples } })
  }
  return {
    player,
    media,
    context,
    frames,
    ends,
    notices,
    markers,
    nodes,
    acknowledge,
    tick,
    packet,
    block,
  }
}

test('待机过渡按实际时间补序，连续播放用 44.1 kHz 采样时钟区分批量投递与丢包', async (t) => {
  const { player, frames, tick, packet, acknowledge } = await fixture(t)
  tick(1000)
  tick(1000)
  assert.deepEqual(
    frames.map((f) => f.skipped),
    [0, 24],
  )
  assert.ok(frames.every((f) => f.pcm.length === LIVE_BYTES && !f.pcm.some(Boolean)))
  await player.toggle()
  acknowledge()
  tick(120)
  packet(0)
  tick(320)
  for (let at = 40; at <= 320; at += 40) packet(at, 1, 360 - at)
  assert.deepEqual(
    frames.slice(2).map((f) => f.skipped),
    [2, 0, 0, 0, 0, 0, 0, 0, 0],
  )
  packet(360, 4, 500)
  packet(480)
  assert.equal(frames.length, 12)
  assert.equal(frames.at(-1)!.skipped, 3)
  await player.toggle()
  tick(240)
  await player.toggle()
  packet(520, 4)
  acknowledge()
  packet(560)
  assert.equal(frames.at(-1)!.skipped, 5)
  assert.ok(frames.every((f) => f.pcm[0] !== 4))
})

test('连续跳转和暂停时跳转都等 seeked 与采集端确认，忽略上一段排队的数据', async (t) => {
  const { player, media, markers, frames, tick, packet, acknowledge } = await fixture(t)
  await player.toggle()
  acknowledge()
  packet(0)
  player.seek(5000)
  player.seek(9000)
  media.seeking = true
  media.onseeked!()
  assert.deepEqual(markers, ['park'])
  acknowledge()
  packet(40, 4)
  tick(160)
  media.seeking = false
  packet(80, 4)
  media.onseeked!()
  packet(120, 4)
  acknowledge()
  packet(160, 2)
  assert.deepEqual(
    frames.map((f) => [f.pcm[0], f.skipped]),
    [
      [1, 0],
      [2, 3],
    ],
  )
  await player.toggle()
  player.seek(12000)
  await player.toggle()
  acknowledge()
  packet(200, 4)
  tick(1000)
  media.onseeked!()
  acknowledge()
  packet(240, 3)
  assert.deepEqual(
    frames.map((f) => f.pcm[0]),
    [1, 2, 0, 3],
  )
  assert.equal(player.position, 12000)
})

test('脚本降级路径丢弃暂停和跳转前的半包及过期输入回调', async (t) => {
  const { player, media, frames, nodes, block } = await fixture(t, true)
  await player.toggle()
  block(0.5)
  const old = nodes[0]!.onaudioprocess!
  await player.toggle()
  await player.toggle()
  block(0.5, old)
  block(0.25)
  assert.equal(frames.length, 0)
  block(0.25)
  const beforeSeek = nodes.at(-1)!.onaudioprocess!
  player.seek(1000)
  block(0.5)
  media.onseeked!()
  block(0.5, beforeSeek)
  block(-0.25)
  block(-0.25)
  assert.equal(frames.length, 2)
  assert.ok(new Int16Array(frames[0]!.pcm.buffer).every((n) => n === 8192))
  assert.ok(new Int16Array(frames[1]!.pcm.buffer).every((n) => n === -8192))
})

test('正常静音段持续播放，时间冻结且仍输出零包时暂停并在一分钟后释放', async (t) => {
  const { player, media, frames, context, notices, ends, tick, packet, acknowledge } = await fixture(t)
  await player.toggle()
  acknowledge()
  for (let at = 0; at < 12000; at += 40) {
    if (at < 6000) media.currentTime += 0.04
    packet(at, 0)
    tick(40)
    if (at < 6000) assert.ok(player.playing)
  }
  assert.equal(player.playing, false)
  assert.equal(context.state, 'suspended')
  assert.equal(media.paused, true)
  assert.equal(notices.length, 1)
  assert.doesNotMatch(notices[0]!, /private-signal|blob:/)
  const count = frames.length
  for (let i = 0; i < 5; i++) tick(1000)
  assert.equal(frames.length - count, 5)
  tick(55000)
  assert.match(ends[0]!, /一分钟/)
  assert.equal(context.state, 'closed')
})

test('意外暂停可以继续，过期暂停事件不打断恢复，采集停滞也有超时', async (t) => {
  const { player, media, notices, tick, acknowledge } = await fixture(t)
  await player.toggle()
  media.pause()
  media.onpause!()
  assert.equal(player.playing, false)
  assert.equal(notices.length, 1)
  await player.toggle()
  acknowledge()
  media.onpause!()
  assert.equal(player.playing, true)
  for (let i = 0; i < 6; i++) {
    media.currentTime++
    tick(1000)
  }
  assert.equal(player.playing, false)
  assert.equal(notices.length, 2)
})

test('缺失 seeked 时仅发待机包，重新定位可恢复，结束事件缺失也会释放', async (t) => {
  const { player, media, notices, ends, frames, tick, packet, acknowledge } = await fixture(t)
  await player.toggle()
  acknowledge()
  player.seek(4000)
  acknowledge()
  for (let i = 0; i < 6; i++) {
    packet(i * 1000)
    tick(1000)
  }
  assert.equal(player.playing, false)
  assert.match(notices[0]!, /跳转/)
  assert.equal(frames.length, 6)
  assert.ok(frames.every((f) => !f.pcm.some(Boolean)))
  player.seek(4000)
  media.onseeked!()
  await player.toggle()
  acknowledge()
  packet(6000, 5)
  assert.equal(frames.at(-1)!.pcm[0], 5)
  media.ended = true
  tick(1000)
  assert.ok(player.finishing)
  tick(300)
  tick(8000)
  assert.deepEqual(ends, [undefined])
})

test('自然结束保留解码尾包及最慢设备队列，最后释放本地文件和计时器', async (t) => {
  const { player, media, context, notices, frames, ends, tick, packet, acknowledge } = await fixture(t)
  const revoke = t.mock.method(URL, 'revokeObjectURL')
  const url = media.src
  await player.toggle()
  acknowledge()
  media.ended = true
  media.pause()
  media.onpause!()
  media.onended!()
  assert.ok(player.finishing)
  tick(220)
  packet(200, 9)
  tick(80)
  packet(240, 8)
  assert.deepEqual(
    frames.map((f) => f.pcm[0]),
    [9],
  )
  assert.equal(context.state, 'suspended')
  tick(MUSIC_TARGET_MS + musicRange.max + 5015 + LIVE_BURST_MS)
  assert.deepEqual(ends, [])
  tick(300)
  assert.deepEqual(ends, [undefined])
  assert.deepEqual(notices, [])
  assert.equal(context.state, 'closed')
  assert.equal(revoke.mock.calls[0]!.arguments[0], url)
  const count = frames.length
  tick(61000)
  assert.equal(frames.length, count)
  assert.equal(revoke.mock.callCount(), 1)
})
