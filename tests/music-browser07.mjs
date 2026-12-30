// A real loopback room and two isolated muted browsers. Synthetic stereo PCM
// only. --tab selects a uniquely titled generated tab in this temporary profile.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { MacMusic } from '../server/mac-music.ts'
import { LIVE_BYTES, LIVE_PACKET, decodeLiveFrame } from '../shared/live.ts'
import { click, button, harness, silentWave } from './browser-kit.mjs'

const arg = process.argv[2] ?? '--file'
assert.ok(['--file', '--script', '--process', '--mac', '--tab', '--refuse'].includes(arg))
const mac = arg === '--mac'
const desktop = arg === '--process' || mac
const isFile = arg === '--file' || arg === '--script'
const mobile = isFile
const reference = 'private-signal-test.wav'
const sample = silentWave(25, 48000, 2)
for (let i = 44; i < sample.length; i += 4) {
  const pos = (i - 44) / (48000 * 4)
  const left = pos >= 23 ? 1792 : pos >= 5 ? -1280 : 1024
  sample.writeInt16LE(left, i)
  sample.writeInt16LE(-left / 2, i + 2)
}
const pcm = sample.subarray(44, 44 + LIVE_BYTES).toString('base64')
const title = arg === '--tab' ? 'NearcastSignal-' + randomBytes(8).toString('hex') : undefined
const bridge = []
let released = false
const macMusic = mac ? new MacMusic('') : undefined
if (mac)
  macMusic.launch = () => {
    let sync,
      id,
      seq = 0,
      timer,
      awaitMonitor = false
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      kill() {
        throw Error('late shutdown')
      },
    })
    const send = (type, extra = {}) =>
      child.stdout.write(JSON.stringify({ v: 1, type, id, ...extra }) + '\n')
    child.stdin.on('data', (part) => {
      const e = JSON.parse(part)
      bridge.push(e)
      if (e.type === 'appOpen') {
        id = e.id
        sync = e.sync
        send('appOpened', { sync })
        timer = setInterval(() => send('appPcm', { seq: ++seq, pcm }), 40)
      } else if (e.type === 'appMonitor') awaitMonitor = true
      else if (e.type === 'appAck' && awaitMonitor) {
        send('appSynced')
        awaitMonitor = false
      }
    })
    child.stdin.on('finish', () => {
      released = true
      clearInterval(timer)
      child.exitCode = 0
      child.emit('exit', 0)
      child.emit('close', 0)
    })
    return child
  }

function observe({ windows, pcm, bytes, script, refuse, real }) {
  const probe = (window.probe = {
    events: [],
    starts: [],
    contexts: [],
    captures: [],
    revoked: [],
    cancellations: 0,
  })
  const map = new WeakMap()
  const create = URL.createObjectURL
  const revoke = URL.revokeObjectURL
  URL.createObjectURL = function (value) {
    const uri = create.apply(this, arguments)
    if (value instanceof File) probe.file = uri
    return uri
  }
  URL.revokeObjectURL = function (uri) {
    probe.revoked.push(uri)
    return revoke.apply(this, arguments)
  }
  if (script) Object.defineProperty(BaseAudioContext.prototype, 'audioWorklet', { get: () => undefined })
  let incoming
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args)
      if (!this.url.endsWith('/ws')) return
      probe.room = this
      this.addEventListener('message', ({ data }) => {
        if (!(data instanceof ArrayBuffer) || data.byteLength !== bytes) return
        const view = new DataView(data)
        incoming = { seq: view.getUint32(40), playAt: view.getFloat64(44) }
      })
    }
  }
  window.AudioContext = class extends AudioContext {
    constructor(...args) {
      super(...args)
      probe.contexts.push(this)
    }
    createBuffer(...args) {
      const data = super.createBuffer(...args)
      if (incoming) map.set(data, incoming)
      return data
    }
  }
  const play = AudioBufferSourceNode.prototype.start
  const links = new WeakMap()
  const connect = AudioBufferSourceNode.prototype.connect
  AudioBufferSourceNode.prototype.connect = function (destination) {
    links.set(this, destination)
    return connect.apply(this, arguments)
  }
  const media = MediaElementAudioSourceNode.prototype.connect
  MediaElementAudioSourceNode.prototype.connect = function (destination) {
    if (this.mediaElement.src === probe.file) probe.captures.push(destination.constructor.name)
    return media.apply(this, arguments)
  }
  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0) {
    const result = play.apply(this, arguments)
    const packet = map.get(this.buffer)
    if (!packet || this.buffer.length !== 1920) return result
    const ctx = this.context
    const gain = links.get(this)
    if (!probe.meter || probe.meter.context !== ctx) {
      probe.meter = ctx.createAnalyser()
      probe.meter.fftSize = 1024
      gain.connect(probe.meter)
    }
    const ahead = when - ctx.currentTime + (ctx.baseLatency || 0) + (ctx.outputLatency || 0) - offset
    const start = performance.timeOrigin + performance.now() + ahead * 1000
    probe.starts.push({
      ...packet,
      start,
      l: Math.round(this.buffer.getChannelData(0)[512] * 32768),
      r: Math.round(this.buffer.getChannelData(1)[512] * 32768),
    })
    return result
  }
  probe.peak = () => {
    if (!probe.meter) return 0
    const data = new Float32Array(probe.meter.fftSize)
    probe.meter.getFloatTimeDomainData(data)
    return Math.max(...data.map(Math.abs)) * 32768
  }
  if (windows) {
    let handler,
      id,
      timer,
      seq = 0,
      quiet = false
    const send = (type, extra = {}) => handler({ data: { v: 1, id, type, ...extra } })
    window.chrome ??= {}
    Object.defineProperty(window.chrome, 'webview', {
      value: {
        addEventListener(type, fn) {
          if (type === 'message') handler = fn
        },
        postMessage(text) {
          const e = JSON.parse(text)
          if (e.type === 'hello') send('ready', { platform: 'windows', enabled: false, appAudio: true })
          if (!e.type.startsWith('app')) return
          probe.events.push(e)
          if (e.type === 'appOpen') {
            id = e.id
            send('appOpened', { sync: e.sync })
            timer = setInterval(() => send('appPcm', { seq: ++seq, pcm }), 40)
          }
          if (e.type === 'appMonitor') quiet = true
          if (e.type === 'appAck' && quiet) {
            quiet = false
            send('appSynced')
          }
          if (e.type === 'appClose') clearInterval(timer)
        },
      },
    })
  }
  if (refuse)
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async (options) => {
        const stream = document.createElement('canvas').captureStream(0)
        stream.getVideoTracks()[0].getSettings = () => ({ displaySurface: 'browser' })
        const audio = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]
        audio.getSettings = () => ({ suppressLocalAudioPlayback: false })
        stream.addTrack(audio)
        for (const track of stream.getTracks()) {
          const stop = track.stop.bind(track)
          track.stop = () => {
            probe.cancellations++
            stop()
          }
        }
        probe.requested = options.audio.suppressLocalAudioPlayback
        return stream
      },
    })
  if (real) {
    const original = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async (options) => {
        const stream = await original(options)
        const track = stream.getAudioTracks()[0]
        probe.result = {
          surface: stream.getVideoTracks()[0]?.getSettings().displaySurface,
          audio: !!track,
          suppressed: track?.getSettings().suppressLocalAudioPlayback,
        }
        probe.picked = track
        return stream
      },
    })
  }
}
const h = await harness({ macMusic, captureTitle: title })
const uploads = [],
  live = [],
  commands = []
const median = (arr) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)]
const dump = async (p) =>
  p.evaluate(() => ({
    starts: probe.starts.slice(-2),
    peak: probe.peak(),
    events: probe.events.slice(-3),
    result: probe.result,
    states: probe.contexts.map((c) => c.state),
    captures: probe.captures,
    notices: document.querySelector('[role="alert"]')?.textContent,
    status: document.querySelector('.live-source')?.innerText,
  }))
let host, peer, source
try {
  host = await h.page('music-host', mobile ? 390 : 1366, 860)
  peer = await h.page('music-listener', 360, 850)
  for (const page of [host, peer]) {
    await page.addInitScript(observe, {
      windows: arg === '--process' && page === host,
      pcm,
      bytes: LIVE_PACKET,
      script: arg === '--script',
      refuse: arg === '--refuse',
      real: arg === '--tab',
    })
    page.setDefaultTimeout(12000)
    page.on('request', (req) => {
      if (req.method() !== 'GET' && !req.url().endsWith('/api/join')) uploads.push(req.method())
    })
    page.on('websocket', (socket) => {
      if (!socket.url().endsWith('/ws')) return
      socket.on('framesent', ({ payload }) => {
        if (typeof payload === 'string') {
          const p = JSON.parse(payload)
          if (p.type.startsWith('live.')) commands.push({ ...p, owner: page === host })
          if (payload.includes(reference) || payload.includes('blob:')) h.errors.push('file name leak')
        } else {
          const frame = decodeLiveFrame(payload)
          if (!frame) h.errors.push('not audio')
          else live.push(frame)
        }
      })
    })
  }
  await host.goto(h.app.url)
  const code = (await host.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  await peer.goto(h.app.url + '/?join=1')
  await peer.getByLabel('设备名称').fill('收听端')
  await peer.getByLabel('配对码', { exact: true }).fill(code)
  await click(peer, '加入空间')
  for (const p of [host, peer]) {
    await p.getByRole('navigation').getByRole('button', { name: '音频同播', exact: true }).click()
    await click(p, '应用声音')
  }
  await click(peer, '低延迟')
  if (desktop) {
    await host.getByLabel('由邻享接管本机声音').check()
    await click(host, '选择音乐应用')
  } else if (isFile) {
    await host
      .getByLabel('选择单曲文件')
      .setInputFiles({ name: reference, mimeType: 'audio/wav', buffer: sample })
  } else {
    if (title) {
      source = await host.context().newPage()
      await source.setContent('<title>' + title + '</title><button>Start</button>')
      await source.evaluate(() => {
        document.querySelector('button').onclick = async () => {
          const ctx = new AudioContext({ sampleRate: 48000 })
          const noise = ctx.createBuffer(2, 48000, 48000)
          for (let n = 0; n < 48000; n++) {
            const value = (((n * 37) % 1024) - 512) / 32768
            noise.getChannelData(0)[n] = value
            noise.getChannelData(1)[n] = value / 2
          }
          const s = ctx.createBufferSource()
          const gain = (window.signal = ctx.createGain())
          s.buffer = noise
          s.loop = true
          s.connect(gain)
          gain.connect(ctx.destination)
          s.start()
          window.source = ctx
          await ctx.resume()
        }
      })
      await source.getByRole('button').click()
      await source.waitForFunction(() => window.source.state === 'running')
      await host.bringToFront()
    }
    await click(host, '标签页同播放歌')
  }
  if (arg === '--refuse') {
    await host.getByText(/浏览器没有确认关闭原声/).waitFor()
    assert.ok(
      await host.evaluate(
        () =>
          probe.requested &&
          probe.cancellations === 2 &&
          probe.contexts.slice(1).every((c) => c.state === 'closed'),
      ),
    )
    assert.deepEqual(commands, [])
    assert.equal(live.length, 0)
    console.log('PASS 拒绝未确认抑制原声的标签，音视频均释放，零发布')
  } else {
    await click(peer, '收听')
    await button(peer, '停止收听').waitFor()
    for (const p of [host, peer]) {
      await p.getByRole('slider', { name: '本机音乐补偿' }).waitFor()
      assert.equal(await p.locator('.live-target strong').textContent(), '1000 ms')
      assert.equal(await p.getByRole('slider', { name: '本机声音补偿' }).count(), 0)
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    }
    if (isFile) {
      await delay(1050)
      assert.ok(live.length && live.every((frame) => frame.pcm.every((n) => !n)))
      assert.equal(await peer.getByText(reference).count(), 0)
      await host.getByText(/锁屏暂停会结束音乐分享/).waitFor()
      await click(host, '开始放歌')
    }
    for (const p of [host, peer])
      await p.waitForFunction(
        () => probe.starts.filter((s) => Math.abs(s.l) > 1).length >= 25 && probe.peak() > 15,
      )
    const data = await Promise.all([host, peer].map((p) => p.evaluate(() => probe.starts)))
    const errors = []
    for (const points of data) {
      const active = points.filter((f) => Math.abs(f.l) > 1).slice(-20)
      const delta = median(active.map((f) => Math.abs(f.start - (f.playAt - 500))))
      assert.ok(delta < 60, '音乐目标偏差 ' + delta)
      if (!title)
        assert.ok(active.filter((f) => Math.abs(f.l - 1024) < 4 && Math.abs(f.r + 512) < 4).length >= 16)
      errors.push(delta)
    }
    const same = data[0]
      .map((s) => [s, data[1].find((b) => b.seq === s.seq)])
      .filter(([s, b]) => b && s.l && b.l)
    assert.ok(same.length >= 15)
    const separation = median(same.map(([a, b]) => Math.abs(a.start - b.start)))
    assert.ok(separation < 60, '接收和本机时差 ' + separation)
    console.log(
      '同一房间帧',
      same.length,
      '排程时差中位',
      separation.toFixed(2),
      'ms，目标偏差',
      errors.map((e) => e.toFixed(2)),
    )
    assert.equal(commands.filter((m) => m.type === 'live.publish' && m.owner && m.music).length, 1)
    const listen = commands.filter((m) => m.type === 'live.listen' && m.enabled)
    assert.ok(listen.some((m) => m.owner && m.monitor && m.bufferMs === 1000))
    assert.ok(listen.some((m) => !m.owner && !m.monitor && m.bufferMs === 1000))
    await click(peer, '本机音乐补偿 +50ms')
    assert.equal(await peer.locator('.live-target strong').textContent(), '1050 ms')
    assert.equal(await host.locator('.live-target strong').textContent(), '1000 ms')
    if (isFile) {
      assert.deepEqual(await host.evaluate(() => probe.captures), [
        arg === '--script' ? 'ScriptProcessorNode' : 'AudioWorkletNode',
      ])
      await click(host, '暂停歌曲')
      await peer.waitForFunction(() => probe.peak() === 0)
      const before = await peer.evaluate(() => probe.starts.length)
      await host.getByLabel('单曲发送进度').fill('5000')
      await click(host, '继续放歌')
      await peer.waitForFunction(() => probe.peak() > 15)
      await peer.waitForFunction(
        (n) => probe.starts.slice(n).filter((f) => f.l < -1270).length >= 10,
        before,
      )
      const resumed = await peer.evaluate(
        (n) => probe.starts.slice(n).filter((f) => Math.abs(f.l) > 2),
        before,
      )
      assert.ok(
        resumed.length >= 10 && resumed.every((f) => f.l < 0 && f.r > 0),
        '暂停跳转遗留了旧的音频片段',
      )
      console.log('PASS 恢复后首批播放的新片段波形', resumed.length)
    }
    if (desktop) {
      const events = mac ? bridge : await host.evaluate(() => probe.events)
      assert.equal(events[0].type, 'appOpen')
      assert.equal(events[0].sync, true)
      assert.equal(events.filter((e) => e.type === 'appMonitor').length, 1)
      assert.ok(
        events.findIndex((e) => e.type === 'appAck') < events.findIndex((e) => e.type === 'appMonitor'),
      )
      assert.ok(events.filter((e) => e.type === 'appAck').length >= 25)
      assert.equal(live[0].pcm.some(Boolean), false)
      assert.equal(
        events.some((e) => 'token' in e),
        false,
      )
    }
    if (title) {
      const settings = await host.evaluate(() => probe.result)
      assert.deepEqual(settings, { surface: 'browser', audio: true, suppressed: true })
      console.log('浏览器实际音轨设置', settings)
      await source.evaluate(() => (window.signal.gain.value = 0))
      await host.getByText(/近 8 秒采到的声音接近静音/).waitFor()
      await peer.waitForFunction(() => probe.peak() === 0)
      await source.evaluate(() => (window.signal.gain.value = 1))
      await host.getByText(/近 8 秒采到的声音接近静音/).waitFor({ state: 'hidden' })
      await peer.waitForFunction(() => probe.peak() > 15)
      assert.equal(commands.filter((m) => m.type === 'live.publish').length, 1)
      console.log('PASS 八秒静音主动提示，恢复后继续同一订阅')
    }
    if (process.argv.includes('--screenshots'))
      await host.screenshot({
        path: resolve('artifacts/native-0.7/qa-results/music' + arg + '.png'),
        fullPage: true,
      })
    if (isFile && process.argv.includes('--end')) {
      await host.getByLabel('单曲发送进度').fill('23100')
      await host.getByText('即将结束').waitFor()
      await peer.waitForFunction(() => probe.starts.filter((f) => f.l >= 1780).length >= 35)
      await peer.waitForFunction(() => probe.peak() === 0)
      await button(peer, '停止收听').waitFor()
      console.log('PASS 尾段波形送达，等待最慢音箱播放后自动关闭')
    } else if (desktop) await host.evaluate(() => probe.room.close(4111, 'QA'))
    else await click(host, '停止分享声音')
    await peer.getByText('还没有设备分享声音').waitFor()
    await host.waitForFunction(() => probe.contexts.every((c) => c.state === 'closed'))
    await peer.waitForFunction(() => probe.contexts.every((c) => c.state === 'closed'))
    if (mac) assert.equal(released, true)
    if (arg === '--process')
      assert.equal(await host.evaluate(() => probe.events.at(-1).type), 'appClose')
    if (title) assert.equal(await host.evaluate(() => probe.picked.readyState), 'ended')
    if (isFile) assert.ok(await host.evaluate(() => probe.revoked.includes(probe.file)))
    assert.deepEqual(uploads, [])
    assert.deepEqual(h.errors, [])
    console.log('PASS', arg, '同播、音轨、电平、补偿隔离、无文件上传、释放')
  }
} catch (error) {
  for (const p of [host, peer]) if (p) console.error(await dump(p).catch(() => ({})))
  console.error('control', commands.slice(-4), 'frames', live.length, 'page', h.errors.slice(-3))
  throw error
} finally {
  await h.close()
}
