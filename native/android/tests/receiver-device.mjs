// Only the disposable AOSP 35 and Android TV 36 images used for Nearcast development.
// Uses a temporary room, a generated audio fixture, and a private ADB server.
import { emulator, until } from './receiver-emulator.mjs'
import { checkTestHost, prepareTvPairing } from './receiver-connect.mjs'
import { channelFixture, pairPlayback } from './receiver-pair.mjs'
import { randomUUID, X509Certificate } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { createNearcast } from '../../../server/app.ts'
import { localIdentity } from '../../../server/local-tls.ts'
import { Room } from '../../../server/room.ts'
import { VERSION, credentials, serverEvent } from '../../../shared/protocol.ts'
import {
  decodeLiveFrame,
  encodeLiveFrame,
  LIVE_BYTES,
  LIVE_FRAME_MS,
  LIVE_LEAD_MS,
  LIVE_PACKET,
} from '../../../shared/live.ts'
import { silence } from '../../../tests/integration-fixtures.ts'
import { resolve } from 'node:path'
const preview = globalThis.__NEARCAST_NATIVE_PREVIEW__ === true
const televisionImage = process.argv.includes('--tv-image')
const tv = televisionImage || process.argv.includes('--tv')
const main = emulator({ televisionImage, tv })
const { adb, shell, key, media, pkg, wake, ui, serviceArgs, status, asleep, inspect } = main
const checkOutputs = process.argv.includes('--outputs')
if (checkOutputs) assert.ok(televisionImage, '电视原生输出面板使用 --tv-image 验收')
const mixed = process.argv.includes('--mixed')
const recoverLate = process.argv.includes('--late-recover')
const outage = recoverLate || process.argv.includes('--outage')
assert.ok(!(recoverLate && process.argv.includes('--outage')), '分别验收断线后恢复和超时释放')
const continuous = process.argv.includes('--continuous')
const fastLive = process.argv.includes('--fast-live')
const music = process.argv.includes('--music')
const longLock = process.argv.includes('--lock-long')
const halfOpen = process.argv.includes('--half-open')
if (music || longLock || halfOpen)
  assert.ok(
    preview && !tv && continuous && recoverLate && !(music && fastLive),
    '请用 --qa --https --continuous --late-recover 单独验收音乐或低延迟收听',
  )
const captureGap = process.argv.includes('--capture-gap')
if (captureGap) assert.ok(fastLive && recoverLate, '采集停顿测试需要 --fast-live --late-recover')
if (fastLive)
  assert.ok(
    preview && !tv && outage && continuous,
    '请用手机预览版 --continuous --late-recover 或 --continuous --outage 验收低延迟',
  )
const secure = process.argv.includes('--https')
const rejectUntrusted = process.argv.includes('--reject-untrusted')
const rememberTV = process.argv.includes('--remember-tv')
if (rememberTV)
  assert.ok(
    preview && televisionImage && secure && !rejectUntrusted,
    '请用预览版电视和 HTTPS 验收设备记忆',
  )
const together = process.argv.includes('--together')
const reopens = process.argv.includes('--reopen') ? 3 : process.argv.includes('--no-reopen') ? 0 : 1
if (reopens > 1) assert.ok(!tv && !rejectUntrusted, '连续重开仅用于手机收听验收')
if (together) {
  assert.ok(
    televisionImage &&
      !checkOutputs &&
      !continuous &&
      !secure &&
      !process.argv.includes('--expire') &&
      !process.argv.includes('--prepare-https'),
    '双端收听请单独使用 --tv-image --together',
  )
}
const phone = together ? emulator({ televisionImage: false, tv: false }) : undefined
if (rejectUntrusted) assert.ok(secure && !tv, '未受信任的证书用手机和 --https 验收')
assert.ok(!((tv && (mixed || outage)) || (mixed && outage)), '组合收听与长期断线分别用手机验收')
// Use a separate temporary identity, never the certificate of an existing host.
// Trust is configured in the disposable image by the tester, not in the host OS.
const tlsFolder = preview ? 'artifacts/native-0.7/qa/device-tls' : 'artifacts/receiver-qa-https'
if (preview && process.argv.includes('--trace-requests')) {
  // Report only the operation, status and byte count on this isolated QA server.
  const { ServerResponse } = await import('node:http')
  const write = ServerResponse.prototype.writeHead
  ServerResponse.prototype.writeHead = function (...args) {
    const request = this.req
    const category = /^\/api\/(info|files|audio|join|device|screen)\b/.exec(request.url)?.[1]
    if (category)
      console.log('测试请求', request.method, category, args[0], args[1]?.['Content-Length'] ?? '')
    return write.apply(this, args)
  }
}
if (process.argv.includes('--prepare-https')) {
  const identity = await localIdentity(tlsFolder)
  const publicFile = tlsFolder + '/Nearcast-QA.cer'
  const root = new X509Certificate(identity.root)
  assert.ok(root.ca && root.fingerprint256 === identity.fingerprint)
  await writeFile(publicFile, root.raw)
  adb('push', publicFile, '/sdcard/Download/Nearcast-QA.cer')
  console.log('仅测试镜像 Downloads 中的公钥证书，SHA-256', identity.fingerprint)
  process.exit(0)
}
async function advancing(reference, goal) {
  const since = sent
  await wait(5000)
  const s = status(await inspect(...serviceArgs))
  assert.match(await inspect('power'), /mWakefulness=Asleep/)
  console.log('采样变化', goal, {
    accepted: s.accepted - reference.accepted,
    rejected: s.rejected - reference.rejected,
    written: s.written - reference.written,
    signal: s.sound - reference.sound,
    liveSent: sent - since,
    live: s.live,
    playlist: s.playlist,
  })
  assert.ok(
    s.active &&
      (!preview || (s.cpuHeld && s.parked === false)) &&
      !s.paused &&
      !s.standby &&
      s.accepted >= reference.accepted + 90 &&
      s.sound > reference.sound + 220,
    goal,
  )
  console.log('PASS ·', goal, s)
  return s
}
// Keep independent counters on the two sides of this disposable room. A busy
// sender, a backed-up WebSocket and a stalled Android sink look identical if
// we only sample AudioTrack's signal blocks. Never record any payload or URL.
function probe() {
  let count = 0
  let last = 0
  let gap = 0
  let queued = 0
  return {
    tick(socket) {
      const now = performance.now()
      if (last) gap = Math.max(gap, now - last)
      queued = Math.max(queued, socket.bufferedAmount)
      last = now
      count++
    },
    sample() {
      const result = [count, Math.round(gap), last ? Math.round(performance.now() - last) : -1, queued]
      count = gap = queued = 0
      return result
    },
  }
}
const publisher = probe()
const forwarding = probe()
let gap
function observeGap(data) {
  const { sequence, playAt } = decodeLiveFrame(data)
  if (sequence < gap.from) return
  assert.equal(sequence, gap.from + gap.count++, '测试停顿期间不能跳过序号')
  const lag = Date.now() + LIVE_LEAD_MS - playAt
  if (sequence === gap.from) {
    gap.start = performance.now()
    gap.initial = lag
  }
  gap.latest = lag
  if (gap.recovered === undefined && Math.abs(lag) < 65)
    gap.recovered = Math.round(performance.now() - gap.start)
}
// Unlike a WebSocket outage, some capture devices lose a span of samples
// yet keep counting packets sequentially after the callback resumes.
async function verifyCaptureGap() {
  const before = await main.sample()
  gap = { from: sent + 2, count: 0 }
  await until(() => gap.recovered !== undefined, '连续序号恢复后主机没有重新对时', 3600)
  assert.ok(gap.initial >= 445 && gap.recovered <= 1300, JSON.stringify(gap))
  await wait(700)
  const start = await main.sample()
  await wait(3000)
  const end = await main.sample()
  const blocks = end.written - start.written
  const signal = end.sound - start.sound
  const received = end.accepted - start.accepted
  assert.match(await inspect('power'), /mWakefulness=Asleep/)
  assert.ok(end.active && end.live && !end.paused && !end.standby)
  assert.equal(end.rejected, before.rejected)
  assert.ok(Math.abs(gap.latest) < 65 && blocks >= 270 && signal >= blocks * 0.9 && received >= 65)
  console.log(
    'PASS · 息屏采集停顿 520 ms，连续序号恢复',
    JSON.stringify({
      deficitMs: gap.initial,
      reanchorMs: gap.recovered,
      latestMs: gap.latest,
      blocks,
      signal,
      received,
    }),
  )
  gap = undefined
}
function liveTrace(report, begin) {
  return {
    ms: Date.now() - begin,
    sent: publisher.sample(),
    forwarded: forwarding.sample(),
    listeners: room.live[0]?.listeners.length ?? 0,
    pending: [...guests].map((socket) => socket.bufferedAmount),
    pauses: Number(/pauseCount=(\d+)/.exec(report)?.[1] ?? -1),
  }
}
async function sustained(bus) {
  const start = status()
  const sentBefore = sent
  const begin = Date.now()
  if (fastLive || music) {
    publisher.sample()
    forwarding.sample()
    console.log('发送与转发统计分别为 [包数, 最大间隔毫秒, 最新包距今毫秒, 峰值排队字节]')
  }
  let previous = start
  const samples = longLock ? 177 : fastLive ? 36 : televisionImage ? 18 : 12
  for (let n = 0; n < samples; n++) {
    await wait(10200)
    assert.match(await inspect('power'), /mWakefulness=Asleep/)
    const report = await inspect(...serviceArgs)
    const current = status(report)
    const blocks = current.written - previous.written
    const signal = current.sound - previous.sound
    const frames = current.accepted - previous.accepted
    console.log(
      '抽样',
      bus,
      n + 1,
      '有效块',
      signal,
      '写入块',
      blocks,
      '接收包',
      frames,
      '拒收包',
      current.rejected - start.rejected,
      '会话数',
      guests.size,
      '距上包毫秒',
      current.ageMs,
      ...(fastLive || music
        ? [JSON.stringify({ ...liveTrace(report, begin), cpu: current.cpuHeld, wifi: current.wifiHeld })]
        : []),
    )
    if ((fastLive || music) && (frames < 195 || blocks < 840 || signal < 0.8 * blocks)) {
      // Preserve the original failed interval even if playback recovers.
      for (let k = 0; k < 3; k++) {
        await wait(1000)
        const dump = await inspect(...serviceArgs)
        console.log('缺音后追踪', JSON.stringify({ ...liveTrace(dump, begin), ...status(dump) }))
      }
    }
    assert.ok(current.active && current[bus] && !current.standby && !current.paused)
    if (preview) assert.ok(current.cpuHeld && !current.parked, '播放活跃时 CPU 锁已丢失或播放器休眠')
    assert.equal(current.rejected, start.rejected)
    assert.ok(frames >= 195, '排程中断')
    assert.ok(blocks >= 840 && signal >= 0.8 * blocks, '本段有效信号不足')
    previous = current
  }
  const elapsed = Date.now() - begin
  const signalRatio = (previous.sound - start.sound) / (previous.written - start.written)
  console.log('整段有效信号占比', bus, (signalRatio * 100).toFixed(2) + '%')
  assert.ok(signalRatio >= 0.9 && signalRatio <= 1, '连续测试期间出现过多空白输出')
  if (longLock) {
    assert.ok(elapsed >= 1800000, '锁屏不足半小时')
    assert.ok(signalRatio >= 0.98, '半小时有效信号低于 98%')
  }
  if (bus === 'live') {
    console.log('测试主机实时发送帧数', sent - sentBefore)
    assert.ok(Math.abs((sent - sentBefore) * LIVE_FRAME_MS - elapsed) < 800)
  }
  console.log('PASS · 连续锁屏', bus, elapsed, 'ms', start, previous)
}
// Intercept this room's guest transport to simulate a brief network interruption.
// No change to the computer's or emulator's actual network configuration.
const guests = new Set()
let mutedPeer
let missedClock = 0,
  missedAudio = 0
let offline = false
let offlineRetries = 0
const original = Room.prototype.attach
let issued = false
let permanentIssued = false
let attempts = 0
let restored = 0
const restore = Room.prototype.restoreDevice
Room.prototype.restoreDevice = function (...args) {
  attempts++
  const result = restore.call(this, ...args)
  restored++
  return result
}
const issue = Room.prototype.rememberDevice
Room.prototype.rememberDevice = function (...args) {
  const secret = issue.call(this, ...args)
  issued = true
  permanentIssued ||= args[2] === true
  return secret
}
Room.prototype.attach = function (socket, local) {
  if (!local) {
    if (offline) {
      offlineRetries++
      return socket.terminate()
    }
    guests.add(socket)
    if (fastLive || music || halfOpen) {
      const send = socket.send
      socket.send = function (data, ...args) {
        if (this === mutedPeer) {
          const audio = data?.byteLength === LIVE_PACKET
          const reply = typeof data === 'string' && data.includes('"clock.pong"')
          if (audio || reply) {
            if (audio) missedAudio++
            else missedClock++
            const callback = args.at(-1)
            if (typeof callback === 'function') queueMicrotask(() => callback())
            return
          }
        }
        const result = send.call(this, data, ...args)
        if (data?.byteLength === LIVE_PACKET) {
          forwarding.tick(this)
          if (gap) observeGap(data)
        }
        return result
      }
    }
    socket.once('close', () => guests.delete(socket))
  }
  return original.call(this, socket, local)
}
let app, ws, room, liveTimer
let sent = 0
try {
  await main.install()
  if (phone) await phone.install()
  const identity = secure ? await localIdentity(tlsFolder) : undefined
  app = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    ...(preview && {
      staticRoot: resolve('artifacts/native-0.7/dist'),
      ...(secure && { deviceFile: resolve(tlsFolder, tv ? 'tv-devices.json' : 'devices.json') }),
    }),
    ...(identity && {
      tls: { key: identity.key, cert: identity.cert },
      enrollment: { root: identity.root, fingerprint: identity.fingerprint },
    }),
  })
  assert.ok(app.addresses.length)
  assert.equal(new URL(app.addresses[0]).protocol, secure ? 'https:' : 'http:')
  const headers = { 'X-Nearcast': '1', Origin: app.url }
  const { code, leafFingerprint } = await (await fetch(app.url + '/api/info', { headers })).json()
  const approveTestIdentity = (device, useDpad = false) =>
    checkTestHost(device, {
      identity,
      leafFingerprint,
      useDpad,
      rejectUntrusted,
      beforeAccept() {
        assert.equal(issued, false)
        assert.equal(guests.size, 0)
      },
    })
  assert.match(code, /^\d{6}$/)
  const ticket = credentials.parse(
    await (
      await fetch(app.url + '/api/join', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, kind: 'desktop', name: '测试主机', host: true }),
      })
    ).json(),
  )
  ws = new WebSocket(app.url.replace('http', 'ws') + '/ws', { origin: app.url })
  ws.on('message', (raw) => {
    const event = serverEvent.parse(JSON.parse(String(raw)))
    if (event.type === 'room.state') room = event.room
    if (event.type === 'error') throw Error(event.code)
  })
  const send = (packet) => ws.send(JSON.stringify(packet))
  async function startLive() {
    const id = randomUUID()
    send({ type: 'live.publish', id, label: '实时测试', source: 'app', ...(music && { music: true }) })
    await until(() => room.live.some((s) => s.id === id), '测试主机未开始分享')
    // Independent low-level stereo test noise. No microphone or device media.
    const pcm = new Uint8Array(LIVE_BYTES)
    for (let i = 0; i < pcm.length; i += 2) pcm[i] = 1 + Math.floor(Math.random() * 254)
    let sequence = 0
    // Use the sample clock rather than accumulating platform timer rounding.
    let next = performance.now()
    function publish() {
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(encodeLiveFrame({ id, sequence: sequence++, playAt: 0, pcm }))
      if (fastLive || music) publisher.tick(ws)
      sent++
      const now = performance.now()
      next = Math.max(next + LIVE_FRAME_MS, now - 3 * LIVE_FRAME_MS)
      if (gap && sent === gap.from) next += 520
      liveTimer = setTimeout(publish, Math.max(0, next - now))
    }
    publish()
    // The playlist control may have scrolled away from the mode switch.
    async function activate(label, up) {
      for (let n = 0; n < 5; n++) {
        const nodes = await main.asyncUi()
        const target = nodes.find(
          (item) =>
            item.x > 0 &&
            item.y > 195 &&
            item.y < 1250 &&
            (item.text === label || item.text.startsWith(label + ' ·')),
        )
        if (target) {
          await main.input('tap', target.x, target.y)
          await wait(620)
          return
        }
        if (n === 4)
          throw Error(
            '收听页无法找到' +
              label +
              '，可见按钮 ' +
              nodes
                .filter((item) =>
                  /^(收听|加入同播|应用声音|播放列表|音箱组|音频同播|声音|停止收听)/.test(item.text),
                )
                .map((item) => item.text.slice(0, 4) + '/' + item.kind + '/' + item.y)
                .join(' '),
          )
        await main.input('swipe', 95, up ? 455 : 1050, 95, up ? 1140 : 480, 385)
        await wait(700)
      }
    }
    await activate('应用声音', true)
    if (fastLive) {
      await activate('低延迟', false)
      const target = await until(async () => {
        const nodes = await main.asyncUi()
        const text = nodes.map((item) => item.text).join(' ')
        return /独立收听目标\s*(\d+)\s*ms/.exec(text)?.[1]
      }, '应用声音没有显示实际的低延迟目标')
      assert.ok(Number(target) >= 300 && Number(target) < 1400)
      console.log('PASS · 选择低延迟，独立收听目标', target, 'ms')
    }
    await activate('收听', fastLive)
    await until(
      async () =>
        room.live.some((s) => s.id === id && s.listeners.length === 1) && (await main.sample()).live,
      '设备未订阅实时通道',
    )
    if (music) {
      assert.equal(room.live.find((s) => s.id === id)?.music, true)
      console.log('PASS · 本机已加入单曲音乐同播')
    }
    return () => {
      clearTimeout(liveTimer)
      send({ type: 'live.stop', id })
    }
  }
  const audio = (type, fields = {}) =>
    send({ type: 'audio.' + type, revision: room.audio.revision, ...fields })
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  send({ type: 'session.hello', token: ticket.token, version: VERSION })
  await until(() => room, '主机未能进入房间')
  const wave = together ? channelFixture() : silence(80)
  if (!together) for (let i = 44; i < wave.length; i++) wave[i] = 126 + Math.floor(Math.random() * 5)
  const file = await fetch(app.url + '/api/files?name=test.wav', {
    method: 'POST',
    headers: { ...headers, Authorization: 'Bearer ' + ticket.token, 'Content-Type': 'audio/wav' },
    body: wave,
  })
  assert.equal(file.status, 201)
  const { id } = await file.json()
  audio('enqueue', { tracks: [{ trackId: id, durationMs: 80000 }] })
  await until(() => room.audio.trackId === id, '测试音频未加入')
  audio('loop', { mode: 'one' })
  await until(() => room.audio.loop === 'one', '循环未启用')
  audio('play')
  await until(() => room.audio.running, '主机未开始播放')
  async function joinTelevision() {
    const { remote, focused } = await prepareTvPairing(main, {
      televisionImage,
      url: app.addresses[0],
      code,
      approveTestIdentity,
    })
    if (rememberTV) {
      const choose = async (text, match = (item) => item.text === text) => {
        for (let n = 0; n < 7; n++) {
          const controls = ui()
          const target = controls.find(match),
            active = controls.find((e) => e.focused)
          if (!target || !active) {
            console.log(
              '遥控器可见控件',
              controls
                .filter(
                  (e) =>
                    e.focused || e.kind === 'CheckBox' || ['30 天', '永久', '加入空间'].includes(e.text),
                )
                .map((e) => [e.kind, e.x, e.y, e.focused]),
            )
            throw Error('电视无法找到 ' + text)
          }
          if (match(active)) {
            key('DPAD_CENTER')
            await wait(600)
            return
          }
          const y = target.y - active.y
          key(
            'DPAD_' +
              (Math.abs(y) > 24 ? (y > 0 ? 'DOWN' : 'UP') : target.x > active.x ? 'RIGHT' : 'LEFT'),
          )
          await wait(250)
        }
        throw Error('电视无法聚焦 ' + text)
      }
      await choose('记住此设备', (e) => e.kind === 'CheckBox' || e.text === '记住此设备')
      await choose('永久')
      await choose('加入空间')
    } else key('DPAD_CENTER')
    await until(() => room.members.some((m) => m.name === '客厅电视'), '电视未能配对')
    console.log('PASS · 电视已通过六位码加入空间')
    await wait(1300)
    if (rememberTV) {
      assert.ok(permanentIssued, '电视没有申请永久授权')
      const previous = room.members.find((m) => !m.host)?.id
      await until(() => ui().some((e) => e.text === '音频同播'), '首次电视配对后未完整进入房间')
      console.log('PASS · 电视通过遥控器选择永久并进入房间')
      key('HOME')
      await wait(1700)
      main.forceStop()
      await wait(2400)
      console.log('电视已停止，重新打开并检查已保存的主机地址')
      assert.match(shell('am', 'start', '-W', '-n', pkg + '/lan.nearcast.TvRoomActivity'), /Status: ok/)
      await until(() => focused('连接房间'), '重开没有记住上次电视地址')
      key('DPAD_CENTER')
      await until(
        () => restored === 1 && room.members.some((m) => m.name === '客厅电视' && m.id !== previous),
        '重开后未使用永久凭据自动恢复',
        30000,
      )
      await until(() => ui().some((e) => e.text === '音频同播'), '恢复后没有进入电视房间')
      console.log('PASS · 电视通过遥控器选择永久，进程重启后免配对码再次加入')
    }
    if (televisionImage) {
      key('BACK')
      await wait(650)
      const page = ui()
      if (!page.some((n) => n.text === '音箱组与声道') && page.some((n) => n.text === '音频同播'))
        key('BACK')
    } else key('MENU')
    await until(() => ui().some((n) => n.text === '音箱组与声道'), '遥控器未找到电视菜单')
    key('DPAD_CENTER')
    await until(() => focused('音箱组'), '未找到音箱组')
    remote('DPAD_DOWN', 'DPAD_CENTER')
    await until(
      () => room.members.some((m) => m.name === '客厅电视' && m.speaker?.role === 'left'),
      '左前声道选择失败',
    )
    console.log('PASS · 电视菜单已切换到左前声道')
    remote('DPAD_UP', 'DPAD_LEFT', 'DPAD_LEFT', 'DPAD_CENTER')
    await until(() => focused('播放列表'), '未找到播放列表')
    if (televisionImage) {
      // 960 × 540 dp has two columns. Join sits to the right of the first control.
      remote('DPAD_DOWN', 'DPAD_RIGHT')
      await until(() => focused('加入同播'), '遥控器无法横向到达加入同播')
    } else {
      for (let i = 0; i < 15; i++) {
        key('DPAD_DOWN')
        await wait(300)
        if (focused('加入同播')) break
        if (i === 14) throw Error('遥控器无法纵向到达加入同播')
      }
    }
    key('DPAD_CENTER')
    console.log('PASS · 电视地址、配对码、遥控菜单、左前声道与加入同播')
  }
  async function joinPhone({ shell, key, tap, ui, forceStop }) {
    // The address field can leave a soft keyboard visible while WebView
    // opens. Navigate by the actual accessible control, never a screen pixel.
    async function audioTab() {
      const ime = () => /mInputShown=true/.test(shell('dumpsys', 'input_method'))
      if (ime()) {
        key('BACK')
        await wait(600)
      }
      let nodes = []
      try {
        return await until(() => {
          nodes = ui()
          return nodes.find(
            (n) =>
              n.kind === 'Button' &&
              n.text === '音频同播' &&
              n.x > 0 &&
              n.x < 720 &&
              n.y > 195 &&
              n.y < 1470,
          )
        }, '未找到手机房间的音频同播按钮')
      } catch (error) {
        console.log('手机房间页状态', {
          joined: room.members.length === 2,
          keyboard: ime(),
          connected: guests.size,
          awake: /mWakefulness=Awake/.test(shell('dumpsys', 'power')),
          matches: nodes.filter((n) => n.text === '音频同播'),
          pairing: nodes.some((n) => n.text === '加入空间'),
          webview: nodes.some((n) => n.kind === 'WebView'),
          buttons: nodes.filter((n) => n.kind === 'Button').length,
        })
        throw error
      }
    }
    async function enter() {
      const opened = shell(
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'nearcast://room?address=' + encodeURIComponent(app.addresses[0]),
        'lan.nearcast',
      )
      assert.match(opened, /Status: ok/)
      await tap('Button', '进入房间')
      if (!secure) await tap('Button', '继续连接')
    }
    await enter()
    if (preview && secure) await approveTestIdentity(main)
    if (rejectUntrusted) {
      if (!preview)
        await until(() => ui().some((n) => n.text.includes('HTTPS 验证失败')), '未拒绝不受信任的主机')
      assert.equal(room.members.length, 1)
      assert.equal(issued, false)
      assert.equal(guests.size, 0)
      console.log('PASS · 未受信任的主机在输入配对码前停止，没有建立房间会话')
      return
    }
    await tap('CheckBox', '记住此设备')
    if (preview && secure) {
      // WebView represents aria-pressed buttons as ToggleButton on some builds.
      const period = await until(
        () => ui().find((n) => n.text === '永久' && n.x > 0 && n.y > 0 && n.y < 1440),
        '未提供永久授权选项',
      ).catch((error) => {
        console.log(
          '设备记忆选项',
          ui().filter((n) => /永久|30 天|记住此设备|本次开房|登录|加入空间|核对|自动加入/.test(n.text)),
        )
        throw error
      })
      shell('input', 'tap', period.x, period.y)
      await wait(550)
    }
    await tap('EditText', '')
    shell('input', 'text', code)
    await wait(550)
    key('BACK')
    await wait(600)
    await tap('Button', '加入空间')
    await until(() => room.members.length === 2, '首次配对失败')
    assert.ok(issued, '未收到保存设备确认')
    if (preview && secure) {
      assert.ok(permanentIssued, '当前手机未申请永久授权')
      const { readFile } = await import('node:fs/promises')
      assert.ok(
        JSON.parse(await readFile(resolve(tlsFolder, 'devices.json'), 'utf8')).some(
          (item) => item[1] === -1,
        ),
      )
    }
    let tab = await audioTab()
    for (let attempt = 1; attempt <= reopens; attempt++) {
      const previous = room.members.find((member) => !member.host)?.id
      forceStop()
      if (!preview || !secure) await until(() => room.members.length === 1, '访客仍在房间', 26000)
      await enter()
      try {
        await until(
          () => room.members.length === 2 && !room.members.some((member) => member.id === previous),
          '未能自动恢复已记住的设备',
          23000,
        )
      } catch (error) {
        const screen = ui()
        console.log('恢复设备状态', {
          issued,
          attempts,
          restored,
          connected: guests.size,
          pairing: screen.some((n) => n.text === '加入空间'),
          confirm: screen.some((n) => n.text === '继续连接'),
          failed: screen.some((n) => /超时|失败|无法连接/.test(n.text)),
        })
        throw error
      }
      assert.equal(restored, attempt, '未走设备凭据恢复流程')
      tab = await audioTab()
      console.log('PASS · 记住设备后重启自动入房', attempt)
    }
    shell('input', 'tap', tab.x, tab.y)
    await wait(550)
    if (together) {
      // Android exposes aria-pressed elements as different accessibility
      // classes across versions. Require the in-page label and a visible hit box.
      async function select(label) {
        const node = await until(
          () => ui().find((n) => n.x > 0 && n.y > 195 && n.y < 1275 && n.text === label),
          '未找到手机同播设置 ' + label,
        )
        shell('input', 'tap', node.x, node.y)
        await wait(650)
      }
      await select('音箱组')
      await select('右前')
      await until(() => room.members.some((m) => m.speaker?.role === 'right'), '未设置手机右前')
      await select('播放列表')
      console.log('PASS · 手机已选择右前声道')
    }
    if (outage) {
      await startLive()
      return
    }
    for (let n = 0; n < 6; n++) {
      const page = ui()
      const join = page.find((el) => el.text === '加入同播' && el.x > 0 && el.y > 195 && el.y < 1275)
      if (join) {
        shell('input', 'tap', join.x, join.y)
        return
      }
      if (n === 5) {
        console.log(
          '同播按钮',
          page
            .filter((el) => /同播|声道|播放列表|应用声音|音箱组|重新加入/.test(el.text))
            .map((el) => [el.text.slice(0, 20), el.kind, el.x, el.y]),
        )
        throw new Error('没有找到手机同播入口')
      }
      shell('input', 'swipe', 29, 1085, 29, 470, 645)
      await wait(680)
    }
  }
  if (phone) {
    await joinPhone(phone)
    await until(() => phone.status().accepted > 50, '手机尚未开始接收')
    phone.key('SLEEP')
    await wait(1400)
    phone.asleep()
    console.log('PASS · 手机已入房并息屏收听，准备加入电视')
  }
  if (tv) await joinTelevision()
  else await joinPhone(main)
  if (phone) await pairPlayback({ tv: main, phone, state: () => room, audio })
  else if (!rejectUntrusted) await exercisePlayback()
  async function inspectTelevisionOutputs() {
    const before = status()
    key('MENU')
    await until(() => ui().some((n) => n.text === '电视音频输出'), '菜单缺少电视音频输出')
    key('DPAD_DOWN')
    await wait(400)
    key('DPAD_CENTER')
    const panel = await until(() => {
      const nodes = ui()
      if (nodes.some((n) => n.text === '本机音频输出')) return nodes
    }, '无法打开原生输出面板')
    assert.ok(panel.some((n) => n.text === '原生播放与锁屏控制'))
    assert.ok(panel.some((n) => /当前输出 1\/1|系统媒体输出 · 待试音/.test(n.text)))
    const controls = ['−1 秒', '−50', '归零', '+50', '+1 秒']
    let focus
    let visitedRoles = false
    // Never send a second direction while accessibility is still rebuilding a
    // scrolled viewport, or when the spinner popup still owns the window.
    function focusedOutput(nodes) {
      return nodes.some((e) => e.text === '本机音频输出') && nodes.find((e) => e.focused)
    }
    for (let n = 0; n < 15; n++) {
      focus =
        (!n && focusedOutput(panel)) ||
        (await until(() => focusedOutput(ui()), '电视输出面板未恢复焦点'))
      console.log(
        '电视输出焦点',
        n,
        focus.kind,
        focus.y,
        controls.includes(focus.text) ? focus.text : '',
      )
      if (controls.includes(focus?.text)) break
      if (focus?.kind === 'Spinner' && !visitedRoles) {
        key('DPAD_CENTER')
        await until(() => ui().some((item) => item.text === '后右 · 差分'), '无法展开声道选择')
        key('DPAD_DOWN')
        await wait(600)
        key('BACK')
        await until(() => focusedOutput(ui()), '无法取消声道选择')
        visitedRoles = true
        console.log('PASS · 电视可展开、浏览和取消独立输出声道')
      }
      key('DPAD_DOWN')
      await wait(350)
    }
    assert.ok(controls.includes(focus?.text), '输出延迟控制无法用遥控器到达')
    assert.ok(visitedRoles, '电视未能进入独立声道下拉菜单')
    let cursor = controls.indexOf(focus.text)
    for (const [target, expected] of [
      [2, 0],
      [3, 50],
      [1, 0],
      [0, -1000],
      [4, 0],
      [4, 1000],
      [2, 0],
    ]) {
      while (cursor !== target) {
        key(target > cursor ? 'DPAD_RIGHT' : 'DPAD_LEFT')
        cursor += Math.sign(target - cursor)
        await wait(170)
      }
      await until(
        () => focusedOutput(ui())?.text === controls[target],
        '左右键未到达 ' + controls[target],
      )
      key('DPAD_CENTER')
      await wait(320)
      const value = '延迟 ' + (expected > 0 ? '+' : '') + expected + ' 毫秒'
      await until(() => ui().some((n) => n.text.replace(/\s+/g, ' ') === value), '未显示 ' + value)
    }
    key('BACK')
    await until(() => !ui().some((n) => n.text === '本机音频输出'), '未关闭原生面板')
    const after = status()
    assert.ok(after.active && after.sound > before.sound + 500)
    console.log('PASS · 电视原生输出路由、±1 秒、±50 毫秒和归零，全程保持收听')
  }
  async function exercisePlayback() {
    await until(() => status().sound > 140, '设备未开始本机播放', 25000).catch((error) => {
      console.log(
        '播放诊断',
        status(),
        room.members.map((m) => [m.kind, m.listening, !!m.readyFor]),
        { running: room.audio.running },
      )
      console.log(
        '收听提示',
        ui()
          .filter((el) =>
            /正在|失败|播放|同播|重新加入|封锁|允许|出错|错误|确认|连接中|拒绝|阻止|不能|不支持|[Aa]llow|无法/.test(
              el.text,
            ),
          )
          .map((el) => el.text.slice(0, 44)),
      )
      throw error
    })
    if (tv) {
      if (checkOutputs) await inspectTelevisionOutputs()
      const count = status()
      key('HOME')
      await wait(6600)
      const background = status()
      assert.ok(background.active && background.sound > count.sound + 320)
      console.log('PASS · 电视退到桌面保持收听')
    }
    key('SLEEP')
    await advancing(status(), '锁屏播放')
    if (continuous) await sustained(outage ? 'live' : 'playlist')
    if (captureGap) await verifyCaptureGap()
    if (music) {
      media('pause')
      await wait(1800)
      const paused = await main.sample()
      assert.ok(paused.active && paused.paused && paused.parked && !paused.cpuHeld && !paused.wifiHeld)
      await wait(6500)
      const still = await main.sample()
      assert.equal(still.accepted, paused.accepted)
      assert.equal(still.written, paused.written)
      assert.equal(still.sound, paused.sound)
      media('play')
      await until(async () => (await main.sample()).sound > still.sound + 90, '锁屏控制恢复未出声')
      asleep()
      await advancing(await main.sample(), '锁屏暂停不再送包、释放 CPU 与 Wi-Fi 锁，恢复后有效输出')
    }
    if (halfOpen) {
      // Suppress only PCM and clock replies to this disposable guest. Leave
      // TCP and native WebSocket Ping/Pong healthy so no close event helps it.
      const [peer] = guests
      assert.ok(peer)
      mutedPeer = peer
      const start = Date.now()
      await until(
        () => guests.size === 1 && !guests.has(peer) && room.live.some((s) => s.listeners.length === 1),
        '锁屏半开连接未主动重订阅',
        40000,
      )
      const elapsed = Date.now() - start
      mutedPeer = undefined
      assert.ok(missedClock >= 2 && missedAudio >= 150, '未模拟持续丢包')
      const first = await main.sample()
      await until(async () => (await main.sample()).sound > first.sound + 80, '重订阅后静音')
      asleep()
      await advancing(await main.sample(), '锁屏半开连接恢复')
      console.log('PASS · 锁屏自动探测失联并重新订阅', { elapsed, missedClock, missedAudio })
    }
    if (outage) {
      assert.equal(guests.size, 1)
      const [peer] = guests
      peer.terminate()
      await until(
        () => room.live.some((s) => s.listeners.length === 1) && guests.size === 1 && !guests.has(peer),
        '实时订阅未重新建立',
        30000,
      )
      await wait(2000)
      await advancing(status(), '应用声音短断线自动恢复')
      offline = true
      const started = Date.now()
      for (const socket of guests) socket.terminate()
      for (const seconds of [2, 10, 25, 45, 61, 75, 90, ...(recoverLate ? [] : [105])]) {
        await wait(Math.max(0, started + seconds * 1000 - Date.now()))
        const s = await main.sample()
        console.log(
          '断线采样',
          Date.now() - started,
          'ms',
          '尝试',
          offlineRetries,
          '活跃',
          s.active,
          '实时',
          s.live,
          '接收',
          s.accepted,
          '最近包',
          s.ageMs,
          '写入',
          s.written,
        )
        assert.ok(s.active && s.live, '长期断线过早释放 ' + seconds)
      }
      asleep()
      assert.ok(offlineRetries > 0, '未尝试重连')
      if (recoverLate) {
        const before = await main.sample()
        offline = false
        await until(
          () => guests.size === 1 && room.live.some((s) => s.listeners.length === 1),
          '长时间断线后未自动恢复实时订阅',
          25000,
        )
        await until(
          async () => (await main.sample()).sound > before.sound + 70,
          '重连后没有恢复有效输出',
        )
        const recovered = await advancing(await main.sample(), '实时声音锁屏断线 90 秒后自动恢复')
        assert.ok(recovered.live && !recovered.playlist)
        assert.equal(recovered.rejected, before.rejected)
        media('stop')
        await until(
          () => !status().active && room.live.every((s) => s.listeners.length === 0),
          '手动停止后没有释放恢复的实时收听',
        )
        console.log('PASS · 重连后可以立即手动停止并取消订阅')
        return
      }
      await until(released, '长期断线未释放原生收听', 36000)
      asleep()
      const elapsed = Date.now() - started
      assert.ok(elapsed >= 118000 && elapsed < 141000)
      console.log('PASS · 仅实时收听，重试不延长断线等待，服务已释放', elapsed, 'ms')
    } else {
      media('pause')
      await wait(1600)
      const paused = status()
      assert.ok(paused.active && paused.paused)
      audio('pause')
      await until(() => status().standby, '房间暂停后未进入等待状态')
      audio('play')
      await until(() => !status().standby, '未恢复房间时间线')
      await wait(2700)
      const still = status()
      assert.ok(still.active && still.paused)
      if (preview) {
        assert.ok(still.parked && still.cpuHeld === false && still.wifiHeld === false)
        assert.equal(still.written, paused.written, '本机暂停后仍在写入静音')
      }
      assert.equal(still.sound, paused.sound)
      assert.equal(still.accepted, paused.accepted)
      console.log('PASS · 本机暂停不能被房间继续解除')
      media('play')
      await advancing(still, '锁屏媒体键继续')
      assert.equal(guests.size, 1)
      const [connection] = guests
      connection.terminate()
      await until(
        () =>
          guests.size === 1 &&
          !guests.has(connection) &&
          room.members.some((m) => m.id !== ticket.id && m.listening && m.readyFor),
        '锁屏断线未恢复',
        30000,
      )
      await wait(1500)
      await advancing(status(), '锁屏断线自动恢复')
      if (mixed) {
        await wake()
        const end = await startLive()
        await until(async () => {
          const s = await main.sample()
          return s.playlist && s.live
        }, '未同时开启两路收听')
        await main.input('keyevent', 'KEYCODE_SLEEP')
        await advancing(await main.sample(), '锁屏同时收听列表和应用声音')
        audio('pause')
        await until(async () => {
          const s = await main.sample()
          return !s.playlist && s.live
        }, '暂停列表不应中断应用声音')
        const held = await main.sample()
        assert.ok(held.active && held.hold && !held.standby && held.remaining > 0)
        await advancing(held, '列表暂停后实时声音继续')
        end()
        await until(() => status().standby, '实时源结束时丢失列表待机')
        const standby = status()
        assert.ok(
          standby.active && standby.hold && !standby.live && standby.remaining < held.remaining - 4000,
        )
        audio('play')
        await until(() => status().playlist && !status().standby, '后台未恢复列表')
        await wait(1800)
        const resumed = await advancing(status(), '停止实时源后锁屏恢复列表')
        assert.ok(!resumed.hold)
        if (continuous) {
          await wake()
          const endSecond = await startLive()
          await main.input('keyevent', 'KEYCODE_SLEEP')
          audio('pause')
          await until(async () => {
            const s = await main.sample()
            return s.hold && !s.playlist
          }, '第二次暂停未保留列表')
          await wait(2800)
          await sustained('live')
          const after = status()
          assert.ok(!after.hold && !after.standby && !after.playlist && after.live)
          endSecond()
          await until(released, '过期待机阻止释放剩余输出')
          console.log('PASS · 列表两分钟待机到期不影响另一路，最后一路结束立即释放')
        }
      }
      if (!(continuous && mixed)) {
        if (process.argv.includes('--expire')) {
          audio('pause')
          await until(() => status().standby, '未进入限时等待')
          await wait(105000)
          assert.ok(status().active && status().standby)
          await until(released, '等待超时后未释放前台播放服务', 30000)
          console.log('PASS · 两分钟等待到期释放前台服务')
        } else {
          media('stop')
          await until(
            () => released() && !room.members.some((m) => m.listening),
            '系统停止未释放本机播放',
          )
          console.log('PASS · 停止释放前台服务')
        }
      }
    }
  }
  function released() {
    const s = status()
    return !s.active && (!preview || s.missing)
  }
} finally {
  clearTimeout(liveTimer)
  ws?.terminate()
  Room.prototype.attach = original
  Room.prototype.rememberDevice = issue
  Room.prototype.restoreDevice = restore
  await app?.close()
  await Promise.all(
    [main, phone].filter(Boolean).map(async (device) => {
      device.forceStop()
      await device.wake()
    }),
  )
}
