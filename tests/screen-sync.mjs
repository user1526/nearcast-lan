// Two isolated pages, the project's synthetic moving canvas and test noise, and real WebRTC.
// No system capture, microphone, music, hardware audio output or external service is used.
import assert from 'node:assert/strict'
import { harness, button, click, installDisplaySource } from './browser-kit.mjs'

function observeReceiver() {
  const surfaces = new WeakMap()
  const displayed = []
  const graphs = []
  const draw = CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
    const time = performance.now()
    const result = draw.call(this, source, ...args)
    if (source instanceof HTMLVideoElement && source.matches('.video-box video'))
      surfaces.set(this.canvas, time)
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
  AudioNode.prototype.connect = function (target, ...args) {
    const result = connect.call(this, target, ...args)
    if (this instanceof MediaStreamAudioSourceNode && target instanceof DelayNode) {
      const before = this.context.createAnalyser()
      const after = this.context.createAnalyser()
      before.fftSize = after.fftSize = 32768
      connect.call(this, before)
      connect.call(target, after)
      graphs.push({ before, after, delay: target, routed: false })
    }
    if (this instanceof DelayNode && target === this.context.destination) {
      const graph = graphs.find((item) => item.delay === this)
      if (graph) graph.routed = true
    }
    return result
  }
  AudioNode.prototype.disconnect = function (...args) {
    const graph = graphs.find((item) => item.delay === this)
    if (graph) graph.routed = false
    return disconnect.apply(this, args)
  }

  // Match the received random waveform against the delayed waveform. Analyser
  // snapshots can straddle adjacent render quanta, so check those alignments.
  function sampleInput() {
    const graph = graphs.find((item) => item.routed)
    if (!graph) return false
    const input = new Float32Array(graph.before.fftSize)
    const at = graph.delay.context.currentTime
    graph.before.getFloatTimeDomainData(input)
    if (!input.subarray(8192, 16384).some((sample) => Math.abs(sample) > 0.0001)) return false
    graph.saved = { at, input }
    return true
  }
  function compare(ms) {
    const graph = graphs.find((item) => item.routed)
    if (!graph) return null
    const { before, after, delay } = graph
    const rate = delay.context.sampleRate
    const saved = ms >= 1000 ? graph.saved : undefined
    const input = saved?.input ?? new Float32Array(before.fftSize)
    const output = new Float32Array(after.fftSize)
    if (!saved) before.getFloatTimeDomainData(input)
    const elapsed = saved ? delay.context.currentTime - saved.at : 0
    const frames = Math.round((ms / 1000 - elapsed) * rate)
    if (saved && Math.abs(frames) > 8000) return null
    after.getFloatTimeDomainData(output)
    function correlation(lag, source = input) {
      let xx = 0,
        yy = 0,
        xy = 0
      const end = saved ? 16384 : input.length
      for (let i = end - 4096; i < end; i++) {
        const x = source[i - lag],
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
    const current = saved ? new Float32Array(before.fftSize) : input
    if (saved) before.getFloatTimeDomainData(current)
    return { aligned, native: correlation(0, current), configured: delay.delayTime.value * 1000 }
  }

  window.screenProbe = {
    displayed,
    compare,
    sampleInput,
    active: () => graphs.filter((item) => item.routed).length,
    target: () => graphs.find((item) => item.routed)?.delay.delayTime.value,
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
try {
  const host = await h.page('screen-source', 1280, 820)
  const viewer = await h.page('screen-recipient', 1160, 820)
  await host.addInitScript(installDisplaySource)
  await viewer.addInitScript(observeReceiver)
  await host.goto(h.app.url)
  const pin = (await host.getByTestId('pair-code').first().textContent()).replace(' ', '')
  async function join(page, name) {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(pin)
    await click(page, '加入空间')
  }
  await join(viewer, '时序测试接收端')
  const navigate = async (page, title) => {
    await page.getByRole('navigation').getByRole('button', { name: title, exact: true }).click()
    await page.getByRole('heading', { name: title, level: 1 }).waitFor()
  }
  for (const page of [host, viewer]) await navigate(page, '屏幕共享')
  await host.getByLabel('尝试共享声音').check()
  await click(host, '开始共享')
  await click(viewer, '观看屏幕')
  const video = viewer.locator('.video-box video')
  const canvas = viewer.locator('.stream-delayed')
  const slider = (label) => viewer.getByRole('slider', { name: label, exact: true })
  const set = async (label, ms) => {
    await slider(label).fill(String(ms))
    assert.equal(await slider(label).inputValue(), String(ms))
  }
  const nativeMuted = async (muted) => {
    await viewer.waitForFunction(
      (muted) => document.querySelector('.video-box video')?.muted === muted,
      muted,
    )
  }
  const verifyAudio = async (ms) => {
    await nativeMuted(true)
    if (ms >= 1000) await viewer.waitForFunction(() => window.screenProbe.sampleInput())
    const capture = await viewer.waitForFunction(
      (ms) => {
        const result = window.screenProbe.compare(ms)
        return result?.aligned > 0.95 &&
          Math.abs(result.native) < 0.3 &&
          Math.abs(result.configured - ms) < 0.01
          ? result
          : null
      },
      ms,
      { timeout: 12000 },
    )
    const { aligned, native } = await capture.jsonValue()
    await capture.dispose()
    assert.equal(await viewer.evaluate(() => window.screenProbe.active()), 1)
    console.log(
      '声音目标',
      ms,
      'ms，延后波形相关系数',
      aligned.toFixed(3),
      '，未延后对照',
      native.toFixed(3),
    )
  }
  const verifyVideo = async (ms) => {
    await viewer.evaluate(() => window.screenProbe.clear())
    await viewer.waitForFunction(() => window.screenProbe.displayed.length >= 5, undefined, {
      timeout: 12000,
    })
    const timings = await viewer.evaluate(() =>
      window.screenProbe.displayed.slice(-5).sort((a, b) => a - b),
    )
    assert.ok(timings[2] >= ms - 10 && timings[2] < ms + 100, JSON.stringify({ ms, timings }))
    const valid = await canvas.evaluate((frame) => {
      const [red, green, blue] = frame
        .getContext('2d')
        .getImageData(frame.width / 2, frame.height / 2, 1, 1).data
      return !frame.hidden && red > 160 && green > 200 && blue > 170
    })
    assert.ok(valid, '延迟画布没有显示合成画面的实际解码像素')
    console.log('画面目标', ms, 'ms，五帧中位等待', timings[2].toFixed(1), 'ms')
  }
  const closed = async () => {
    await viewer.waitForFunction(
      () =>
        window.screenProbe.active() === 0 &&
        window.screenProbe.contexts().every((state) => state === 'closed'),
    )
  }
  const step = async (label, increment, expected) => {
    await click(viewer, label + ' ' + increment)
    assert.equal(await slider(label).inputValue(), String(expected))
  }
  await button(viewer, '开启声音').waitFor()
  await viewer.waitForFunction(() => document.querySelector('.video-box video')?.videoWidth > 0)
  assert.equal(await host.locator('.stream-timing').count(), 0)
  assert.equal(await video.evaluate((element) => element.muted), true)
  assert.equal(await host.locator('.stream-gesture').count(), 0)
  for (const label of ['播放缓冲', '声音延迟', '画面延迟']) {
    assert.equal(await slider(label).getAttribute('step'), '1')
    assert.equal(await button(viewer, label + ' −1ms').isDisabled(), true)
  }
  assert.equal(await button(viewer, '播放缓冲 −1s').isDisabled(), true)
  assert.equal(await canvas.isVisible(), false)
  await click(viewer, '开启声音')
  await nativeMuted(false)
  assert.deepEqual(await viewer.evaluate(() => window.screenProbe.contexts()), [])

  await set('播放缓冲', 160)
  await verifyAudio(160)
  await verifyVideo(160)
  await set('声音延迟', 80)
  await verifyAudio(240)
  await verifyVideo(160)
  await viewer.screenshot({
    path: process.argv.includes('--screenshot')
      ? 'docs/viewer-timing.png'
      : 'artifacts/viewer-timing.png',
    animations: 'disabled',
    fullPage: true,
  })
  await set('画面延迟', 120)
  await verifyVideo(280)
  await verifyAudio(240)
  await step('播放缓冲', '+1ms', 161)
  await step('播放缓冲', '+1s', 1161)
  await step('播放缓冲', '−1s', 161)
  await step('声音延迟', '+1ms', 81)
  await step('画面延迟', '+1ms', 121)
  await verifyVideo(282)
  assert.ok(Math.abs((await viewer.evaluate(() => window.screenProbe.target())) - 0.242) < 1e-6)
  await step('声音延迟', '−1ms', 80)
  await step('画面延迟', '−1ms', 120)
  await step('播放缓冲', '−1ms', 160)
  await click(viewer, '声音延迟归零')
  await verifyAudio(160)
  await click(viewer, '播放缓冲归零')
  await closed()
  await nativeMuted(false)
  await verifyVideo(120)
  await click(viewer, '画面延迟归零')
  assert.equal(await canvas.isVisible(), false)
  await set('声音延迟', 100)
  await verifyAudio(100)
  assert.equal(await canvas.isVisible(), false)
  await click(viewer, '静音')
  await closed()
  await nativeMuted(true)
  await set('播放缓冲', 100)
  await closed()
  await click(viewer, '开启声音')
  await verifyAudio(200)

  // Simulate Page Visibility without altering the host application or the OS.
  const visible = async (hidden) =>
    viewer.evaluate((hidden) => {
      if (hidden) Object.defineProperty(document, 'hidden', { value: true, configurable: true })
      else delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
  await visible(true)
  await viewer.waitForFunction(
    () => window.screenProbe.active() === 0 && window.screenProbe.contexts().at(-1) === 'suspended',
  )
  assert.equal(await canvas.evaluate((frame) => frame.width * frame.height), 0)
  await viewer.locator('.video-box video').evaluate((el) => el.pause())
  await visible(false)
  await viewer.waitForFunction(() => document.querySelector('.video-box video')?.paused === false)
  await verifyAudio(200)
  await verifyVideo(100)
  await click(viewer, '切换全屏')
  await viewer.waitForFunction(() => !!document.fullscreenElement)
  await click(viewer, '切换全屏')
  await viewer.waitForFunction(() => !document.fullscreenElement)
  await step('播放缓冲', '+1ms', 101)
  await step('播放缓冲', '+1s', 1101)
  await step('声音延迟', '−1ms', 99)
  await step('画面延迟', '+1ms', 1)
  await navigate(viewer, '共享记录')
  await closed()
  await navigate(viewer, '屏幕共享')
  await button(viewer, '开启声音').waitFor()
  await nativeMuted(true)
  assert.equal(await slider('播放缓冲').inputValue(), '1101')
  assert.equal(await slider('声音延迟').inputValue(), '99')
  assert.equal(await slider('画面延迟').inputValue(), '1')
  assert.equal(await host.evaluate(() => localStorage.getItem('nearcast.screenTiming')), null)
  for (const width of [390, 320, 1160]) {
    await viewer.setViewportSize({ width, height: 820 })
    const extent = await viewer.evaluate(() => document.documentElement.scrollWidth)
    assert.ok(extent <= width + 1, '音画调节区域横向溢出')
    const boxes = await viewer.locator('.stream-setting button.timing-step').evaluateAll((elements) =>
      elements.map((node) => {
        const { width, height, left, right } = node.getBoundingClientRect()
        return { width, height, left, right }
      }),
    )
    assert.equal(boxes.length, 8)
    for (const box of boxes) {
      assert.ok(
        box.left >= 0 && box.right <= width && box.width >= 40 && box.height >= (width < 500 ? 36 : 32),
        JSON.stringify(box),
      )
    }
  }
  for (const label of ['播放缓冲', '声音延迟', '画面延迟']) {
    await slider(label).press('End')
    assert.equal(await button(viewer, label + ' +1ms').isDisabled(), true)
  }
  assert.equal(await button(viewer, '播放缓冲 +1s').isDisabled(), true)
  await closed()
  await click(viewer, '开启声音')
  await Promise.all([verifyVideo(5500), verifyAudio(5500)])
  assert.equal(await viewer.evaluate(() => window.screenProbe.target()), 5.5)
  for (const target of [4000, 3000, 2000]) {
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
    await step('播放缓冲', '−1s', target)
    await verifyVideo(target + 500)
    const valid = await viewer.evaluate(() => {
      window.stopMonitor = true
      return window.observed.length > 1 && window.observed.every(Boolean)
    })
    assert.ok(valid, '减 1 秒时画面中断')
    assert.equal(await viewer.evaluate(() => window.screenProbe.target()), (target + 500) / 1000)
  }
  await click(viewer, '全部归零')
  await closed()
  await nativeMuted(false)
  await canvas.waitFor({ state: 'hidden' })
  const mobile = await h.page('screen-mobile', 390, 844)
  await join(mobile, '触控测试接收端')
  await navigate(mobile, '屏幕共享')
  await click(mobile, '观看屏幕')
  await mobile.waitForFunction(() => document.querySelector('.video-box video')?.videoWidth > 0)
  const gestures = await mobileGestures(mobile)
  await gestures.check('.video-box video', '直连视频')
  await button(mobile, '开启声音').tap()
  await button(mobile, '静音').tap()
  await gestures.fullscreen('.video-box video', true)
  await button(mobile, '播放缓冲 +1ms').tap()
  await mobile.locator('.stream-delayed').waitFor()
  await mobile.locator('.stream-wait').waitFor({ state: 'detached' })
  await gestures.check('.stream-delayed', '延迟画布')
  await button(mobile, '还原画面').tap()
  await mobile.setViewportSize({ width: 320, height: 700 })
  await mobile.screenshot({
    path: 'artifacts/viewer-mobile.png',
    fullPage: true,
    animations: 'disabled',
  })
  await button(mobile, '画面延迟 +1ms').tap()
  await button(mobile, '声音延迟 +1ms').tap()
  await button(mobile, '播放缓冲 +1s').tap()
  assert.deepEqual(
    await mobile.evaluate(() => JSON.parse(localStorage.getItem('nearcast.screenTiming'))),
    { buffer: 1001, audio: 1, video: 1 },
  )
  await click(mobile, '停止观看')
  await click(host, '停止共享')
  await video.waitFor({ state: 'detached' })
  await host.getByLabel('尝试共享声音').uncheck()
  await click(host, '开始共享')
  await click(viewer, '观看屏幕')
  await slider('画面延迟').waitFor()
  assert.ok(await slider('声音延迟').isDisabled())
  assert.ok(await button(viewer, '声音延迟 +1ms').isDisabled())
  assert.equal(await button(viewer, '开启声音').count(), 0)
  await set('播放缓冲', 190)
  await verifyVideo(190)
  await click(viewer, '停止观看')
  await canvas.waitFor({ state: 'detached' })
  await click(host, '停止共享')
  await closed()
  await click(host, '主机中转')
  await click(host, '开始共享')
  await mobile.setViewportSize({ width: 390, height: 844 })
  await click(mobile, '观看屏幕')
  await mobile.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth > 0)
  assert.equal(await mobile.locator('.stream-timing').count(), 1)
  assert.ok(await button(mobile, '声音延迟 +1ms').isDisabled())
  await button(mobile, '播放缓冲 −1s').tap()
  await button(mobile, '播放缓冲 +1ms').tap()
  assert.equal(await mobile.getByRole('slider', { name: '播放缓冲' }).inputValue(), '2')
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
  console.log('PASS · 毫秒微调、5.5 秒音画缓冲、后台回收、偏好恢复、无音轨、双指焦点、旋转、全屏和中转')
} finally {
  await h.close()
}
