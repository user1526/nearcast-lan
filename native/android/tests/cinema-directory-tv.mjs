// node native/android/tests/cinema-directory-tv.mjs --qa --tv-image [--dav | --dlna]
// The only media is a generated test pattern served by the private loopback NAS.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { directoryNas } from './cinema-inputs-fixture.mjs'
import { prepareTvPairing } from './receiver-connect.mjs'
import { emulator, until } from './receiver-emulator.mjs'

const args = process.argv.slice(2)
assert.ok(
  args.includes('--qa') &&
    args.includes('--tv-image') &&
    args.every((arg) => ['--qa', '--tv-image', '--dav', '--dlna'].includes(arg)),
  '必须指定 --qa --tv-image，可选 --dav 或 --dlna，禁止指定其他设备、房间或地址',
)
const modes = ['dav', 'dlna'].filter((mode) => args.includes('--' + mode))
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
process.env.NEARCAST_QA_CANDIDATE ??= '1'
const { createNearcast } = await import('../../../server/app.ts')
const { fixture, seconds, softwareRoom } = await import('./cinema-fixture.mjs')
// All device commands go through the existing -P 5078 emulator-5682 NearcastTVQA
// guard, including qemu, API 36, display dimensions, density and Leanback checks.
const device = emulator({ televisionImage: true, tv: true })
const file = 'qa' + randomBytes(4).toString('hex') + '.mp4'
const dpad = (...keys) => device.input('keyevent', ...keys.map((key) => 'KEYCODE_DPAD_' + key))
const back = () => device.input('keyevent', 'KEYCODE_BACK')
const focused = (nodes, label) => nodes.some((n) => n.focused && n.enabled && n.text === label)
const focus = (label) =>
  until(async () => focused(await device.asyncUi(), label), '未聚焦「' + label + '」')
const pickerReady = () =>
  until(
    async () => (await device.asyncUi()).some((n) => n.enabled && n.text === '选择影片'),
    '没有显示「选择影片」',
  )
let nas,
  app,
  room,
  stage = '初始化'

// The shared NAS verifies the SOAP payload, DAV depth, anonymous requests and ETag.
// Its single-pass verify() does not expect re-entry. Check this longer sequence
// separately, observing completed responses on the fixture port only.
const responses = channel('http.server.response.finish')
const requests = []
let nasPort
function record({ request, response }) {
  const socket = request?.socket
  if (!nasPort || socket?.localPort !== nasPort || socket.localAddress !== '127.0.0.1') return
  requests.push({
    method: request.method,
    path: request.url,
    status: response.statusCode,
    range: request.headers.range,
  })
}

function checkDirectory(mode, entries) {
  nas.check()
  const expected =
    mode === 'dav'
      ? ['PROPFIND /dav/ 207', ...Array(entries).fill('PROPFIND /dav/videos/ 207')]
      : ['GET /root.xml 200', ...Array(entries + 1).fill('POST /browse 200')]
  assert.deepEqual(
    requests.map((r) => [r.method, r.path, r.status].join(' ')),
    expected,
    '目录请求与遥控器操作不匹配，返回应复用上级目录',
  )
}

function checkVideo(mode, length) {
  nas.check()
  const path = (mode === 'dav' ? '/dav/videos/' : '/media/') + file
  assert.ok(
    requests.length >= 2 &&
      requests.every((r) => r.method === 'GET' && r.path === path && r.status === 206),
    '未从指定目录分段读取影片',
  )
  assert.equal(requests[0].range, 'bytes=0-262143')
  const last = Math.floor((length - 1) / 262144) * 262144
  assert.ok(
    requests.some((r) => r.range === 'bytes=' + last + '-' + (length - 1)),
    '没有验证片尾分段',
  )
  return requests.length
}

async function closeIme() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await back()
    await wait(500)
  }
}

async function enter() {
  stage = '配对本次临时房间'
  const url = app.addresses[0]
  assert.ok(url?.startsWith('http://'), '本机需要私网 IPv4 地址')
  await prepareTvPairing(device, { televisionImage: true, url, code: room.code })
  await dpad('CENTER')
  await until(() => room.state.members.length === 4, '未能进入临时房间')
  await closeIme()
  const nav = ['共享空间', '共享记录', '屏幕共享', '音频同播', '邻享观影']
  const current = await until(
    async () => (await device.asyncUi()).find((n) => n.focused && nav.includes(n.text)),
    '配对后未聚焦电视导航',
  )
  const distance = nav.indexOf('邻享观影') - nav.indexOf(current.text)
  if (distance) await dpad(...Array(distance).fill('DOWN'))
  await focus('邻享观影')
  await dpad('CENTER')
  await pickerReady()
}

async function press(label) {
  stage = label
  const landing = label === '选择影片' ? label : room.movie?.running ? '暂停影片' : '播放影片'
  const nodes = await device.asyncUi()
  if (!focused(nodes, label)) {
    if (!focused(nodes, landing)) {
      if (!focused(nodes, '邻享观影')) {
        await back()
        await focus('邻享观影')
      }
      await dpad('CENTER')
      await focus(landing)
    }
    if (label === '结束观影') await dpad('UP', 'UP')
    await focus(label)
  }
  await dpad('CENTER')
}

// Native ListView can report focus only on its parent. Read the selected bit
// from the same guarded UIAutomator snapshot before sending any confirmation.
function listSnapshot(xml, title, labels) {
  const nodes = []
  for (const [tag] of xml.matchAll(/<node [^>]+>/g)) {
    const get = (key) => tag.match(new RegExp(' ' + key + '="([^"]*)"'))?.[1]
    if (get('package') !== device.pkg) continue
    const text = get('text') || get('content-desc')
    const list = get('class')?.endsWith('ListView')
    if (text === '暂时无法浏览') throw Error('电视无法读取测试目录')
    if (!list && text !== title && !labels.includes(text)) continue
    nodes.push({
      text,
      list,
      focused: get('focused') === 'true',
      selected: get('selected') === 'true',
      enabled: get('enabled') === 'true',
      bounds: get('bounds'),
    })
  }
  if (!nodes.some((n) => n.text === title)) return
  const rows = labels.map((label) => {
    const items = nodes.filter((n) => n.text === label && n.enabled)
    if (items.length !== 1) return
    const n = items[0]
    const [l, t, r, b] = (n.bounds?.match(/-?\d+/g) ?? []).map(Number)
    if (!(l >= 0 && t >= 0 && r <= 1920 && b <= 1080 && r > l && b > t)) return
    return { ...n, l, t, r, b }
  })
  if (!rows.every(Boolean)) return
  assert.ok(
    rows.every((row, i) => !i || row.t >= rows[i - 1].b),
    '原生菜单顺序变化或选项重叠，已停止',
  )
  const picked = rows.filter((n) => n.focused || n.selected)
  assert.ok(picked.length <= 1, '菜单焦点不明确，已停止')
  return { rows, current: rows.indexOf(picked[0]), listFocused: nodes.some((n) => n.list && n.focused) }
}

async function list(title, labels) {
  // Let the local directory HTTP response finish before a synchronous ADB read.
  await wait(450)
  return until(
    () => {
      nas.check()
      return listSnapshot(device.adb('exec-out', 'uiautomator', 'dump', '/dev/tty'), title, labels)
    },
    '无法核对原生菜单「' + title + '」的全部选项',
  )
}

const sources = [
  '系统文件 · 本机或 U 盘',
  '文件管理器或网盘应用',
  '视频媒体库 · 含已扫描的 U 盘',
  '浏览 WebDAV 或 DLNA',
  '输入局域网视频直链',
]
const network = ['打开 WebDAV 文件夹', '搜索同网 DLNA 媒体服务器', '填写 DLNA 设备描述地址']
const folders = { dav: 'QA DAV', dlna: 'QA DLNA' }
const video = '视频 · ' + file

async function choose(title, labels, target) {
  const allowed = [
    '浏览 WebDAV 或 DLNA',
    '打开 WebDAV 文件夹',
    '填写 DLNA 设备描述地址',
    '文件夹 · QA DAV',
    '文件夹 · QA DLNA',
    video,
  ]
  assert.ok(allowed.includes(target) && labels.includes(target), '拒绝非测试片源')
  const index = labels.indexOf(target)
  let state = await list(title, labels)
  if (state.current >= 0 && state.current !== index) {
    const steps = index - state.current
    await dpad(...Array(Math.abs(steps)).fill(steps > 0 ? 'DOWN' : 'UP'))
    state = await list(title, labels)
  }
  if (state.current === index && (state.listFocused || state.rows[index].focused)) {
    await dpad('CENTER')
    return
  }
  if (state.current !== -1 && state.current !== index) throw Error('未聚焦指定选项，不会确认其他项目')
  if (
    labels.length === 1 &&
    state.listFocused &&
    (target === video || target.startsWith('文件夹 · QA '))
  ) {
    await dpad('CENTER')
    return
  }
  // Never infer selection from the number of key presses. If the AVD omits
  // selection metadata, require two identical, disjoint, exact-label layouts.
  const repeat = await list(title, labels)
  assert.ok(repeat.current === -1 || repeat.current === index, '菜单焦点变化，已停止选片')
  assert.deepEqual(
    repeat.rows.map((n) => n.bounds),
    state.rows.map((n) => n.bounds),
    '菜单位置不稳定',
  )
  const { l, t, r, b } = repeat.rows[index]
  assert.ok(b - t >= 32 && r - l >= 64)
  console.log('原生列表未提供行焦点，按两次核对的控件边界选择', title)
  await device.input('tap', (l + r) >> 1, (t + b) >> 1)
}

async function address(mode) {
  stage = mode + ' 手动填写测试地址'
  const title = mode === 'dav' ? 'WebDAV 文件夹' : 'DLNA 媒体服务器'
  const url = nas[mode]
  assert.equal(url, 'http://10.0.2.2:' + nasPort + (mode === 'dav' ? '/dav/' : '/root.xml'))
  await until(async () => {
    const nodes = await device.asyncUi()
    return nodes.some((n) => n.text === title) && nodes.find((n) => n.kind === 'EditText')?.focused
  }, '未进入指定协议的地址输入框')
  await device.input('text', url)
  await closeIme()
  let nodes = await device.asyncUi()
  assert.ok(nodes.find((n) => n.kind === 'EditText')?.text === url, '手填地址与本次假 NAS 不一致')
  // DAV has two additional, intentionally blank fields. Move through them by D-pad.
  for (let i = 0; i < 6 && !focused(nodes, '浏览'); i++) {
    await dpad(focused(nodes, '取消选片') || focused(nodes, '取消') ? 'RIGHT' : 'DOWN')
    nodes = await device.asyncUi()
  }
  assert.ok(focused(nodes, '浏览'), '无法通过遥控器聚焦「浏览」')
  await dpad('CENTER')
}

async function exercise(mode, length) {
  console.log('电视网络选片', mode)
  requests.length = 0
  await press('选择影片')
  stage = mode + ' 打开网络选片菜单'
  await choose('选择观影片源', sources, '浏览 WebDAV 或 DLNA')
  await choose(
    '浏览局域网视频',
    network,
    mode === 'dav' ? '打开 WebDAV 文件夹' : '填写 DLNA 设备描述地址',
  )
  await address(mode)
  const root = mode === 'dav' ? 'WebDAV 视频' : 'Nearcast QA'
  const child = folders[mode]
  const folder = '文件夹 · ' + child
  stage = mode + ' 进入子目录后返回'
  await choose(root, [folder], folder)
  await list(child, [video])
  checkDirectory(mode, 1)
  assert.ok(!room.movie)
  await back()
  await list(root, [folder])
  checkDirectory(mode, 1)
  stage = mode + ' 再次进入并选择生成视频'
  await choose(root, [folder], folder)
  await list(child, [video])
  checkDirectory(mode, 2)
  assert.ok(!room.movie)
  requests.length = 0
  await choose(child, [video], video)
  const movie = await until(
    () => {
      nas.check()
      return room.movie
    },
    '影片未预读就绪',
    36000,
  )
  assert.ok(
    !movie.running && movie.positionMs === 0 && Math.abs(movie.durationMs - seconds * 1000) < 100,
  )
  assert.deepEqual(movie.listeners, [])
  await room.subscribe()
  await press('播放影片')
  const start = await until(
    () => room.movie?.running && room.movie.epoch > movie.epoch && room.movie,
    '电视没有确认开始放映',
  )
  stage = mode + ' 核对左右声道'
  await room.verify(start.epoch)
  await press('暂停影片')
  await until(
    () =>
      room.movie && !room.movie.running && room.movie.epoch > start.epoch && room.movie.positionMs > 0,
    '电视暂停失败',
  )
  await press('结束观影')
  await focus('继续观影')
  assert.equal(room.movie?.id, movie.id)
  await dpad('RIGHT')
  await focus('确认结束')
  await dpad('CENTER')
  await until(() => !room.movie, '未能结束观影')
  await pickerReady()
  console.log('PASS ·', mode, '手填地址、目录返回和重新进入、双端声音及电视结束确认', {
    requests206: checkVideo(mode, length),
  })
}

try {
  const bytes = await fixture()
  await device.install()
  nas = await directoryNas(bytes, file)
  nasPort = Number(new URL(nas.dav).port)
  responses.subscribe(record)
  app = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    staticRoot: resolve('artifacts/native-0.7/dist'),
  })
  room = await softwareRoom(app, file)
  await enter()
  for (const mode of modes.length ? modes : ['dav', 'dlna']) await exercise(mode, bytes.length)
} catch (error) {
  console.error('电视目录测试阶段', stage)
  throw error
} finally {
  responses.unsubscribe(record)
  room?.close()
  try {
    device.forceStop()
  } finally {
    await Promise.all([app?.close(), nas?.close()])
  }
}
