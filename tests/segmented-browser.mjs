// Diagnostic WAV levels are read from the Web Audio mix before a final mute. Observe playback and Range headers,
// never the host's sound card, personal files, bearer tokens or playback URLs.
import { pcmPlaylist, verifyPcm, encodedFixture } from './pcm-browser.mjs'
import { observeOutput } from './audio-observer.mjs'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as sleep } from 'node:timers/promises'
import { webkit } from 'playwright-core'
import { AUDIO_PART_BYTES, MAX_AUDIO_BYTES, trackEndAt } from '../shared/media.ts'
import { harness, click, silentWave } from './browser-kit.mjs'

const fromWebKit = process.argv.includes('--from-webkit')
const includeWebKit = fromWebKit || process.argv.includes('--webkit')
const flac = process.argv.includes('--flac')
const aac = process.argv.includes('--aac')
assert.ok(!(flac && aac), '一次只测试一种格式')
assert.ok(
  !process.argv.includes('--24') || (!aac && (flac || process.argv.includes('--pcm'))),
  '--24 仅用于 WAV、FLAC',
)
assert.ok(
  aac || !(process.argv.includes('--441') || process.argv.includes('--short')),
  '--441 和 --short 仅用于 AAC',
)
const shortAac = aac && process.argv.includes('--short')
const pcm = flac || aac || process.argv.includes('--pcm')
const bits = pcm && process.argv.includes('--24') ? 24 : 16
const rate = aac && process.argv.includes('--441') ? 44100 : bits === 24 ? 96000 : 48000
const seconds = aac ? (shortAac ? 180 : 610) : flac ? (bits === 24 ? 120 : 320) : bits === 24 ? 61 : 183
let fullSize = 44 + seconds * rate * (bits / 8) * 2

// Float32 mono has the same byte rate as PCM16 stereo. The packet decoder
// handles integer PCM only, so this fixture always exercises the native decoder.
function nativeWave() {
  const wav = silentWave(seconds, 48000, 1, 32)
  wav.writeUInt16LE(3, 20)
  // Encode the position in a slow, monotonic ramp. This lets us distinguish
  // WebKit's reported cursor from stale audio left over after a seek.
  for (let i = 44; i < wav.length; i += 4) wav.writeFloatLE((10 + (i - 44) / 192000) / 400, i)
  return wav
}

function instrument(trace) {
  const decoded = []
  const reads = []
  const buffers = []
  const streams = []
  const decode = BaseAudioContext.prototype.decodeAudioData
  BaseAudioContext.prototype.decodeAudioData = function (bytes) {
    decoded.push(bytes.byteLength)
    return decode.apply(this, arguments)
  }
  const read = Blob.prototype.arrayBuffer
  Blob.prototype.arrayBuffer = function () {
    reads.push(this.size)
    return read.apply(this, arguments)
  }
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (when, offset) {
    const result = start.apply(this, arguments)
    const context = this.context
    buffers.push({
      duration: this.buffer.duration,
      offset,
      at:
        Date.now() +
        (when - context.currentTime + (context.baseLatency || 0) + (context.outputLatency || 0)) * 1000,
    })
    return result
  }
  const native = AudioContext.prototype.createMediaElementSource
  AudioContext.prototype.createMediaElementSource = function (audio) {
    const source = native.apply(this, arguments)
    const record = { audio, created: Date.now(), playing: [], seeks: [], trace: [] }
    streams.push(record)
    audio.addEventListener('playing', () =>
      record.playing.push({ time: audio.currentTime, at: Date.now() }),
    )
    audio.addEventListener('seeked', () => record.seeks.push(audio.currentTime))
    if (trace) {
      const actual = () => {
        if (!window.latestFrame) return
        const f = window.latestFrame()
        return f && Math.round(1000 * ((400 * f.samples.at(-1)) / f.gain - 10))
      }
      const stamp = (action) =>
        record.trace.push([
          action,
          Date.now(),
          Math.round(audio.currentTime * 1000),
          Math.round(this.currentTime * 1000),
          audio.playbackRate,
          audio.readyState,
          actual(),
        ])
      audio.addEventListener('playing', () => stamp('play'))
      audio.addEventListener('waiting', () => stamp('wait'))
      audio.addEventListener('seeked', () => stamp('seek'))
      const timer = setInterval(() => {
        if (!audio.hasAttribute('src')) clearInterval(timer)
        else if (!audio.paused) stamp('tick')
      }, 100)
    }
    return source
  }
  const rendered = () => {
    const frame = window.latestFrame()
    if (!frame) return null
    return { ms: 1000 * ((400 * frame.samples.at(-1)) / frame.gain - 10), at: frame.at + frame.latency }
  }
  window.readSegmented = () => ({
    decoded,
    reads,
    buffers,
    streams: streams.map(({ audio, created, playing, seeks, trace }) => ({
      created,
      playing,
      seeks,
      trace,
      at: Date.now(),
      cursor: audio.currentTime,
      rendered: rendered(),
      paused: audio.paused,
      attached: audio.hasAttribute('src'),
      error: audio.error?.code ?? null,
      duration: audio.duration,
      buffered: Array.from({ length: audio.buffered.length }, (_, i) => [
        audio.buffered.start(i),
        audio.buffered.end(i),
      ]),
    })),
  })
}

async function until(check, reason, limit = 15000) {
  const end = Date.now() + limit
  while (!(await check())) {
    assert.ok(Date.now() < end, reason)
    await sleep(25)
  }
}

async function peer(page, name) {
  page.setDefaultTimeout(20000)
  await page.addInitScript(observeOutput)
  await page.addInitScript(instrument, process.argv.includes('--trace') && name === 'WebKit')
  const device = { page, name, room: null, sample: () => page.evaluate(() => window.readSegmented()) }
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      const event = JSON.parse(payload)
      if (event.type === 'room.state') device.room = event.room
    }),
  )
  return device
}

async function join(url, device, code) {
  const { page, name } = device
  if (code) {
    await page.goto(url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(code)
    await page.getByLabel('配对码', { exact: true }).press('Enter')
  }
  await page
    .getByRole('navigation')
    .getByRole('button', { name: '音频同播', exact: true })
    .press('Enter')
  await page.getByRole('button', { name: '加入同播', exact: true }).first().press('Enter')
}

const h = await harness()
const devices = []
let safari
const parts = []
const transfers = new Map()
const observed = channel('http.server.request.start')
function observe({ request, response }) {
  if (request.socket.localPort !== h.app.port) return
  const url = new URL(request.url, h.app.url)
  if (
    request.method === 'POST' &&
    url.pathname.startsWith('/api/audio/uploads/') &&
    url.searchParams.has('offset')
  ) {
    parts.push({
      offset: Number(url.searchParams.get('offset')),
      size: Number(request.headers['content-length']),
    })
  }
  if (request.method !== 'GET' || !url.pathname.startsWith('/api/audio/play/')) return
  const ranges = transfers.get(url.pathname) ?? []
  transfers.set(url.pathname, ranges)
  const before = request.socket.bytesWritten
  const record = { range: request.headers.range, at: Date.now() }
  ranges.push(record)
  response.once('close', () => {
    record.status = response.statusCode
    record.content = response.getHeader('Content-Range')
    record.size = Number(response.getHeader('Content-Length'))
    record.sent = request.socket.bytesWritten - before
  })
}

try {
  observed.subscribe(observe)
  devices.push(
    await peer(await h.page('host'), '主机'),
    await peer(await h.page('tablet', 1024, 900), '平板'),
  )
  if (includeWebKit) {
    safari = await webkit.launch({ headless: true })
    const page = await safari.newPage({
      viewport: { width: 393, height: 852 },
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
      locale: 'zh-CN',
      isMobile: true,
      hasTouch: true,
    })
    page.on('pageerror', (error) => h.errors.push('WebKit ' + error.message))
    devices.push(await peer(page, 'WebKit'))
  }
  const host = devices[0]
  const { page } = host
  await page.goto(h.app.url)
  const pin = (await page.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  await Promise.all(devices.map((d) => join(h.app.url, d, d === host ? '' : pin)))
  const files = pcm
    ? pcmPlaylist(seconds, bits, rate)
    : [
        { name: '01-short.wav', mimeType: 'audio/wav', buffer: silentWave(5) },
        { name: '02-range.wav', mimeType: 'audio/wav', buffer: nativeWave() },
        { name: '03-short.wav', mimeType: 'audio/wav', buffer: silentWave(6) },
      ]
  assert.equal(files[1].buffer.length, fullSize)
  const format = flac ? 'FLAC' : aac ? 'AAC' : 'WAV'
  if (flac || aac) {
    files[1] = await encodedFixture(files[1].buffer, bits, format)
    fullSize = files[1].buffer.length
  }
  if (!aac) assert.ok(fullSize > 33 * 1024 * 1024)
  else assert.ok(fullSize < MAX_AUDIO_BYTES)
  if (fromWebKit) files[1].mimeType = 'application/octet-stream'
  const sender = fromWebKit ? devices.at(-1) : host
  console.log('上传端', sender.name)
  await sender.page.getByLabel('上传同播音频').setInputFiles(files)
  await page.getByText(new RegExp(devices.length + ' 台设备已就绪')).waitFor()
  const [first, large, last] = host.room.audio.playlist
  assert.equal(large.segmented, true)
  assert.equal(large.durationMs, seconds * 1000)
  assert.ok(!first.segmented && !last.segmented)
  const count = shortAac ? 0 : Math.ceil(fullSize / AUDIO_PART_BYTES)
  assert.equal(parts.length, count)
  for (const [i, part] of parts.entries()) {
    assert.deepEqual(part, {
      offset: i * AUDIO_PART_BYTES,
      size: Math.min(fullSize - i * AUDIO_PART_BYTES, AUDIO_PART_BYTES),
    })
  }
  assert.equal(transfers.size, 0, '未播放时不应提前下载第二首')
  console.log('测试', format, '上传', fullSize, '字节', shortAac ? '普通文件按块播放' : count + ' 段')
  await click(page, '同步播放')
  await until(() => host.room.audio.running, '未开始播放')
  const boundary = trackEndAt(host.room.audio)
  await page.getByText(`${devices.length} / ${devices.length} 台已预载`).waitFor()
  assert.equal(transfers.size, devices.length, '各设备应独立取得播放授权')
  if (pcm) {
    await verifyPcm({
      devices,
      until,
      large,
      last,
      transfers,
      boundary,
      rate,
      bits,
      seconds,
      format,
      fullSize,
    })
    assert.deepEqual(h.errors, [])
  } else {
    for (const d of devices) {
      const { streams } = await d.sample()
      assert.equal(streams.length, 1, d.name + ' 应预建一个原生播放器')
      assert.ok(streams[0].created < boundary - 300, d.name + ' 未提前建立分段音源')
      assert.equal(streams[0].paused, true)
    }

    async function aligned(d, after, track, tolerance = 400) {
      await until(async () => {
        const record = (await d.sample()).streams.at(-1)
        return record && !record.paused && record.cursor > after && record.playing.length
      }, d.name + ' 的原生时钟没有推进')
      const s = (await d.sample()).streams.at(-1)
      assert.equal(s.error, null)
      const error = s.cursor * 1000 - (s.at - track.anchorMs + track.positionMs)
      const output = s.rendered
      assert.ok(output && Number.isFinite(output.ms))
      const renderError = output.ms - (output.at - track.anchorMs + track.positionMs)
      console.log(
        d.name,
        '原生播放进度',
        s.cursor.toFixed(3),
        's，游标偏差',
        Math.round(error),
        'ms，实际渲染偏差',
        Math.round(renderError),
        'ms',
      )
      // The mixer is the timing oracle. WebKit can report a frozen currentTime
      // while its audio graph is continuing to render the right samples.
      if (d.name !== 'WebKit') assert.ok(Math.abs(error) < tolerance, d.name + ' 报告的原生进度未对齐')
      assert.ok(
        Math.abs(renderError) < tolerance,
        d.name + ' 渲染音频未跟上房间时间或仍在输出跳转前的数据',
      )
    }
    await until(() => devices.every((d) => d.room.audio.trackId === large.trackId), '主机未切入分段曲目')
    assert.equal(host.room.audio.anchorMs, boundary)
    await Promise.all(devices.map((d) => aligned(d, 0.4, host.room.audio)))
    await click(page, '暂停同播')
    await until(() => devices.every((d) => !d.room.audio.running), '暂停未同步')
    await until(
      async () => (await Promise.all(devices.map((d) => d.sample()))).every((s) => s.streams[0].paused),
      '原生音频未暂停',
    )
    await click(page, '同步播放')
    await until(() => host.room.audio.running, '分段曲目未恢复播放')
    const resumed = host.room.audio
    await Promise.all(devices.map((d) => aligned(d, resumed.positionMs / 1000 + 0.3, resumed)))

    const bar = page.getByLabel('房间播放进度')
    const target = seconds * 1000 - 4500
    await bar.fill(String(target))
    await bar.press('Enter')
    await until(() => devices.every((d) => d.room.audio.positionMs === target), '原生曲目未应用跳转')
    const seek = host.room.audio
    const end = trackEndAt(seek)
    if (process.argv.includes('--trace'))
      console.log('参考时间', boundary, resumed.anchorMs, seek.anchorMs)
    await Promise.all(devices.map((d) => aligned(d, target / 1000 + 0.4, seek)))
    await until(() => Date.now() >= seek.anchorMs + 3100, '未到达稳定收听阶段')
    await Promise.all(devices.map((d) => aligned(d, target / 1000 + 2.5, seek, 200)))
    await page.getByText(`${devices.length} / ${devices.length} 台已预载`).waitFor()
    await until(
      () => devices.every((d) => d.room.audio.trackId === last.trackId),
      '分段音频没有切回小文件',
    )
    for (const d of devices) {
      assert.equal(d.room.audio.anchorMs, end)
      const sample = await d.sample()
      if (sample.streams[0].trace.length) console.table(sample.streams[0].trace)
      assert.equal(sample.streams.length, 1, d.name + ' 拖动、恢复不应重复创建原生播放器')
      assert.ok(
        sample.streams[0].seeks.some((t) => t >= target / 1000 - 0.1),
        d.name + ' 未使用原生 seek',
      )
      assert.ok(sample.decoded.length >= 2)
      assert.ok(
        [...sample.decoded, ...sample.reads].every((size) => size <= MAX_AUDIO_BYTES),
        d.name + ' 误将大文件读入完整缓冲',
      )
      const final = sample.buffers.find((s) => Math.abs(s.duration - 6) < 0.01)
      assert.ok(final && Math.abs(final.at - end) < 150, d.name + ' 切回 Web Audio 时未对齐')
      await until(async () => !(await d.sample()).streams[0].attached, d.name + ' 未释放原生资源')
    }
    await click(page, '暂停同播')
    for (const ranges of transfers.values()) {
      const partial = ranges.filter((r) => r.status === 206)
      const preloaded = partial.filter((r) => r.at < boundary - 300).reduce((sum, r) => sum + r.sent, 0)
      assert.ok(preloaded > 0 && preloaded < fullSize / 2, '预载阶段须读取部分原始数据')
      assert.ok(!ranges.some((r) => r.status === 200 && r.size === fullSize), '播放路径发起整曲传输')
      assert.ok(
        partial.some((r) => r.at < boundary && r.content?.endsWith('/' + fullSize)),
        '没有提前收到 HTTP 206',
      )
      assert.ok(
        partial.every((r) => r.range && r.size > 0 && r.size <= AUDIO_PART_BYTES),
        '分段播放返回了整曲',
      )
      assert.ok(
        partial.some((r) => Number(r.content?.match(/^bytes (\d+)-/)?.[1]) > fullSize * 0.75),
        '未远距离读取后段数据',
      )
      console.log(
        'Range 响应',
        partial.length,
        '个，最大',
        Math.max(...partial.map((r) => r.size)),
        '字节，预载写出约',
        (preloaded / 1024 / 1024).toFixed(2),
        'MiB（含响应头）',
      )
    }
    assert.deepEqual(h.errors, [])
    console.log('PASS ·', devices.length, '端分段上传、Range 预载、暂停恢复、远距离跳转和混排切换')
  }
} catch (error) {
  for (const device of devices) {
    const sample = await device.sample().catch(() => null)
    console.log(device.name, JSON.stringify(sample))
    console.log(
      (
        await device.page
          .locator('.media-card')
          .innerText({ timeout: 1000 })
          .catch(() => '')
      ).slice(0, 500),
    )
  }
  for (const ranges of transfers.values())
    console.log('Range 记录', [
      ...ranges.filter((r) => r.size >= fullSize).slice(0, 2),
      ...ranges.slice(-2),
    ])
  throw error
} finally {
  observed.unsubscribe(observe)
  try {
    await safari?.close()
  } finally {
    await h.close()
  }
}
