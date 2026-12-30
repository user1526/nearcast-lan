// Run node scripts/build.mjs, node tests/cinema-reference.mjs and then
// node tests/cinema-browser07.mjs [--screenshots] from the project root.
// NEARCAST_TEST_STATIC_ROOT selects a packaged client instead of dist.
// No WebView bridge or fake audio.
// browser-kit launches a disposable, muted browser and a port-0 loopback room.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { button, click, harness } from './browser-kit.mjs'
import { MOVIE_PACKET, MOVIE_STEP } from '../shared/cinema.ts'

const out = resolve('artifacts/native-0.7/qa-results')
const clip = join(out, 'Nearcast-AV-check.mp4')
const staticRoot = resolve(process.env.NEARCAST_TEST_STATIC_ROOT || 'dist')
assert.ok(existsSync(clip), 'Generate the reference with node tests/cinema-reference.mjs')
assert.ok(existsSync(join(staticRoot, 'index.html')), 'Build 0.7 before running this check')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
if (!process.env.NEARCAST_CHROME && existsSync(edge)) process.env.NEARCAST_CHROME = edge

// Observe real decodes, start times, queue cancellation and rendered PCM.
// Taps branch off the last gain node, leaving the normal signal path intact.
function observeMovie() {
  const probe = (window.movieProbe = {
    decodes: [],
    starts: [],
    outputs: [],
    video: [],
    blobs: new Set(),
  })
  const create = URL.createObjectURL,
    revoke = URL.revokeObjectURL
  URL.createObjectURL = function (file) {
    const url = create.call(this, file)
    if (/^(video|audio)\//.test(file.type)) probe.blobs.add(url)
    return url
  }
  URL.revokeObjectURL = function (url) {
    probe.blobs.delete(url)
    return revoke.call(this, url)
  }
  for (const event of ['playing', 'pause', 'volumechange', 'seeked']) {
    document.addEventListener(
      event,
      ({ target }) => {
        if (target instanceof HTMLVideoElement)
          probe.video.push({ event, wall: Date.now(), muted: target.muted, volume: target.volume })
      },
      true,
    )
  }
  const decode = BaseAudioContext.prototype.decodeAudioData
  BaseAudioContext.prototype.decodeAudioData = function (...args) {
    const decoded = decode.apply(this, args)
    decoded.then(
      (buffer) => {
        probe.decodes.push([buffer.sampleRate, buffer.numberOfChannels, buffer.duration])
      },
      () => {},
    )
    return decoded
  }
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (when, offset) {
    const buffer = this.buffer
    const ctx = this.context
    const record = {
      when,
      offset,
      rate: this.playbackRate.value,
      wall: Date.now(),
      now: ctx.currentTime,
      size: buffer.length,
      hz: buffer.sampleRate,
      channels: buffer.numberOfChannels,
      sums: [],
      ended: false,
      stopped: false,
    }
    start.apply(this, arguments)
    // Each 16-bit input sample is exactly representable in Float32.
    for (let side = 0; side < buffer.numberOfChannels; side++) {
      const samples = buffer.getChannelData(side)
      let sum = 0
      for (let i = 0; i < samples.length; i++) sum += Math.abs(samples[i]) * 32768
      record.sums.push(sum)
    }
    this.addEventListener('ended', () => {
      record.ended = true
    })
    const stop = this.stop
    this.stop = function () {
      record.stopped = true
      return stop.apply(this, arguments)
    }
    probe.starts.push(record)
  }
  const connect = GainNode.prototype.connect
  GainNode.prototype.connect = function (target) {
    const result = connect.apply(this, arguments)
    const ctx = this.context
    if (target !== ctx.destination) return result
    const split = ctx.createChannelSplitter(2)
    connect.call(this, split)
    const channels = [0, 1].map((side) => {
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 4096
      split.connect(analyser, side)
      const samples = new Float32Array(analyser.fftSize)
      return () => {
        analyser.getFloatTimeDomainData(samples)
        let peak = 0
        for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
        return peak
      }
    })
    const levels = []
    probe.outputs.push({ ctx, levels })
    const timer = setInterval(() => {
      if (ctx.state === 'closed') clearInterval(timer)
      else levels.push([Date.now(), ...channels.map((read) => read())])
    }, 20)
    return result
  }
}

const h = await harness({ staticRoot })
const peers = []
const slider = (page, name) => page.getByRole('slider', { name, exact: true })
async function shot(page, name) {
  if (!process.argv.includes('--screenshots')) return
  await page.locator('.cinema').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await page.screenshot({ path: join(out, 'browser-cinema-' + name + '.png'), animations: 'disabled' })
}

async function open(name, width, height, pin) {
  const page = await h.page(name, width, height)
  const peer = { name, page, sent: [], packets: [], commands: [], rooms: [] }
  peers.push(peer)
  page.setDefaultTimeout(12500)
  await page.addInitScript(observeMovie)
  await page.route('**/*', (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postData() || ''
    if (
      url.origin !== h.app.url ||
      /Nearcast-AV-check/.test(url.href + body) ||
      (request.method() !== 'GET' && !(url.pathname === '/api/join' && body.length < 1024))
    ) {
      h.errors.push(name + ' unexpected HTTP request')
      return route.abort()
    }
    return route.continue()
  })
  page.on('websocket', (socket) => {
    if (socket.url() !== h.app.url.replace('http:', 'ws:') + '/ws')
      h.errors.push(name + ' unexpected WebSocket')
    for (const event of ['framesent', 'framereceived']) {
      socket.on(event, ({ payload }) => {
        const sending = event === 'framesent'
        if (typeof payload !== 'string') {
          if (payload.length !== MOVIE_PACKET || payload.toString('ascii', 0, 4) !== 'NCC1')
            h.errors.push(name + ' unexpected binary transfer')
          else (sending ? peer.sent : peer.packets).push(payload)
          return
        }
        if (/Nearcast-AV-check|blob:|file:|video\/mp4/i.test(payload) || payload.length > 16384)
          h.errors.push(name + ' unexpected film metadata or oversized control message')
        const message = JSON.parse(payload)
        if (sending) peer.commands.push(message)
        else if (message.type === 'room.state') peer.rooms.push(message.room)
        else if (message.type === 'error') h.errors.push(name + ' ' + message.message)
      })
    }
  })
  await page.goto(h.app.url + (pin ? '/?join=1' : ''))
  if (pin) {
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(pin)
    await click(page, '加入空间')
  } else peer.pin = (await page.getByTestId('pair-code').first().textContent()).replace(/\D/g, '')
  await page
    .getByRole('navigation')
    .getByRole('button', { name: '邻享观影', exact: true })
    .first()
    .click()
  await page.getByRole('heading', { name: '邻享观影', level: 1 }).waitFor()
  assert.equal(
    await page.evaluate(() => !!window.chrome?.webview || /NearcastAndroid/.test(navigator.userAgent)),
    false,
  )
  return peer
}

async function listen(peer, side) {
  const { page } = peer
  const choice = page
    .getByRole('group', { name: '选择观影声道' })
    .getByRole('button', { name: new RegExp(side) })
  await choice.click()
  assert.equal(await choice.getAttribute('aria-pressed'), 'true')
  await click(page, '加入收听')
  await button(page, '停止收听').waitFor()
  assert.equal(await page.locator('.cinema video').count(), 0)
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth + 1))
}

async function select(page, file) {
  const chooser = page.waitForEvent('filechooser')
  await click(page, '选择影片')
  await (await chooser).setFiles(file)
}

const movie = (peer) => peer.rooms.at(-1)?.cinema
const starts = (peer) => peer.page.evaluate(() => window.movieProbe.starts)
const waitVideo = (page, seconds) =>
  page.waitForFunction((seconds) => {
    const video = document.querySelector('.film-stage video')
    return !video.paused && video.currentTime > seconds
  }, seconds)
async function released(peer) {
  await peer.page.waitForFunction(() => {
    const { outputs, starts, blobs } = window.movieProbe
    return (
      outputs.length &&
      outputs.every(({ ctx }) => ctx.state === 'closed') &&
      starts.every((s) => s.stopped || s.ended) &&
      !blobs.size
    )
  })
}

// The reference is silent until 5 s, then left only, right only, and dual
// mono from 15 s. Each active channel has a 40 ms pulse once per second.
async function levels(peer, from, to, expected) {
  const { peaks, count } = await peer.page.evaluate(
    ([from, to]) => {
      const rows = window.movieProbe.outputs.at(-1).levels.filter(([at]) => at >= from && at < to)
      return {
        peaks: [1, 2].map((ch) => Math.max(0, ...rows.map((row) => row[ch]))),
        count: rows.length,
      }
    },
    [from, to],
  )
  assert.ok(count > 15, peer.name + ' missing analyser data')
  for (const [ch, peak] of peaks.entries()) {
    const scale = expected[ch]
    assert.ok(
      scale ? peak > 0.06 * scale && peak < 0.1 * scale : peak < 0.001,
      peer.name + ' rendered peak ' + peak + ' at gain ' + scale,
    )
  }
  return peaks.map((peak) => +peak.toFixed(5))
}

// Compare the first 12 seconds against what actually crossed the wire,
// including the idle channel. Check every scheduled block for continuity.
async function verifySchedule(peer, initial, channel) {
  const records = (await starts(peer)).slice(0, 12000 / MOVIE_STEP)
  assert.equal(records.length, 300)
  const packets = peer.packets.filter((p) => p.readUInt32BE(40) === initial.epoch)
  const first = records[0]
  assert.ok(first.when - first.now > 0.8, 'insufficient preroll')
  let maxGap = 0
  for (const [i, record] of records.entries()) {
    const packet = packets[i]
    assert.equal(packet.readUInt32BE(44), i * MOVIE_STEP)
    assert.deepEqual([record.hz, record.channels, record.size, record.offset], [48000, 2, 1920, 0])
    assert.ok(Math.abs(record.rate - 1) < 0.0041)
    let sum = 0
    for (let j = 48 + 2 * channel; j < packet.length; j += 4) sum += Math.abs(packet.readInt16LE(j))
    assert.deepEqual(record.sums, [sum, sum], peer.name + ' wrong channel at frame ' + i)
    if (i) {
      const prev = records[i - 1]
      maxGap = Math.max(maxGap, Math.abs((record.when - prev.when) * 1000 - MOVIE_STEP / prev.rate))
    }
  }
  assert.ok(maxGap < 0.01, peer.name + ' Web Audio gap ms ' + maxGap)
  return records.map((s) => first.wall + (s.when - first.now) * 1000)
}

// The room need not be running on the computer that opens the file.
// Leave both former listeners unjoined and abruptly lose the guest presenter.
async function guestMovie(desktop, phones, pin) {
  const guest = await open('浏览器放映端', 1280, 800, pin)
  const { page } = guest
  const counts = phones.map((p) => p.packets.length)
  const prior = desktop.packets.length
  await select(page, clip)
  await button(page, '结束观影').waitFor()
  const owner = guest.rooms.at(-1).members.find((m) => m.id === movie(guest).ownerId)
  assert.ok(owner.name === guest.name && !owner.host)
  for (const peer of phones) await button(peer.page, '加入收听').waitFor()
  await listen(desktop, '立体声')
  await page.locator('.film-members').getByText('1 台', { exact: true }).waitFor()
  await slider(page, '影片进度').fill('9000')
  await page.waitForFunction(() => document.querySelector('.film-stage video').currentTime === 9)
  await click(page, '播放影片')
  await waitVideo(page, 9.4)
  const playing = movie(guest)
  assert.equal(playing.positionMs, 9000)
  await click(page, '切换全屏')
  await page.locator('.movie-large').waitFor()
  await waitVideo(page, 10.5)
  await shot(page, 'guest')
  await page.keyboard.press('Escape')
  await page.locator('.movie-large').waitFor({ state: 'detached' })
  await waitVideo(page, 11.5)
  await levels(desktop, playing.anchorMs + 700, playing.anchorMs + 2300, [0, 1])
  assert.deepEqual(
    phones.map((p) => p.packets.length),
    counts,
  )
  assert.equal(guest.packets.length, 0)
  const received = desktop.packets.slice(prior)
  assert.ok(received.length > 40)
  for (const [i, packet] of received.entries()) {
    assert.equal(packet.toString('ascii', 4, 40), playing.id)
    assert.ok(packet.equals(guest.sent[i]))
  }
  assert.ok((await starts(desktop)).some((s) => !s.stopped && !s.ended))
  await page.context().close()
  for (const peer of [desktop, ...phones]) {
    await button(peer.page, '选择影片').waitFor()
    assert.equal(movie(peer), undefined)
    await released(peer)
  }
  console.log(
    'PASS guest desktop file picker, full screen, fresh consent and presenter disconnect during playback',
  )
}

async function run() {
  const desktop = await open('desktop', 1366, 860)
  const host = desktop.page
  console.log(
    'Edge/Chromium',
    host.context().browser().version(),
    'loopback',
    h.app.url,
    'client',
    staticRoot,
  )
  const { pin } = desktop
  assert.equal(pin.length, 6)
  const phones = await Promise.all([open('左手机', 390, 844, pin), open('右手机', 320, 700, pin)])
  const [left, right] = phones
  assert.equal(new Set(peers.map(({ page }) => page.context())).size, 3)
  await shot(host, 'select')
  const title = await host.locator('.film-hero h2').evaluate((el) => getComputedStyle(el).color)
  assert.ok(
    title
      .match(/\d+/g)
      .slice(0, 3)
      .every((value) => Number(value) > 160),
    'dark welcome heading on dark background: ' + title,
  )
  await select(host, {
    name: 'Nearcast-AV-check-broken.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.alloc(64),
  })
  await host.locator('.film-issue').filter({ hasText: 'H.264' }).waitFor()
  assert.equal(movie(desktop), undefined)
  assert.equal(desktop.sent.length, 0)
  assert.ok(!desktop.commands.some((m) => m.type === 'cinema.offer'))
  console.log('PASS invalid MP4 rejected before publication')
  await select(host, clip)
  await button(host, '结束观影').waitFor()
  const video = host.locator('.film-stage video')
  await video.waitFor()
  assert.ok(
    await video.evaluate(
      (v) =>
        v.paused &&
        v.muted &&
        !v.volume &&
        v.videoWidth === 1280 &&
        v.src.startsWith('blob:') &&
        window.movieProbe.blobs.has(v.src),
    ),
  )
  assert.equal(movie(desktop).durationMs, 120000)
  assert.deepEqual(
    desktop.commands.find((m) => m.type === 'cinema.offer'),
    { type: 'cinema.offer', id: movie(desktop).id, durationMs: 120000 },
  )
  assert.ok((await host.locator('.film-heading').innerText()).includes(basename(clip)))
  await click(host, '播放影片')
  await host.locator('.film-issue').filter({ hasText: '还没有出声设备' }).waitFor()
  assert.equal(desktop.sent.length, 0)
  await Promise.all([listen(left, '左声道'), listen(right, '右声道')])
  await host.getByText('2 台 · 左右已分配').waitFor()
  await click(host, '播放影片')
  await waitVideo(host, 0.5)
  const initial = movie(desktop)
  assert.ok(initial.running && !initial.positionMs)
  assert.equal((await starts(desktop)).length, 0)
  assert.equal(desktop.packets.length, 0)
  console.log('PASS local MP4 selection, start guard, three isolated pages and silent video')

  await click(host, '本机也参与同播')
  await host.getByText('3 台 · 左右已分配').waitFor()
  await waitVideo(host, 5.5)
  await Promise.all([shot(host, 'playing'), shot(left.page, 'left'), shot(right.page, 'right')])
  const at = (ms) => initial.anchorMs + ms
  await waitVideo(host, 7.3)
  const stereo = await levels(desktop, at(4700), at(7200), [1, 0])
  await click(host, '只用外部音箱')
  await host.getByText('2 台 · 左右已分配').waitFor()
  assert.ok((await starts(desktop)).some((s) => s.stopped))
  // The local video blob remains live until the owner ends the session.
  await host.waitForFunction(() => window.movieProbe.outputs[0].ctx.state === 'closed')
  const localCount = (await starts(desktop)).length
  const leftOnly = await Promise.all(phones.map((p, i) => levels(p, at(4700), at(7200), [1 - i, 1 - i])))
  await waitVideo(host, 12.4)
  const rightOnly = await Promise.all(phones.map((p, i) => levels(p, at(9700), at(12300), [i, i])))
  assert.equal(movie(desktop).epoch, initial.epoch)
  assert.equal((await starts(desktop)).length, localCount)
  const [a, b] = await Promise.all(phones.map((p, i) => verifySchedule(p, initial, i)))
  const skew = Math.max(...a.map((when, i) => Math.abs(when - b[i])))
  assert.ok(skew < 60, 'L/R scheduled skew ms ' + skew)
  console.log('PASS post-gain L/R peaks', { stereo, leftOnly, rightOnly })
  console.log(
    'PASS 300 contiguous 40 ms blocks per phone, estimated L/R schedule skew ms',
    skew.toFixed(2),
  )

  await click(host, '暂停影片')
  await button(host, '播放影片').waitFor()
  const paused = movie(desktop)
  assert.ok(!paused.running && paused.epoch > initial.epoch && paused.positionMs > 12000)
  await Promise.all(phones.map(({ page }) => page.getByText('已加入 · 等待播放').waitFor()))
  const sent = desktop.sent.length
  await sleep(400)
  assert.equal(sent, desktop.sent.length)
  assert.ok(await video.evaluate((v) => v.paused && v.muted))
  for (const peer of phones) {
    const queue = await starts(peer)
    assert.ok(queue.every((s) => s.ended || s.stopped) && queue.some((s) => s.stopped))
  }
  await click(host, '播放影片')
  await waitVideo(host, paused.positionMs / 1000 + 0.35)
  const resumed = movie(desktop)
  assert.ok(resumed.running && resumed.positionMs === paused.positionMs && resumed.epoch > paused.epoch)
  const bar = slider(host, '影片进度')
  await bar.scrollIntoViewIfNeeded()
  const box = await bar.boundingBox()
  const y = box.y + box.height / 2
  await host.mouse.move(box.x + box.width * 0.12, y)
  await host.mouse.down()
  await host.mouse.move(box.x + box.width * 0.5, y, { steps: 5 })
  await host.mouse.up()
  await waitVideo(host, 59.9)
  const sought = movie(desktop)
  assert.ok(
    sought.running && Math.abs(sought.positionMs - 60000) <= 1000 && sought.epoch > resumed.epoch,
  )
  assert.ok(
    desktop.rooms.some(
      ({ cinema }) =>
        cinema?.epoch > resumed.epoch &&
        !cinema.running &&
        cinema.positionMs === sought.positionMs &&
        cinema.epoch < sought.epoch,
    ),
  )
  console.log(
    'PASS pause flushed both queues, resume ms',
    paused.positionMs,
    'live drag to ms',
    sought.positionMs,
  )

  await slider(left.page, '本机总音量').fill('50')
  await slider(right.page, '本机总音量').fill('80')
  const master = host.locator('.cinema .room-mix')
  const applied = (peer) =>
    master
      .locator('.mix-member')
      .filter({ hasText: peer.name })
      .getByText(/已应用/)
      .waitFor()
  await click(left.page, '允许房主调音')
  await applied(left)
  await slider(host, '组音量').fill('50')
  await left.page.getByText('邻享输出 25%', { exact: false }).waitFor()
  await applied(left)
  assert.equal(await master.locator('.mix-member').count(), 1)
  async function checkGain(label, gains) {
    const start = Date.now() + 200
    await sleep(1700)
    const actual = await Promise.all(
      phones.map((p, i) => levels(p, start, start + 1450, [gains[i], gains[i]])),
    )
    console.log('PASS', label, 'expected gain', gains, 'measured peaks', actual)
  }
  await checkGain('consent applies only to left', [0.25, 0.8])
  await click(right.page, '允许房主调音')
  await applied(right)
  await click(left.page, '撤销调音')
  await master.getByText('1 台已授权').waitFor()
  await slider(host, '组音量').fill('75')
  await right.page.getByText('邻享输出 60%', { exact: false }).waitFor()
  await applied(right)
  await checkGain('revocation retains previous limit', [0.25, 0.6])
  const balance = slider(host, right.name + ' 音量平衡')
  await balance.fill('50')
  await right.page.getByText('邻享输出 30%', { exact: false }).waitFor()
  await applied(right)
  await checkGain('per-device balance', [0.25, 0.3])
  await balance.fill('100')
  await right.page.getByText('邻享输出 60%', { exact: false }).waitFor()
  await click(left.page, '恢复本机设置')
  await click(host, '组内静音 右手机')
  await right.page
    .locator('.mix-granted')
    .getByText(/组内静音/)
    .waitFor()
  await checkGain('restore and group mute', [0.5, 0])
  await click(host, '取消组内静音 右手机')
  await click(right.page, '本机静音')
  await slider(host, '组音量').fill('100')
  await applied(right)
  await checkGain('local mute takes priority', [0.5, 0])
  await click(right.page, '恢复本机音量')
  await checkGain('local restore', [0.5, 0.8])
  await shot(host, 'volume')

  await click(left.page, '停止收听')
  await released(left)
  await host.locator('.film-members').getByText('1 台', { exact: true }).waitFor()
  await host.locator('.film-issue').filter({ hasText: '左右声道有一侧' }).waitFor()
  await right.page.getByText('已加入 · 等待播放').waitFor()
  const interrupted = movie(desktop)
  assert.ok(!interrupted.running && interrupted.epoch > sought.epoch)
  assert.ok(await video.evaluate((v) => v.paused))
  const before = phones.map((p) => p.packets.length)
  await right.page
    .getByRole('group', { name: '选择观影声道' })
    .getByRole('button', { name: /立体声/ })
    .click()
  await host.locator('.film-device').getByText('立体声', { exact: true }).waitFor()
  await click(host, '播放影片')
  await waitVideo(host, interrupted.positionMs / 1000 + 0.4)
  assert.equal(left.packets.length, before[0])
  assert.ok(right.packets.length > before[1])
  assert.equal(movie(desktop).listeners[0].role, 'stereo')
  console.log('PASS losing one side pauses both, remaining listener resumes in stereo')
  await click(host, '结束观影')
  await video.waitFor({ state: 'detached' })
  for (const peer of peers) {
    await button(peer.page, '选择影片').waitFor()
    await released(peer)
    assert.equal(movie(peer), undefined)
  }
  const { decodes, events } = await host.evaluate(() => ({
    decodes: window.movieProbe.decodes,
    events: window.movieProbe.video,
  }))
  assert.ok(decodes.length >= 15 && decodes.every(([hz, ch, s]) => hz === 48000 && ch === 2 && s < 1.3))
  assert.ok(events.every((e) => e.muted && e.volume === 0))
  const delay = events.find((e) => e.event === 'playing').wall - initial.anchorMs
  assert.ok(Math.abs(delay) < 200, 'initial muted video start delta ' + delay)
  for (const peer of phones) {
    assert.equal(peer.sent.length, 0)
    assert.equal(await peer.page.evaluate(() => window.movieProbe.decodes.length), 0)
    assert.ok(peer.commands.some((m) => m.type === 'volume.ack'))
  }
  const wire = new Map(desktop.sent.map((p) => [p.toString('hex', 40, 48), p]))
  assert.equal(wire.size, desktop.sent.length)
  for (const peer of peers)
    for (const p of peer.packets) {
      assert.equal(p.toString('ascii', 4, 40), initial.id)
      assert.ok(p.equals(wire.get(p.toString('hex', 40, 48))))
    }
  console.log(
    'PASS bounded AAC windows',
    decodes.length,
    'video start delta ms',
    delay,
    'only NCC1 host PCM packets',
    desktop.sent.length,
    'received',
    peers.map((p) => p.packets.length),
  )
  console.log('PASS leave and close stop scheduling, release contexts and revoke local media URLs')
  await guestMovie(desktop, phones, pin)
  assert.deepEqual(h.errors, [])
}

try {
  await run()
} catch (error) {
  for (const peer of peers) {
    const { page } = peer
    if (!page.isClosed())
      console.error(
        peer.name,
        'epoch',
        movie(peer)?.epoch,
        'packets',
        peer.packets.length,
        await page.evaluate(() => ({
          states: window.movieProbe?.outputs.map(({ ctx }) => ctx.state),
          schedules: window.movieProbe?.starts.length,
          status: [
            ...document.querySelectorAll(
              'h1,.film-issue,.film-live,.toast,.film-buttons small,.mix-granted',
            ),
          ].map((el) => el.textContent),
        })),
      )
  }
  console.error(h.errors)
  throw error
} finally {
  await h.close()
}
