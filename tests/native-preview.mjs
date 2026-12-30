// Run after node scripts/native-build.mjs. Two isolated app surfaces and a
// web-only control. No system capture or speaker output, all streams synthetic.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { harness, button, click } = await import('./browser-kit.mjs')
const h = await harness({ staticRoot: resolve('artifacts/native-0.7/dist') })
function previewBridge() {
  window.chrome ??= {}
  Object.defineProperty(window.chrome, 'webview', { value: { postMessage() {}, addEventListener() {} } })
  window.testDelays = []
  const original = AudioContext.prototype.createDelay
  const streamSource = AudioContext.prototype.createMediaStreamSource
  const sources = new WeakMap()
  AudioContext.prototype.createMediaStreamSource = function (stream) {
    const source = streamSource.call(this, stream)
    sources.set(this, source)
    return source
  }
  AudioContext.prototype.createDelay = function (max) {
    const delay = original.call(this, max)
    const tap = this.createAnalyser()
    tap.fftSize = 32768
    delay.connect(tap)
    const latency = () => [this.baseLatency, this.outputLatency].map((s) => Math.round(1000 * (s || 0)))
    const observation = { delay, max, tap, start: latency(), latency }
    // Branch the same input, on the same hardware clock, into a fixed
    // reference that never goes to a speaker. Keep it out of normal runs.
    observation.freeze = () => {
      const reference = original.call(this, max)
      const refTap = this.createAnalyser()
      refTap.fftSize = tap.fftSize
      reference.delayTime.value = delay.delayTime.value
      sources.get(this).connect(reference)
      reference.connect(refTap)
      const silent = this.createGain()
      silent.gain.value = 0
      refTap.connect(silent).connect(this.destination)
      Object.assign(observation, { reference, refTap })
    }
    window.testDelays.push(observation)
    return delay
  }
}
function movingSource() {
  Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
    value: async (options) => {
      window.requested = options
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 360
      const c = canvas.getContext('2d')
      function paint() {
        const now = Date.now()
        c.fillStyle = '#075540'
        c.fillRect(0, 0, 640, 360)
        c.fillStyle = '#deffe9'
        c.fillRect((now / 10) % 520, 120, 90, 60)
        // Machine-readable source clock survives JPEG and WebRTC chroma subsampling.
        for (let i = 0; i < 24; i++) {
          c.fillStyle = (now >> i) & 1 ? 'white' : 'black'
          c.fillRect(20 + 25 * i, 10, 25, 60)
        }
      }
      paint()
      const timer = setInterval(paint, 40)
      const stream = canvas.captureStream(25)
      const video = stream.getVideoTracks()[0]
      const settings = video.getSettings.bind(video)
      video.getSettings = () => ({ ...settings(), displaySurface: window.testSurface || 'window' })
      let sound
      if (options.audio) {
        sound = new AudioContext({ sampleRate: 48000 })
        const bus = sound.createMediaStreamDestination()
        const noise = sound.createBuffer(1, 48000 * 2, 48000)
        const channel = noise.getChannelData(0)
        // Keep the five onsets identical across runs, including through the codec.
        let seed = 0x4e434153
        for (let n = 0; n < channel.length; n++) {
          if (n % 19200 >= 2880) continue
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
          channel[n] = (seed / 2 ** 32 - 0.5) * 0.08
        }
        const source = sound.createBufferSource()
        source.buffer = noise
        source.loop = true
        source.connect(bus)
        source.start()
        await sound.resume()
        const audio = bus.stream.getAudioTracks()[0]
        const stopAudio = audio.stop.bind(audio)
        audio.stop = () => {
          stopAudio()
          void sound.close()
        }
        stream.addTrack(audio)
      }
      const stop = video.stop.bind(video)
      video.stop = () => {
        clearInterval(timer)
        stop()
      }
      return stream
    },
  })
}
function frameAge() {
  const canvas = document.querySelector('canvas.stream-delayed')
  if (!canvas || !canvas.width || !canvas.height || canvas.hidden) return null
  const image = canvas.getContext('2d').getImageData(0, Math.floor(canvas.height / 9), canvas.width, 1)
  let stamp = 0
  for (let n = 0; n < 24; n++) {
    const x = Math.floor(((32 + 25 * n) * canvas.width) / 640)
    if (image.data[4 * x] > 140) stamp |= 1 << n
  }
  if (!stamp) return null
  return (Date.now() - stamp) & 0xffffff
}
function audioEdge() {
  const route = window.testDelays.at(-1)
  const info = (window.lastPulse = { state: route?.delay.context.state || 'no graph' })
  if (!route || route.delay.context.state !== 'running') return null
  const ctx = route.delay.context
  const samples = new Float32Array(route.tap.fftSize)
  const stamp = ctx.getOutputTimestamp()
  const now = ctx.currentTime
  const end = performance.timeOrigin + stamp.performanceTime + 1000 * (now - stamp.contextTime)
  info.sampleRate = ctx.sampleRate
  info.clock = !!stamp.performanceTime
  if (!info.clock) return null
  function read(tap, name) {
    tap.getFloatTimeDomainData(samples)
    const bin = Math.round(ctx.sampleRate / 1000)
    const rms = []
    for (let n = 0; n < samples.length - bin; n += bin) {
      let energy = 0
      for (let k = 0; k < bin; k++) energy += samples[n + k] ** 2
      rms.push(Math.sqrt(energy / bin))
    }
    const peak = Math.max(...rms)
    info[name] = Number(peak.toFixed(5))
    if (peak < 0.0001) return null
    for (let n = rms.length - 4; n >= 20; n--) {
      if (
        // A codec or sample-rate conversion can put a partial first
        // millisecond between silence and the two strong pulse bins.
        rms[n] >= peak * 0.2 &&
        Math.max(rms[n], rms[n + 1]) > peak * 0.3 &&
        rms[n + 2] > peak * 0.3 &&
        rms.slice(n - 12, n).every((level) => level < peak * 0.2)
      ) {
        const age = (1000 * (samples.length - n * bin)) / ctx.sampleRate
        return { at: Math.round(end - age), local: Math.round(1000 * now - age) }
      }
    }
    return null
  }
  const output = read(route.tap, 'peak')
  const reference = route.refTap ? read(route.refTap, 'referencePeak') : null
  return {
    output,
    reference,
    programmed: Math.round(route.delay.delayTime.value * 1000),
    base: route.reference ? Math.round(route.reference.delayTime.value * 1000) : null,
  }
}
async function compareOutput(pages, phase = 'baseline', senderOffset = 0) {
  const middle = (all) => all.slice().sort((a, b) => a - b)[Math.floor(all.length / 2)]
  // At 192 kHz even the largest AnalyserNode only retains 171 ms of a
  // 400 ms period. Timestamp each edge when it is visible in its own graph.
  // Count distinct onsets, never multiple observations of the same pulse.
  const outputs = pages.map(() => [])
  const references = pages.map(() => [])
  const collect = (list, edge) => {
    if (edge && (!list.length || edge.at - list.at(-1).at > 200)) list.push(edge)
  }
  const readUntil = Date.now() + 5200
  while (Date.now() < readUntil) {
    const stamps = await Promise.all(pages.map((p) => p.evaluate(audioEdge)))
    stamps.forEach((stamp, n) => {
      if (!stamp) return
      if (stamp.output && stamp.base != null) stamp.output.change = stamp.programmed - stamp.base
      collect(outputs[n], stamp.output)
      collect(references[n], stamp.reference)
    })
    await new Promise((done) => setTimeout(done, 42))
  }
  // Match a single edge per 400 ms period, discarding incomplete periods.
  // Compare devices in wall time but the fixed reference on its own sample clock.
  const match = (rows, key) => {
    const used = rows.map(() => new Set())
    return rows[0].flatMap((edge) => {
      const same = rows.map((row, i) =>
        row.find((candidate) => !used[i].has(candidate) && Math.abs(candidate[key] - edge[key]) < 200),
      )
      if (same.includes(undefined)) return []
      same.forEach((point, i) => used[i].add(point))
      return [same]
    })
  }
  const values = match(outputs, 'at').map((row) => row.map((point) => point.at - row[0].at))
  // The auto-correction can change while sampling. Compare each onset to
  // the delay applied to that onset, excluding polls without an output edge.
  const pairs = references.map((ref, n) => match([ref, outputs[n]], 'local'))
  const measured = pairs.map((rows) => rows.map(([ref, out]) => out.local - ref.local))
  const planned = pairs.map((rows) => rows.map(([, out]) => out.change))
  if (
    values.length < 6 ||
    (phase !== 'baseline' && measured.some((m) => m.length < 6)) ||
    process.env.NEARCAST_TRACE_PULSES
  ) {
    const diagnostics = await Promise.all(pages.map((p) => p.evaluate(() => window.lastPulse)))
    console.log(
      'Audio pulse diagnostics',
      phase,
      outputs.map((o) => o.length),
      measured.map((m) => m.length),
      diagnostics,
    )
  }
  assert.ok(values.length >= 6, 'No reliable diagnostic signal at the playout nodes')
  const medians = pages.map((_, index) => middle(values.map((row) => row[index])))
  console.log(
    'Matched 400 ms test pulse edges after DelayNode, median vs sender in ms',
    medians,
    'samples',
    values.length,
    phase,
  )
  const steps = measured.map(middle)
  if (phase !== 'baseline') {
    console.log(
      'Change vs simultaneous fixed reference per page, ms',
      steps,
      'graph',
      planned.map(middle),
    )
    for (let n = 0; n < pages.length; n++) {
      assert.ok(measured[n].length >= 6, 'No simultaneous reference on page ' + n)
      const errors = measured[n].map((step, i) => Math.abs(step - planned[n][i]))
      assert.ok(middle(errors) <= 6, 'Graph and output differ on page ' + n)
    }
  }
  assert.ok(
    medians.every((n, i) => Math.abs(n + (i ? senderOffset : 0)) < 120),
    'WebRTC audio difference exceeded the test bound',
  )
  return { medians, steps }
}
// This is a lab measurement, not an automatic acoustic calibration. Only
// the test runner can see all three isolated output nodes simultaneously.
async function checkManualOffsets(pages, baseline) {
  const latencies = await Promise.all(
    pages.map((page) =>
      page.evaluate(() => {
        const route = window.testDelays.at(-1)
        route.freeze()
        return {
          created: route.start,
          running: route.latency(),
          delay: Math.round(1000 * route.delay.delayTime.value),
        }
      }),
    ),
  )
  console.log('Latency in ms [base, output] by device', latencies)
  const host = latencies[0]
  assert.ok(
    Math.abs(host.delay + host.running[0] + host.running[1] - 3000) < 5,
    'Sender did not compensate for the output latency after startup',
  )
  const receivers = pages.slice(1)
  const offsets = baseline.medians.slice(1).map((delta) => -50 * Math.round(delta / 50) || 0)
  for (const [i, page] of receivers.entries()) {
    const offset = offsets[i]
    for (let n = 0; n < Math.abs(offset); n += 50)
      await click(page, offset < 0 ? '声音补偿 −50ms' : '声音补偿 +50ms')
    assert.equal(await slider(page, '声音补偿').inputValue(), String(offset))
    assert.equal(await slider(page, '画面补偿').inputValue(), '0')
  }
  assert.equal(await slider(pages[0], '声音补偿').inputValue(), '0')
  console.log('Receiver audio adjustments in ms', offsets)
  const sample = async (phase, senderOffset = 0) => {
    // Wait for the analyser to contain only output after the button press.
    await new Promise((done) => setTimeout(done, 900))
    return compareOutput(pages, phase, senderOffset)
  }
  await new Promise((done) => setTimeout(done, 3100))
  const corrected = await sample('calibrated')
  // A deliberate +50 ms on the sender should move both relative edges
  // earlier, even if neither receiver needed a manual correction.
  await click(pages[0], '声音补偿 +50ms')
  assert.equal(await slider(pages[0], '声音补偿').inputValue(), '50')
  const shifted = await sample('sender +50 ms', 50)
  const effect = shifted.medians.slice(1).map((t, i) => t - corrected.medians[i + 1])
  console.log('Change relative to delayed sender in ms', effect)
  assert.ok(
    Math.abs(shifted.steps[0] - corrected.steps[0] - 50) <= 5,
    'Manual step not reflected at output',
  )
  await click(pages[0], '声音补偿归零')
  await click(pages[0], '声音补偿 −50ms')
  const earlier = await sample('sender −50 ms', -50)
  assert.ok(Math.abs(earlier.steps[0] - corrected.steps[0] + 50) <= 5, 'Negative manual step failed')
  for (const page of pages) {
    if ((await slider(page, '声音补偿').inputValue()) !== '0') await click(page, '声音补偿归零')
    assert.equal(await slider(page, '声音补偿').inputValue(), '0')
  }
  // StreamAudio freezes its budget after startup calibration. A later
  // outputLatency read can vary by a render quantum. Derive the reserve from
  // the calibrated DelayNode, already checked against the live device above.
  const floor = 3000 - host.delay
  if (floor > 0) {
    await slider(pages[0], '声音补偿').fill('-3000')
    await pages[0].waitForFunction((ms) => {
      const details = document.querySelector('.stream-timing-note')?.textContent ?? ''
      const reserve = Number(details.match(/本机音箱补足 (\d+) ms/)?.[1])
      return (
        Math.abs(reserve - ms) <= 1 &&
        details.includes('画面 ' + (3000 + reserve) + ' ms') &&
        details.includes('声音 ' + reserve + ' ms')
      )
    }, floor)
    assert.ok((await pb(pages[0]))[0].seconds < 0.002)
    await click(pages[0], '声音补偿归零')
    console.log('PASS sender reserve at zero buffer, ms', floor)
  }
}
const nav = async (p, title) => {
  await p.getByRole('navigation').getByRole('button', { name: title, exact: true }).first().click()
  await p.getByRole('heading', { name: title, level: 1 }).waitFor()
}
const slider = (p, name) => p.getByRole('slider', { name, exact: true })
const appPage = async (name, w = 1320) => {
  const p = await h.page(name, w, 890)
  p.setDefaultTimeout(14000)
  await p.addInitScript(previewBridge)
  return p
}
const pb = async (p) =>
  p.evaluate(() =>
    window.testDelays.map(({ delay, max }) => ({
      max,
      seconds: delay.delayTime.value,
      state: delay.context.state,
    })),
  )
const measure = async (pages, target, timeout = 13000) => {
  const start = Date.now()
  let last = []
  while (Date.now() - start < timeout) {
    last = await Promise.all(pages.map((page) => page.evaluate(frameAge)))
    if (last.every((ms) => ms !== null && ms >= target - 90 && ms < target + 360)) {
      console.log('Sampled source age, ms', target, last)
      return last
    }
    await new Promise((done) => setTimeout(done, 80))
  }
  throw new Error('Unexpected frame age, target ' + target + ' actual ' + JSON.stringify(last))
}
let host, viewer, phone
try {
  host = await appPage('source')
  await host.addInitScript(movingSource)
  await host.goto(h.app.url)
  const pin = (await host.getByTestId('pair-code').first().textContent()).replace(/\D/g, '')
  assert.equal(pin.length, 6)
  const join = async (page, name) => {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(pin)
    await click(page, '加入空间')
    await page.locator('h1').filter({ hasText: '共享空间' }).waitFor()
  }
  const legacy = await h.page('web')
  await join(legacy, '浏览器对照')
  await nav(legacy, '音频同播')
  await click(legacy, '应用声音')
  assert.equal(await slider(legacy, '本机声音补偿').getAttribute('min'), '-3000')
  assert.equal(await legacy.locator('.time-presets').count(), 1)
  await click(legacy, '±1 秒')
  assert.equal(await slider(legacy, '本机声音补偿').getAttribute('min'), '-1000')
  await click(legacy, '±5 秒')
  assert.equal(await slider(legacy, '本机声音补偿').getAttribute('max'), '5000')
  await legacy.close()
  viewer = await appPage('receiver', 1050)
  phone = await appPage('handheld', 390)
  await join(viewer, '接收一')
  await join(phone, '接收二')
  const pages = [host, viewer, phone]
  for (const page of pages) await nav(page, '屏幕共享')
  await host.getByLabel('尝试共享声音').check()
  await click(host, '开始共享')
  await click(host, '本机同播')
  for (const page of [viewer, phone]) {
    await click(page, '观看屏幕')
    await click(page, '开启声音')
  }
  const opts = await host.evaluate(() => window.requested)
  assert.equal(opts.audio.suppressLocalAudioPlayback, true)
  assert.equal(opts.audio.restrictOwnAudio, true)
  for (const p of pages) {
    assert.equal(await slider(p, '声音补偿').inputValue(), '0')
    assert.equal(await slider(p, '画面补偿').getAttribute('min'), '-3000')
    const [graph] = await pb(p)
    assert.ok(
      graph &&
        graph.max === 10 &&
        graph.seconds > 2.2 &&
        graph.seconds <= 3 &&
        graph.state === 'running',
      JSON.stringify(graph),
    )
    assert.ok(await p.locator('.video-box video').evaluate((v) => v.muted))
    assert.ok(await p.evaluate(() => document.body.scrollWidth <= innerWidth + 1))
  }
  await measure(pages, 3000)
  if (process.argv.includes('--calibrate')) {
    // The first WebRTC sender reports arrive after video begins. Measure the
    // automatic transport adjustment before adding any manual correction.
    await new Promise((done) => setTimeout(done, 9000))
    await measure(pages, 3000)
  }
  const baseline = await compareOutput(pages)
  if (process.argv.includes('--calibrate')) await checkManualOffsets(pages, baseline)
  // Only the center can travel over the wire, offsets stay local.
  await click(host, '±1 秒')
  for (const p of [phone, viewer])
    await p.waitForFunction(
      () => document.querySelector('.stream-timing input[type=range]')?.max === '1000',
    )
  await host.getByLabel('音画联动').check()
  await click(host, '画面补偿 +50ms')
  assert.equal(await slider(host, '声音补偿').inputValue(), '50')
  assert.equal(await slider(phone, '声音补偿').inputValue(), '0')
  await host.getByLabel('音画联动').uncheck()
  await click(host, '全部归零')
  await click(viewer, '±5 秒')
  await click(host, '±3 秒')
  await phone.waitForFunction(
    () => document.querySelector('.stream-timing input[type=range]')?.max === '3000',
  )
  assert.equal(await slider(viewer, '画面补偿').getAttribute('max'), '5000')
  await viewer.getByLabel('跟随分享端档位').check()
  assert.equal(await slider(viewer, '画面补偿').getAttribute('max'), '3000')
  await measure(pages, 3000)
  await host
    .locator('section.card.media-card')
    .first()
    .screenshot({ path: 'artifacts/native-0.7/qa-results/monitor-desktop.png' })
  await phone
    .locator('section.card.media-card')
    .first()
    .screenshot({ path: 'artifacts/native-0.7/qa-results/monitor-phone.png' })
  await click(host, '声音补偿 −50ms')
  await click(host, '声音补偿 +1s')
  assert.equal(await slider(host, '声音补偿').inputValue(), '950')
  assert.equal(await slider(phone, '声音补偿').inputValue(), '0')
  await click(host, '声音补偿归零')
  await nav(host, '音频同播')
  await click(host, '±1 秒')
  await click(host, '延迟微调 +50ms')
  await click(host, '应用声音')
  await click(host, '±5 秒')
  assert.ok(await button(host, '本机声音补偿 −1s').isDisabled())
  assert.ok(await slider(host, '本机声音补偿').isDisabled())
  await nav(host, '屏幕共享')
  assert.equal(await slider(host, '声音补偿').inputValue(), '0')
  assert.equal(await slider(host, '画面补偿').getAttribute('max'), '3000')
  assert.equal((await pb(host)).length, 1)
  await button(host, '停止本机同播').waitFor()
  for (const p of pages) {
    await click(p, '±5 秒')
    await slider(p, '画面补偿').fill('5000')
    await slider(p, '声音补偿').fill('5000')
    assert.equal(await slider(p, '画面补偿').getAttribute('max'), '5000')
    assert.ok((await pb(p))[0].seconds > 9)
  }
  await measure(pages, 10000)
  for (const p of pages) {
    await click(p, '±1 秒')
    await click(p, '全部归零')
    await click(p, '画面补偿 −50ms')
    await click(p, '声音补偿 −50ms')
  }
  await measure(pages, 950, 4000)
  await click(host, '±5 秒')
  await slider(host, '画面补偿').fill('5000')
  await measure([host], 10000, 1200)
  await slider(host, '画面补偿').fill('-5000')
  await host.locator('.stream-delayed').waitFor({ state: 'hidden' })
  await click(host, '停止本机同播')
  await host.waitForFunction(() => window.testDelays[0].delay.context.state === 'closed')
  assert.equal((await pb(viewer))[0].state, 'running')
  // Selecting a matching application track must mute the original audio,
  // keep the other viewer untouched, and restore the direct toggle on stop.
  await nav(host, '音频同播')
  await click(host, '应用声音')
  await click(host, '选择应用声音')
  await click(viewer, '收听')
  await viewer.getByText(/已静音直连音轨/).waitFor()
  assert.equal((await pb(viewer))[0].state, 'closed')
  assert.equal((await pb(phone))[0].state, 'running')
  assert.equal(await button(viewer, '开启声音').count(), 0)
  await click(viewer, '停止收听')
  await button(viewer, '开启声音').waitFor()
  await click(host, '停止分享')
  await nav(host, '屏幕共享')
  await click(host, '停止共享')
  for (const p of pages) {
    await p.locator('.video-box').waitFor({ state: 'detached' })
    await p.waitForFunction(() => window.testDelays.every((g) => g.delay.context.state === 'closed'))
  }
  await host.evaluate(() => {
    window.testSurface = 'monitor'
  })
  await click(host, '开始共享')
  await host.getByText(/整屏混音可能/).waitFor()
  assert.equal(await button(host, '本机同播').count(), 0)
  await click(host, '停止共享')
  await click(host, '主机中转')
  await click(host, '开始共享')
  await click(viewer, '观看屏幕')
  await viewer.locator('.video-box img').waitFor()
  await click(viewer, '±5 秒')
  await slider(viewer, '画面补偿').fill('5000')
  await click(host, '停止共享')
  await viewer.locator('.video-box').waitFor({ state: 'detached' })
  await nav(host, '蓝牙设备')
  assert.equal(await host.locator('.pair-guide').count(), 0)
  assert.deepEqual(h.errors, [])
  console.log(
    'PASS direct sender + 2 receivers, manual seek, isolated settings, browser baseline, monitor guard, relay teardown',
  )
} catch (error) {
  for (const [name, p] of Object.entries({ host, viewer, phone }))
    if (p && !p.isClosed()) {
      console.log(
        name,
        await p.evaluate(() => [
          location.hash,
          document.querySelector('h1')?.textContent,
          [...document.querySelectorAll('.stream-timing-note,.toast')].map((e) => e.textContent),
        ]),
      )
    }
  throw error
} finally {
  await h.close()
}
