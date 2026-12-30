// Isolated, muted Chrome. Reopen the same browser profile, without any microphone or system capture.
import assert from 'node:assert/strict'
import { harness, button, click, silentWave, shot } from './browser-kit.mjs'

function observePlayback() {
  let socket
  window.WebSocket = class extends window.WebSocket {
    constructor(...args) {
      super(...args)
      socket = this
    }
  }
  const original = window.AudioContext
  const contexts = []
  const elements = new Set()
  const revoked = new Set()
  const revoke = URL.revokeObjectURL.bind(URL)
  URL.revokeObjectURL = (url) => {
    revoked.add(url)
    revoke(url)
  }
  const controls = new Map()
  let meter
  let cycles = 0
  const connect = GainNode.prototype.connect
  GainNode.prototype.connect = function (destination) {
    if (destination === this.context.destination) {
      meter = this.context.createAnalyser()
      meter.fftSize = 1024
      connect.call(this, meter)
    }
    return connect.apply(this, arguments)
  }
  function level() {
    if (!meter) return 0
    const samples = new Float32Array(meter.fftSize)
    meter.getFloatTimeDomainData(samples)
    return Math.max(...samples.map(Math.abs))
  }
  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function (...args) {
    if (this.loop && !elements.has(this)) this.addEventListener('seeked', () => cycles++)
    if (this.srcObject instanceof MediaStream || (this.loop && this.src.startsWith('blob:')))
      elements.add(this)
    return play.apply(this, args)
  }
  const session = { type: 'auto' }
  Object.defineProperty(navigator, 'audioSession', { value: session })
  const setHandler = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession)
  navigator.mediaSession.setActionHandler = (action, fn) => {
    controls.set(action, fn)
    setHandler(action, fn)
  }
  window.AudioContext = class extends original {
    constructor(...args) {
      super(...args)
      contexts.push(this)
    }
  }
  window.phoneProbe = {
    expire: () => socket.close(4001, 'expired'),
    action: (key) => controls.get(key)(),
    visibility: (hidden) => {
      if (hidden) Object.defineProperty(document, 'hidden', { value: true, configurable: true })
      else delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    },
    interrupt: () => contexts.at(-1).suspend(),
    status: () => ({
      cycles,
      level: level(),
      state: navigator.mediaSession.playbackState,
      opened: contexts.length,
      type: session.type,
      context: contexts.at(-1)?.state,
      time: contexts.at(-1)?.currentTime,
      media: [...elements].filter(
        (e) => !e.paused && (e.srcObject?.active || (e.loop && e.readyState >= 2)),
      ).length,
      focus: [...elements].find((e) => e.loop)?.src,
      duration: [...elements].find((e) => e.loop)?.duration,
      revoked: [...revoked],
    }),
  }
}

const h = await harness()
try {
  const host = await h.page('control')
  await host.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => {
        const stream = document.createElement('canvas').captureStream(0)
        stream.getVideoTracks()[0].getSettings = () => ({ displaySurface: 'browser' })
        const ctx = new AudioContext({ sampleRate: 48000 })
        const output = ctx.createMediaStreamDestination()
        const track = output.stream.getAudioTracks()[0]
        const source = ctx.createConstantSource()
        source.offset.value = 0.01
        source.connect(output)
        source.start()
        await ctx.resume()
        stream.addTrack(track)
        const release = track.stop.bind(track)
        track.stop = () => {
          release()
          void ctx.close()
        }
        return stream
      },
    })
  })
  const phone = await h.page('phone', 320, 720)
  const browser = phone.context()
  const guest = h.app.url + '/?join=1#audio'
  const joins = []
  browser.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/join')) joins.push('join')
    if (req.method() === 'POST' && req.url().endsWith('/api/device')) {
      assert.deepEqual(Object.keys(req.postDataJSON()).sort(), ['kind', 'name'])
      joins.push('restore')
    }
  })
  await host.goto(h.app.url)
  const code = (await host.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  const pair = async (tab, remember) => {
    await tab.getByLabel('设备名称').fill('客厅手机')
    await tab.getByLabel('配对码', { exact: true }).fill(code)
    await tab.getByLabel('记住此设备').setChecked(remember)
    await click(tab, '加入空间')
    await button(tab, '加入同播').waitFor()
  }
  const value = (page, label) => page.getByRole('slider', { name: label, exact: true }).inputValue()
  const fits = async (page) => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    const steps = page.locator('.delay-control .timing-step')
    assert.equal(await steps.count(), 4)
    assert.ok(
      await steps.evaluateAll((buttons) =>
        buttons.every((button) => {
          const b = button.getBoundingClientRect()
          return b.width >= 40 && b.height >= 44 && b.left >= 0 && b.right <= innerWidth + 1
        }),
      ),
    )
  }
  await phone.goto(guest)
  await phone.getByLabel('记住此设备').waitFor()
  await shot(phone, 'remember-phone')
  await pair(phone, true)
  const cookie = (await browser.cookies()).find((c) => c.name.includes('nearcast-device'))
  assert.ok(cookie?.httpOnly)
  const storage = await phone.evaluate(() => [document.cookie, JSON.stringify(localStorage)])
  assert.ok(!storage.join('').includes(cookie.value))
  assert.ok(!storage[1].includes(code))
  assert.ok(!storage[1].includes('token'))
  await fits(phone)
  await click(phone, '延迟微调 +1s')
  await click(phone, '延迟微调 −50ms')
  assert.equal(await value(phone, '延迟微调'), '950')
  await shot(phone, 'playlist-phone')
  await click(phone, '应用声音')
  await fits(phone)
  assert.equal(await value(phone, '本机声音补偿'), '0')
  assert.ok(await button(phone, '本机声音补偿 −1s').isDisabled())
  await click(host, '音频同播')
  await click(host, '应用声音')
  await click(host, '选择应用声音')
  await click(phone, '收听')
  await button(phone, '停止收听').waitFor()
  await click(phone, '本机声音补偿 −1s')
  await click(phone, '本机声音补偿 +50ms')
  assert.equal(await value(phone, '本机声音补偿'), '-950')
  await shot(phone, 'live-phone')
  await click(phone, '停止收听')
  await click(host, '停止分享声音')
  await click(host, '共享空间')
  await phone.close()
  await host.getByText('客厅手机', { exact: true }).first().waitFor({ state: 'detached' })
  const reopened = await browser.newPage()
  reopened.setDefaultTimeout(10000)
  await reopened.addInitScript(observePlayback)
  await reopened.goto(guest)
  await button(reopened, '加入同播').waitFor()
  assert.deepEqual(joins, ['join', 'restore'])
  assert.equal(await value(reopened, '延迟微调'), '950')
  await click(reopened, '延迟微调归零')
  await click(reopened, '应用声音')
  assert.equal(await value(reopened, '本机声音补偿'), '-950')
  await click(reopened, '播放列表')
  await click(reopened, '加入同播')
  const signal = silentWave(45, 48000)
  for (let i = 44; i < signal.length; i += 2) signal.writeInt16LE(4096, i)
  await reopened.getByLabel('上传同播音频').setInputFiles({
    name: '测试.wav',
    mimeType: 'audio/wav',
    buffer: signal,
  })
  await click(reopened, '同步播放')
  await reopened.getByText('播放中', { exact: true }).first().waitFor()
  const status = () => reopened.evaluate(() => window.phoneProbe.status())
  const audible = () =>
    reopened.waitForFunction(() => {
      const probe = window.phoneProbe.status()
      return probe.media === 1 && Math.abs(probe.level - 0.1) < 0.005
    })
  await audible()
  const before = await status()
  assert.equal(before.type, 'playback')
  assert.equal(before.state, 'playing')
  assert.ok(before.focus.startsWith('blob:') && before.duration >= 5)
  await reopened.evaluate(() => window.phoneProbe.visibility(true))
  await reopened.waitForFunction((t) => window.phoneProbe.status().time > t + 6.25, before.time)
  await audible()
  assert.ok((await status()).cycles > before.cycles)
  await reopened.evaluate(() => window.phoneProbe.interrupt())
  await reopened.waitForFunction(() => window.phoneProbe.status().context === 'running')
  await audible()
  await reopened.evaluate(() => window.phoneProbe.visibility(false))
  await reopened.getByText('播放中', { exact: true }).first().waitFor()
  assert.equal((await status()).media, 1)
  await reopened.evaluate(() => window.phoneProbe.action('pause'))
  assert.equal((await status()).media, 0)
  assert.equal((await status()).state, 'paused')
  await reopened.waitForFunction(() => window.phoneProbe.status().level === 0)
  await reopened.evaluate(() => window.phoneProbe.visibility(false))
  assert.equal((await status()).media, 0)
  await reopened.evaluate(() => window.phoneProbe.action('play'))
  await audible()
  await reopened.evaluate(() => window.phoneProbe.action('pause'))
  await click(reopened, '恢复本机收听')
  await audible()
  // A visible headless page ignores Page.setWebLifecycleState('frozen').
  // Pause the real renderer's main thread, then explicitly signal a wake.
  const cdp = await browser.newCDPSession(reopened)
  try {
    await cdp.send('Debugger.enable')
    const paused = new Promise((resolve) => cdp.once('Debugger.paused', resolve))
    await cdp.send('Debugger.pause')
    await paused
    await new Promise((resolve) => setTimeout(resolve, 2100))
    await cdp.send('Debugger.resume')
  } finally {
    await cdp.detach()
  }
  await reopened.evaluate(() => document.dispatchEvent(new Event('resume')))
  await audible()
  const restored = reopened.waitForResponse((r) => r.url().endsWith('/api/device') && r.status() === 200)
  await reopened.evaluate(() => window.phoneProbe.expire())
  await restored
  await reopened.getByText('播放中', { exact: true }).first().waitFor()
  await audible()
  assert.equal((await status()).opened, before.opened)
  assert.deepEqual(joins, ['join', 'restore', 'restore'])
  await click(reopened, '退出同播')
  await reopened.waitForFunction(() => window.phoneProbe.status().context === 'closed')
  assert.equal((await status()).media, 0)
  assert.equal((await status()).type, 'auto')
  assert.equal((await status()).state, 'none')
  assert.ok((await status()).revoked.includes(before.focus))
  await reopened.goto(h.app.url + '/?join=1#settings')
  await click(reopened, '取消记住')
  await button(reopened, '取消记住').waitFor({ state: 'detached' })
  await reopened.close()
  const untrusted = await browser.newPage()
  untrusted.setDefaultTimeout(10000)
  await untrusted.goto(guest)
  await pair(untrusted, false)
  await untrusted.goto(h.app.url + '/?join=1#settings')
  await click(untrusted, '记住此设备')
  await button(untrusted, '取消记住').waitFor()
  await click(untrusted, '取消记住')
  await button(untrusted, '记住此设备').waitFor()
  await untrusted.close()
  const last = await browser.newPage()
  await last.goto(guest)
  await last.getByLabel('配对码', { exact: true }).waitFor({ timeout: 7000 })
  assert.deepEqual(joins, ['join', 'restore', 'restore', 'join'])
  assert.deepEqual(h.errors, [])
  console.log('PASS · 记住与取消、跨标签页免配对、320px 触控、延迟隔离、后台播放和系统中断恢复')
} finally {
  await h.close()
}
