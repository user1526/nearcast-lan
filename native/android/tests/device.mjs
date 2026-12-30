// Named, disposable Android 15 AVDs only. Never targets a physical handset.
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { VERSION, serverEvent } from '../../../shared/protocol.ts'
import { decodeLiveFrame } from '../../../shared/live.ts'
import { isScreenJpeg } from '../../../shared/jpeg.ts'
import { harness, button, click } from '../../../tests/browser-kit.mjs'
import { resolve } from 'node:path'
import { localIdentity } from '../../../server/local-tls.ts'
import { Room } from '../../../server/room.ts'
import { televisionListener } from './monitor-tv.mjs'
import { testPackage } from './receiver-emulator.mjs'

const qa = process.argv.includes('--qa')
const preview = globalThis.__NEARCAST_NATIVE_PREVIEW__ === true
const target = qa ? ['-P', '5078', '-s', 'emulator-5680'] : ['-P', '5041', '-s', 'emulator-5582']
const adb = (...args) =>
  execFileSync('adb', [...target, ...args], {
    windowsHide: true,
    timeout: 20_000,
    encoding: 'utf8',
  }).trim()
const shell = (...args) => adb('shell', ...args)
// Once projection starts every synchronous ADB wait would also pause the
// test room. Keep its WebSockets and the PCM clocks running during UI dumps.
const inspect = async (...args) =>
  (
    await promisify(execFile)('adb', [...target, ...args], {
      timeout: 24000,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 4194304,
    })
  ).stdout.trim()
const screenNodes = async () => parseNodes(await inspect('exec-out', 'uiautomator', 'dump', '/dev/tty'))
const senderStatus = () =>
  inspect('shell', 'dumpsys', 'activity', 'service', 'lan.nearcast/.ProjectionService')
const localOutput = async () => {
  const report = (await senderStatus()).split('\n').find((s) => s.includes('Nearcast monitor'))
  assert.match(report ?? '', /enabled=true/, '回听已关闭或系统撤销了采集授权')
  return Object.fromEntries(
    Array.from(report.matchAll(/([A-Za-z]+)=(-?\d+)/g), (m) => [m[1], Number(m[2])]),
  )
}
const rememberSender = process.argv.includes('--remember-sender')
const monitorLong = process.argv.includes('--monitor-long')
const lockMonitor = process.argv.includes('--lock-monitor')
const listenOnTv = process.argv.includes('--tv-listener')
if (listenOnTv) assert.ok(lockMonitor && monitorLong && process.argv.includes('--https'))
const samples = process.argv.includes('--continuous') ? 15 : 3
if (samples > 3) assert.ok(monitorLong && lockMonitor)
if (monitorLong || lockMonitor)
  assert.ok(
    preview &&
      qa &&
      process.argv.includes('--audio') &&
      process.argv.includes('--only-audio') &&
      !process.argv.includes('--combined'),
  )
let resumedSender = 0,
  permanentSender = false
if (rememberSender)
  assert.ok(preview && process.argv.includes('--https') && !process.argv.includes('--lock'))
if (preview) {
  const issue = Room.prototype.rememberDevice
  Room.prototype.rememberDevice = function (...args) {
    const key = issue.apply(this, args)
    if (args[2]) permanentSender = true
    return key
  }
  const restore = Room.prototype.restoreDevice
  Room.prototype.restoreDevice = function (...args) {
    const result = restore.apply(this, args)
    if (args[2]) resumedSender++
    return result
  }
  const original = Room.prototype.attach
  Room.prototype.attach = function (socket, local) {
    if (!local) socket.once('close', (code) => console.log('测试终端已断开', code))
    return original.call(this, socket, local)
  }
}
assert.match(adb('emu', 'avd', 'name'), qa ? /^NearcastQA\s+OK$/ : /^NC35\s+OK$/)
assert.equal(shell('getprop', 'ro.kernel.qemu'), '1')
assert.equal(shell('getprop', 'ro.build.version.sdk'), '35')
assert.equal(shell('wm', 'size'), qa ? 'Physical size: 720x1560' : 'Physical size: 810x1620')
for (const file of [
  testPackage(false),
  '.local/android/fixture-green.apk',
  '.local/android/fixture-blue.apk',
])
  assert.match(adb('install', '-r', file), /Success/)

function nodes() {
  shell('uiautomator', 'dump', '/data/local/tmp/nearcast-ui.xml')
  const xml = adb('exec-out', 'cat', '/data/local/tmp/nearcast-ui.xml')
  return parseNodes(xml)
}
function parseNodes(xml) {
  return [...xml.matchAll(/<node [^>]+>/g)].map(([value]) => {
    const get = (key) => value.match(new RegExp(' ' + key + '="([^"]*)"'))?.[1] ?? ''
    const [left, top, right, bottom] = get('bounds')
      .match(/[0-9]+/g)
      .map(Number)
    return {
      id: get('resource-id'),
      text: get('text'),
      desc: get('content-desc'),
      kind: get('class'),
      enabled: get('enabled') === 'true',
      checked: get('checked') === 'true',
      x: (left + right) >> 1,
      y: (top + bottom) >> 1,
    }
  })
}
function tap(entry) {
  assert.ok(entry?.enabled, '无法点击控件')
  shell('input', 'tap', String(entry.x), String(entry.y))
}
function find(ui, pattern) {
  const entry = ui.find((item) => pattern.test(item.text) || pattern.test(item.id))
  if (!entry)
    throw new Error(
      '未找到 ' +
        pattern +
        '，可用控件 ' +
        ui
          .filter((n) => n.text && !n.kind.includes('EditText'))
          .map((n) => n.text.substring(0, 65))
          .join('/'),
    )
  return entry
}
function down() {
  shell('input', 'swipe', '520', '1290', '520', '160', '480')
}
function launch(name) {
  return shell(
    'am',
    'start',
    '-W',
    '-n',
    'lan.nearcast.fixture.' + name + '/lan.nearcast.fixture.SignalActivity',
    ...(monitorLong || lockMonitor ? ['--ez', 'background', 'true'] : []),
  )
}
async function waitUntil(fn, reason, timeout = 12_000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error(reason)
    await delay(120)
  }
}
function inspectPCM(track, frame) {
  let l = 0,
    r = 0
  const data = new DataView(frame.pcm.buffer, frame.pcm.byteOffset, frame.pcm.length)
  for (let i = 0; i < frame.pcm.length; i += 4) {
    l += Math.abs(data.getInt16(i, true))
    r += Math.abs(data.getInt16(i + 2, true))
  }
  track.frames++
  if (l + r > 900) {
    track.nonzero++
    track.left += l
    track.right += r
  }
}
const folder = resolve('artifacts/native-0.7/qa/device-tls')
const testTLS =
  preview && process.argv.includes('--https')
    ? { ...(await localIdentity(folder)), deviceFile: resolve(folder, 'devices.json') }
    : undefined
let room
const television = listenOnTv ? televisionListener(() => room) : undefined
const h = await harness({
  lan: true,
  testTLS,
  ...(preview && { staticRoot: resolve('artifacts/native-0.7/dist') }),
})
let ws
const address = h.app.addresses[0]
assert.ok(address)
const { code, leafFingerprint } = await (
  await fetch(h.app.url + '/api/info', { headers: { 'X-Nearcast': '1' } })
).json()
const { token } = await (
  await fetch(h.app.url + '/api/join', {
    method: 'POST',
    headers: { 'X-Nearcast': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name: 'Monitor', host: true, kind: 'desktop' }),
  })
).json()
const sources = new Map()
const send = (command) => ws.send(JSON.stringify(command))
try {
  ws = new WebSocket(h.app.url.replace('http:', 'ws:') + '/ws', { origin: h.app.url })
  ws.on('message', (bytes, binary) => {
    if (binary) {
      const frame = decodeLiveFrame(bytes)
      if (frame && sources.has(frame.id)) inspectPCM(sources.get(frame.id), frame)
      return
    }
    const event = serverEvent.parse(JSON.parse(bytes.toString()))
    if (event.type === 'room.state') {
      room = event.room
      for (const source of room.live)
        if (!sources.has(source.id)) {
          sources.set(source.id, { label: source.label, frames: 0, nonzero: 0, left: 0, right: 0 })
          send({ type: 'live.listen', id: source.id, enabled: true })
        }
    }
  })
  await once(ws, 'open')
  send({ type: 'session.hello', version: VERSION, token })
  const viewer = await h.page('desktop-viewer')
  await viewer.goto(h.app.url)
  await button(viewer, '邀请设备').waitFor()
  await viewer.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).click()
  async function open(mode, reuse = false) {
    shell('am', 'force-stop', 'lan.nearcast')
    shell(
      "am start -W -a android.intent.action.VIEW -d 'nearcast://join?address=" +
        encodeURIComponent(address) +
        '&mode=' +
        mode +
        "' lan.nearcast",
    )
    const initial = nodes()
    assert.ok(
      initial.some((item) => item.text === address),
      '未能带入正确地址',
    )
    const pin = find(initial, /6 位数字|首次填 6 位/)
    if (!reuse) {
      tap(pin)
      shell('input', 'text', code)
      shell('input', 'keyevent', 'KEYCODE_ENTER')
      await delay(650)
      if (/mInputShown=true/.test(shell('dumpsys', 'input_method')))
        shell('input', 'keyevent', 'KEYCODE_BACK')
      if (rememberSender) {
        await delay(460)
        let form = nodes()
        if (!form.some((e) => e.text === '仅本次配对' && e.y < 1410)) {
          shell('input', 'swipe', '450', '980', '450', '520', '450')
          await delay(600)
          form = nodes()
        }
        tap(find(form, /^仅本次配对$/))
        await delay(450)
        tap(find(nodes(), /^永久记住发送端$/))
      }
    }
    await delay(450)
    down()
    let current = nodes()
    if (preview && mode === 'audio') {
      for (let n = 0; n < 3 && !current.some((item) => item.text.includes('选择应用 ·')); n++) {
        down()
        current = nodes()
      }
    } else if (!preview && !current.some((item) => item.text === '连接并请求系统授权')) {
      down()
      current = nodes()
    }
    return current
  }
  let testedHttpCancel = false
  let trusted = false
  async function authorize(ui, single = false) {
    if (preview)
      for (let n = 0; n < 4 && !ui.some((item) => item.text === '连接并请求系统授权'); n++) {
        down()
        ui = nodes()
      }
    tap(find(ui, /连接并请求系统授权/))
    if (testTLS && !trusted) {
      // The test's web server and WebSocket receive loop run on this thread.
      // Give them time to complete the two TLS checks before an ADB dump.
      await delay(1050)
      let prompt = nodes()
      if (!prompt.some((e) => e.text === '核对主机证书')) {
        await delay(850)
        prompt = nodes()
      }
      assert.ok(
        prompt.some((e) => e.text === leafFingerprint.replaceAll(':', '').slice(0, 12)),
        '测试主机身份未通过',
      )
      tap(find(prompt, /我已核对主机上的指纹/))
      await delay(300)
      tap(find(nodes(), /^信任此主机$/))
      trusted = true
    }
    if (address.startsWith('http://')) {
      function warning() {
        const prompt = nodes()
        assert.equal(prompt.filter((item) => item.text === '确认明文发送？').length, 1)
        assert.ok(
          prompt.some((item) => item.text.includes(address) && item.text.includes('HTTP 未加密')),
        )
        assert.ok(!prompt.some((item) => item.text.includes(code)))
        return prompt
      }
      if (!testedHttpCancel) {
        tap(find(warning(), /^取消$/))
        const form = nodes()
        assert.ok(!form.some((item) => item.text === '继续授权'))
        assert.ok(!room?.members.some((member) => member.kind === 'phone'))
        tap(find(form, /^连接并请求系统授权$/))
        testedHttpCancel = true
      }
      tap(find(warning(), /^继续授权$/))
    }
    let confirmed = false
    if (preview) await delay(1050)
    for (let step = 0; step < 9; step++) {
      const prompt = nodes()
      if (preview && prompt.some((item) => item.text.includes('正在核对房间信息'))) {
        await delay(750)
        continue
      }
      const allow = prompt.find((item) =>
        /permission_allow_foreground_only_button|permission_allow_button$/.test(item.id),
      )
      if (allow) {
        tap(allow)
        await delay(500)
        continue
      }
      if (single)
        console.log(
          '系统选择',
          prompt.filter((n) => n.text && !n.kind.includes('EditText')).map((n) => n.text.slice(0, 55)),
        )
      const confirm = prompt.find((item) =>
        /^(Start now|Start recording|Start sharing|Share screen|Start|立即开始|开始共享|Next|下一步)$/i.test(
          item.text,
        ),
      )
      if (confirm) {
        tap(confirm)
        if (single) {
          await delay(360)
          const chooser = nodes()
          console.log(
            '系统应用列表',
            chooser
              .filter((n) => /NC-|app|App/i.test(n.text + n.desc))
              .map((n) => [n.text, n.desc, n.x, n.y]),
          )
          const selected = chooser.find((n) => /NC-green/.test(n.text + n.desc))
          assert.ok(selected, '单应用选择器不可用')
          tap(selected)
        }
        confirmed = true
        break
      }
      throw new Error(
        '未识别系统授权 ' +
          prompt
            .filter((n) => n.text && !n.kind.includes('EditText'))
            .map((n) => n.text)
            .join('/'),
      )
    }
    assert.ok(confirmed)
  }
  if (!process.argv.includes('--only-audio') && !process.argv.includes('--only-combined')) {
    console.log('Android 已安装，验证系统整屏授权与停止')
    const single = process.argv.includes('--single')
    if (single) {
      launch('blue')
      launch('green')
    }
    let ui = await open('screen')
    if (single) {
      tap(find(ui, /由系统选择单个应用/))
      ui = nodes()
      assert.ok(find(ui, /由系统选择单个应用/).checked)
    }
    await authorize(ui, single)
    await waitUntil(() => room?.relayId, '未收到 Android 屏幕授权')
    launch('green')
    await click(viewer, '观看屏幕')
    const image = viewer.locator('.video-box img')
    await image.waitFor()
    const pixel = async () =>
      image.evaluate((img) => {
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, 1, 1, 0, 0, 1, 1)
        ctx.drawImage(img, -Math.floor(img.naturalWidth / 2), -Math.floor(img.naturalHeight / 2))
        return [...ctx.getImageData(0, 0, 1, 1).data]
      })
    await waitUntil(async () => {
      const [r, g] = await pixel()
      return g > 90 && r < 70
    }, '未显示绿色测试画面')
    shell('input', 'tap', '380', '810')
    await waitUntil(async () => {
      const [r, g, b] = await pixel()
      return b > 100 && r > 80 && g < 80
    }, '静态页面更新未传到观看端')
    const frame = await fetch(h.app.url + '/api/screen/' + room.relayId, {
      headers: { Authorization: 'Bearer ' + token },
    })
    assert.equal(frame.status, 200)
    assert.ok(isScreenJpeg(new Uint8Array(await frame.arrayBuffer())))
    assert.ok(frame.headers.get('X-Frame-Time'))
    assert.equal(room.live.length, 0)
    if (single) {
      launch('blue')
      await delay(1400)
      const [r, g, b] = await pixel()
      assert.ok(!(b > 130 && r < 65 && g > 55), '单应用模式不得显示其他应用')
      console.log('PASS · 切到另一个应用后，其蓝色测试内容未发送')
    } else {
      shell('am', 'start', '-W', '-n', 'lan.nearcast/.RoomActivity')
      const protectedRoom = nodes()
      assert.ok(protectedRoom.some((item) => item.text.includes('本页已从投屏隐藏')))
      tap(find(protectedRoom, /^进入房间$/))
      assert.ok(nodes().some((item) => item.text === '停止共享'))
      await waitUntil(async () => {
        const [r, g, b] = await pixel()
        return Math.abs(r - 18) < 10 && Math.abs(g - 43) < 10 && Math.abs(b - 36) < 10
      }, '房间页未切换到遮挡帧')
      assert.ok(room.relayId)
      console.log('PASS · 回到手机连接页时仍在投屏，观看端只收到遮挡帧')
    }
    const sleepTest = process.argv.includes('--lock')
    const lastId = room.relayId
    if (sleepTest) shell('input', 'keyevent', 'KEYCODE_SLEEP')
    else send({ type: 'screen.stop' })
    await waitUntil(
      () => !room.screenOwnerId && !room.members.some((m) => m.kind === 'phone'),
      '录屏授权未释放',
    )
    if (sleepTest) {
      assert.equal(
        (
          await fetch(h.app.url + '/api/screen/' + lastId, {
            headers: { Authorization: 'Bearer ' + token },
          })
        ).status,
        404,
      )
      shell('input', 'keyevent', 'KEYCODE_WAKEUP')
      await delay(2000)
      assert.equal(room.screenOwnerId, null)
      assert.ok(!room.members.some((m) => m.kind === 'phone'))
      console.log('PASS · 安卓关屏释放会话与最后帧，重新点亮不会静默续传')
    } else console.log('PASS · 系统授权、手机画面、静态画面更新、浏览器像素和远端终止')
    if (rememberSender) {
      assert.ok(permanentSender, '没有取得独立的永久发送授权')
      assert.equal(resumedSender, 0)
      const reopened = await open('screen', true)
      await authorize(reopened)
      await waitUntil(() => room?.relayId && room.relayId !== lastId, '发送端未按已记住的身份重新连接')
      assert.equal(resumedSender, 1)
      send({ type: 'screen.stop' })
      await waitUntil(
        () => !room.screenOwnerId && !room.members.some((m) => m.kind === 'phone'),
        '重新开始后未释放',
      )
      console.log('PASS · 发送端永久授权重开后免输配对码，仍单独请求系统录屏许可')
    }
  }
  if (process.argv.includes('--audio') && !process.argv.includes('--single')) {
    await television?.join(address, code, testTLS, leafFingerprint)
    launch('green')
    launch('blue')
    const combined = process.argv.includes('--combined')
    let ui = await open(combined ? 'screen' : 'audio')
    if (combined) {
      tap(find(ui, /裁掉画面边缘/))
      await delay(450)
      down()
      await delay(350)
      tap(find(nodes(), /按应用分开分享/))
      await delay(420)
      down()
      ui = nodes()
    }
    if (preview && qa) {
      for (let n = 0; n < 4; n++) {
        const select = ui.find((e) => e.text.includes('选择应用 ·'))
        if (select && select.y > 120 && select.y < 1390) break
        const back = select && select.y <= 120
        shell('input', 'swipe', '400', back ? '600' : '1050', '400', back ? '1000' : '650', '460')
        await delay(550)
        ui = nodes()
      }
      assert.ok(
        ui.some((e) => e.text.includes('选择应用 ·') && e.y > 120 && e.y < 1390),
        '选择应用未进入安全点击范围',
      )
    }
    tap(find(ui, /选择应用 ·/))
    await delay(450)
    for (const pattern of [/NC-blue/, /NC-green/]) {
      const state = nodes()
      const entry = find(state, pattern)
      if (!entry.checked) tap(entry)
      await delay(400)
      const result = find(nodes(), pattern)
      console.log(result.text, result.checked)
      assert.ok(result.checked)
    }
    tap(find(nodes(), /使用所选应用/))
    await delay(200)
    down()
    const config = nodes()
    console.log(
      '选择结果',
      config.filter((n) => n.checked || /NC-/.test(n.text)),
    )
    await authorize(config)
    await delay(1500)
    console.log('发布情况', Array.from(sources.values()))
    await waitUntil(() => sources.size === 2, '缺少声音源')
    if (preview) {
      const tapMonitor = async (pattern, checked) => {
        for (let n = 0; n < 5; n++) {
          const ui = await screenNodes()
          const node = ui.find(
            (e) =>
              e.kind.endsWith(checked == null ? '.Button' : '.CheckBox') &&
              e.x > 0 &&
              e.y > 85 &&
              e.y < 1420 &&
              (pattern.test(e.text) || pattern.test(e.desc)),
          )
          if (node) {
            assert.ok(node.enabled, '回听控件不可用 ' + pattern)
            if (checked != null && node.checked === checked) return
            await inspect('shell', 'input', 'tap', String(node.x), String(node.y))
            return
          }
          if (!room.live.length || n === 4) {
            console.log(
              '录制状态',
              room.live.length,
              ui
                .filter((e) => /停止|已结束|超时|主机已|失败|连接中断/.test(e.text))
                .map((e) => e.text.slice(0, 30)),
            )
            throw Error('缺少回听控件 ' + pattern)
          }
          const up = /关闭回听|开启本机|仅静音/.test(pattern.source) && n < 2
          await inspect(
            'shell',
            'input',
            'swipe',
            '22',
            up ? '650' : '1130',
            '22',
            up ? '1130' : '650',
            '380',
          )
          await delay(550)
        }
      }
      const targetMs = async (ms) =>
        (await senderStatus()).includes('monitor enabled=true targetMs=' + ms + ' ')
      assert.match(await senderStatus(), /monitor enabled=false/)
      await tapMonitor(/开启本机同步收听/)
      await waitUntil(
        () => room.live.length === 2 && room.live.every((s) => s.listeners.includes(s.ownerId)),
        '手机没有同时订阅两路本机回听',
      )
      // A clean profile starts at 3000 ms. Re-installing the candidate keeps
      // the sender's settings, including a previous run's 10000 ms target.
      await waitUntil(
        async () => (await senderStatus()).includes('monitor enabled=true '),
        '回听服务未启用',
      )
      const saved = (await localOutput()).targetMs
      assert.ok(saved >= 500 && saved <= 10000 && saved % 50 === 0)
      console.log('新一轮回听初始缓冲', saved, 'ms')
      await tapMonitor(/以 3 秒为中心/)
      await waitUntil(
        () => room.live.length === 2 && room.live.every((s) => s.centerMs === 3000),
        '没有向接收端公布三秒中点',
      )
      if (!(await targetMs(3000))) await tapMonitor(/声音偏移归零/)
      await waitUntil(() => targetMs(3000), '没有恢复三秒中点')
      await tapMonitor(/以 1 秒为中心/)
      await waitUntil(() => targetMs(1000), '未切换一秒')
      await waitUntil(
        () => room.live.length === 2 && room.live.every((s) => s.centerMs === 1000),
        '没有向其他端公布参考档位',
      )
      await tapMonitor(/声音推迟50 毫秒/)
      await waitUntil(() => targetMs(1050), '未按 50ms 微调声音')
      await tapMonitor(/声音提前1000 毫秒/)
      await waitUntil(() => targetMs(500), '没有应用实时下限')
      await tapMonitor(/声音偏移归零/)
      await waitUntil(() => targetMs(1000), '未恢复所选中点')
      console.log('PASS · 本机回听与收听分离、切档、±1s、±50ms、物理下限和归零')
      if (monitorLong) {
        await television?.listen()
        const mute = /^仅静音本机回听，继续发送$/
        await tapMonitor(mute, false)
        // Check both independent players before measuring the effect of the toggle.
        const baseline = Array.from(sources.values(), (s) => ({ frames: s.frames, nonzero: s.nonzero }))
        await delay(3000)
        const initial = Array.from(sources.values(), (s, i) => [
          s.frames - baseline[i].frames,
          s.nonzero - baseline[i].nonzero,
        ])
        console.log('关闭回听前 3 秒包数与有效包', initial)
        assert.ok(
          initial.length === 2 && initial.every(([frames, signal]) => frames >= 54 && signal >= 50),
          '基线应有两路正在播放的合成信号',
        )
        // Monitor mute should leave the sender's system stream and both
        // remote sources untouched. Count written PCM blocks after the ramp.
        try {
          await tapMonitor(mute, true)
          await delay(700)
          const first = await localOutput()
          const begin = Array.from(sources.values(), (s) => s.nonzero)
          await delay(3000)
          const last = await localOutput()
          const sent = Array.from(sources.values(), (s, i) => s.nonzero - begin[i])
          assert.ok(last.writtenFrames - first.writtenFrames > 96000, '静音时本机输出时钟停顿')
          assert.equal(last.signalBlocks, first.signalBlocks, '本机回听静音仍有声音')
          assert.ok(sent.length === 2 && sent.every((n) => n >= 50), '本机回听静音影响了其他设备')
          console.log('PASS · 仅静音回听，本机有效块为零，3 秒内远端有效包', sent)
        } finally {
          await tapMonitor(mute, false)
        }
        const restored = await localOutput()
        await waitUntil(
          async () => (await localOutput()).signalBlocks > restored.signalBlocks + 40,
          '恢复回听音量后没有继续出声',
        )
        await tapMonitor(/^关闭回听 · 继续发送$/)
        await waitUntil(
          async () =>
            (await senderStatus()).includes('monitor enabled=false') &&
            room.live.length === 2 &&
            room.live.every((s) => !s.listeners.includes(s.ownerId)),
          '未解除本机回听',
        )
        const tvMuted = await television?.sample()
        const count = Array.from(sources.values(), (s) => ({ frames: s.frames, nonzero: s.nonzero }))
        await delay(3000)
        const received = Array.from(sources.values(), (s, i) => [
          s.frames - count[i].frames,
          s.nonzero - count[i].nonzero,
        ])
        console.log(
          '关闭本机回听后 3 秒远端两路包数',
          received,
          '其余订阅数',
          room.live.map((s) => s.listeners.length),
        )
        assert.ok(
          received.length === 2 && received.every(([frames, signal]) => frames >= 54 && signal >= 50),
          '关闭回听干扰了其他设备',
        )
        await television?.advance(tvMuted, 3)
        await tapMonitor(/开启本机同步收听/)
        await waitUntil(() => targetMs(1000), '回听重开未恢复当前档位')
        await television?.trace(1000)
        await tapMonitor(/以 5 秒为中心/)
        await waitUntil(() => targetMs(5000), '没有切到五秒档')
        await television?.trace(5000)
        for (let n = 6; n <= 10; n++) {
          await tapMonitor(/声音推迟1000 毫秒/)
          await waitUntil(() => targetMs(n * 1000), '调节未生效 ' + n)
          await television?.trace(n * 1000)
        }
        assert.ok(room.live.every((s) => s.centerMs === 5000))
        console.log('PASS · 关闭回听后两路继续发送，重开后切换到十秒上限')
      }
    }
    if (combined) {
      assert.ok(room.relayId)
      launch('green')
      await click(viewer, '观看屏幕')
      await viewer.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth > 0)
      const dim = await viewer
        .locator('.video-box img')
        .evaluate((i) => [i.naturalWidth, i.naturalHeight])
      console.log('已裁剪的画面', dim)
      assert.deepEqual(dim, [qa ? 590 : 640, 1051])
      await viewer
        .getByRole('article', { name: 'NC-blue' })
        .getByRole('button', { name: '收听', exact: true })
        .click()
      const plus = button(viewer, '声音延迟 +50ms')
      await plus.click()
      await button(viewer, '播放缓冲 +1s').click()
      await viewer.getByText(/配套声音已开启/).waitFor()
      console.log('PASS · 已订阅应用声音，与画面同播及本机微调')
    } else assert.equal(room.relayId, null)
    if (!monitorLong && !lockMonitor) {
      await inspect(
        'shell',
        'am',
        'start',
        '-W',
        '-n',
        'lan.nearcast.fixture.green/lan.nearcast.fixture.SignalActivity',
      )
      await delay(2200)
      await inspect(
        'shell',
        'am',
        'start',
        '-W',
        '-n',
        'lan.nearcast.fixture.blue/lan.nearcast.fixture.SignalActivity',
      )
      await delay(2000)
    }
    if (preview) {
      if (monitorLong || lockMonitor) {
        if (lockMonitor) await inspect('shell', 'input', 'keyevent', 'KEYCODE_SLEEP')
        try {
          await delay(1500)
          let before = await localOutput()
          let tvBefore = await television?.sample()
          const started = Date.now()
          for (let i = 1; i <= samples; i++) {
            await delay(8000)
            if (lockMonitor)
              assert.match(await inspect('shell', 'dumpsys', 'power'), /mWakefulness=Asleep/)
            const current = await localOutput()
            const blocks = (current.writtenFrames - before.writtenFrames) / 480
            const signal = current.signalBlocks - before.signalBlocks
            const packets = current.accepted - before.accepted
            const rejected = current.rejected - before.rejected
            console.log('回听连续抽样', i, {
              blocks,
              signal,
              packets,
              rejected,
              ageMs: current.ageMs,
              history: current.history,
            })
            assert.equal(current.targetMs, monitorLong ? 10000 : 1000)
            assert.ok(blocks >= 710 && signal >= blocks * 0.9 && packets >= 350 && current.ageMs < 500)
            assert.ok(room.live.length === 2 && room.live.every((s) => s.listeners.includes(s.ownerId)))
            assert.ok(current.history >= 430 && current.history <= 560)
            tvBefore = await television?.advance(tvBefore, 8)
            before = current
          }
          console.log(
            'PASS · 双路分享与同步回听连续出声',
            lockMonitor ? '息屏' : '亮屏',
            Date.now() - started,
            'ms',
          )
        } finally {
          if (lockMonitor) {
            await inspect('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
            await inspect('shell', 'input', 'keyevent', 'KEYCODE_MENU')
          }
        }
      }
      const monitor = (await senderStatus())
        .split('\n')
        .find((line) => line.includes('Nearcast monitor'))
      console.log('回听输出', monitor)
      assert.match(monitor, /enabled=true/)
      assert.ok(Number(/accepted=(\d+)/.exec(monitor)?.[1]) > 20)
      assert.ok(Number(/writtenFrames=(\d+)/.exec(monitor)?.[1]) > 48000)
      assert.ok(Number(/signalBlocks=(\d+)/.exec(monitor)?.[1]) > 10, '原生回听未播放测试样本')
    }
    console.log('双路收样', Array.from(sources.values()))
    assert.ok([...sources.values()].every((item) => item.nonzero > 10))
    for (const { label, left, right } of sources.values()) {
      if (label === 'NC-blue') assert.ok(right > left * 10)
      else {
        assert.equal(label, 'NC-green')
        assert.ok(left > right * 10)
      }
    }
    const [first, last] = sources.keys()
    const sender = room.live.find((source) => source.id === first)?.ownerId
    assert.ok(sender && room.members.some((m) => m.id === sender && m.kind === 'phone'))
    send({ type: 'live.stop', id: first })
    await waitUntil(() => room.live.length === 1, '单路未能独立停止')
    const before = sources.get(last).frames
    await waitUntil(() => sources.get(last).frames > before + 8, '另一路不应停止')
    await television?.lastSource()
    send({ type: 'live.stop', id: last })
    if (combined) {
      await waitUntil(() => !room.live.length, '剩余音轨未清除')
      assert.ok(room.relayId)
      send({ type: 'screen.stop' })
    }
    await waitUntil(() => !room.members.some((m) => m.id === sender), '音频授权未释放')
    await television?.finished()
    console.log('PASS · 系统播放采集、两应用独立 UID 及逐路终止')
  }
  assert.deepEqual(h.errors, [])
} catch (error) {
  console.error(
    '当前状态',
    nodes()
      .filter((n) => n.text && !n.kind.includes('EditText'))
      .map((n) => n.text)
      .join('/')
      .slice(0, 400),
  )
  throw error
} finally {
  for (const pkg of ['lan.nearcast', 'lan.nearcast.fixture.green', 'lan.nearcast.fixture.blue'])
    shell('am', 'force-stop', pkg)
  ws?.terminate()
  await h.close()
  await television?.close()
}
