// Run only against the disposable, system-image-only Android 15 NC35 AVD. Never contacts a physical handset.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { VERSION, serverEvent } from '../../../shared/protocol.ts'
import { decodeLiveFrame } from '../../../shared/live.ts'
import { isScreenJpeg } from '../../../shared/jpeg.ts'
import { harness, button, click } from '../../../tests/browser-kit.mjs'

const adb = (...args) =>
  execFileSync('adb', ['-P', '5041', '-s', 'emulator-5582', ...args], {
    timeout: 20_000,
    encoding: 'utf8',
  }).trim()
const shell = (...args) => adb('shell', ...args)
assert.match(adb('emu', 'avd', 'name'), /^NC35\s+OK$/)
assert.equal(shell('getprop', 'ro.kernel.qemu'), '1')
assert.equal(shell('getprop', 'ro.build.version.sdk'), '35')
assert.equal(shell('wm', 'size'), 'Physical size: 810x1620')
for (const file of [
  'release/Nearcast-Android-0.3.0.apk',
  '.local/android/fixture-green.apk',
  '.local/android/fixture-blue.apk',
])
  assert.match(adb('install', '-r', file), /Success/)

function nodes() {
  shell('uiautomator', 'dump', '/data/local/tmp/nearcast-ui.xml')
  const xml = adb('exec-out', 'cat', '/data/local/tmp/nearcast-ui.xml')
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
const h = await harness({ lan: true })
let ws
const address = h.app.addresses[0]
assert.ok(address)
const { code } = await (await fetch(h.app.url + '/api/info', { headers: { 'X-Nearcast': '1' } })).json()
const { token } = await (
  await fetch(h.app.url + '/api/join', {
    method: 'POST',
    headers: { 'X-Nearcast': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name: 'Monitor', host: true, kind: 'desktop' }),
  })
).json()
let room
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
  async function open(mode) {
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
    tap(find(initial, /6 位数字/))
    shell('input', 'text', code)
    shell('input', 'keyevent', 'KEYCODE_ENTER')
    await delay(650)
    if (/mInputShown=true/.test(shell('dumpsys', 'input_method')))
      shell('input', 'keyevent', 'KEYCODE_BACK')
    await delay(450)
    down()
    let current = nodes()
    if (!current.some((item) => item.text === '连接并请求系统授权')) {
      down()
      current = nodes()
    }
    return current
  }
  async function authorize(ui, single = false) {
    tap(find(ui, /连接并请求系统授权/))
    let confirmed = false
    for (let step = 0; step < 6; step++) {
      const prompt = nodes()
      const allow = prompt.find((item) =>
        /permission_allow_foreground_only_button|permission_allow_button$/.test(item.id),
      )
      if (allow) {
        tap(allow)
        continue
      }
      if (single)
        console.log(
          '系统选择',
          prompt.filter((n) => n.text).map((n) => n.text.slice(0, 55)),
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
  }
  if (process.argv.includes('--audio') && !process.argv.includes('--single')) {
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
    if (combined) {
      assert.ok(room.relayId)
      launch('green')
      await click(viewer, '观看屏幕')
      await viewer.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth > 0)
      const dim = await viewer
        .locator('.video-box img')
        .evaluate((i) => [i.naturalWidth, i.naturalHeight])
      console.log('已裁剪的画面', dim)
      assert.deepEqual(dim, [640, 1051])
      await viewer
        .getByRole('article', { name: 'NC-blue' })
        .getByRole('button', { name: '收听', exact: true })
        .click()
      const plus = button(viewer, '声音延迟 +1ms')
      await plus.click()
      await button(viewer, '播放缓冲 +1s').click()
      await viewer.getByText(/配套声音已开启/).waitFor()
      console.log('PASS · 已订阅应用声音，与画面同播及本机微调')
    } else assert.equal(room.relayId, null)
    launch('green')
    await delay(2200)
    launch('blue')
    await delay(2000)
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
    send({ type: 'live.stop', id: first })
    await waitUntil(() => room.live.length === 1, '单路未能独立停止')
    const before = sources.get(last).frames
    await waitUntil(() => sources.get(last).frames > before + 8, '另一路不应停止')
    send({ type: 'live.stop', id: last })
    if (combined) {
      await waitUntil(() => !room.live.length, '剩余音轨未清除')
      assert.ok(room.relayId)
      send({ type: 'screen.stop' })
    }
    await waitUntil(() => !room.members.some((m) => m.kind === 'phone'), '音频授权未释放')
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
}
