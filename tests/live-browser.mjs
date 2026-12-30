// No device capture. Each synthetic display consists of a small in-memory canvas
// and an isolated, constant stereo diagnostic signal. Chrome itself is muted.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { harness, click } from './browser-kit.mjs'
import {
  decodeLiveFrame,
  LIVE_CHANNELS,
  LIVE_FRAMES,
  LIVE_FRAME_MS,
  LIVE_RATE,
  LIVE_PACKET,
  LIVE_LEAD_MS,
} from '../shared/live.ts'

const labels = ['测试声道甲', '测试声道乙']
const levels = [
  [1024, -512],
  [-2048, 1024],
]

function instrument({ sender, skew, levels, rate, frames, bytes }) {
  const origin = performance.timeOrigin
  Object.defineProperty(performance, 'timeOrigin', { get: () => origin + skew })
  const now = () => origin + performance.now()
  const captures = []
  const processors = []
  const contexts = []
  const starts = []
  const forbidden = []
  const targets = new WeakMap()
  const originals = new WeakMap()
  const playing = new WeakMap()
  const meters = new Map()
  let incoming
  const nativeContext = window.AudioContext
  window.AudioContext = class extends nativeContext {
    constructor(options) {
      super(options)
      contexts.push(this)
    }
    createBuffer(...args) {
      const buffer = super.createBuffer(...args)
      // A correction may reuse several older decoded blocks while processing a single packet.
      if (incoming) originals.set(buffer, incoming)
      return buffer
    }
  }
  const processor = window.AudioWorkletNode
  if (sender) {
    window.AudioWorkletNode = class extends processor {
      constructor(ctx, name, options) {
        super(ctx, name, options)
        processors.push(name)
      }
    }
  } else {
    // Listeners must be able to play without AudioWorklet or capture APIs.
    Object.defineProperty(window, 'AudioWorkletNode', { value: undefined })
  }
  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
    value: async () => {
      forbidden.push('microphone')
      throw new Error('禁止真实采集')
    },
  })
  Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
    value: async (options) => {
      if (!sender || !navigator.userActivation.isActive) {
        forbidden.push('unapproved display')
        throw new Error('必须点击选择合成来源')
      }
      const index = captures.length
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 36
      const paint = canvas.getContext('2d')
      paint.fillStyle = index ? '#328be4' : '#309053'
      paint.fillRect(0, 0, 64, 36)
      const display = canvas.captureStream(0)
      const video = display.getVideoTracks()[0]
      const settings = video.getSettings.bind(video)
      video.getSettings = () => ({ ...settings(), displaySurface: index === 1 ? 'window' : 'browser' })
      const session = { video, options }
      captures.push(session)
      // The third picker simulates a user choosing a tab without sharing audio.
      if (index >= levels.length) return display
      const ctx = new nativeContext({ sampleRate: rate })
      const out = ctx.createMediaStreamDestination()
      const signal = ctx.createBuffer(2, rate, rate)
      const source = ctx.createBufferSource()
      for (let c = 0; c < 2; c++) signal.getChannelData(c).fill(levels[index][c] / 32768)
      source.buffer = signal
      source.loop = true
      source.connect(out)
      source.start()
      await ctx.resume()
      const audio = out.stream.getAudioTracks()[0]
      session.audio = audio
      session.context = ctx
      const stop = audio.stop.bind(audio)
      audio.stop = () => {
        if (audio.readyState === 'ended') return
        stop()
        source.stop()
        source.disconnect()
        void ctx.close()
      }
      display.addTrack(audio)
      return display
    },
  })

  let socket
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args)
      socket = this
      this.addEventListener('message', ({ data }) => {
        if (!(data instanceof ArrayBuffer) || data.byteLength !== bytes) return
        const view = new DataView(data)
        incoming = {
          id: String.fromCharCode(...new Uint8Array(data, 4, 36)),
          sequence: view.getUint32(40),
          playAt: view.getFloat64(44),
        }
      })
    }
  }
  const proto = AudioBufferSourceNode.prototype
  const connect = proto.connect
  const start = proto.start
  const stop = proto.stop
  proto.connect = function (destination) {
    if (destination instanceof GainNode) targets.set(this, destination)
    return connect.apply(this, arguments)
  }
  proto.start = function (when = 0, offset = 0) {
    const result = start.apply(this, arguments)
    const buffer = this.buffer
    if (!buffer || buffer.length !== frames) return result
    const packet = originals.get(buffer)
    if (!packet) throw new Error('排程缺少原始数据帧')
    const context = this.context
    const gain = targets.get(this)
    if (gain && meters.get(packet.id)?.gain !== gain) {
      // A passive, unconnected analyser reads the actual post-gain mix.
      // It adds no extra path to the test machine's audio destination.
      const meter = context.createAnalyser()
      meter.fftSize = 1024
      gain.connect(meter)
      meters.set(packet.id, { gain, meter })
    }
    const time =
      now() +
      (when - context.currentTime + (context.baseLatency || 0) + (context.outputLatency || 0) - offset) *
        1000
    const record = {
      ...packet,
      time,
      channels: buffer.numberOfChannels,
      rate: buffer.sampleRate,
      volume: gain?.gain.value,
      samples: [0, 1].map((i) => Math.round(buffer.getChannelData(i)[512] * 32768)),
    }
    starts.push(record)
    playing.set(this, record)
    this.addEventListener(
      'ended',
      () => {
        record.ended = now()
      },
      { once: true },
    )
    return result
  }
  proto.stop = function () {
    const record = playing.get(this)
    if (record) record.stopped = now()
    return stop.apply(this, arguments)
  }
  window.liveTest = {
    wakeAfterSleep: () => {
      skew += 10_000
      document.dispatchEvent(new Event('resume'))
    },
    disconnect: () => socket.close(4111, 'temporary disconnect'),
    level: (id) => {
      const meter = meters.get(id)?.meter
      if (!meter) return 0
      const block = new Float32Array(meter.fftSize)
      meter.getFloatTimeDomainData(block)
      return (block.reduce((sum, value) => sum + value, 0) * 32768) / block.length
    },
    read: () => ({
      processors,
      forbidden,
      starts,
      contexts: contexts.map((c) => c.state),
      captures: captures.map((c) => ({
        video: c.video.readyState,
        audio: c.audio?.readyState,
        signal: c.context?.state,
        options: c.options,
      })),
    }),
    mute: (index, muted) => {
      captures[index].audio.enabled = !muted
    },
    end: (index) => {
      const audio = captures[index].audio
      audio.stop()
      audio.dispatchEvent(new Event('ended'))
    },
    interrupt: () =>
      contexts
        .filter((c) => c.state === 'running')
        .at(-1)
        .suspend(),
  }
}

async function until(check, why, timeout = 9000) {
  const end = Date.now() + timeout
  while (!(await check())) {
    assert.ok(Date.now() < end, why)
    await sleep(20)
  }
}

function row(device, label) {
  return device.page.getByRole('article', { name: label, exact: true })
}
function byId(list, id) {
  return list.filter((frame) => frame.id === id)
}
function count(device, id) {
  return byId(device.received, id).length
}
function median(values) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
}
function key(frame) {
  return frame.id + '-' + frame.sequence
}

async function create(h, name, width, skew = 0, delay = 0, sender = false) {
  const page = await h.page(name, width, width < 500 ? 850 : 950)
  await page.addInitScript(instrument, {
    sender,
    skew,
    levels,
    rate: LIVE_RATE,
    frames: LIVE_FRAMES,
    bytes: LIVE_PACKET,
  })
  const device = {
    name,
    page,
    delay,
    pongs: 0,
    subscriptions: 0,
    sources: [],
    sent: [],
    received: [],
    errors: [],
    sample: () => page.evaluate(() => window.liveTest.read()),
  }
  page.on('websocket', (socket) => {
    function record(payload, outgoing) {
      if (typeof payload === 'string') {
        if (outgoing) {
          const command = JSON.parse(payload)
          if (command.type === 'live.listen' && command.enabled) device.subscriptions++
        }
        if (!outgoing) {
          const event = JSON.parse(payload)
          if (event.type === 'room.state') device.sources = event.room.live
          if (event.type === 'clock.pong') device.pongs++
          if (event.type === 'error') device.errors.push(event.message)
        }
        return
      }
      const frame = decodeLiveFrame(payload)
      if (!frame || payload.length !== LIVE_PACKET) return device.errors.push('无效的二进制帧')
      const packet = { ...frame, at: Date.now() }
      if (outgoing) device.sent.push(packet)
      else device.received.push(packet)
    }
    socket.on('framesent', ({ payload }) => record(payload, true))
    socket.on('framereceived', ({ payload }) => record(payload, false))
  })
  return device
}

async function join(h, d, code) {
  const { page, name, delay } = d
  if (code) {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(code)
    await click(page, '加入空间')
  }
  await page.getByRole('navigation').getByRole('button', { name: '音频同播', exact: true }).click()
  await click(page, '应用声音')
  await page.getByRole('heading', { name: '正在分享的声音' }).waitFor()
  if (delay) assert.ok(await page.getByRole('slider', { name: '本机声音补偿' }).isDisabled())
  await until(() => d.pongs >= 3, name + ' 对时未完成')
}

async function publish(sender, label) {
  await sender.page.getByLabel('声音名称').fill(label)
  await click(sender.page, '选择应用声音')
  await row(sender, label).waitFor()
  await until(() => sender.sources.some((s) => s.label === label), '主机未确认声音发布')
  return sender.sources.find((s) => s.label === label).id
}
async function listen(d, index) {
  await row(d, labels[index]).getByRole('button', { name: '收听', exact: true }).click()
  await d.page.getByLabel(labels[index] + ' 音量').waitFor()
}
async function unlisten(d, index, button = '收听') {
  const article = row(d, labels[index])
  await article.getByRole('button', { name: '停止收听', exact: true }).click()
  await article.getByRole('button', { name: button, exact: true }).waitFor()
}

async function rendered(d, id, index, gain) {
  const expected = ((levels[index][0] + levels[index][1]) * gain) / 2
  await until(
    async () => {
      const measured = await d.page.evaluate((id) => window.liveTest.level(id), id)
      return Math.abs(measured - expected) <= 3
    },
    d.name + ' 未输出预期的通道电平 ' + expected,
  )
}

async function compare(sender, first, second, ids) {
  const observations = await Promise.all([first.sample(), second.sample()])
  const sent = new Map(sender.sent.map((packet) => [key(packet), packet]))
  const runs = []
  for (const [deviceIndex, device] of [first, second].entries()) {
    const starts = observations[deviceIndex].starts
    const received = new Map(device.received.map((packet) => [key(packet), packet]))
    const times = new Map()
    for (const start of starts) {
      const packet = received.get(key(start))
      const original = sent.get(key(start))
      assert.ok(packet && original, '实际播放必须对应发送端、接收端各自观察到的帧')
      assert.equal(original.playAt, 0)
      assert.equal(packet.playAt, start.playAt)
      assert.ok(packet.playAt > 0)
      assert.equal(Buffer.compare(packet.pcm, original.pcm), 0, '主机必须保留原始 PCM')
      assert.equal(start.channels, LIVE_CHANNELS)
      assert.equal(start.rate, LIVE_RATE)
      const left = packet.pcm.readInt16LE(512 * 4)
      const right = packet.pcm.readInt16LE(512 * 4 + 2)
      assert.deepEqual(start.samples, [left, right])
      if (!start.stopped) times.set(key(packet), start)
    }
    runs.push(times)
    for (const [index, id] of ids.entries()) {
      const packets = byId(device.received, id)
      // Backfill is intentionally delivered later than the original capture.
      const lead = median(packets.map((p) => p.playAt - sent.get(key(p)).at))
      assert.ok(Math.abs(lead - LIVE_LEAD_MS) < 180, '主机没有给出预期播放余量')
      const continuous = packets.filter(
        (p, i) =>
          i &&
          p.sequence === packets[i - 1].sequence + 1 &&
          p.playAt - packets[i - 1].playAt === LIVE_FRAME_MS,
      )
      assert.ok(continuous.length >= 10, '未观测到足够的 40ms 连续块')
      const good = byId([...times.values()], id).filter((s) =>
        s.samples.every((v, c) => Math.abs(v - levels[index][c]) <= 1),
      )
      assert.ok(
        good.length >= 10,
        device.name + ' 未正常还原独立立体声信号 ' + JSON.stringify(byId(starts, id).slice(-3)),
      )
      const error = median(
        good.map((f) => Math.abs(f.time - device.delay - f.playAt - (3000 - LIVE_LEAD_MS))),
      )
      assert.ok(error < 60, device.name + ' 本机补偿未应用')
      console.log(
        device.name,
        labels[index],
        good.length,
        '块，提前量中位',
        lead,
        'ms，排程绝对偏差中位',
        error.toFixed(2),
        'ms',
      )
    }
  }
  for (const [i, id] of ids.entries()) {
    const spread = []
    for (const a of byId([...runs[0].values()], id)) {
      const b = runs[1].get(key(a))
      if (!b) continue
      assert.equal(a.playAt, b.playAt)
      spread.push(Math.abs(a.time - first.delay - (b.time - second.delay)))
    }
    assert.ok(spread.length >= 10)
    const worst = Math.max(...spread)
    assert.ok(worst < 90, '扣除本机补偿后接收端软件时间未对齐')
    console.log(labels[i], spread.length, '个共同帧，双端排程最大差', worst.toFixed(2), 'ms')
  }
}

const h = await harness()
const peers = []
try {
  const [host, sender, phone, guest] = await Promise.all([
    create(h, '主机', 1400, 90000, 100),
    create(h, '测试发送端', 1280, 0, 0, true),
    create(h, '移动收听端', 390, -120000, -50),
    create(h, '未订阅者', 1024),
  ])
  peers.push(host, sender, phone, guest)
  await host.page.goto(h.app.url)
  const code = (await host.page.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  await Promise.all(peers.map((d) => join(h, d, d === host ? '' : code)))
  assert.deepEqual((await sender.sample()).captures, [])
  const a = await publish(sender, labels[0])
  const b = await publish(sender, labels[1])
  assert.notEqual(a, b)
  await sender.page
    .getByRole('navigation')
    .getByRole('button', { name: '共享记录', exact: true })
    .click()
  await sender.page.getByText('本机正在分享 2 路应用声音').waitFor()
  await sender.page.getByRole('button', { name: '停止分享声音', exact: true }).waitFor()
  await sender.page.locator('.ongoing').getByRole('button', { name: '管理', exact: true }).click()
  await row(sender, labels[1]).waitFor()
  await until(
    () => byId(sender.sent, a).length >= 5 && byId(sender.sent, b).length >= 5,
    '工作线程未提交双路 PCM',
  )
  assert.ok(
    peers.every((d) => d.received.length === 0),
    '未订阅的页面收到了声音',
  )
  const input = await sender.sample()
  assert.deepEqual(input.processors, ['nearcast-live-pcm', 'nearcast-live-pcm'])
  for (const { audio, video, options } of input.captures) {
    assert.equal(audio, 'live')
    assert.equal(video, 'ended')
    assert.equal(options.systemAudio, 'exclude')
    assert.equal(options.monitorTypeSurfaces, 'exclude')
  }
  await Promise.all([listen(host, 0), listen(phone, 1)])
  for (const d of [host, phone])
    await d.page.getByRole('slider', { name: '本机声音补偿' }).fill(String(d.delay))
  await until(() => count(host, a) >= 10 && count(phone, b) >= 10, '单独订阅未收到对应音频')
  assert.equal(count(host, b), 0)
  assert.equal(count(phone, a), 0)
  await Promise.all([listen(host, 1), listen(phone, 0)])
  await until(() => count(host, b) >= 24 && count(phone, a) >= 24, '两端未同时收到双路声音')
  await until(() => sender.sources.every((s) => s.listeners.length === 2), '收听名单不一致')
  // The rolling 0.7 queue intentionally keeps future PCM unscheduled until
  // it reaches the render horizon. Compare only once both outputs have run.
  for (const d of [host, phone])
    await until(async () => {
      const { starts } = await d.sample()
      return [a, b].every((id) => byId(starts, id).filter((s) => !s.stopped).length >= 18)
    }, d.name + ' 两路声音没有进入滚动排程')
  await compare(sender, host, phone, [a, b])
  await Promise.all([host, phone].flatMap((d) => [rendered(d, a, 0, 0.8), rendered(d, b, 1, 0.8)]))
  assert.equal(sender.received.length, 0, '发送时不应默认回放自己的声音')
  await row(sender, labels[0]).getByRole('button', { name: '本机同播' }).click()
  await rendered(sender, a, 0, 0.8)
  const same = byId(host.received, a).find((p) =>
    byId(sender.received, a).some((q) => key(q) === key(p) && q.playAt === p.playAt),
  )
  assert.ok(same, '发送端未按相同主机时间戳收听')
  await unlisten(sender, 0, '本机同播')
  await until(() => sender.sources.every((s) => s.listeners.length === 2), '未停止本机同播')
  const monitored = sender.received.length
  assert.ok(
    sender.received.every((p) => p.id === a),
    '本机同播收到未选择的来源',
  )
  await host.page.getByLabel(labels[0] + ' 音量').fill('24')
  await until(async () => {
    const h = (await host.sample()).starts
    return Math.abs(byId(h, a).at(-1).volume - 0.24) < 0.01
  }, '音量没有应用到对应通道')
  assert.ok(Math.abs(byId((await host.sample()).starts, b).at(-1).volume - 0.8) < 0.01)
  assert.ok(Math.abs(byId((await phone.sample()).starts, a).at(-1).volume - 0.8) < 0.01)
  await Promise.all([rendered(host, a, 0, 0.24), rendered(host, b, 1, 0.8), rendered(phone, a, 0, 0.8)])
  for (const d of peers) {
    assert.ok(
      await d.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      d.name + ' 界面溢出',
    )
  }
  const before = count(host, b)
  await sender.page.evaluate(() => window.liveTest.mute(1, true))
  await until(() => count(host, b) >= before + 5, '静音后未保持帧时序')
  assert.ok(
    byId(host.received, b)
      .at(-1)
      .pcm.every((v) => v === 0),
    '静音后仍泄露样本',
  )
  assert.ok(
    byId(host.received, a)
      .at(-1)
      .pcm.some((v) => v !== 0),
    '另一通道被意外静音',
  )
  await Promise.all([rendered(host, b, 1, 0), rendered(host, a, 0, 0.24)])
  await sender.page.evaluate(() => window.liveTest.mute(1, false))
  await until(
    () =>
      byId(host.received, b)
        .at(-1)
        .pcm.some((v) => v !== 0),
    '取消静音未恢复音频',
  )
  await unlisten(host, 0)
  await until(() => host.sources.find((s) => s.id === a).listeners.length === 1, '主机没有成功退订')
  const old = count(host, a)
  const current = count(host, b)
  await until(() => count(host, b) >= current + 6, '退订甲后乙也被中断')
  assert.equal(count(host, a), old)
  assert.ok(
    byId((await host.sample()).starts, a).every((s) => s.ended || s.stopped),
    '退订后仍有待播块',
  )
  const again = count(phone, a)
  await phone.page.evaluate(() => window.liveTest.interrupt())
  await until(
    async () => (await phone.sample()).contexts.includes('running') && count(phone, a) >= again + 4,
    '中断后未恢复订阅',
  )
  assert.ok(sender.sources.every((s) => s.listeners.length === (s.id === a ? 1 : 2)))
  await rendered(phone, a, 0, 0.8)
  const priorSubscriptions = phone.subscriptions
  await phone.page.evaluate(() => window.liveTest.wakeAfterSleep())
  await until(
    () => phone.subscriptions >= priorSubscriptions + 2,
    '休眠后时钟跳变未重新请求两路有效音频',
  )
  await rendered(phone, a, 0, 0.8)
  await rendered(phone, b, 1, 0.8)
  const beforeReconnect = count(phone, a)
  await phone.page.evaluate(() => window.liveTest.disconnect())
  await until(
    () => sender.sources.every((s) => s.listeners.length === (s.id === a ? 0 : 1)),
    '离线后旧订阅未清理',
  )
  // Sample after multiple render quanta, before the 500 ms reconnect attempt.
  await sleep(160)
  for (const [index, id] of [a, b].entries()) {
    const expected = ((levels[index][0] + levels[index][1]) * 0.8) / 2
    const level = await phone.page.evaluate((id) => window.liveTest.level(id), id)
    assert.ok(Math.abs(level - expected) <= 3, '短时断线应继续播放本机已缓冲的声音 ' + level)
  }
  await until(
    () =>
      count(phone, a) > beforeReconnect + 4 &&
      sender.sources.every((s) => s.listeners.length === (s.id === a ? 1 : 2)),
    '重新对时后未恢复原订阅',
  )
  await rendered(phone, a, 0, 0.8)
  await row(sender, labels[1]).getByRole('button', { name: '停止分享' }).click()
  await until(
    () => peers.every((d) => d.sources.length === 1 && d.sources[0].id === a),
    '主动停止未传播至所有设备',
  )
  const remaining = count(phone, a)
  await until(() => count(phone, a) >= remaining + 5, '停止另一路影响了活动来源')
  await sender.page.evaluate(() => window.liveTest.end(0))
  await until(() => peers.every((d) => d.sources.length === 0), '外部音轨结束未清理')
  await sender.page.getByLabel('声音名称').fill('无声窗口')
  await click(sender.page, '选择应用声音')
  await sender.page.getByText(/没有可用的音轨/).waitFor()
  await until(
    async () => (await sender.sample()).contexts.every((state) => state === 'closed'),
    '发送端未释放所有上下文',
  )
  const final = await sender.sample()
  assert.equal(final.captures.length, 3)
  assert.ok(final.captures.every((c) => c.video === 'ended'))
  assert.ok(final.captures.slice(0, 2).every((c) => c.audio === 'ended' && c.signal === 'closed'))
  for (const d of peers) {
    const data = await d.sample()
    assert.deepEqual(data.forbidden, [])
    assert.deepEqual(d.errors, [])
    assert.ok(
      data.contexts.every((state) => state === 'closed'),
      d.name + ' 仍有活动音频上下文',
    )
    assert.ok(
      data.starts.every((s) => s.ended || s.stopped),
      d.name + ' 仍有待播音源',
    )
    if (d !== sender) assert.equal(d.sent.length, 0)
  }
  assert.equal(guest.received.length, 0)
  assert.equal(sender.received.length, monitored, '停止本机同播后仍在接收')
  assert.deepEqual(h.errors, [])
  console.log('PASS · 真实 AudioWorklet 双路采集、四会话订阅隔离、独立补偿与音量、静音、停止及释放')
} catch (error) {
  for (const d of peers) {
    const state = await d.sample().catch(() => null)
    if (state)
      console.log(d.name, {
        sent: d.sent.length,
        received: d.received.length,
        errors: d.errors,
        captures: state.captures.map((s) => [s.video, s.audio]),
        contexts: state.contexts,
        starts: state.starts.slice(-2),
      })
    console.log(
      await d.page
        .locator('.audio-switch')
        .innerText({ timeout: 500 })
        .catch(() => ''),
    )
  }
  throw error
} finally {
  await h.close()
}
