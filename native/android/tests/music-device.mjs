// From the project root: node native/android/tests/music-device.mjs --qa
// NEARCAST_QA_CANDIDATE=1 uses the candidate APK, otherwise use release/Nearcast-Android-0.7.0.apk.
// No user-supplied media, device, host or credentials. No microphone or projection.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { mkdtemp, rm, rmdir, writeFile, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { Room } from '../../../server/room.ts'
import { decodeLiveFrame, LIVE_RATE, LIVE_FRAME_MS, MUSIC_TARGET_MS } from '../../../shared/live.ts'
import { credentials, serverEvent, VERSION } from '../../../shared/protocol.ts'
import { silentWave } from '../../../tests/browser-kit.mjs'
import { testHost } from './cinema-test-host.mjs'
import { emulator, until } from './receiver-emulator.mjs'

assert.ok(
  process.argv[2] === '--qa' &&
    (process.argv.length === 3 ||
      (process.argv.length === 4 && ['--m4a', '--mp3'].includes(process.argv[3]))),
  '限专用 NearcastQA 手机，--qa 后可选 --m4a 或 --mp3',
)
const format = process.argv[3]?.slice(2) ?? 'wav'
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
// Checks ADB port 5078, emulator-5680, AVD name, qemu, API 35, size and density.
const device = emulator({ televisionImage: false, tv: false })
assert.equal(device.shell('am', 'get-current-user'), '0')
const folder = 'NearcastQA' + randomBytes(8).toString('hex')
const stem = 'qa' + randomBytes(6).toString('hex')
const file = stem + '.' + format
const directory = '/sdcard/Download/' + folder
const remote = directory + '/' + file
const indexed = remote.replace('/sdcard/', '/storage/emulated/0/')
let ownsDirectory = false
let sleeping = false
let stage = '准备设备'
let app, ws, room, peerId, phoneId, streamId, fault
let joins = 0
let incoming = 0
let returned = 0
let signals = 0
let lastSequence = -1
let lastTime = 0
let monitoring = false
let playing = false
let stopping = false
let stopped = false

// Independent, low-amplitude noise. Different channel levels also catch accidental
// mono, channel swaps and pilot-only streams after the user starts playback.
function testWave() {
  const bytes = silentWave(75, LIVE_RATE, 2)
  let state = 597
  const noise = () => (state = (Math.imul(state, 1664525) + 1013904223) | 0)
  for (let i = 44; i < bytes.length; i += 4) {
    bytes.writeInt16LE(noise() >> 22, i)
    bytes.writeInt16LE(noise() >> 23, i + 2)
  }
  return bytes
}

function stereo(pcm) {
  let left = 0
  let right = 0
  let cross = 0
  for (let i = 0; i < pcm.length; i += 4) {
    const l = pcm.readInt16LE(i)
    const r = pcm.readInt16LE(i + 2)
    left += l * l
    right += r * r
    cross += l * r
  }
  const rms = Math.sqrt(left / (pcm.length / 4))
  const ratio = Math.sqrt(left / right)
  const independent = Math.abs(cross) < 0.2 * Math.sqrt(left * right)
  return rms > 100 && rms < 400 && ratio > 1.7 && ratio < 2.3 && independent
}

function scan() {
  const result = device.shell(
    'am',
    'broadcast',
    '-a',
    'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
    '-d',
    'file://' + indexed,
  )
  assert.ok(result.includes('Broadcast completed'), '无法请求更新本次测试音频的索引')
}

function indexedSize() {
  const result = device.shell(
    'content',
    'query',
    '--uri',
    'content://media/external/audio/media',
    '--projection',
    '_id:_size',
    '--where',
    `"_data='${indexed}'"`,
  )
  if (/^No result found\.?$/i.test(result)) return null
  const row = /^Row: 0 _id=\d+, _size=(\d+|NULL)$/i.exec(result)
  assert.ok(row, '本次测试音频的索引响应异常')
  return Number(row[1])
}

async function stageWave() {
  stage = '生成临时 WAV'
  const resolved = device.shell(
    'cmd',
    'package',
    'resolve-activity',
    '--brief',
    '-a',
    'android.intent.action.OPEN_DOCUMENT',
    '-c',
    'android.intent.category.OPENABLE',
    '-t',
    'audio/*',
  )
  assert.ok(/com\.(google\.)?android\.documentsui\//.test(resolved), '没有系统音频文件选择器')
  assert.match(remote, /^\/sdcard\/Download\/NearcastQA[0-9a-f]{16}\/qa[0-9a-f]{12}\.(?:wav|mp3|m4a)$/)
  let bytes = testWave()
  const temp = await mkdtemp(join(tmpdir(), 'nearcast-qa-music-'))
  const path = join(temp, file)
  try {
    if (format === 'wav') await writeFile(path, bytes, { flag: 'wx' })
    else {
      execFileSync(
        process.env.NEARCAST_FFMPEG || 'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-n',
          '-f',
          'wav',
          '-i',
          'pipe:0',
          '-ar',
          '44100',
          '-c:a',
          format === 'm4a' ? 'aac' : 'libmp3lame',
          '-b:a',
          '256k',
          path,
        ],
        { input: bytes, windowsHide: true },
      )
      bytes = await readFile(path)
    }
    console.log('音频文件格式', format, bytes.length)
    // Never replace an existing directory. Query only this exact random path.
    assert.equal(device.shell('mkdir', directory), '')
    ownsDirectory = true
    device.adb('push', path, remote)
    assert.equal(device.shell('stat', '-c', '%s', remote), String(bytes.length))
    scan()
    await until(() => indexedSize() === bytes.length, '系统未索引本次测试 WAV')
  } finally {
    await rm(path, { force: true })
    await rmdir(temp)
  }
}

// Keep diagnostics callbacks from throwing outside the test's cleanup scope.
function observe(fn) {
  return (...args) => {
    try {
      fn(...args)
    } catch (error) {
      fault ??= error
    }
  }
}

function check() {
  if (fault) throw fault
  assert.equal(ws.readyState, WebSocket.OPEN, '软件收听端断开')
}

function assertPrivate(text) {
  assert.ok(!text.includes(stem) && !text.includes(folder), '房间收到测试文件名或目录')
  assert.ok(!/content:\/\/|blob:/i.test(text), '房间收到本机文档地址')
}

// Observe both ports of this process's ephemeral test room. Count a real
// HTTPS join as a positive control so missing instrumentation cannot pass.
const requests = channel('http.server.request.start')
const onRequest = observe(({ request }) => {
  const port = request.socket.localPort
  if (port !== app.port && port !== Number(new URL(app.url).port)) return
  assertPrivate(decodeURIComponent(request.url) + JSON.stringify(request.headers))
  const path = new URL(request.url, app.url).pathname
  if (request.method === 'POST' && path === '/api/join' && port === app.port) joins++
  assert.ok(!/^\/api\/(files|audio)(\/|$)/.test(path), '触发了文件或音轨传输接口')
  if (phoneId) assert.ok(['GET', 'HEAD'].includes(request.method), '配对完成后出现意外 HTTP 写请求')
})

// Passive ingress probe on the temporary room, including messages the host
// would reject or strip. Never retain credentials or print raw HTTP/WS data.
const attach = Room.prototype.attach
const inspectPhone = observe((raw, binary) => {
  if (binary) {
    const frame = decodeLiveFrame(raw)
    assert.ok(frame && frame.id === streamId && frame.playAt === 0, '手机发送了非实时 PCM 数据')
    assert.ok(!stopped, '停止分享后手机仍发送数据')
    if (!playing) assert.ok(!frame.pcm.some(Boolean), '点击开始前收到非静音 PCM')
    incoming++
    return
  }
  assertPrivate(raw.toString())
  const p = JSON.parse(raw)
  if (p.type.startsWith('live.')) console.log('传输阶段', stage, p.type, p.enabled ?? '', Date.now())
  if (p.type === 'live.publish') {
    assert.ok(!streamId && p.music && p.source === 'app' && p.label === '单曲同播')
    assert.equal(p.centerMs, undefined)
    streamId = p.id
  } else if (p.type === 'live.listen' && p.enabled) {
    assert.ok(p.monitor && p.id === streamId && p.bufferMs === MUSIC_TARGET_MS, '本机未按音乐目标回听')
    monitoring = true
  } else if (p.type === 'live.stop') {
    assert.ok(stopping && p.id === streamId, '手机提前停止单曲')
    stopped = true
  }
})

const receive = observe((raw, binary) => {
  if (binary) {
    const frame = decodeLiveFrame(raw)
    assert.ok(frame && frame.id === streamId && room.live[0]?.listeners.includes(peerId))
    assert.ok(frame.sequence > lastSequence && frame.playAt > lastTime, '转发序号或播放时间没有推进')
    lastSequence = frame.sequence
    lastTime = frame.playAt
    returned++
    if (stereo(frame.pcm)) signals++
    return
  }
  assertPrivate(raw.toString())
  const event = serverEvent.parse(JSON.parse(raw))
  if (event.type === 'error') throw Error(event.code)
  if (event.type !== 'room.state') return
  const previous = room?.live[0]
  room = event.room
  assert.ok(!room.items.length && !room.audio.trackId && !room.audio.playlist?.length, '房间新增了文件')
  assert.ok(room.members.length <= 2 && room.live.length <= 1, '测试房间出现额外成员或声源')
  const source = room.live[0]
  if (!source) {
    assert.ok(!previous || stopped, '分享未由用户停止就已中断')
    return
  }
  assert.ok(source.id === streamId && source.music && source.ownerId === phoneId)
  if (!previous) {
    const command = { type: 'live.listen', id: streamId, enabled: true, bufferMs: MUSIC_TARGET_MS }
    ws.send(JSON.stringify(command))
  }
})

async function joinListener() {
  stage = '建立 HTTPS 临时房间与自动收听端'
  app = await testHost(true)
  assert.ok(app.addresses[0]?.startsWith('https://'), '未获得私网 HTTPS 测试地址')
  requests.subscribe(onRequest)
  Room.prototype.attach = function (socket, local) {
    if (!local) socket.on('message', inspectPhone)
    return attach.call(this, socket, local)
  }
  const headers = { Origin: app.url, 'X-Nearcast': '1', 'Content-Type': 'application/json' }
  const info = await (await fetch(app.url + '/api/info', { headers })).json()
  assert.ok(info.local && info.musicSync && info.tls && /^\d{6}$/.test(info.code))
  const response = await fetch(app.url + '/api/join', {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: 'desktop', host: true, name: 'QA 收听端', code: info.code }),
  })
  const { token, id } = credentials.parse(await response.json())
  peerId = id
  ws = new WebSocket(app.url.replace('http', 'ws') + '/ws', { origin: app.url })
  ws.on('error', (error) => {
    fault ??= error
  })
  ws.on('message', receive)
  await once(ws, 'open', { signal: AbortSignal.timeout(6000) })
  ws.send(JSON.stringify({ type: 'session.hello', version: VERSION, token }))
  await until(() => {
    check()
    return room?.members.length === 1
  }, '软件收听端未入房')
  return info.code
}

async function dismissIme() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await device.input('keyevent', 'KEYCODE_BACK')
    await wait(500)
  }
}

async function pair(code) {
  stage = '手机核对证书并配对'
  const address = app.addresses[0]
  assert.match(
    device.shell(
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      'nearcast://room?address=' + encodeURIComponent(address),
      device.pkg,
    ),
    /Status: ok/,
  )
  await device.tap('Button', '进入房间')
  await app.approveTestIdentity(device)
  await device.tap('EditText', '')
  try {
    await device.input('text', code)
  } catch {
    throw Error('无法输入本次临时配对码')
  }
  await dismissIme()
  await device.tap('Button', '加入空间')
  phoneId = await until(() => {
    check()
    return room.members.find((m) => !m.host)?.id
  }, '手机未加入临时房间')
  assert.ok(joins > 0, 'HTTP 观察器未看到手机配对请求')
  await dismissIme()
}

const visible = (n) => n.enabled && n.x > 0 && n.x < 720 && n.y > 0 && n.y < 1500

async function tap(target) {
  check()
  assert.ok(visible(target), '目标控件不可见')
  await device.input('tap', target.x, target.y)
  await wait(550)
}

// Android WebView maps aria-pressed to ToggleButton on some builds. Only
// scroll in the gutter of the guarded 720x1560 image, away from gain sliders.
async function press(label, up = false) {
  stage = label
  const tab = label === '音频同播'
  for (let i = 0; i < 8; i++) {
    check()
    const nodes = await device.asyncUi()
    if (i === 2 || i === 7)
      console.log(
        '页面控件',
        label,
        nodes
          .filter(
            (n) =>
              n.x > 0 &&
              n.text &&
              /^(音频同播|声音|用播放列表|应用声音|选择单曲|开始放歌|停止分享|加入同播|同步播放|分享本机|音箱组|请先|无法|未能|单曲|音乐同播|房间未确认)/.test(
                n.text,
              ),
          )
          .map((n) => [n.kind, n.enabled, n.y, n.text.slice(0, 20)]),
      )
    const matches = nodes.filter((n) => n.text === label && n.x > 0)
    const target =
      matches.find((n) => n.kind.endsWith('Button')) || matches.find((n) => n.kind === 'TextView')
    if (target && target.y > 195 && target.y < (tab ? 1490 : 1260)) {
      if (target.enabled) {
        console.log('操作', label, target.x, target.y, Date.now())
        if (label === '开始放歌') playing = true
        if (label === '停止分享') stopping = true
        return tap(target)
      }
    } else if (i && !tab) {
      if (target) up = target.y <= 195
      await device.input('swipe', 42, up ? 465 : 1020, 42, up ? 1020 : 465, 400)
    }
    await wait(500)
  }
  throw Error('未找到可操作的「' + label + '」')
}

async function chooserOpen() {
  const report = await device.inspect('activity', 'activities')
  return (
    /(?:topResumedActivity|mResumedActivity)[^\n]*com\.(?:google\.)?android\.documentsui\//.test(
      report,
    ) && report.includes('android.intent.action.OPEN_DOCUMENT')
  )
}

async function chooseWave() {
  stage = '系统文件选择器'
  await until(chooserOpen, 'DocumentsUI 未接管 ACTION_OPEN_DOCUMENT', 12000)
  let drawer = false
  let recent = false
  let downloads = false
  let entered = false
  // Recent usually contains the newly indexed audio. If the chooser restored
  // an old directory, navigate through its roots to our exact Downloads child.
  for (let i = 0; i < 14; i++) {
    const nodes = await device.asyncUi()
    const find = (match) => nodes.find((n) => visible(n) && match(n))
    const wave = find((n) => n.text === file || n.text === stem || n.text.startsWith(file + ','))
    const dir = find((n) => n.text === folder || n.text.startsWith(folder + ','))
    const roots = find((n) =>
      /^(Show roots|Show navigation drawer|Open navigation drawer|Show locations|显示根目录|打开导航抽屉|显示导航抽屉)$/i.test(
        n.text,
      ),
    )
    const home = find((n) => n.y > 160 && /^(Recents?|最近|最近使用)($|,)/i.test(n.text))
    const download = find((n) => n.y > 150 && /^(Downloads?|下载|下载内容|下载文件)($|,)/i.test(n.text))
    if (!(await chooserOpen())) {
      if (i >= 3) throw Error('选择文件之前 DocumentsUI 已离开前台')
      await wait(650)
      continue
    }
    if (drawer) {
      if (home && !recent) {
        recent = true
        drawer = false
        await tap(home)
        await wait(1050)
      } else if (download && !downloads) {
        downloads = true
        drawer = false
        await tap(download)
      } else await wait(500)
    } else if (wave) {
      await tap(wave)
      await wait(650)
      if (await chooserOpen()) {
        const confirm = (await device.asyncUi()).find(
          (n) => visible(n) && n.kind.endsWith('Button') && /^(Open|Select|打开|选择)$/i.test(n.text),
        )
        if (confirm && (await chooserOpen())) await tap(confirm)
      }
      await until(async () => !(await chooserOpen()), '选中音频后系统文件选择器未返回')
      return
    } else if (dir && !entered) {
      entered = true
      await tap(dir)
    } else if (i >= 2 && roots && !entered && !downloads) {
      drawer = true
      await tap(roots)
    } else await wait(650)
  }
  throw Error('系统选择器未列出本轮测试 WAV，未打开其他文件')
}

function subscribed() {
  check()
  const listeners = room.live[0]?.listeners
  return monitoring && listeners?.includes(phoneId) && listeners.includes(peerId)
}

function live(s) {
  return s.active && s.live && !s.playlist && !s.standby && !s.paused && s.cpuHeld && s.parked === false
}

async function measure(ms, locked) {
  const asleep = async () => /mWakefulness=Asleep/.test(await device.inspect('power'))
  if (locked) assert.ok(await asleep(), '测量前屏幕未休眠')
  assert.ok(subscribed())
  const before = await device.sample()
  assert.ok(live(before), '未开启本机回听')
  const from = signals
  const begin = performance.now()
  await wait(ms)
  const after = await device.sample()
  const elapsed = Math.round(performance.now() - begin)
  const remoteFrames = signals - from
  const accepted = after.accepted - before.accepted
  const blocks = after.written - before.written
  const sound = after.sound - before.sound
  console.log(locked ? '锁屏' : '前台', { elapsed, remoteFrames, accepted, blocks, sound })
  if (locked) assert.ok(await asleep(), '音频测量期间退出锁屏')
  assert.ok(subscribed() && live(after), '回听或对端订阅中断')
  assert.ok(remoteFrames * LIVE_FRAME_MS >= elapsed * 0.8, '对端收到的有效双声道测试信号不足')
  assert.ok(accepted * LIVE_FRAME_MS >= elapsed * 0.8, '本机回听排程中断')
  assert.equal(after.rejected, before.rejected, '本机回听拒收 PCM')
  assert.ok(blocks * 10 >= elapsed * 0.8 && sound >= blocks * 0.8, '本机输出有效信号不足')
}

async function exercise() {
  await press('音频同播')
  await press('应用声音', true)
  await press('选择单曲同播')
  await chooseWave()
  await press('准备同播')
  stage = '开播前静音回传'
  let refresh = 0
  await until(
    async () => {
      check()
      if (!streamId && Date.now() > refresh) {
        refresh = Date.now() + 4000
        const alerts = (await device.asyncUi())
          .map((n) => n.text)
          .filter(
            (text) =>
              /无法|单曲|选择|文档|请在|静音|响应|失败|正在准备|播放器|超时|格式|支持|系统暂停|允许|中断|已结束|音频文件|开启实时|没有|授权|解码|重新点击/.test(
                text,
              ) && !/https?:|content:|blob:|[0-9]{6}/.test(text),
          )
        console.log('静音回传前', alerts.map((s) => s.slice(0, 61)).slice(-10))
      }
      if (!subscribed() || returned < 2) return false
      const s = await device.sample()
      assert.equal(s.sound, 0, '点击开始前本机已经出声')
      return live(s) && s.accepted > 0
    },
    '未建立本机回听和对端静音回传',
    30000,
  )
  assert.ok(incoming >= returned && signals === 0)
  console.log('PASS · 系统选曲、对端订阅、本机回听与开播前静音', { incoming, returned })
  await press('开始放歌', true)
  stage = '前台开播'
  await until(async () => {
    assert.ok(subscribed(), '开播后订阅丢失')
    return signals >= 40 && (await device.sample()).sound >= 80
  }, '开播后没有持续收到测试信号')
  await measure(3000, false)
  if (format !== 'wav') {
    await press('暂停歌曲')
    await wait(1300)
    const paused = signals
    await wait(2200)
    assert.ok(subscribed() && paused === signals, '暂停时仍有音乐或已退出订阅')
    await press('继续放歌')
    await until(() => signals > paused + 42, '暂停后未恢复传输')
    await measure(3000, false)
    console.log('PASS · 压缩音频暂停与恢复')
  }
  stage = '锁屏持续同播'
  sleeping = true
  await device.input('keyevent', 'KEYCODE_SLEEP')
  await until(async () => /mWakefulness=Asleep/.test(await device.inspect('power')), '无法锁屏')
  for (let i = 0; i < 3; i++) await measure(5000, true)
  await device.wake()
  sleeping = false
  await press('停止分享', true)
  stage = '确认停止并释放'
  await until(() => {
    check()
    return stopped && !room.live.length
  }, '未收到手机主动停止单曲的命令')
  const sent = incoming
  const received = returned
  await until(async () => (await device.sample()).missing, '停止分享后原生回听服务未释放')
  await wait(2200)
  assert.ok((await device.sample()).missing, '停止后回听服务重新启动')
  check()
  assert.ok(!room.live.length && room.members.some((m) => m.id === phoneId), '停止后声源或房间异常')
  assert.ok(sent === incoming && received === returned, '停止后仍在传送 PCM')
  console.log('PASS · 前台及锁屏回听、双声道 PCM、无文件名或上传、停止后释放', {
    incoming,
    returned,
    signals,
  })
}

try {
  await device.install()
  await stageWave()
  await pair(await joinListener())
  await exercise()
} catch (error) {
  console.error('单曲测试停止于', stage, { monitoring, incoming, returned, signals, stopped })
  if (playing && !sleeping) {
    const ui = await device.asyncUi().catch(() => [])
    console.error(
      '返回提示',
      ui
        .map((n) => n.text)
        .filter(
          (s) =>
            /无法|没收到|未收到|禁用|系统|停止|暂停|断开|失败|中断|静音|异常|访问|不支持|授权|控制|结束|请重新|音轨/.test(
              s,
            ) && !/https?:|content:|blob:|[0-9]{6}/.test(s),
        )
        .map((s) => s.slice(0, 65)),
    )
    console.error('本机输出', await device.sample())
    console.error(
      '焦点记录',
      (await device.inspect('audio'))
        .split('\n')
        .filter((s) => /lan\.nearcast/.test(s) && /focus|requestAudioFocus|abandonAudioFocus/.test(s))
        .slice(-6)
        .map((s) => s.replace(/.*?(requestAudioFocus|abandonAudioFocus)/, '$1').slice(0, 170)),
    )
  }
  throw fault ?? error
} finally {
  Room.prototype.attach = attach
  requests.unsubscribe(onRequest)
  ws?.terminate()
  try {
    await app?.close()
  } finally {
    // Recheck the guarded target before removing only the fixture we created.
    emulator({ televisionImage: false, tv: false })
    assert.equal(device.shell('am', 'get-current-user'), '0')
    try {
      device.forceStop()
      if (sleeping) await device.wake()
    } finally {
      if (ownsDirectory) {
        device.shell('rm', '-f', remote)
        device.shell('rmdir', directory)
        scan()
        await until(() => indexedSize() === null, '测试音频索引未清除')
        console.log('PASS · 本轮测试 WAV、空目录和媒体索引已清理')
      }
    }
  }
}
