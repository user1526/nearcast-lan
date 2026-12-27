// Local-only software timing regression. No microphone, real files or physical speakers.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { LIMITS } from '../shared/protocol.ts'
import { harness, button, click, silentWave } from './browser-kit.mjs'

const scheduleLimit = 40
const progressLimit = 80
const spreadLimit = 100
const duration = 30

// Executed in the fresh test page before the production bundle. Preserve the real
// epoch for measurements. Only the application's page-local epoch is skewed.
function installProbe(skewMs) {
  const originalEpoch = performance.timeOrigin
  const unshiftedNow = () => originalEpoch + performance.now()
  Object.defineProperty(performance, 'timeOrigin', { value: originalEpoch + skewMs })
  const sources = new Map()
  const automation = new WeakMap()
  const starts = []
  const latency = (ctx) => 1000 * ((ctx.baseLatency || 0) + (ctx.outputLatency || 0))

  // Observe the actual nodes and automation. All calls still go to the browser.
  const start = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0) {
    const ctx = this.context
    const at = unshiftedNow()
    const waitMs = (when - ctx.currentTime) * 1000
    const result = start.apply(this, arguments)
    const sample = {
      at,
      waitMs,
      offsetMs: offset * 1000,
      latencyMs: latency(ctx),
      durationMs: this.buffer.duration * 1000,
      contextRate: ctx.sampleRate,
      decodedRate: this.buffer.sampleRate,
      channels: this.buffer.numberOfChannels,
    }
    starts.push(sample)
    const rates = [{ when, value: this.playbackRate.value }]
    automation.set(this.playbackRate, rates)
    sources.set(this, { sample, rates })
    this.addEventListener('ended', () => sources.delete(this), { once: true })
    return result
  }
  const set = AudioParam.prototype.setValueAtTime
  AudioParam.prototype.setValueAtTime = function (value, when) {
    const result = set.apply(this, arguments)
    automation.get(this)?.push({ value, when })
    return result
  }

  Object.defineProperty(window, '__nearcastAudioProbe', {
    value() {
      const active = []
      for (const [source, { sample, rates }] of sources) {
        const ctx = source.context
        const now = unshiftedNow()
        const cursor = ctx.currentTime
        let positionMs = sample.offsetMs
        for (const [i, rate] of rates.entries()) {
          const end = Math.min(cursor, rates[i + 1]?.when ?? cursor)
          positionMs += Math.max(0, end - rate.when) * rate.value * 1000
        }
        active.push({ now, positionMs, latencyMs: latency(ctx), running: ctx.state === 'running' })
      }
      return { starts, active, skewMs: performance.timeOrigin - originalEpoch }
    },
  })
}

async function until(predicate, description) {
  const deadline = Date.now() + 7500
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description)
    await wait(15)
  }
}

async function createPeer(h, name, skewMs) {
  const page = await h.page(name, 1280, 900)
  await page.addInitScript(installProbe, skewMs)
  const peer = {
    name,
    skewMs,
    page,
    audio: null,
    firstStart: 0,
    pings: [],
    read: () => page.evaluate(() => window.__nearcastAudioProbe()),
  }
  // Playwright observes actual incoming frames. The probe does not read any
  // timing value from the UI or use the player's own clock or drift estimator.
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      const event = JSON.parse(payload)
      if (event.type === 'room.state') peer.audio = event.room.audio
      if (event.type === 'clock.pong') peer.pings.push(event.sentAt - event.receivedAtServer)
    })
  })
  return peer
}

async function joinAudioPage(h, peer, code) {
  const { page, name, skewMs } = peer
  if (code) {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill(name)
    await page.getByLabel('配对码', { exact: true }).fill(code)
    await click(page, '加入空间')
  }
  await page.getByRole('navigation').getByRole('button', { name: '音频同播', exact: true }).click()
  await button(page, '加入同播').waitFor()
  await until(() => peer.pings.length >= 3, name + ' 未完成三次对时')
  assert.equal((await peer.read()).skewMs, skewMs)
  assert.ok(
    peer.pings.some((delta) => Math.abs(delta - skewMs) <= scheduleLimit),
    name + ' 发出的真实 ping 未体现注入的时钟差',
  )
}

async function startPlayback(peers, leader, positionMs) {
  // Keep the index of the first native start for this command, even if the
  // player later reschedules the node after refining its clock estimate.
  await Promise.all(
    peers.map(async (peer) => {
      peer.firstStart = (await peer.read()).starts.length
    }),
  )
  const lower = Date.now() + LIMITS.leadMs
  await click(leader.page, '同步播放')
  await until(() => peers.every((peer) => peer.audio?.running), '缺少主机的播放快照')
  const audio = leader.audio
  assert.ok(
    audio.anchorMs >= lower && audio.anchorMs <= Date.now() + LIMITS.leadMs,
    '主机起播时间不在请求发出和快照返回的区间内',
  )
  assert.equal(audio.positionMs, positionMs)
  return audio
}

async function checkAlignment(peers, audio, label, late) {
  await Promise.all(
    peers.map(async (peer) => {
      await peer.page.getByText('播放中', { exact: true }).first().waitFor()
      // A late join reports "playing" immediately, before the first render quantum.
      await peer.page.waitForFunction((index) => {
        const { active, starts } = window.__nearcastAudioProbe()
        return active.length === 1 && active[0].positionMs > starts[index]?.offsetMs + 100
      }, peer.firstStart)
    }),
  )
  const zero = audio.anchorMs - audio.positionMs
  const estimates = await Promise.all(
    peers.map(async (peer) => {
      const { starts, active } = await peer.read()
      assert.deepEqual(peer.audio, audio, peer.name + ' 使用了不同的房间时间线')
      const record = starts[peer.firstStart]
      assert.ok(record, peer.name + ' 未调用真实的 AudioBufferSourceNode.start')
      assert.ok(Math.abs(record.durationMs - duration * 1000) < 1, '解码后的 WAV 时长不正确')
      if (peer === late) {
        assert.ok(record.offsetMs > 500, '后来加入的设备错误地从头开始')
        assert.ok(Math.abs(record.waitMs) <= scheduleLimit, '迟到的设备没有立即接入')
      } else {
        assert.ok(record.waitMs > 0, peer.name + ' 未按主机未来时间排定起播')
        assert.ok(Math.abs(record.offsetMs - audio.positionMs) < 1, '恢复时未使用房间的暂停位置')
      }
      assert.equal(active.length, 1, peer.name + ' 的活跃音源数不正确')
      const cursor = active[0]
      assert.ok(cursor.running && cursor.positionMs > record.offsetMs, '音频上下文没有向前运行')
      // Project both measurements to the same host epoch at media position zero.
      // Normalizing by position avoids conflating sequential IPC reads with skew.
      const scheduleMs = record.at + record.waitMs + record.latencyMs - record.offsetMs - zero
      const progressMs = cursor.now + cursor.latencyMs - cursor.positionMs - zero
      console.log(
        label,
        peer.name,
        '排程偏差',
        scheduleMs.toFixed(2),
        'ms，运行偏差',
        progressMs.toFixed(2),
        'ms',
      )
      assert.ok(Math.abs(scheduleMs) <= scheduleLimit, peer.name + ' 排程偏差过大')
      assert.ok(Math.abs(progressMs) <= progressLimit, peer.name + ' 运行偏差过大')
      return progressMs
    }),
  )
  const spread = Math.max(...estimates) - Math.min(...estimates)
  console.log(label, '同轮运行偏差极差', spread.toFixed(2), 'ms')
  assert.ok(spread <= spreadLimit, '各页面的软件进度差过大')
}

async function checkDecodedFormat(host, fast, slow) {
  await click(host.page, '暂停同播')
  await slow.page.getByText('已暂停', { exact: true }).waitFor()
  await click(slow.page, '退出同播')
  await slow.page.evaluate(() => {
    // Ask this test page alone for a 96 kHz software context. No OS device settings are changed.
    window.AudioContext = class extends AudioContext {
      constructor(options) {
        super({ ...options, sampleRate: 96000 })
      }
    }
  })
  const source = silentWave(2, 96000, 2, 24)
  // The upload control now appends. Remove the earlier test file from the queue.
  await click(host.page, '移出同播')
  await until(() => !host.audio.trackId, '原曲尚未移出播放列表')
  await host.page.getByLabel('上传同播音频').setInputFiles({
    name: '24bit-96kHz.wav',
    mimeType: 'audio/wav',
    buffer: source,
  })
  await until(() => !!host.audio.trackId, '未选中高采样率测试文件')
  await click(slow.page, '加入同播')
  await host.page.getByText(/3 台设备已就绪/).waitFor()
  const peers = [host, fast, slow]
  await startPlayback(peers, host, 0)
  for (const peer of peers) {
    await peer.page.waitForFunction(
      (index) => window.__nearcastAudioProbe().starts.length > index,
      peer.firstStart,
    )
    const { contextRate, decodedRate, channels, durationMs } = (await peer.read()).starts[
      peer.firstStart
    ]
    if (peer === slow) assert.equal(contextRate, 96000)
    assert.equal(decodedRate, Math.min(48000, contextRate))
    assert.equal(channels, 2)
    assert.ok(Math.abs(durationMs - 2000) < 1)
    console.log(
      peer.name +
        ' · 24-bit / 96 kHz 立体声 WAV 输入，软件上下文 ' +
        contextRate +
        ' Hz，播放缓冲 ' +
        decodedRate +
        ' Hz / ' +
        channels +
        ' 通道',
    )
  }
}

async function run(checkFormat) {
  const h = await harness()
  try {
    const host = await createPeer(h, '主机', 0)
    const fast = await createPeer(h, '快钟', 90_000)
    const slow = await createPeer(h, '慢钟', -120_000)
    const first = [host, fast]
    const all = [...first, slow]
    await host.page.goto(h.app.url)
    const code = (await host.page.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
    assert.match(code, /^\d{6}$/)
    await Promise.all([joinAudioPage(h, host), joinAudioPage(h, fast, code)])
    await Promise.all(first.map((peer) => click(peer.page, '加入同播')))
    await host.page.getByLabel('上传同播音频').setInputFiles({
      name: '本地静音校时.wav',
      mimeType: 'audio/wav',
      buffer: silentWave(duration),
    })
    await host.page.getByText(/2 台设备已就绪/).waitFor()
    const audio = await startPlayback(first, host, 0)
    await checkAlignment(first, audio, '双端首播')

    // The third context only pairs after playback has begun.
    await until(() => Date.now() >= audio.anchorMs + 600, '尚未到达晚加入测试点')
    await joinAudioPage(h, slow, code)
    assert.equal((await slow.read()).starts.length, 0, '用户未启用前不应出声')
    await click(slow.page, '加入同播')
    await host.page.getByText(/3 台设备已就绪/).waitFor()
    await checkAlignment(all, audio, '中途加入', slow)

    await click(fast.page, '暂停同播')
    await until(() => all.every((peer) => !peer.audio.running), '各设备未收到暂停快照')
    await Promise.all(
      all.map((peer) =>
        peer.page.waitForFunction(() => window.__nearcastAudioProbe().active.length === 0),
      ),
    )
    const paused = host.audio.positionMs
    assert.ok(paused > 500 && paused < duration * 1000)
    const resumed = await startPlayback(all, slow, paused)
    await checkAlignment(all, resumed, '三端继续')
    if (checkFormat) await checkDecodedFormat(host, fast, slow)
    assert.deepEqual(h.errors, [])
    console.log('PASS · 三个独立回环会话，真实 Web Audio 静音缓冲，仅验证软件时间线')
  } finally {
    await h.close()
  }
}

for (let i = 0; i < (process.argv.includes('--repeat') ? 3 : 1); i++) await run(i === 0)
