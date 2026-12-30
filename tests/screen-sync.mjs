// Three isolated pages, the project's synthetic moving canvas and test noise, and real WebRTC.
// No system capture, microphone, music, hardware audio output or external service is used.
import assert from 'node:assert/strict'
import { harness, button, click } from './browser-kit.mjs'

// The kit's one-second loop could correlate even at an incorrect whole-second
// offset. Make the signal unique across the full ten-second history window.
function installDisplaySource() {
  Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
    value: async (options) => {
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 360
      const c = canvas.getContext('2d')
      const draw = () => {
        const now = Date.now()
        c.fillStyle = '#115e45'
        c.fillRect(0, 0, 640, 360)
        c.fillStyle = '#daffd8'
        c.fillRect(240, 145, 160, 70)
        c.fillRect((now / 10) % 520, 260, 90, 50)
        for (let i = 0; i < 24; i++) {
          c.fillStyle = (now >> i) & 1 ? 'white' : 'black'
          c.fillRect(20 + 25 * i, 10, 25, 60)
        }
      }
      draw()
      const timer = setInterval(draw, 40)
      const stream = canvas.captureStream(25)
      const video = stream.getVideoTracks()[0]
      const end = video.stop.bind(video)
      video.stop = () => {
        clearInterval(timer)
        end()
      }
      if (!options.audio) return stream
      const context = new AudioContext({ sampleRate: 48000 })
      const bus = context.createMediaStreamDestination()
      const source = context.createBufferSource()
      source.buffer = context.createBuffer(1, 48000 * 17, 48000)
      const noise = source.buffer.getChannelData(0)
      let seed = 0x4e434153
      for (let i = 0; i < noise.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        noise[i] = (seed / 2 ** 32 - 0.5) * 0.02
      }
      source.loop = true
      source.connect(bus)
      source.start()
      await context.resume()
      const track = bus.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        void context.close()
      }
      stream.addTrack(track)
      return stream
    },
  })
}

function observeReceiver() {
  const surfaces = new WeakMap()
  const displayed = []
  const graphs = []
  // Follow each capture timestamp through the actual JPEG encoder, decoder
  // and final draw. Do not count an input frame as a presentation.
  const request = HTMLVideoElement.prototype.requestVideoFrameCallback
  HTMLVideoElement.prototype.requestVideoFrameCallback = function (callback) {
    return request.call(this, (now, meta) => {
      const at = meta.captureTime
      surfaces.set(this, at > 0 && at <= now && now - at < 2500 ? at : now)
      callback(now, meta)
    })
  }
  const encode = HTMLCanvasElement.prototype.toBlob
  HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
    const stamp = surfaces.get(this)
    return encode.call(
      this,
      (blob) => {
        if (blob && stamp !== undefined) surfaces.set(blob, stamp)
        callback(blob)
      },
      ...args,
    )
  }
  const decode = window.createImageBitmap
  window.createImageBitmap = async function (blob, ...args) {
    const bitmap = await decode.call(window, blob, ...args)
    if (surfaces.has(blob)) surfaces.set(bitmap, surfaces.get(blob))
    return bitmap
  }
  const draw = CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
    const time = performance.now()
    const result = draw.call(this, source, ...args)
    if (source instanceof HTMLVideoElement && source.matches('.video-box video'))
      surfaces.set(this.canvas, surfaces.get(source) ?? time)
    else if (
      source instanceof HTMLCanvasElement &&
      surfaces.has(source) &&
      !source.matches('.stream-delayed')
    )
      surfaces.set(this.canvas, surfaces.get(source))
    if (this.canvas.matches('.stream-delayed') && surfaces.has(source)) {
      displayed.push(time - surfaces.get(source))
    }
    return result
  }

  // Passive taps on both sides of the real DelayNode. They do not feed the destination.
  const connect = AudioNode.prototype.connect
  const disconnect = AudioNode.prototype.disconnect
  // Record what the browser actually returned during calibration. Reading
  // outputLatency again after a manual step can return a different quantum.
  const latencies = new WeakMap()
  const outputLatency = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'outputLatency')
  if (outputLatency?.get)
    Object.defineProperty(AudioContext.prototype, 'outputLatency', {
      ...outputLatency,
      get() {
        const seconds = outputLatency.get.call(this)
        latencies.set(this, seconds)
        return seconds
      },
    })
  // Follow the complete route through the speaker matrix and the final
  // web/native output gate. A disconnected delay node is never a valid route.
  const routes = new WeakMap()
  function connected(node, seen = new Set()) {
    if (node === node.context.destination) return true
    if (seen.has(node) || (node instanceof GainNode && node.gain.value === 0)) return false
    seen.add(node)
    for (const other of routes.get(node) ?? []) if (connected(other, seen)) return true
    return false
  }
  AudioNode.prototype.connect = function (target, ...args) {
    const result = connect.call(this, target, ...args)
    if (target instanceof AudioNode) {
      if (!routes.has(this)) routes.set(this, new Set())
      routes.get(this).add(target)
    }
    if (this instanceof MediaStreamAudioSourceNode && target instanceof DelayNode) {
      const before = this.context.createAnalyser()
      const after = this.context.createAnalyser()
      before.fftSize = after.fftSize = 32768
      connect.call(this, before)
      connect.call(target, after)
      graphs.push({
        before,
        after,
        delay: target,
        get routed() {
          return connected(target)
        },
      })
    }
    return result
  }
  AudioNode.prototype.disconnect = function (...args) {
    const result = disconnect.apply(this, args)
    if (args[0] instanceof AudioNode) routes.get(this)?.delete(args[0])
    else routes.delete(this)
    return result
  }

  // Match the received random waveform against the delayed waveform. Analyser
  // snapshots can straddle adjacent render quanta, so check those alignments.
  function sampleInput(reset = false) {
    const graph = graphs.find((item) => item.routed)
    if (!graph) return false
    const ctx = graph.delay.context
    if (reset || !graph.saved) graph.saved = []
    const at = ctx.currentTime
    const last = graph.saved.at(-1)
    if (last && at - last.at < 4096 / ctx.sampleRate) return true
    const input = new Float32Array(graph.before.fftSize)
    graph.before.getFloatTimeDomainData(input)
    if (!input.subarray(8192, 16384).some((sample) => Math.abs(sample) > 0.0001)) return false
    graph.saved.push({ at, input })
    return true
  }
  function budget() {
    const graph = graphs.find((item) => item.routed)
    if (!graph) return null
    const ctx = graph.delay.context
    const note = document.querySelector('.stream-timing-note')?.textContent ?? ''
    const transport = Number(note.match(/采集时间校正约 (\d+) ms/)?.[1] || 0)
    const reserve = Number(note.match(/本机音箱补足 (\d+) ms/)?.[1] || 0)
    const latency = ((latencies.get(ctx) || 0) + (ctx.baseLatency || 0)) * 1000
    return {
      latency,
      transport,
      reserve,
      configured: graph.delay.delayTime.value * 1000,
      rate: ctx.sampleRate,
    }
  }
  function compare() {
    const graph = graphs.find((item) => item.routed)
    if (!graph?.saved) return null
    const { before, after, delay } = graph
    const rate = delay.context.sampleRate
    // Transport calibration can change during the wait. Keep a rolling
    // reference on the input clock, always matching the current delay.
    const seconds = delay.delayTime.value
    if (seconds * rate > 24000) sampleInput()
    const wanted = delay.context.currentTime - seconds
    while (graph.saved.length > 1 && graph.saved[1].at <= wanted) graph.saved.shift()
    // For small adjustments, compare the most recent full block. An older
    // saved block can predate the slider change and still have the old lag.
    const saved = seconds * rate > 24000 ? graph.saved[0] : undefined
    const elapsed = saved ? delay.context.currentTime - saved.at : 0
    const frames = seconds * rate - Math.round(elapsed * rate)
    if (saved && Math.abs(frames) > 8000) return null
    const input = saved?.input ?? new Float32Array(before.fftSize)
    const output = new Float32Array(after.fftSize)
    if (!saved) before.getFloatTimeDomainData(input)
    after.getFloatTimeDomainData(output)
    function correlation(lag, source = input) {
      let xx = 0,
        yy = 0,
        xy = 0
      const end = saved ? 16384 : output.length - 256
      const whole = Math.floor(lag)
      const fraction = lag - whole
      for (let i = end - 4096; i < end; i++) {
        const x = source[i - whole] * (1 - fraction) + source[i - whole - 1] * fraction,
          y = output[i]
        xx += x * x
        yy += y * y
        xy += x * y
      }
      return xy / Math.sqrt(xx * yy || 1)
    }
    const aligned = Math.max(...[-128, 0, 128].map((offset) => correlation(frames + offset)))
    // For a separately captured long-delay input the native-time comparison
    // uses the live input, never the old sample selected for the match.
    const current = new Float32Array(before.fftSize)
    before.getFloatTimeDomainData(current)
    return { aligned, native: correlation(0, current), ...budget() }
  }

  window.screenProbe = {
    displayed,
    compare,
    budget,
    sampleInput,
    active: () => graphs.filter((item) => item.routed).length,
    contexts: () => graphs.map((item) => item.delay.context.state),
    clear: () => {
      displayed.length = 0
    },
  }
}

async function mobileGestures(page) {
  const session = await page.context().newCDPSession(page)
  const surface = page.locator('.stream-gesture')
  const gesture = async (type, ...points) =>
    session.send('Input.dispatchTouchEvent', {
      type: 'touch' + type,
      touchPoints: points.map(([x, y], index) => ({ x, y, id: index + 1 })),
    })
  const matrix = (selector) =>
    page.locator(selector).evaluate((element) => {
      const transform = new DOMMatrixReadOnly(getComputedStyle(element).transform)
      return { scale: transform.a, x: transform.e, y: transform.f }
    })
  const near = (actual, expected, margin = 2) =>
    assert.ok(Math.abs(actual - expected) < margin, JSON.stringify({ actual, expected }))
  async function doubleTap([x, y]) {
    await page.touchscreen.tap(x, y)
    await page.touchscreen.tap(x, y)
  }
  const coords = async () => {
    const { x, y, width, height } = await surface.boundingBox()
    assert.ok(width > 200 && height > 120, '接收区域尺寸异常')
    return (u, v) => [Math.round(x + width * u), Math.round(y + height * v)]
  }
  async function check(selector, caption) {
    await surface.scrollIntoViewIfNeeded()
    const coordinate = await coords()
    const centre = coordinate(0.5, 0.5)
    const origin = coordinate(0.32, 0.33)
    const anchor = coordinate(0.36, 0.37)
    const p = ([x, y], dx) => [x + dx, y]
    const before = await page.evaluate(() => [window.scrollY, window.visualViewport.scale])
    await gesture('Start', p(origin, -22), p(origin, 22))
    await gesture('Move', p(anchor, -44), p(anchor, 44))
    await gesture('End')
    await button(page, '还原画面').waitFor()
    const zoomed = await matrix(selector)
    near(zoomed.scale, 2, 0.03)
    near(zoomed.x, anchor[0] - centre[0] - (origin[0] - centre[0]) * 2)
    near(zoomed.y, anchor[1] - centre[1] - (origin[1] - centre[1]) * 2)
    await gesture('Start', origin)
    await gesture('Move', p(origin, -32))
    await gesture('End')
    const moved = await matrix(selector)
    near(moved.x, zoomed.x - 32)
    near(moved.y, zoomed.y)
    assert.deepEqual(await page.evaluate(() => [window.scrollY, window.visualViewport.scale]), before)
    await doubleTap(origin)
    assert.equal((await matrix(selector)).scale, 1)
    // Interruption must unlock the two contacts and discard the pending tap.
    await gesture('Start', p(origin, -22), p(origin, 22))
    await gesture('Cancel')
    await doubleTap(origin)
    const tapped = await matrix(selector)
    near(tapped.scale, 2.5, 0.03)
    near(tapped.x, (centre[0] - origin[0]) * 1.5)
    near(tapped.y, (centre[1] - origin[1]) * 1.5)
    console.log(
      caption,
      '双指缩放',
      zoomed.scale.toFixed(2),
      '倍，平移',
      Math.round(zoomed.x),
      Math.round(zoomed.y),
      'px，双击焦点',
      origin,
    )
  }
  async function fullscreen(selector, fallback) {
    if (fallback) {
      // Simulate WebKit exposing only a native video fullscreen API.
      await page.evaluate(() => {
        Object.defineProperty(document.querySelector('.video-box'), 'requestFullscreen', {
          value: undefined,
        })
        const video = document.querySelector('.video-box video')
        if (video)
          video.webkitEnterFullscreen = () => {
            throw new Error('不应进入原生播放器')
          }
      })
    }
    await button(page, '切换全屏').tap()
    const expanded = page.locator(fallback ? '.video-box.stream-expanded' : '.video-box:fullscreen')
    await expanded.waitFor()
    await page.setViewportSize({ width: 844, height: 390 })
    await page.waitForFunction(() => document.querySelector('.stream-gesture').clientWidth >= 840)
    const resized = await matrix(selector)
    near(resized.scale, 2.5, 0.03)
    assert.ok(resized.x > 0 && resized.y > 0)
    await button(page, '还原画面').tap()
    assert.equal((await matrix(selector)).scale, 1)
    await check(selector, fallback ? '页面内全屏' : '横屏全屏')
    await button(page, '切换全屏').tap()
    await expanded.waitFor({ state: 'detached' })
    await page.setViewportSize({ width: 390, height: 844 })
    await button(page, '还原画面').tap()
  }
  async function scrollPage() {
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForFunction(() => window.scrollY === 0)
    // The left gutter outside the player is still a normal page scroll target.
    await gesture('Start', [18, 510])
    for (let y = 490; y >= 350; y -= 20) await gesture('Move', [18, y])
    await gesture('End')
    await page.waitForFunction(() => window.scrollY > 50)
  }
  return { check, fullscreen, scrollPage, close: () => session.detach() }
}

const h = await harness()
const audio = '声音补偿'
const picture = '画面补偿'
const range = (page, label) => page.getByRole('slider', { name: label, exact: true })
const targets = (page) => page.evaluate(() => window.screenProbe.budget())
const muted = async (page) => {
  assert.ok(await page.locator('.video-box video').evaluate((v) => v.muted))
}
async function closed(page) {
  await page.waitForFunction(
    () =>
      window.screenProbe.active() === 0 &&
      window.screenProbe.contexts().every((state) => state === 'closed'),
  )
}
async function verifyBudget(page, ms, observed) {
  const route = observed ?? (await targets(page))
  const { latency, transport, reserve, configured } = route
  assert.equal(reserve, Math.max(0, Math.round(latency) + transport - ms))
  const expected = Math.max(0, Math.min(10000, ms + reserve) - transport - latency)
  assert.ok(Math.abs(configured - expected) < 0.01, JSON.stringify({ ms, ...route }))
  return route
}
async function verifyAudio(page, ms, history = false) {
  await muted(page)
  if (!history) await page.waitForFunction(() => window.screenProbe.sampleInput(true))
  const capture = await page.waitForFunction(
    () => {
      const result = window.screenProbe.compare()
      if (result) window.lastAudio = result
      return result?.aligned > 0.95 && Math.abs(result.native) < 0.3 ? result : null
    },
    undefined,
    { timeout: history ? 1800 : 12000 },
  )
  const result = await capture.jsonValue()
  await capture.dispose()
  const { aligned, native, latency, transport, configured, rate } = await verifyBudget(page, ms, result)
  assert.equal(await page.evaluate(() => window.screenProbe.active()), 1)
  console.log(
    '声音目标',
    ms,
    'ms，采样率',
    rate,
    'Hz，传输',
    transport,
    'ms，输出',
    latency.toFixed(2),
    'ms，延迟节点',
    configured.toFixed(2),
    'ms，波形相关系数',
    aligned.toFixed(3),
    '未延后对照',
    native.toFixed(3),
  )
}
async function verifyVideo(page, ms, timeout = 12000) {
  await page.evaluate(() => window.screenProbe.clear())
  await page.waitForFunction(() => window.screenProbe.displayed.length >= 5, undefined, { timeout })
  const timings = await page.evaluate(() => window.screenProbe.displayed.slice(-5).sort((a, b) => a - b))
  assert.ok(timings[2] >= ms - 10 && timings[2] < ms + 100, JSON.stringify({ ms, timings }))
  const age = await page.locator('.stream-delayed').evaluate((frame) => {
    const context = frame.getContext('2d')
    const [red, green, blue] = context.getImageData(frame.width / 2, frame.height / 2, 1, 1).data
    if (frame.hidden || red <= 160 || green <= 200 || blue <= 170) return null
    const row = context.getImageData(0, Math.floor(frame.height / 9), frame.width, 1)
    let stamp = 0
    for (let i = 0; i < 24; i++) {
      const x = Math.floor(((32 + 25 * i) * frame.width) / 640)
      if (row.data[4 * x] > 140) stamp |= 1 << i
    }
    return stamp ? (Date.now() - stamp) & 0xffffff : null
  })
  assert.ok(
    age !== null && age >= ms - 90 && age < ms + 360,
    '解码像素时间戳 ' + age + ' ms，目标 ' + ms,
  )
  console.log('画面目标', ms, 'ms，五帧中位等待', timings[2].toFixed(1), 'ms，画面时间戳差', age, 'ms')
}
async function center(page, ms) {
  await page.waitForFunction(
    (ms) => document.querySelector('.stream-timing input[type=range]')?.max === String(ms),
    ms,
  )
  assert.equal(await button(page, '±' + ms / 1000 + ' 秒').getAttribute('aria-pressed'), 'true')
}
let host, viewer, mobile
try {
  host = await h.page('screen-source', 1280, 820)
  viewer = await h.page('screen-recipient', 1160, 820)
  await host.addInitScript(installDisplaySource)
  for (const page of [host, viewer]) await page.addInitScript(observeReceiver)
  await host.goto(h.app.url)
  console.log('Edge/Chromium', host.context().browser().version(), 'loopback', h.app.url)
  const pin = (await host.getByTestId('pair-code').first().textContent()).replace(/\D/g, '')
  assert.equal(pin.length, 6)
  async function join(page, name) {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(pin)
    await click(page, '加入空间')
  }
  await join(viewer, '时序测试接收端')
  const navigate = async (page, title) => {
    await page.getByRole('navigation').getByRole('button', { name: title, exact: true }).first().click()
    await page.getByRole('heading', { name: title, level: 1 }).waitFor()
  }
  for (const page of [host, viewer]) await navigate(page, '屏幕共享')
  await host.getByLabel('尝试共享声音').check()
  await click(host, '开始共享')
  await click(viewer, '观看屏幕')
  const video = viewer.locator('.video-box video')
  const canvas = viewer.locator('.stream-delayed')
  const slider = (label) => range(viewer, label)
  const set = async (label, ms) => {
    await slider(label).fill(String(ms))
    assert.equal(await slider(label).inputValue(), String(ms))
  }
  const step = async (label, increment, expected) => {
    await click(viewer, label + ' ' + increment)
    assert.equal(await slider(label).inputValue(), String(expected))
  }
  await button(viewer, '开启声音').waitFor()
  await viewer.waitForFunction(() => document.querySelector('.video-box video')?.videoWidth > 0)
  assert.equal(await host.locator('.stream-gesture').count(), 0)
  assert.ok(await viewer.getByLabel('跟随分享端档位').isChecked())
  for (const page of [host, viewer]) {
    assert.equal(await page.locator('.stream-timing').count(), 1)
    await center(page, 3000)
    await muted(page)
    assert.deepEqual(await page.evaluate(() => window.screenProbe.contexts()), [])
    for (const label of [audio, picture]) {
      assert.equal(await range(page, label).getAttribute('step'), '50')
      assert.equal(await range(page, label).getAttribute('min'), '-3000')
      assert.equal(await range(page, label).inputValue(), '0')
      assert.ok(await button(page, label + ' −50ms').isEnabled())
      assert.ok(await button(page, label + ' +1s').isEnabled())
    }
  }
  await click(host, '本机同播')
  await click(viewer, '开启声音')
  await Promise.all([host, viewer].flatMap((page) => [verifyAudio(page, 3000), verifyVideo(page, 3000)]))
  await click(host, '±1 秒')
  await center(viewer, 1000)
  await host.getByLabel('音画联动').check()
  await click(host, '画面补偿 +50ms')
  assert.equal(await range(host, audio).inputValue(), '50')
  assert.equal(await slider(audio).inputValue(), '0')
  await Promise.all([verifyVideo(host, 1050), verifyAudio(host, 1050)])
  await host.getByLabel('音画联动').uncheck()
  await click(host, '全部归零')
  await click(viewer, '±5 秒')
  assert.equal(await viewer.getByLabel('跟随分享端档位').isChecked(), false)
  await click(host, '±3 秒')
  await center(viewer, 5000)
  await viewer.getByLabel('跟随分享端档位').check()
  await center(viewer, 3000)
  await click(host, '±1 秒')
  await center(viewer, 1000)
  await click(host, '停止本机同播')
  await closed(host)
  await muted(host)
  await verifyBudget(viewer, 1000)
  console.log('PASS 发送端本机同播、档位跟随、接收端独立档位和本机联动')

  // Both offsets are signed around the preset. Only the common center is shared.
  await set(picture, -700)
  await set(audio, -700)
  await Promise.all([verifyAudio(viewer, 300), verifyVideo(viewer, 300)])
  await set(audio, -600)
  await Promise.all([verifyAudio(viewer, 400), verifyVideo(viewer, 300)])
  if (process.argv.includes('--screenshot'))
    await viewer.screenshot({
      path: 'docs/viewer-timing.png',
      animations: 'disabled',
      fullPage: true,
    })
  await set(picture, -550)
  await Promise.all([verifyAudio(viewer, 400), verifyVideo(viewer, 450)])
  await step(audio, '+50ms', -550)
  await step(picture, '+50ms', -500)
  await step(picture, '+1s', 500)
  await step(picture, '−1s', -500)
  await step(audio, '+1s', 450)
  await step(audio, '−1s', -550)
  await Promise.all([verifyAudio(viewer, 450), verifyVideo(viewer, 500)])
  await step(audio, '−50ms', -600)
  await step(picture, '−50ms', -550)
  await click(viewer, '声音补偿归零')
  await verifyAudio(viewer, 1000)
  await click(viewer, '画面补偿归零')
  await verifyVideo(viewer, 1000)
  for (const label of [audio, picture]) {
    await slider(label).press('Home')
    assert.equal(await slider(label).inputValue(), '-1000')
    for (const increment of ['−50ms', '−1s'])
      assert.ok(await button(viewer, label + ' ' + increment).isDisabled())
  }
  const floor = await verifyBudget(viewer, 0)
  assert.ok(floor.configured < 0.51)
  await muted(viewer)
  assert.equal(await viewer.evaluate(() => window.screenProbe.active()), 1)
  await set(audio, -600)
  await verifyAudio(viewer, 400)
  await canvas.waitFor({ state: 'hidden' })
  await click(viewer, '静音')
  await closed(viewer)
  await muted(viewer)
  await set(picture, -700)
  await closed(viewer)
  await click(viewer, '开启声音')
  await verifyAudio(viewer, 400)

  // Simulate Page Visibility without altering the host application or the OS.
  const visible = async (hidden) =>
    viewer.evaluate((hidden) => {
      if (hidden) Object.defineProperty(document, 'hidden', { value: true, configurable: true })
      else delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
  await visible(true)
  await viewer.waitForFunction(
    () => window.screenProbe.active() === 1 && window.screenProbe.contexts().at(-1) === 'running',
  )
  assert.equal(await canvas.evaluate((frame) => frame.width * frame.height), 0)

  await verifyAudio(viewer, 400)
  await video.evaluate((el) => el.pause())
  await visible(false)
  await viewer.waitForFunction(() => document.querySelector('.video-box video')?.paused === false)
  await Promise.all([verifyAudio(viewer, 400), verifyVideo(viewer, 300)])
  await click(viewer, '切换全屏')
  await viewer.waitForFunction(() => !!document.fullscreenElement)
  await click(viewer, '切换全屏')
  await viewer.waitForFunction(() => !document.fullscreenElement)

  // Switching panels keeps a live subscription. Stop/rejoin must release
  // the old graph, restore offsets, and require explicit unmute again.
  await step(audio, '−50ms', -650)
  await step(picture, '+50ms', -650)
  await navigate(viewer, '共享记录')
  await verifyAudio(viewer, 350)
  await navigate(viewer, '屏幕共享')
  await button(viewer, '静音').waitFor()
  await click(viewer, '停止观看')
  await closed(viewer)
  await video.waitFor({ state: 'detached' })
  await click(viewer, '观看屏幕')
  await button(viewer, '开启声音').waitFor()
  await muted(viewer)
  await center(viewer, 1000)
  for (const label of [audio, picture]) assert.equal(await slider(label).inputValue(), '-650')
  assert.equal(await host.evaluate(() => localStorage.getItem('nearcast.native.screen.watch')), null)
  assert.deepEqual(
    await viewer.evaluate(() => JSON.parse(localStorage.getItem('nearcast.native.screen.watch'))),
    { buffer: 1000, audio: -650, video: -650 },
  )
  assert.equal(await viewer.evaluate(() => localStorage.getItem('nearcast.native.screen.send')), null)
  for (const width of [390, 320, 1160]) {
    await viewer.setViewportSize({ width, height: 820 })
    const extent = await viewer.evaluate(() => document.documentElement.scrollWidth)
    assert.ok(extent <= width + 1, '音画调节区域横向溢出')
    const boxes = await viewer
      .locator('.stream-timing :is(.timing-step,.time-presets button)')
      .evaluateAll((elements) =>
        elements.map((node) => {
          const { width, height, left, right } = node.getBoundingClientRect()
          return { width, height, left, right }
        }),
      )
    assert.equal(boxes.length, 11)
    for (const box of boxes) {
      assert.ok(
        box.left >= 0 && box.right <= width && box.width >= 40 && box.height >= (width < 500 ? 36 : 32),
        JSON.stringify(box),
      )
    }
  }

  await click(viewer, '±5 秒')
  await center(viewer, 5000)
  for (const label of [audio, picture]) {
    await slider(label).press('End')
    assert.equal(await slider(label).inputValue(), '5000')
    for (const increment of ['+50ms', '+1s'])
      assert.ok(await button(viewer, label + ' ' + increment).isDisabled())
  }
  await closed(viewer)
  await click(viewer, '开启声音')
  await Promise.all([verifyVideo(viewer, 10000), verifyAudio(viewer, 10000)])
  // Each reverse step must reuse the buffered history without an empty frame.
  await viewer.getByLabel('音画联动').check()
  for (const target of [9000, 8000, 7000, 6000, 5000, 4000]) {
    await viewer.evaluate(() => {
      window.stopMonitor = false
      window.observed = []
      function inspect() {
        if (window.stopMonitor) return
        const canvas = document.querySelector('.stream-delayed')
        const pixel = canvas
          .getContext('2d')
          .getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data
        window.observed.push(!canvas.hidden && !document.querySelector('.stream-wait') && pixel[1] > 200)
        requestAnimationFrame(inspect)
      }
      inspect()
    })

    await step(picture, '−1s', target - 5000)
    assert.equal(await slider(audio).inputValue(), String(target - 5000))
    await Promise.all([
      verifyVideo(viewer, target, 1800),
      // A 7 s rebuffer cannot fit this timeout. Match the existing 10 s
      // input history to the waveform rendered after this linked step.
      target === 7000 ? verifyAudio(viewer, target, true) : verifyBudget(viewer, target),
    ])
    const valid = await viewer.evaluate(() => {
      window.stopMonitor = true
      return window.observed.length > 1 && window.observed.every(Boolean)
    })
    assert.ok(valid, '减 1 秒时画面中断')
  }
  await step(picture, '+1s', 0)
  await verifyVideo(viewer, 5000, 1800)
  await step(picture, '+50ms', 50)
  await click(viewer, '全部归零')
  await verifyBudget(viewer, 5000)
  await verifyVideo(viewer, 5000, 1800)
  await click(viewer, '静音')
  await closed(viewer)
  await muted(viewer)
  await viewer.getByLabel('音画联动').uncheck()
  await slider(picture).press('Home')
  await canvas.waitFor({ state: 'hidden' })
  mobile = await h.page('screen-mobile', 390, 844)
  await mobile.addInitScript(observeReceiver)
  await join(mobile, '触控测试接收端')
  await navigate(mobile, '屏幕共享')
  await click(mobile, '观看屏幕')
  await mobile.waitForFunction(() => document.querySelector('.video-box video')?.videoWidth > 0)
  await center(mobile, 1000)
  await range(mobile, picture).press('Home')
  await mobile.locator('.stream-delayed').waitFor({ state: 'hidden' })
  const gestures = await mobileGestures(mobile)
  await gestures.check('.video-box video', '直连视频')
  await button(mobile, '开启声音').tap()
  await button(mobile, '静音').tap()
  await closed(mobile)
  await gestures.fullscreen('.video-box video', true)
  await button(mobile, '画面补偿 +1s').tap()
  await mobile.locator('.stream-delayed').waitFor()
  await mobile.locator('.stream-wait').waitFor({ state: 'detached' })
  await verifyVideo(mobile, 1000)
  await gestures.check('.stream-delayed', '延迟画布')
  await button(mobile, '还原画面').tap()
  await mobile.setViewportSize({ width: 320, height: 700 })
  if (process.argv.includes('--screenshot'))
    await mobile.screenshot({
      path: 'artifacts/viewer-mobile.png',
      fullPage: true,
      animations: 'disabled',
    })
  await button(mobile, '画面补偿 +50ms').tap()
  await button(mobile, '声音补偿 +50ms').tap()
  assert.deepEqual(
    await mobile.evaluate(() => JSON.parse(localStorage.getItem('nearcast.native.screen.watch'))),
    { buffer: 1000, audio: 50, video: 50 },
  )
  await click(mobile, '停止观看')
  await click(host, '停止共享')
  await video.waitFor({ state: 'detached' })
  await host.getByLabel('尝试共享声音').uncheck()
  await click(host, '开始共享')
  await click(viewer, '观看屏幕')
  await slider(picture).waitFor()
  await center(viewer, 1000)
  assert.equal(await slider(audio).count(), 0)
  assert.equal(await button(viewer, '声音补偿 +50ms').count(), 0)
  assert.equal(await button(viewer, '开启声音').count(), 0)
  await set(picture, -800)
  await verifyVideo(viewer, 200)
  await click(viewer, '停止观看')
  await canvas.waitFor({ state: 'detached' })
  await click(host, '停止共享')
  await closed(viewer)
  await click(host, '主机中转')
  await click(host, '开始共享')
  await mobile.setViewportSize({ width: 390, height: 844 })
  await click(mobile, '观看屏幕')
  await mobile.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth > 0)
  assert.equal(await mobile.locator('.stream-timing').count(), 1)
  assert.equal(await range(mobile, audio).count(), 0)
  assert.equal(await button(mobile, '开启声音').count(), 0)
  await center(mobile, 1000)
  await button(mobile, '画面补偿 −1s').tap()
  await button(mobile, '画面补偿 +50ms').tap()
  assert.equal(await range(mobile, picture).inputValue(), '-900')
  const firstFrame = await mobile.locator('.video-box img').getAttribute('src')
  await gestures.check('.video-box img', 'JPEG 中转')
  await mobile.waitForFunction(
    (first) => document.querySelector('.video-box img')?.src !== first,
    firstFrame,
  )
  await gestures.fullscreen('.video-box img', false)
  await gestures.scrollPage()
  await gestures.close()
  await click(host, '停止共享')
  await mobile.locator('.video-box').waitFor({ state: 'detached' })
  assert.deepEqual(h.errors, [])

  console.log(
    'PASS · 50 毫秒微调、10 秒音画缓冲、后台保留声音、偏好恢复、无音轨、双指焦点、旋转、全屏和中转',
  )
} catch (error) {
  for (const page of [host, viewer, mobile])
    if (page && !page.isClosed()) {
      console.error(
        await page.evaluate(() => ({
          role: document.querySelector('h1')?.textContent,
          note: document.querySelector('.stream-timing-note')?.textContent,
          audio: window.screenProbe?.budget(),
          lastAudio: window.lastAudio,
          states: window.screenProbe?.contexts(),
          displayed: window.screenProbe?.displayed.slice(-5),
          issue: document.querySelector('.toast')?.textContent,
        })),
      )
    }
  throw error
} finally {
  await h.close()
}
