// Build the native web client first. Run with node tests/cinema-room.mjs.
// A temporary loopback room, isolated headless contexts, no physical output.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fixture, durationMs, installBridge } from './cinema-room-fixture.mjs'

globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { harness, click, button } = await import('./browser-kit.mjs')
const { MOVIE_STEP, MOVIE_PACKET } = await import('../shared/cinema.ts')
const staticRoot = resolve('artifacts/native-0.7/dist')
assert.ok(existsSync(resolve(staticRoot, 'index.html')), 'Build the native 0.6 client first')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
if (!process.env.NEARCAST_CHROME && existsSync(edge)) process.env.NEARCAST_CHROME = edge
const { file, frames } = await fixture()
const h = await harness({ staticRoot })
const peers = []
const shot = async (p, name) => {
  if (!process.argv.includes('--screenshots')) return
  await p.locator('.cinema').evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await p.screenshot({
    path: 'artifacts/native-0.7/qa-results/cinema-' + name + '.png',
    animations: 'disabled',
  })
}
const slider = (p, name) => p.getByRole('slider', { name, exact: true })
const commands = (p, type) =>
  p.evaluate((type) => window.cinemaProbe.events.filter((m) => m.type === type), type)
const waitCount = (p, type, count) =>
  p.waitForFunction(
    ({ type, count }) => window.cinemaProbe.events.filter((m) => m.type === type).length >= count,
    { type, count },
  )

async function device(name, platform, width, height) {
  const p = await h.page(name, width, height)
  p.setDefaultTimeout(9000)
  const peer = { name, p, states: [], packets: [], sent: [], mediaSent: 0 }
  peers.push(peer)
  await p.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === h.app.url) return route.continue()
    h.errors.push(name + ' outbound request')
    return route.abort()
  })
  p.on('websocket', (socket) => {
    peer.socket = socket
    if (socket.url() !== h.app.url.replace('http:', 'ws:') + '/ws')
      h.errors.push(name + ' unexpected socket')
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') {
        peer.mediaSent++
        return
      }
      if (/private-(cinema|tv)-pattern|blob:/.test(payload))
        h.errors.push(name + ' sent private film data')
      const m = JSON.parse(payload)
      if (m.type === 'cinema.pause') peer.mediaAtPause = peer.mediaSent
      if (m.type.startsWith('cinema.') || m.type.startsWith('volume.')) peer.sent.push(m)
    })
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') {
        peer.packets.push(payload)
        return
      }
      if (/private-(cinema|tv)-pattern|blob:/.test(payload))
        h.errors.push(name + ' received private film data')
      const m = JSON.parse(payload)
      if (m.type === 'room.state') {
        peer.states.push(m.room.cinema)
        peer.authorized = Boolean(m.room.members.find((member) => member.name === name)?.volume)
      }
      if (m.type === 'error') h.errors.push(name + ' ' + m.message)
    })
  })
  await p.addInitScript(installBridge, { platform, frames: platform === 'tv' ? frames : undefined })
  return peer
}

async function cinema(p) {
  await p.getByRole('navigation').getByRole('button', { name: '邻享观影', exact: true }).first().click()
  await p.getByRole('heading', { name: '邻享观影', level: 1 }).waitFor()
}

async function nextEpoch(peer, running) {
  const previous = peer.states.at(-1)
  const { payload } = await peer.socket.waitForEvent('framereceived', ({ payload }) => {
    if (typeof payload !== 'string') return false
    const m = JSON.parse(payload)
    const film = m.type === 'room.state' && m.room.cinema
    return film?.id === previous.id && film.epoch > previous.epoch && film.running === running
  })
  return JSON.parse(payload).room.cinema
}

async function playAndWait(peer) {
  // The pause control is also available while a play request is in flight.
  const [movie] = await Promise.all([nextEpoch(peer, true), click(peer.p, '播放影片')])
  await button(peer.p, '暂停影片').waitFor()
  return movie
}

async function waitForMonitor(p) {
  // Mid-film admission starts at the next media packet still being sent.
  // Keep the output open through the first scheduled half-second of PCM.
  await p.waitForFunction(() => {
    const first = window.cinemaProbe.events.find((m) => m.type === 'pcm' && m.id === 'cinema')
    return first && Date.now() >= first.at + 500
  })
}

async function join(pin, name, platform = 'android') {
  const peer = await device(name, platform, ...(platform === 'tv' ? [960, 540] : [390, 844]))
  const { p } = peer
  await p.goto(h.app.url + '/?join=1')
  await p.getByLabel('设备名称').fill(name)
  await p.getByLabel('配对码', { exact: true }).fill(pin)
  await click(p, '加入空间')
  await p.locator('h1').filter({ hasText: '共享空间' }).waitFor()
  await cinema(p)
  return peer
}

async function listen({ p }, side) {
  const channel = p
    .getByRole('group', { name: '选择观影声道' })
    .getByRole('button', { name: new RegExp(side) })
  await channel.click()
  assert.equal(await channel.getAttribute('aria-pressed'), 'true')
  await click(p, '加入收听')
  await button(p, '停止收听').waitFor()
  assert.ok(await p.evaluate(() => document.body.scrollWidth <= innerWidth + 1))
}

function rms(frame) {
  let sum = 0
  for (let i = 0; i < frame.length; i += 4) sum += frame.readInt16LE(i) ** 2
  return Math.round(Math.sqrt(sum / (frame.length / 4)))
}

// Reconstruct runs from the commands the native queue actually sees. Never
// use the room epoch to split them: a missing flush must fail this test.
async function batches({ p, name }) {
  const events = await p.evaluate(() => window.cinemaProbe.events.filter((e) => e.id === 'cinema'))
  const runs = []
  let active = false
  let current
  let nextSeq = 0
  for (const event of events) {
    if (event.type === 'open') {
      assert.ok(!active && event.rate === 48000 && event.channels === 2)
      active = true
    } else {
      assert.ok(active, name + ' command after close')
      if (event.type === 'close') active = false
    }
    if (event.type !== 'pcm') {
      current = undefined
      continue
    }
    if (!current) {
      current = []
      runs.push(current)
    }
    assert.equal(event.seq, nextSeq++, name + ' PCM sequence')
    current.push({ ...event, pcm: Buffer.from(event.pcm, 'base64') })
  }
  return runs
}

// Match each native timestamp to a unique room PCM packet independently of
// the product's routing code. Check every sample, including both mono copies.
function verifyRun(peer, run, movie, role, lateJoin = false) {
  const wire = new Map()
  for (const packet of peer.packets) {
    assert.equal(packet.length, MOVIE_PACKET)
    assert.equal(packet.subarray(0, 4).toString(), 'NCC1')
    if (packet.readUInt32BE(40) !== movie.epoch) continue
    assert.equal(packet.subarray(4, 40).toString(), movie.id)
    const pts = packet.readUInt32BE(44)
    assert.ok(!wire.has(pts), 'duplicate media packet')
    wire.set(pts, packet.subarray(48))
  }
  assert.ok(run?.length > 0, peer.name + ' missing output')
  const base = lateJoin ? Math.round((run[0].at - movie.anchorMs) / MOVIE_STEP) : 0
  assert.ok(base >= 0)
  for (const [i, frame] of run.entries()) {
    const elapsed = (base + i) * MOVIE_STEP
    const pts = movie.positionMs + elapsed
    const stereo = wire.get(pts)
    assert.ok(stereo, peer.name + ' missing packet at ' + pts)
    assert.ok(
      Math.abs(frame.at - movie.anchorMs - elapsed) < 15,
      peer.name +
        ' unexpected timestamp at ' +
        pts +
        ' delta ' +
        (frame.at - movie.anchorMs - elapsed) +
        'ms',
    )
    assert.equal(frame.pcm.length, 7680)
    if (role === 'stereo') assert.ok(frame.pcm.equals(stereo), 'local stereo changed')
    else {
      const side = role === 'left' ? 0 : 2
      for (let j = 0; j < frame.pcm.length; j += 4) {
        const expected = stereo.readInt16LE(j + side)
        assert.equal(frame.pcm.readInt16LE(j), expected)
        assert.equal(frame.pcm.readInt16LE(j + 2), expected)
      }
    }
  }
}

async function verifyPair(phones, movies, previous = 0) {
  const [left, right] = await Promise.all(phones.map(batches))
  assert.equal(left.length, previous + movies.length)
  assert.equal(right.length, previous + movies.length)
  for (const [n, movie] of movies.entries()) {
    const a = left[n + previous],
      b = right[n + previous]
    verifyRun(phones[0], a, movie, 'left')
    verifyRun(phones[1], b, movie, 'right')
    assert.ok(Math.abs(a.length - b.length) <= 2, 'different lengths at queue flush')
    assert.ok(
      [a, b].every((run) => run[0].at - run[0].wall > 900),
      'missing native preroll',
    )
    const skew = Math.max(...a.slice(0, b.length).map((part, i) => Math.abs(part.at - b[i].at)))
    assert.ok(skew < 15, 'L/R schedules differ by ' + skew + ' ms')
    if (movie.positionMs % 1000 === 0) {
      const levels = [a, b].map((run) => [2, 10, 18].map((i) => rms(run[i].pcm)))
      for (const [i, [early, both, late]] of levels.entries()) {
        assert.ok(
          (i === 0 ? early : late) > 3500 && both > 3500 && (i === 0 ? late : early) < 100,
          'wrong diagnostic levels ' + JSON.stringify(levels),
        )
      }
      console.log('PASS L / common / R pulse RMS per phone', levels)
    }
    console.log(
      'PASS epoch',
      movie.epoch,
      'PCM frames',
      [a.length, b.length],
      'max L/R schedule difference ms',
      skew,
    )
  }
  return [left, right]
}

async function gain({ p }, expected) {
  await p.waitForFunction((target) => {
    const current = window.cinemaProbe.events.findLast((e) => e.type === 'roomGain')
    return current && Math.abs(current.gain - target) < 1e-7
  }, expected)
  return (await commands(p, 'roomGain')).at(-1)
}

async function verifyMixer(host, [left, right]) {
  const panel = host.locator('.cinema .room-mix')
  assert.equal(await panel.locator('.mix-member').count(), 0)
  const row = (peer, text) =>
    panel.locator('.mix-member').filter({ hasText: peer.name }).getByText(text, { exact: false })
  await slider(left.p, '本机总音量').fill('60')
  await slider(right.p, '本机总音量').fill('80')
  await gain(left, 0.6)
  await gain(right, 0.8)
  await click(left.p, '允许房主调音')
  await row(left, '已应用').waitFor()
  await slider(host, '组音量').fill('70')
  await gain(left, 0.42)
  await row(left, '已应用').waitFor()
  const local = left.p.locator('.mix-granted')
  await local.getByText('邻享输出 42%').waitFor()
  await click(left.p, '本机静音')
  await gain(left, 0)
  await local.getByText('邻享输出 0%').waitFor()
  await click(left.p, '恢复本机音量')
  await gain(left, 0.42)
  await local.getByText('邻享输出 42%').waitFor()
  assert.equal((await commands(right.p, 'roomGain')).at(-1).gain, 0.8)
  assert.equal(await panel.locator('.mix-member').count(), 1)
  await click(right.p, '允许房主调音')
  await row(right, '已应用').waitFor()

  // Withhold the native ACK and supersede its serial. The stale ACK must
  // leave the host waiting until the current native command is confirmed.
  await left.p.evaluate(() => {
    window.cinemaProbe.defer = true
  })
  await slider(host, '组音量').fill('50')
  const old = await gain(left, 0.3)
  await gain(right, 0.4)
  await row(right, '已应用').waitFor()
  await row(left, '等待回应').waitFor()
  await slider(host, '左手机 音量平衡').fill('40')
  const latest = await gain(left, 0.12)
  const acks = () => left.sent.filter((m) => m.type === 'volume.ack')
  const count = acks().length
  await left.p.evaluate((seq) => window.cinemaProbe.ack(seq), old.seq)
  await sleep(120)
  assert.equal(acks().length, count)
  assert.ok(await row(left, '等待回应').isVisible())
  await left.p.evaluate((seq) => {
    window.cinemaProbe.ack(seq)
    window.cinemaProbe.defer = false
  }, latest.seq)
  await row(left, '已应用').waitFor()
  assert.equal(acks().length, count + 1)
  await Promise.all([shot(host, 'windows'), shot(left.p, 'phone')])
  await click(host, '组内静音 右手机')
  await gain(right, 0)
  await row(right, '已应用').waitFor()
  await click(host, '取消组内静音 右手机')
  await gain(right, 0.4)
  await row(right, '已应用').waitFor()
  await click(left.p, '撤销调音')
  await panel.getByText('1 台已授权').waitFor()
  assert.equal(await panel.locator('.mix-offline').count(), 0)
  await slider(host, '组音量').fill('75')
  await gain(right, 0.6)
  await row(right, '已应用').waitFor()
  assert.ok(Math.abs((await commands(left.p, 'roomGain')).at(-1).gain - 0.12) < 1e-7)
  await click(left.p, '恢复本机设置')
  await gain(left, 0.6)
  console.log('PASS grant, group and per-device gain, delayed and superseded ACK, mute and revocation')
}

async function controlTvDecoder(p) {
  await p.evaluate((pattern) => {
    const probe = window.cinemaProbe
    // Capture only the fixture's native port via its synchronous ACK helper.
    // The probe ACK never leaves this call. All real traffic stays asynchronous.
    let port
    const post = MessagePort.prototype.postMessage
    try {
      MessagePort.prototype.postMessage = function () {
        port = this
      }
      probe.ack(0)
    } finally {
      MessagePort.prototype.postMessage = post
    }
    const emit = (event) => post.call(port, JSON.stringify({ ...event, v: 1 }))
    probe.stallPicture = (epoch) => {
      probe.deferPicture = true
      emit({ type: 'cinemaStall', reason: 'picture', epoch, message: '画面缓冲不足' })
    }
    probe.releasePicture = (cancelled) => {
      emit(probe.pendingPicture)
      probe.pendingPicture = undefined
      // A marker on the same port confirms delivery even after cancellation.
      if (cancelled) emit({ type: 'notice', message: '测试画面已就绪' })
    }
    // Pause ACKs can land between the fixture's 40 ms frame boundaries.
    // Slice its repeating diagnostic second at the exact acknowledged sample.
    const pcm = atob(pattern)
    port.postMessage = (data) => {
      const event = JSON.parse(data)
      if (event.type === 'cinemaPrimed' && probe.deferPicture) {
        probe.pendingPicture = event
        probe.deferPicture = false
      } else if (event.type === 'cinemaFrame' && !event.pcm) {
        const start = (event.positionMs % 1000) * 192
        emit({ ...event, pcm: btoa(pcm.slice(start, start + 7680)) })
      } else post.call(port, data)
    }
  }, frames.slice(0, 26).join(''))
}

async function selectTvMovie(tv, phone) {
  await click(tv.p, '选择影片')
  await button(tv.p, '结束观影').waitFor()
  await listen(phone, '立体声')
  await tv.p.locator('.film-device').getByText(phone.name).waitFor()
}

async function endTvMovie(tv, phone) {
  await click(tv.p, '结束观影')
  await click(tv.p, '确认结束')
  await button(phone.p, '选择影片').waitFor()
}

async function holdSeek(p, phase) {
  await p.evaluate((phase) => {
    const probe = window.cinemaProbe
    if (phase === 'cinemaPrimed') {
      probe.deferPicture = true
      return
    }
    // Delay delivery to this TV alone. The room still processes each real
    // request and the phone and Playwright see the original acknowledgments.
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      const command = typeof data === 'string' && JSON.parse(data)
      if (command.type === phase) {
        WebSocket.prototype.send = send
        const receive = this.onmessage
        const queued = []
        this.onmessage = (event) => {
          const message = typeof event.data === 'string' && JSON.parse(event.data)
          if (message.type !== 'room.state' || message.room.cinema?.epoch === command.epoch)
            return receive.call(this, event)
          queued.push(event)
          probe.releaseAck = () => {
            delete probe.releaseAck
            this.onmessage = receive
            for (const ack of queued) receive.call(this, ack)
          }
        }
      }
      return send.call(this, data)
    }
  }, phase)
}

async function verifySeekCancellation(tv, phone, movies) {
  const { p } = tv
  await selectTvMovie(tv, phone)
  movies.push(await playAndWait(tv))
  await p.getByText('同步播放中', { exact: true }).waitFor()
  for (const [phase, target] of [
    ['cinema.pause', 2400],
    ['cinemaPrimed', 4800],
    ['cinema.play', 7200],
  ]) {
    await phone.p.getByText('正在收听 · 立体声').waitFor()
    const playing = movies.at(-1)
    const prior = (await commands(p, 'cinemaPlay')).at(-1)
    const start = tv.sent.length
    await holdSeek(p, phase)
    await slider(p, '影片进度').fill(String(target))
    await p.waitForFunction(() => !!(window.cinemaProbe.pendingPicture || window.cinemaProbe.releaseAck))
    const main = p.locator('.film-main')
    await main.getByText('保持暂停', { exact: true }).waitFor()
    assert.equal(await main.getAttribute('aria-label'), '暂停影片')
    assert.ok(await main.isEnabled())
    const ack = tv.states.at(-1)
    assert.ok(ack.epoch > playing.epoch && ack.positionMs === target)
    assert.equal(ack.running, phase === 'cinema.play')
    const seek = (await commands(p, 'cinemaSeek')).at(-1)
    if (phase === 'cinema.pause') assert.equal(seek.epoch, prior.epoch)
    else {
      assert.ok(seek.epoch > prior.epoch && seek.positionMs === target)
      assert.equal(seek.recoverPicture, undefined)
    }
    await phone.p.waitForFunction(
      () => window.cinemaProbe.events.findLast((e) => e.id === 'cinema')?.type === 'flush',
    )
    const sent = tv.mediaAtPause
    const received = phone.packets.length
    if (phase === 'cinemaPrimed') {
      await main.click()
      await button(p, '播放影片').waitFor()
      await p.evaluate(() => window.cinemaProbe.releasePicture(true))
      await p.locator('.toast').filter({ hasText: '测试画面已就绪' }).waitFor()
    } else {
      assert.equal(await p.evaluate(() => window.nearcastTV.cinemaKey('pause')), true)
      // A play ACK that was already on its way needs one compensating pause.
      const paused = ack.running ? nextEpoch(tv, false) : undefined
      await Promise.all([paused, p.evaluate(() => window.cinemaProbe.releaseAck())])
    }
    await p.locator('.film-main[aria-label="播放影片"]:not([aria-busy="true"])').waitFor()
    await phone.p.getByText('已加入 · 等待播放').waitFor()
    const stopped = tv.states.at(-1)
    assert.ok(!stopped.running && stopped.positionMs === target)
    assert.equal(await slider(p, '影片进度').inputValue(), String(target))
    assert.deepEqual(
      tv.sent
        .slice(start)
        .filter((m) => m.id === playing.id)
        .map((m) => m.type),
      ack.running ? ['cinema.pause', 'cinema.play', 'cinema.pause'] : ['cinema.pause'],
    )
    assert.equal((await commands(p, 'cinemaPlay')).at(-1).epoch, prior.epoch)
    assert.equal(tv.mediaSent, sent)
    assert.equal(phone.packets.length, received)
    const resumed = await playAndWait(tv)
    assert.equal(resumed.positionMs, target)
    await p.getByText('同步播放中', { exact: true }).waitFor()
    const preview = (await commands(p, 'cinemaSeek')).at(-1)
    const play = (await commands(p, 'cinemaPlay')).at(-1)
    assert.equal(preview.positionMs, target)
    assert.equal(preview.recoverPicture, undefined)
    assert.equal(play.epoch, preview.epoch)
    assert.ok(Math.abs(play.at - resumed.anchorMs) < 15)
    movies.push(resumed)
    console.log('PASS TV live seek cancellation during', phase, 'and manual resume at', target)
  }
  await endTvMovie(tv, phone)
}

async function verifyTvRecovery(pin) {
  const tv = await join(pin, '画面恢复电视', 'tv')
  const phone = await join(pin, '画面恢复手机')
  const { p } = tv
  await controlTvDecoder(p)
  const status = p.locator('.film-buttons')
  const main = p.locator('.film-main')
  const movies = []
  for (const cancel of [false, true]) {
    await selectTvMovie(tv, phone)
    const initial = (await commands(p, 'cinemaSeek')).at(-1)
    assert.equal(initial.recoverPicture, undefined)
    await click(p, '播放影片')
    await status.getByText('同步播放中', { exact: true }).waitFor()
    const playing = tv.states.at(-1)
    assert.ok(playing.running && playing.listeners.length === 1 && !playing.listeners[0].hold)
    assert.ok(!movies.some((m) => m.id === playing.id))
    assert.equal((await commands(p, 'cinemaPlay')).at(-1).epoch, initial.epoch)
    const requests = () => tv.sent.filter((m) => m.id === playing.id && m.type !== 'cinema.offer')
    await phone.p.waitForFunction((anchor) => {
      const last = window.cinemaProbe.events.findLast((e) => e.type === 'pcm')
      return Date.now() > anchor + 500 && last?.at > Date.now() + 130
    }, playing.anchorMs)
    await p.evaluate((epoch) => window.cinemaProbe.stallPicture(epoch), initial.epoch)
    await p.waitForFunction(() => !!window.cinemaProbe.pendingPicture)
    await status.getByText('重新缓冲中', { exact: true }).waitFor()
    assert.equal(await main.getAttribute('aria-label'), '暂停影片')
    assert.equal(await main.textContent(), '保持暂停')
    assert.ok(await main.isEnabled())

    const paused = tv.states.at(-1)
    assert.ok(!paused.running && paused.epoch > playing.epoch && paused.positionMs > 0)
    assert.deepEqual(
      requests().map((m) => m.type),
      ['cinema.play', 'cinema.pause'],
    )
    assert.equal(requests().at(-1).epoch, playing.epoch)
    assert.equal(requests().at(-1).positionMs, paused.positionMs)
    const seek = (await commands(p, 'cinemaSeek')).at(-1)
    assert.ok(seek.epoch > initial.epoch && seek.recoverPicture === true)
    assert.equal(seek.positionMs, paused.positionMs)
    assert.equal(await p.evaluate(() => window.cinemaProbe.pendingPicture.epoch), seek.epoch)
    await phone.p.getByText('已加入 · 等待播放').waitFor()
    await phone.p.waitForFunction(
      () => window.cinemaProbe.events.findLast((e) => e.id === 'cinema')?.type === 'flush',
    )
    assert.equal(phone.states.at(-1).epoch, paused.epoch)
    const sent = tv.mediaAtPause
    assert.equal(tv.mediaSent, sent, 'TV sent media while waiting for picture preroll')
    const received = phone.packets.length
    if (cancel) {
      assert.equal(await p.evaluate(() => window.nearcastTV.cinemaKey('pause')), true)
      await button(p, '播放影片').waitFor()
    }
    await p.evaluate((cancel) => window.cinemaProbe.releasePicture(cancel), cancel)
    if (cancel) {
      await p.locator('.toast').filter({ hasText: '测试画面已就绪' }).waitFor()
      assert.equal(tv.states.at(-1).epoch, paused.epoch)
      assert.equal(requests().length, 2)
      assert.equal(tv.mediaSent, sent)
      assert.equal(phone.packets.length, received)
      assert.equal((await commands(p, 'cinemaPlay')).at(-1).epoch, initial.epoch)
      await click(p, '播放影片')
    }
    await status.getByText('同步播放中', { exact: true }).waitFor()
    const resumed = tv.states.at(-1)
    assert.ok(resumed.running && resumed.epoch > paused.epoch)
    assert.equal(resumed.positionMs, paused.positionMs)
    assert.deepEqual(
      requests().map((m) => m.type),
      ['cinema.play', 'cinema.pause', 'cinema.play'],
    )
    assert.equal(requests().at(-1).epoch, paused.epoch)
    const play = (await commands(p, 'cinemaPlay')).at(-1)
    const lastSeek = (await commands(p, 'cinemaSeek')).at(-1)
    assert.equal(play.epoch, lastSeek.epoch)
    if (cancel && lastSeek.epoch !== seek.epoch) assert.equal(lastSeek.recoverPicture, undefined)
    else assert.equal(play.epoch, seek.epoch)
    assert.ok(Math.abs(play.at - resumed.anchorMs) < 15)
    assert.ok(tv.mediaSent > sent && phone.packets.length > received)
    movies.push(playing, resumed)
    await endTvMovie(tv, phone)
    console.log('PASS TV picture recovery', cancel ? 'media pause and explicit play' : 'automatic play')
  }
  await verifySeekCancellation(tv, phone, movies)
  const runs = await batches(phone)
  assert.equal(runs.length, movies.length)
  for (const [i, movie] of movies.entries()) verifyRun(phone, runs[i], movie, 'stereo')
  await tv.p.context().close()
  await phone.p.context().close()
}

async function run() {
  const desktop = await device('Windows', 'windows', 1280, 800)
  const host = desktop.p
  await host.goto(h.app.url)
  const pin = (await host.getByTestId('pair-code').first().textContent()).replace(/\D/g, '')
  assert.equal(pin.length, 6)
  await cinema(host)
  const phones = await Promise.all([join(pin, '左手机'), join(pin, '右手机')])
  const [left, right] = phones
  const chooser = host.waitForEvent('filechooser')
  await click(host, '选择影片')
  await (await chooser).setFiles(file)
  await button(host, '结束观影').waitFor()
  const video = host.locator('.film-stage video')
  await video.waitFor()
  assert.ok(
    await video.evaluate(
      (v) => v.paused && v.defaultMuted && v.muted && !v.volume && v.src.startsWith('blob:'),
    ),
  )
  assert.equal(desktop.states.at(-1).durationMs, durationMs)
  await Promise.all([listen(left, '左声道'), listen(right, '右声道')])
  await host.getByText('2 台 · 左右已分配').waitFor()
  for (const { p } of phones) {
    assert.equal(await p.locator('.cinema video').count(), 0)
    assert.equal((await commands(p, 'pcm')).length, 0)
    assert.equal((await commands(p, 'open')).length, 1)
  }
  const initial = await playAndWait(desktop)
  assert.ok(initial.running && initial.positionMs === 0)
  await Promise.all(phones.map(({ p }) => waitCount(p, 'pcm', 24)))
  assert.ok(await video.evaluate((v) => v.paused && v.muted))
  await host.waitForFunction(() => document.querySelector('.film-stage video').currentTime > 0.8)
  assert.equal((await commands(host, 'open')).length, 0)
  assert.equal(desktop.packets.length, 0)
  console.log('PASS room admission, preroll and silent local picture')
  const videoWall = await host.evaluate(
    () => window.cinemaProbe.video.find((v) => v.type === 'playing').wall,
  )
  assert.ok(Math.abs(videoWall - initial.anchorMs) < 150, 'late Windows video')
  console.log('Windows playing event relative to room anchor ms', videoWall - initial.anchorMs)
  await click(host, '本机也参与同播')
  await host.getByText('3 台 · 左右已分配').waitFor()
  await waitCount(host, 'pcm', 12)
  await waitForMonitor(host)
  await click(host, '只用外部音箱')
  await waitCount(host, 'close', 1)
  await host.getByText('2 台 · 左右已分配').waitFor()
  const [opened] = await commands(host, 'open')
  const [closed] = await commands(host, 'close')
  const local = await batches(desktop)
  assert.equal(local.length, 1)
  assert.ok(opened.wall > initial.anchorMs && closed.wall > opened.wall)
  assert.ok(local[0].every((frame) => frame.wall >= opened.wall && frame.wall <= closed.wall))
  console.log(
    'Windows native open / close after anchor ms',
    opened.wall - initial.anchorMs,
    closed.wall - initial.anchorMs,
  )
  verifyRun(desktop, local[0], initial, 'stereo', true)
  const firstAfterJoin = local[0][0].at - opened.wall
  assert.ok(firstAfterJoin >= -15 && firstAfterJoin < 500, 'new listener missed the pending frames')
  console.log('PASS scheduled first local frame after mid-film join ms', firstAfterJoin)
  await verifyMixer(host, phones)
  assert.equal((await commands(host, 'pcm')).length, local[0].length)
  assert.ok(await video.evaluate((v) => !v.paused && v.muted && v.volume === 0))
  assert.equal(desktop.states.at(-1).epoch, initial.epoch)
  await click(host, '暂停影片')
  await button(host, '播放影片').waitFor()
  const paused = desktop.states.at(-1)
  assert.ok(!paused.running && paused.epoch > initial.epoch && paused.positionMs > 0)
  await Promise.all(phones.map(({ p }) => p.getByText('已加入 · 等待播放').waitFor()))
  await sleep(350)
  for (const { p } of phones)
    assert.equal(
      await p.evaluate(() => window.cinemaProbe.events.findLast((e) => e.id === 'cinema').type),
      'flush',
    )
  assert.ok(await video.evaluate((v) => v.paused))
  const visitor = await join(pin, '临时授权设备')
  await click(visitor.p, '允许房主调音')
  const master = host.locator('.cinema .room-mix')
  await master.locator('.mix-member').filter({ hasText: visitor.name }).getByText('已应用').waitFor()
  await visitor.p.context().close()
  const offline = master.locator('.mix-offline').filter({ hasText: visitor.name })
  await offline.getByText('已离线 · 授权已失效').waitFor()
  assert.equal(await offline.locator('input,button').count(), 0)
  console.log('PASS disconnect shows an offline notice without any active controls')
  const resumed = await playAndWait(desktop)
  assert.ok(resumed.running && resumed.epoch > paused.epoch && resumed.positionMs === paused.positionMs)
  await host.waitForFunction((from) => {
    const v = document.querySelector('.film-stage video')
    return !v.paused && v.currentTime * 1000 > from + 250
  }, resumed.positionMs)
  // A non-frame-aligned seek while playing must pause the current epoch,
  // flush the two native queues, prime the replacement and resume by itself.
  const target = 15300
  await slider(host, '影片进度').fill(String(target))
  await host.waitForFunction((ms) => {
    const v = document.querySelector('.film-stage video')
    return !v.paused && v.currentTime * 1000 > ms + 200
  }, target)
  const sought = desktop.states.at(-1)
  assert.ok(sought.running && sought.epoch > resumed.epoch && sought.positionMs === target)
  assert.ok(
    desktop.states.some(
      (m) =>
        m && !m.running && m.positionMs === target && m.epoch > resumed.epoch && m.epoch < sought.epoch,
    ),
  )
  await host.getByText('播放结束', { exact: true }).waitFor()
  const ended = desktop.states.at(-1)
  assert.ok(!ended.running && ended.positionMs === durationMs && ended.epoch > sought.epoch)
  assert.ok(await video.evaluate((v) => v.paused && v.muted))
  const history = await host.evaluate(() => window.cinemaProbe.video)
  assert.ok(history.every((v) => v.muted && v.volume === 0))
  assert.ok(
    history.some((v) => v.type === 'ended'),
    'picture did not reach the end',
  )
  const runs = await verifyPair(phones, [initial, resumed, sought])
  for (const [n, batches] of runs.entries()) {
    const tail = batches.at(-1)
    assert.equal(tail.length, Math.ceil((durationMs - target) / MOVIE_STEP))
    assert.ok(rms(tail[3].pcm) > 3500, 'missing common pulse at new seek position')
    assert.ok(
      tail
        .at(-1)
        .pcm.subarray(20 * 192)
        .every((byte) => !byte),
      'untrimmed last frame',
    )
    assert.equal(
      await phones[n].p.evaluate(
        () => window.cinemaProbe.events.findLast((e) => e.id === 'cinema').type,
      ),
      'flush',
    )
  }
  console.log('PASS local speaker toggling, pause, resume, live seek and natural end')

  await click(host, '结束观影')
  for (const { p } of phones) {
    await button(p, '选择影片').waitFor()
    await waitCount(p, 'close', 1)
  }
  await video.waitFor({ state: 'detached' })
  const tv = await join(pin, '测试电视', 'tv')
  await click(tv.p, '选择影片')
  await button(tv.p, '结束观影').waitFor()
  for (const { p } of phones) {
    await button(p, '加入收听').waitFor()
    assert.equal((await commands(p, 'open')).length, 1, 'new film requires fresh opt-in')
  }
  await Promise.all([listen(left, '左声道'), listen(right, '右声道')])
  await tv.p.getByText('2 台 · 左右已分配').waitFor()
  const observer = await join(pin, '遥控收听测试', 'tv')
  const selected = observer.p.locator('.film-channels button').last()
  await selected.focus()
  await observer.p.keyboard.press('Enter')
  await observer.p.keyboard.press('ArrowDown')
  await observer.p.locator('.film-subscribe:focus').waitFor()
  await observer.p.keyboard.press('ArrowUp')
  await observer.p.locator('.film-channels [aria-pressed="true"]:focus').waitFor()
  await observer.p.context().close()
  console.log('PASS TV right channel, join control and back by D-pad')
  await click(tv.p, '播放影片')
  await waitCount(tv.p, 'cinemaPlay', 1)
  await tv.p.waitForFunction(() => document.activeElement?.matches('.film-main'))
  await click(tv.p, '结束观影')
  await tv.p.locator('dialog[open] .film-keep:focus').waitFor()
  await tv.p.keyboard.press('Enter')
  await tv.p.locator('dialog[open]').waitFor({ state: 'detached' })
  await tv.p.locator('.film-main:focus').waitFor()
  assert.ok(tv.states.at(-1).running)
  console.log('PASS TV play focus and safe confirmation for ending the room film')
  const television = tv.states.at(-1)
  const play = (await commands(tv.p, 'cinemaPlay'))[0]
  assert.ok(television.running && play.epoch === (await commands(tv.p, 'cinemaSeek'))[0].epoch)
  assert.ok(Math.abs(play.at - television.anchorMs) < 15)
  assert.ok((await commands(tv.p, 'cinemaRect')).some((v) => v.width > 0 && v.height > 0))
  assert.equal((await commands(tv.p, 'open')).length, 0)
  await tv.p.getByText('同步播放中', { exact: true }).waitFor()
  await shot(tv.p, 'tv')
  await click(tv.p, '切换全屏')
  await tv.p.locator('.film-player.movie-large.movie-hidden').waitFor()
  await tv.p.keyboard.press('ArrowRight')
  await tv.p.locator('.film-player.movie-large:not(.movie-hidden)').waitFor()
  assert.ok(await tv.p.evaluate(() => document.activeElement?.matches('.film-main')))
  assert.equal(tv.states.at(-1).epoch, television.epoch)
  await tv.p.keyboard.press('Escape')
  await tv.p.locator('.movie-large').waitFor({ state: 'detached' })
  console.log('PASS TV full screen wake without seeking')
  await click(tv.p, '电视也参与同播')
  await waitCount(tv.p, 'pcm', 8)
  await waitForMonitor(tv.p)
  await click(tv.p, '只用外部音箱')
  await waitCount(tv.p, 'close', 1)
  const monitor = await batches(tv)
  assert.equal(monitor.length, 1)
  verifyRun(tv, monitor[0], television, 'stereo', true)
  assert.equal(tv.states.at(-1).epoch, television.epoch)
  assert.ok(tv.states.at(-1).running)
  // Lose the film owner's WebSocket while both phones still have future
  // frames. Each phone must release its own native queue without a UI click.
  await tv.p.context().close()
  for (const { p, states } of phones) {
    await waitCount(p, 'close', 2)
    await button(p, '选择影片').waitFor()
    assert.equal(states.at(-1), undefined)
  }
  await verifyPair(phones, [television], 3)
  await verifyTvRecovery(pin)
  assert.equal(right.authorized, true)
  const gains = await commands(right.p, 'roomGain')
  await host.context().close()
  await waitCount(right.p, 'roomGain', gains.length + 1)
  assert.equal(right.authorized, false)
  assert.equal(await right.p.evaluate(() => localStorage.getItem('nearcast.native.room.limit')), '75')
  await gain(right, 0.6)
  console.log('PASS TV scheduled native picture, fresh opt-in, stereo toggle and disconnect')
}

try {
  await run()
  assert.deepEqual(h.errors, [])
} catch (error) {
  for (const { p, name, states, packets } of peers)
    if (!p.isClosed())
      console.error(
        name,
        'room epoch',
        states.at(-1)?.epoch,
        'packets',
        packets.length,
        await p.evaluate(() => ({
          heading: document.querySelector('h1')?.textContent,
          status: [
            ...document.querySelectorAll('.film-issue,.film-live,.toast,.film-buttons small'),
          ].map((e) => e.textContent),
          events: window.cinemaProbe?.events.slice(-3).map(({ type, at, wall }) => [type, at, wall]),
        })),
      )
  throw error
} finally {
  await h.close()
}
