// node native/android/tests/cinema-picture-device.mjs --qa --tv-image [--hd]
// Only NearcastTVQA, a fresh room and the generated testsrc2 clip. No images on disk.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { PNG } from 'pngjs'
import { prepareTvPairing } from './receiver-connect.mjs'
import { emulator, until } from './receiver-emulator.mjs'

const args = process.argv.slice(2)
assert.ok(
  args.includes('--qa') &&
    args.includes('--tv-image') &&
    args.every((arg) => ['--qa', '--tv-image', '--hd'].includes(arg)),
  '仅支持 --qa --tv-image [--hd]，禁止指定其他设备、房间或片源',
)
const hd = args.includes('--hd')
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
process.env.NEARCAST_QA_CANDIDATE ??= '1'
const { createNearcast } = await import('../../../server/app.ts')
const { seconds, softwareRoom, startNas, tvDiagnostics } = await import('./cinema-fixture.mjs')
const device = emulator({ televisionImage: true, tv: true })
const dpad = (...keys) => device.input('keyevent', ...keys.map((key) => 'KEYCODE_DPAD_' + key))
const back = () => device.input('keyevent', 'KEYCODE_BACK')
const focused = (nodes, text) => nodes.find((n) => n.enabled && n.focused && n.text === text)
const focus = (text) =>
  until(async () => focused(await device.asyncUi(), text), '未聚焦「' + text + '」')
let app,
  room,
  nas,
  stage = '初始化'

async function closeIme() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await back()
    await wait(500)
  }
}

async function enter() {
  stage = '配对临时房间'
  const url = app.addresses[0]
  assert.ok(url?.startsWith('http://'), '本机需要私网 IPv4 地址')
  await prepareTvPairing(device, { televisionImage: true, url, code: room.code })
  await dpad('CENTER')
  await until(() => room.state.members.length === 4, '电视未进入临时房间')
  await closeIme()
  const nav = ['共享空间', '共享记录', '屏幕共享', '音频同播', '邻享观影']
  const current = await until(
    async () => (await device.asyncUi()).find((n) => n.focused && nav.includes(n.text)),
    '配对后未聚焦电视导航',
  )
  const steps = nav.indexOf('邻享观影') - nav.indexOf(current.text)
  if (steps) await dpad(...Array(steps).fill('DOWN'))
  await focus('邻享观影')
  await dpad('CENTER')
  await focus('选择影片')
  await dpad('CENTER')
}

async function choose() {
  stage = '选择本次模拟 NAS 直链'
  // Android ListView can expose focus on the whole list. Confirm the exact row
  // twice before touching it, so a changed menu can never open a media library.
  async function directLink() {
    const nodes = await device.asyncUi()
    if (!nodes.some((n) => n.text === '选择观影片源')) return
    const rows = nodes.filter((n) => n.enabled && n.text === '输入局域网视频直链')
    if (rows.length === 1) return [rows[0].x, rows[0].y]
  }
  const [x, y] = await until(directLink, '未找到直链选项')
  assert.ok(x > 0 && x < 1920 && y > 0 && y < 1080)
  assert.deepEqual(await directLink(), [x, y], '直链选项位置变化')
  await device.input('tap', x, y)
  await until(async () => {
    const nodes = await device.asyncUi()
    return (
      nodes.some((n) => n.text === '局域网视频直链') &&
      nodes.some((n) => n.kind === 'EditText' && n.focused)
    )
  }, '未聚焦原生直链输入框')
  assert.ok(/^http:\/\/10\.0\.2\.2:\d+\/qa[0-9a-f]{10}\.mp4$/.test(nas.url))
  await device.input('text', nas.url)
  await closeIme()
  const nodes = await device.asyncUi()
  assert.ok(
    nodes.some((n) => n.kind === 'EditText' && n.text === nas.url),
    '测试地址输入有误',
  )
  await dpad('DOWN')
  if (!focused(await device.asyncUi(), '打开')) await dpad('RIGHT')
  await focus('打开')
  await dpad('CENTER')
  const movie = await until(() => room.movie, '测试片未就绪', 36000)
  assert.ok(
    !movie.running && movie.positionMs === 0 && Math.abs(movie.durationMs - seconds * 1000) < 100,
  )
  assert.equal(movie.listeners.length, 0)
  await room.subscribe()
  return movie
}

function checkRun(run, paused = false) {
  const movie = room.movie
  assert.ok(
    movie && movie.running === !paused && movie.id === run.id && movie.ownerId === run.ownerId,
    '合成片播放状态或片源改变',
  )
  assert.equal(movie.epoch, run.epoch, '方向键或切换画面意外触发跳转')
  assert.equal(movie.anchorMs, run.anchorMs, '开播时间改变')
  assert.equal(movie.positionMs, run.positionMs, '起播位置改变')
  assert.equal(room.state.members.length, 4)
  assert.equal(movie.listeners.length, 2)
  assert.ok(movie.listeners.every((l) => l.id !== movie.ownerId && !l.hold))
}

async function play(movie) {
  stage = '遥控器播放'
  await focus('播放影片')
  await dpad('CENTER')
  const run = await until(() => room.movie?.running && room.movie, '未开始放映')
  assert.ok(run.id === movie.id && run.epoch > movie.epoch && run.positionMs === movie.positionMs)
  await wait(Math.max(0, run.anchorMs + 1800 - Date.now()))
  await focus('暂停影片')
  checkRun(run)
  assert.ok(nas.check() >= 3)
  return run
}

async function capture(run, paused = false) {
  checkRun(run, paused)
  // mCurrentFocus belongs to the display section on recent Android versions.
  const windows = await device.inspect('window')
  assert.ok(
    /mCurrentFocus=Window\{[^\n]* lan\.nearcast\.tv\/lan\.nearcast\.TvRoomActivity[\s}]/.test(windows),
    '前台不是测试电视播放器，停止取样',
  )
  checkRun(run, paused)
  // The common guarded ADB helper returns UTF-8. Use the same fixed target
  // asynchronously for binary PNGs, keeping the room and NAS responsive.
  const { stdout } = await promisify(execFile)(
    'adb',
    ['-P', '5078', '-s', 'emulator-5682', 'exec-out', 'screencap', '-p'],
    { encoding: 'buffer', windowsHide: true, timeout: 8000, maxBuffer: 12 * 1024 * 1024 },
  ).catch(() => {
    throw Error('无法读取电视合成帧')
  })
  checkRun(run, paused)
  const { width, height, data } = PNG.sync.read(stdout)
  assert.equal(width, 1920)
  assert.equal(height, 1080)
  return data
}

// Project saturated testsrc2 pixels onto each axis. Isolated UI icons don't
// contribute enough samples to establish an edge. All bounds are physical px.
function measure(data, mode, control) {
  const columns = new Uint16Array(1920)
  const rows = new Uint16Array(1080)
  const colors = Array(8).fill(0)
  let rail = 0,
    guide = 0,
    spills = 0,
    mint = 0
  for (let y = 0; y < 1080; y += 4) {
    for (let x = 0; x < 1920; x += 4) {
      const i = (y * 1920 + x) * 4
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2]
      // The TV rail and guide are #0b2521. Check for both bars and black overlays.
      if (Math.abs(r - 11) < 10 && Math.abs(g - 37) < 10 && Math.abs(b - 33) < 10) {
        if (x < 360) rail++
        if (x >= 380 && y >= 988) guide++
      }
      if (
        control &&
        Math.abs(x - control.x) < 54 &&
        Math.abs(y - control.y) < 22 &&
        g > 200 &&
        r > 130 &&
        g - r > 18 &&
        b > 160
      )
        mint++
      if (Math.max(r, g, b) < 165 || Math.max(r, g, b) - Math.min(r, g, b) < 150) continue
      columns[x]++
      rows[y]++
      colors[Number(r > 125) + 2 * Number(g > 125) + 4 * Number(b > 125)]++
      if (x < 360 || y >= 988) spills++
    }
  }
  const stripe = (count) => count >= 16
  const left = columns.findIndex(stripe),
    right = columns.findLastIndex(stripe) + 4
  const top = rows.findIndex(stripe),
    bottom = rows.findLastIndex(stripe) + 4
  const width = right - left,
    height = bottom - top
  const samples = (width * height) / 16
  const bands = colors.slice(1, 7)
  const colored = bands.reduce((a, b) => a + b, 0)
  console.log(stage, { left, top, width, height, bands, colored, rail, guide, spills, mint })
  assert.ok(left >= 0 && top >= 0 && colored > samples * 0.3, '未显示足够的彩色画面')
  assert.ok(
    bands.every((n) => n > samples * 0.01),
    '缺少测试片色带',
  )
  if (mode === 'full') {
    assert.ok(left < 60 && top < 60 && right > 1860 && bottom > 1040, '控件隐藏后画面未铺满')
  } else {
    assert.ok(mint > 40 && bottom < control.y - 65, '播放按钮不可见或画面遮挡进度条')
    if (mode === 'wake') {
      assert.ok(top < 60 && width > 1300 && height > 720 && bottom < 950, '唤醒后画面未让出控制栏')
    } else {
      assert.ok(
        left >= 360 && right < 1400 && width > 640 && height > 330 && bottom < 980,
        '内嵌位置异常',
      )
      assert.ok(rail > 10000 && guide > 6000 && spills < 30, '画面覆盖左侧导航或底部提示栏')
    }
  }
  return { left, top, right, bottom }
}

// Ignore clocks, focus rings and the outer edges when testing for a frozen frame.
async function motion(run, mode, control) {
  const first = await capture(run)
  const box = measure(first, mode, control)
  await wait(670)
  const second = await capture(run)
  const next = measure(second, mode, control)
  for (const edge of Object.keys(box)) assert.ok(Math.abs(box[edge] - next[edge]) < 20, '画面边界抖动')
  let changed = 0,
    samples = 0
  for (let y = box.top + 24; y < box.bottom - 24; y += 4) {
    for (let x = box.left + 24; x < box.right - 24; x += 4) {
      const i = (y * 1920 + x) * 4
      samples++
      if (
        Math.abs(first[i] - second[i]) +
          Math.abs(first[i + 1] - second[i + 1]) +
          Math.abs(first[i + 2] - second[i + 2]) >
        90
      )
        changed++
    }
  }
  console.log(stage, { changed, samples })
  assert.ok(changed / samples > 0.002, '测试片有色带但画面没有持续更新')
}

async function controls(run, previous = -1) {
  const before = Date.now()
  const nodes = await device.asyncUi()
  checkRun(run)
  const button = focused(nodes, '暂停影片')
  const times = nodes.filter((n) => /^\d\d:\d\d$/.test(n.text) && n.x > 0 && n.y > 0)
  const elapsed = button && times.find((n) => n.x < button.x && n.y < button.y && n.y > button.y - 155)
  const [mm, ss] = (elapsed?.text ?? '').split(':').map(Number)
  const position = mm * 60 + ss
  const at = (t) => (run.positionMs + t - run.anchorMs) / 1000
  console.log(stage, {
    focus: button && [button.x, button.y],
    timeLabels: times.map((n) => [n.x, n.y]),
    position,
    expected: [at(before), at(Date.now())],
    epoch: run.epoch,
  })
  assert.ok(button, '遥控焦点未停留在暂停影片')
  assert.ok(
    position > previous && position >= at(before) - 2 && position <= at(Date.now()) + 1,
    '屏幕进度未按播放时钟前进',
  )
  return { button, position }
}

async function still(run) {
  async function visible(mode) {
    const control = await focus('播放影片')
    await wait(700)
    const data = await capture(run, true)
    const box = measure(data, mode, control)
    return { data, box }
  }
  stage = '暂停时内嵌画面'
  const previous = await visible('inline')
  await dpad('RIGHT', 'RIGHT')
  await focus('切换全屏')
  await dpad('CENTER')
  stage = '暂停时全屏画面与控制栏'
  await visible('wake')
  await back()
  stage = '暂停时从全屏返回'
  const current = await visible('inline')
  assert.deepEqual(current.box, previous.box, '返回后原位置未恢复')
  const { left, top, right, bottom } = current.box
  let changed = 0,
    tested = 0
  for (let y = top + 24; y < bottom - 24; y += 4) {
    for (let x = left + 24; x < right - 24; x += 4) {
      const i = (y * 1920 + x) * 4
      if (
        Math.abs(previous.data[i] - current.data[i]) +
          Math.abs(previous.data[i + 1] - current.data[i + 1]) +
          Math.abs(previous.data[i + 2] - current.data[i + 2]) >
        90
      )
        changed++
      tested++
    }
  }
  assert.ok(changed / tested < 0.002, '切换窗口期间静帧发生变化 ' + JSON.stringify({ changed, tested }))
  console.log('PASS · 暂停时全屏和返回，原位置与静帧保留', { changed, tested })
}

async function exercise(movie) {
  const run = await play(movie)
  stage = '初次内嵌'
  const initial = await controls(run)
  await motion(run, 'inline', initial.button)
  stage = '全屏隐藏控件'
  await dpad('RIGHT', 'RIGHT')
  await focus('切换全屏')
  await dpad('CENTER')
  await wait(4300)
  await motion(run, 'full')
  stage = '右键唤醒全屏控件'
  await dpad('RIGHT')
  await wait(350)
  // The transport hides again after 3.6s. Inspect focus and pixels concurrently.
  const [awake, frame] = await Promise.all([controls(run, initial.position), capture(run)])
  measure(frame, 'wake', awake.button)
  stage = '返回内嵌'
  await back()
  await wait(500)
  const restored = await controls(run, awake.position)
  await motion(run, 'inline', restored.button)
  checkRun(run)
  console.log('PASS · 内嵌、全屏、方向键唤醒和返回，画面持续变化且进度未跳转')

  stage = '暂停、前进十秒、恢复'
  await dpad('CENTER')
  const paused = await until(() => room.movie && !room.movie.running && room.movie, '未暂停')
  assert.ok(paused.epoch > run.epoch && paused.positionMs >= restored.position * 1000)
  await still(paused)
  stage = '暂停后前进十秒'
  await focus('播放影片')
  await dpad('RIGHT')
  await focus('前进 10 秒')
  await dpad('CENTER')
  const seek = await until(() => room.movie?.epoch > paused.epoch && room.movie, '定位未确认')
  assert.ok(!seek.running && seek.id === paused.id)
  assert.equal(seek.positionMs, paused.positionMs + 10000)
  if (!focused(await device.asyncUi(), '播放影片')) await dpad('LEFT')
  const resumed = await play(seek)
  stage = '定位恢复后的内嵌'
  const playing = await controls(resumed, restored.position + 10)
  await motion(resumed, 'inline', playing.button)

  stage = '结束放映'
  await dpad('UP', 'UP')
  await focus('结束观影')
  await dpad('CENTER')
  await focus('继续观影')
  stage = '结束确认框不被视频覆盖'
  const overlay = await capture(resumed)
  let leaked = 0
  for (let i = 0; i < overlay.length; i += 16) {
    const r = overlay[i],
      g = overlay[i + 1],
      b = overlay[i + 2]
    if (Math.max(r, g, b) > 195 && Math.max(r, g, b) - Math.min(r, g, b) > 170) leaked++
  }
  assert.ok(leaked < 800, '确认框后仍有大面积未遮挡的合成色带 ' + leaked)
  console.log('PASS · 确认框未被画面覆盖', { leaked })
  await dpad('RIGHT')
  await focus('确认结束')
  await dpad('CENTER')
  await until(() => !room.movie, '未结束放映')
  console.log('PASS · 暂停、定位、恢复画面与退出', { ranges: nas.check(), packets: room.counts })
}

try {
  await device.install()
  nas = await startNas({ alternating: true, hd })
  app = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    staticRoot: resolve('artifacts/native-0.7/dist'),
  })
  room = await softwareRoom(app, nas.file)
  await enter()
  await exercise(await choose())
} catch (error) {
  console.error('失败阶段', stage)
  // Never print the hierarchy, command arguments, room code or an input value.
  if (room) {
    console.error(await tvDiagnostics(device).catch(() => '无法获取电视统计'))
    const nodes = await device.asyncUi().catch(() => [])
    console.error('观影进度', {
      epoch: room.movie?.epoch,
      positionMs: room.movie?.positionMs,
      running: room.movie?.running,
      packets: room.counts,
      audioTiming: room.timing,
      nasTiming: nas?.timing,
    })
    console.error(
      '播放器提示',
      nodes
        .map((n) => n.text)
        .filter(
          (s) =>
            /^(预读|画面持续|片源读取|本机无法|左右声道有|没有可用|上次播放|观影已切换|画面已中断)/.test(
              s,
            ) && !/[/:]/.test(s),
        )
        .map((s) => s.slice(0, 65)),
    )
    const labels = [
      '邻享观影',
      '选择影片',
      '播放影片',
      '暂停影片',
      '切换全屏',
      '前进 10 秒',
      '结束观影',
      '打开',
    ]
    console.error(
      '遥控器控件',
      nodes.filter((n) => labels.includes(n.text)).map((n) => [n.text, n.focused, n.enabled, n.x, n.y]),
    )
  }
  if (error.cmd) throw Error('测试命令失败，退出码 ' + error.code)
  throw error
} finally {
  room?.close()
  try {
    device.forceStop()
  } finally {
    await Promise.all([app?.close(), nas?.close()])
  }
}
