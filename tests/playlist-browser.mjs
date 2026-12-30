// Test only generated, constant PCM levels in muted, isolated browser contexts.
// The analyser observes actual rendered samples before system output.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { harness, click, silentWave, shot } from './browser-kit.mjs'
import { PRELOAD_MS, trackEndAt } from '../shared/media.ts'

const mixed = process.argv.includes('--mixed-output')
function install({ skew, rate }) {
  if (rate) {
    // Change only the test context's software rate, never the system device.
    window.AudioContext = class extends AudioContext {
      constructor(options) {
        super({ ...options, sampleRate: rate })
      }
    }
  }
  const origin = performance.timeOrigin
  Object.defineProperty(performance, 'timeOrigin', { value: origin + skew })
  const now = () => origin + performance.now()
  let analyser
  const starts = []
  const sources = new WeakMap()
  // A newly measured clock can replace a still pending start. Exclude only
  // sources explicitly stopped *before* their first renderable sample.
  const stop = AudioBufferSourceNode.prototype.stop
  AudioBufferSourceNode.prototype.stop = function (when = 0) {
    const item = sources.get(this)
    const at = this.context.currentTime
    const result = stop.apply(this, arguments)
    if (item) {
      item.stoppedAt = at
      item.stopLatency = ((this.context.outputLatency || 0) + (this.context.baseLatency || 0)) * 1000
      if (Math.max(when, at) < item.when) item.cancelledAt = at
    }
    return result
  }
  const connect = GainNode.prototype.connect
  const mobileBuses = new WeakSet()
  const mediaConnect = MediaElementAudioSourceNode.prototype.connect
  MediaElementAudioSourceNode.prototype.connect = function (destination) {
    if (this.mediaElement.loop && this.mediaElement.src.startsWith('blob:')) mobileBuses.add(destination)
    return mediaConnect.apply(this, arguments)
  }
  GainNode.prototype.connect = function (destination) {
    const result = connect.apply(this, arguments)
    if (destination instanceof MediaStreamAudioDestinationNode) mobileBuses.add(this)
    if (destination === this.context.destination || mobileBuses.has(destination)) {
      analyser = this.context.createAnalyser()
      analyser.fftSize = 32768
      connect.call(this, analyser)
    }
    return result
  }
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
    const ctx = this.context
    const code = Math.round(this.buffer.getChannelData(0)[1024] * 16)
    const item = {
      code,
      when,
      offset,
      duration,
      scheduled: now(),
      latency: ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000,
      lead: 1000 * (when - ctx.currentTime),
    }
    const result = start.apply(this, arguments)
    this.addEventListener(
      'ended',
      () => {
        item.ended = now()
      },
      { once: true },
    )
    sources.set(this, item)
    starts.push(item)
    return result
  }
  window.readStarts = () => starts.filter((item) => item.cancelledAt === undefined)
  window.cancelledStarts = () => starts.filter((item) => item.cancelledAt !== undefined)
  window.readMix = async ([a, b, target]) => {
    // Arm the observer inside each page before the transition. A host-runner
    // scheduling delay must not move the entire boundary out of the analyser
    // history (only 341 ms at 96 kHz).
    const due = target + 120
    while (now() < due) await new Promise((resolve) => setTimeout(resolve, Math.max(1, due - now())))
    const samples = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(samples)
    const ctx = analyser.context
    const at = now()
    // The last gain node is now the browser/native routing gate. Compare
    // the samples with the listener's actual playlist volume instead.
    const volume = document.querySelector('.local-audio input[aria-label="本机音量"]').valueAsNumber
    if (volume !== 80) throw new Error('播放列表初始音量不符合测试条件')
    const scale = volume / 100 / 16
    const threshold = ((a + b) / 2) * scale
    const change = samples.findIndex((v, i) => i > 300 && v > threshold)
    if (change < 512 || change > samples.length - 512) {
      return {
        change,
        rate: ctx.sampleRate,
        relative: at - target,
        levels: [0, 500, 16000, 32000].map((i) => samples[i] / scale),
        starts: starts.slice(-2),
      }
    }
    const around = samples.subarray(change - 500, change + 500)
    const silence = around.filter((v) => v < a * scale * 0.35).length
    const overlap = around.filter((v) => v > (b + a * 0.55) * scale).length
    const onset =
      at +
      (ctx.baseLatency + (ctx.outputLatency || 0) - (samples.length - change) / ctx.sampleRate) * 1000
    return {
      change,
      onset,
      silence,
      overlap,
      rate: ctx.sampleRate,
      before: Math.round(samples[change - 300] / scale),
      after: Math.round(samples[change + 300] / scale),
    }
  }
}

async function until(fn, message, timeout = 8000) {
  const end = Date.now() + timeout
  while (!fn()) {
    assert.ok(Date.now() < end, message)
    await wait(12)
  }
}

async function create(h, name, skew, width, requestedRate = 0, targetDelay = 0) {
  const page = await h.page(name, width, width < 430 ? 820 : 980)
  const peer = {
    page,
    name,
    delay: mixed ? targetDelay : 0,
    rate: mixed ? requestedRate : 0,
    downloads: [],
    pongs: 0,
    starts: () => page.evaluate(() => window.readStarts()),
  }
  await page.addInitScript(install, { skew, rate: peer.rate })
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      const e = JSON.parse(payload)
      if (e.type === 'room.state') peer.room = e.room
      if (e.type === 'clock.pong') peer.pongs++
      if (e.type === 'error') console.warn('房间指令返回错误', e.message)
    }),
  )
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (r.method() === 'GET' && path.startsWith('/api/files/'))
      peer.downloads.push({ id: path.split('/').at(-1), at: Date.now() })
  })
  return peer
}

function wave(name, seconds, level) {
  const buffer = silentWave(seconds, 48000)
  for (let i = 44; i < buffer.length; i += 2) buffer.writeInt16LE(2048 * level, i)
  return { name, mimeType: 'audio/wav', buffer }
}

async function join(h, peer, code) {
  const { page, name } = peer
  if (code) {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(code)
    await click(page, '加入空间')
  }
  await page.getByRole('navigation').getByRole('button', { name: '音频同播', exact: true }).click()
  if (peer.delay) {
    const adjust = page.getByRole('slider', { name: '延迟微调' })
    await adjust.fill(String(peer.delay))
    assert.equal(await adjust.inputValue(), String(peer.delay))
  }
  await click(page, '加入同播')
  await until(() => peer.pongs >= 3, '时钟采样未完成')
}

async function readBoundary(peers, at, a, b, expected) {
  const observations = await Promise.all(
    peers.map(async (peer) => {
      const mix = await peer.page.evaluate((args) => window.readMix(args), [a, b, at + peer.delay])
      console.log(peer.name, a + '→' + b, '音频采样边界', mix)
      assert.equal(mix.before, a)
      assert.equal(mix.after, b)
      assert.ok(mix.silence <= 2, '切歌点存在额外静音')
      assert.ok(mix.overlap <= 2, '切歌点存在重叠')
      if (peer.rate) assert.equal(mix.rate, peer.rate)
      const adjusted = mix.onset - peer.delay
      assert.ok(Math.abs(adjusted - at) < 85, '切歌点未保留本机延迟补偿')
      return adjusted
    }),
  )
  const spread = Math.max(...observations) - Math.min(...observations)
  console.log(mixed ? '扣除手动补偿的同轮切点极差' : '同轮切歌软件时刻极差', spread.toFixed(2), 'ms')
  assert.ok(spread < 80, '各端切换时间未对齐')
  await until(() => peers.every((p) => p.room.audio.trackId === expected), '跨曲后主机状态有误')
  for (const peer of peers) assert.equal(peer.room.audio.anchorMs, at)
}
const h = await harness()
try {
  const peers = await Promise.all([
    create(h, '主机', 0, 1360),
    create(h, '客厅平板', 3150, 1024, 96000, 150),
    create(h, '手机', -4800, 390, 44100, -100),
  ])
  const [host, tablet, phone] = peers
  const { page } = host
  await page.goto(h.app.url)
  const pin = (await page.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  await Promise.all(peers.map((peer) => join(h, peer, peer === host ? '' : pin)))
  const files = [wave('01 海岸.wav', 23, 1), wave('02 风声.wav', 4.25, 2), wave('03 雨后.wav', 3, 3)]
  const picker = page.getByLabel('上传同播音频')
  await picker.setInputFiles(files)
  await page.getByText(/3 台设备已就绪/).waitFor()
  const [first, second, third] = host.room.audio.playlist.map((t) => t.trackId)
  assert.equal(new Set([first, second, third]).size, 3)
  for (const p of peers) {
    assert.deepEqual(
      p.downloads.map((d) => d.id),
      [first],
    )
    assert.deepEqual(await p.starts(), [])
  }
  // The tablet retries automatically, the phone retries manually. Neither
  // failure may restart or interrupt the active song.
  await tablet.page.route('**/api/files/' + second, (route) => route.abort('failed'), { times: 1 })
  await phone.page.route('**/api/files/' + second, (route) => route.abort('failed'), { times: 1 })
  await click(page, '同步播放')
  await until(() => host.room.audio.running, '房间未开始播放')
  const initial = host.room.audio
  const boundary = trackEndAt(initial)
  const nextBoundary = boundary + initial.playlist[1].durationMs
  await Promise.all([
    click(phone.page, '重试预载'),
    tablet.page.getByText('即将自动重试', { exact: true }).waitFor(),
  ])
  await page.getByText('3 / 3 台已预载').waitFor()
  for (const p of peers) {
    const preload = p.downloads.filter((d) => d.id === second)
    assert.equal(preload.length, p === host ? 1 : 2)
    if (p === tablet) assert.ok(preload[1].at - preload[0].at >= 1400, '自动重试没有退避')
    const lead = boundary - preload[0].at
    assert.ok(lead > PRELOAD_MS - 1400 && lead <= PRELOAD_MS + 200, '未按曲末窗口预载')
    assert.equal(
      p.downloads.some((d) => d.id === third),
      false,
    )
    const starts = await p.starts()
    const cancelled = await p.page.evaluate(() => window.cancelledStarts())
    if (cancelled.length)
      console.log(
        p.name,
        '校时期间提前撤销',
        cancelled.map((c) => Math.round((c.when - c.cancelledAt) * 1000)),
        'ms',
      )
    assert.deepEqual(
      starts.map((s) => s.code),
      [1, 2],
      JSON.stringify(starts),
    )
    assert.ok(starts[1].lead > 15000)
    console.log(p.name, '第二首提前下载', lead, 'ms，提前排程', Math.round(starts[1].lead), 'ms')
  }
  if (!mixed) {
    await shot(page, 'playlist')
    await shot(phone.page, 'playlist-mobile')
  }
  for (const width of [320, 390, 740, 742, 840, 1024, 1210]) {
    await tablet.page.setViewportSize({ width, height: 870 })
    const size = await tablet.page.evaluate(() => ({
      viewport: innerWidth,
      width: document.documentElement.scrollWidth,
    }))
    assert.ok(size.width <= size.viewport, '播放列表溢出 ' + width)
  }
  await readBoundary(peers, boundary, 1, 2, second)
  await page.getByText('3 / 3 台已预载').waitFor()
  for (const p of peers) {
    assert.equal(p.downloads.filter((d) => d.id === third).length, 1)
    const starts = await p.starts()
    assert.deepEqual(
      starts.map((s) => s.code),
      [1, 2, 3],
      p.name + ' ' + JSON.stringify(starts),
    )
    assert.ok(starts[2].lead > 2400)
  }
  await readBoundary(peers, nextBoundary, 2, 3, third)
  await until(() => peers.every((p) => !p.room.audio.running), '顺序播放应在末曲后停止')
  for (const p of peers) {
    const starts = await p.starts()
    assert.deepEqual(
      starts.map((s) => s.code),
      [1, 2, 3],
      p.name + ' ' + JSON.stringify(starts),
    )
    assert.equal(p.downloads.length, p === host ? 3 : 4)
  }
  await click(page, '同步播放')
  await until(
    () => host.room.audio.trackId === first && host.room.audio.running,
    '播完再播放应回到第一首',
  )
  await click(page, '暂停同播')
  await until(() => !host.room.audio.running, '暂停未生效')
  await click(page, '下一首')
  await until(() => host.room.audio.trackId === second, '未切换到第二首')
  await click(phone.page, '上一首')
  await until(() => host.room.audio.trackId === first, '未切换到第一首')
  await click(page, '上移 ' + files[2].name)
  await until(() => peers.every((p) => p.room.audio.playlist[1].trackId === third), '各端列表未同步重排')
  await page.locator('.track-title').filter({ hasText: files[2].name }).click()
  await until(() => host.room.audio.trackId === third, '未切换到指定曲目')
  await page.getByLabel('播放模式').selectOption('one')
  await until(() => peers.every((p) => p.room.audio.loop === 'one'), '单曲循环未同步')
  await click(page, '同步播放')
  await until(() => host.room.audio.running, '未恢复')
  const cycle = trackEndAt(host.room.audio)
  await until(() => host.room.audio.anchorMs === cycle, '单曲未循环')
  assert.equal(host.room.audio.trackId, third)
  await click(page, '暂停同播')
  await until(() => !host.room.audio.running, '暂停未同步')
  await page.getByLabel('播放模式').selectOption('all')
  await until(() => peers.every((p) => p.room.audio.loop === 'all'), '列表循环未同步')
  await click(page, '移出 ' + files[2].name)
  await page.locator('.track-row').filter({ hasText: files[2].name }).click()
  await until(() => peers.every((p) => p.room.audio.playlist.length === 3), '房间音频没能重新加入')
  await click(page, '清空播放列表')
  await click(page, '清空列表')
  await until(() => peers.every((p) => p.room.audio.playlist.length === 0), '清空播放列表未同步')
  assert.equal(host.room.items.length, 3)

  // Simulate one receiver whose HTTP transfer is still in flight at the join.
  // Re-adding the existing files also exercises the writer's local serialization.
  const library = page.locator('.track-row')
  await library.filter({ hasText: files[1].name }).click()
  await library.filter({ hasText: files[2].name }).click()
  await until(() => peers.every((p) => p.room.audio.playlist.length === 2), '连续点选的列表不完整')
  assert.deepEqual(
    host.room.audio.playlist.map((t) => t.trackId),
    [second, third],
  )
  await page.getByText(/3 台设备已就绪/).waitFor()
  let delayed
  await phone.page.route(
    '**/api/files/' + third,
    (route) => {
      delayed = route
    },
    { times: 1 },
  )
  const before = (await phone.starts()).length
  const requests = phone.downloads.length
  await click(page, '同步播放')
  await until(() => host.room.audio.running && delayed, '未能暂停目标预载传输')
  const delayedBoundary = trackEndAt(host.room.audio)
  await page.getByText('2 / 3 台已预载').waitFor()
  await readBoundary([host, tablet], delayedBoundary, 2, 3, third)
  assert.equal((await phone.starts()).length, before + 1)
  await wait(Math.max(0, delayedBoundary + 680 - Date.now()))
  await delayed.continue()
  await page.getByText(/3 台设备已就绪/).waitFor()
  const resumed = (await phone.starts()).slice(before)
  assert.deepEqual(
    resumed.map((s) => s.code),
    [2, 3],
  )
  assert.equal(phone.downloads.length, requests + 1, '主曲与预载应复用同一次下载')
  const late = resumed[1]
  assert.ok(late.offset > 0.55 && late.offset < 2, '迟到时未按当前进度加入')
  const offsetError =
    late.offset * 1000 - (late.scheduled + late.latency - phone.delay - delayedBoundary)
  assert.ok(Math.abs(offsetError) < 85, '迟到设备没有追齐')
  console.log(
    '故意延迟第三端，追入位置',
    Math.round(late.offset * 1000),
    'ms，软件排程偏差',
    offsetError.toFixed(2),
    'ms',
  )
  await click(page, '暂停同播')
  assert.deepEqual(h.errors, [])
  console.log('PASS · 三端共享列表、20 秒预传解码、失败重试、两处 PCM 边界、循环和播放列表管理')
} finally {
  await h.close()
}
