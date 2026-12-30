// node native/android/tests/cinema-library-device.mjs --qa --tv-image [--allow-test-library]
// Only the disposable NearcastTVQA AVD. No external file, URL, device or room arguments.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'
import { prepareTvPairing } from './receiver-connect.mjs'

const args = process.argv.slice(2)
const allowAll = args.length === 3 && args[2] === '--allow-test-library'
assert.ok(
  args[0] === '--qa' && args[1] === '--tv-image' && (args.length === 2 || allowAll),
  '仅支持 --qa --tv-image [--allow-test-library]，禁止指定设备、地址、房间或文件',
)
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
process.env.NEARCAST_QA_CANDIDATE ??= '1'
const { createNearcast } = await import('../../../server/app.ts')
const { fixture, seconds, softwareRoom } = await import('./cinema-fixture.mjs')
// Checks -P 5078, emulator-5682, AVD name, qemu, API 36, size, density and Leanback.
const device = emulator({ televisionImage: true, tv: true })
assert.equal(device.shell('am', 'get-current-user'), '0')
const file = 'qa' + randomBytes(10).toString('hex') + '.mp4'
const dir = '/storage/emulated/0/Movies/NearcastQA' + randomBytes(10).toString('hex')
const path = dir + '/' + file
assert.match(path, /^\/storage\/emulated\/0\/Movies\/NearcastQA[0-9a-f]{20}\/qa[0-9a-f]{20}\.mp4$/)
let ownsDirectory = false
let app, room
let stage = '准备测试'

// Never enumerate storage or scan a directory. Both the broadcast and the
// MediaStore query are scoped to this invocation's single, generated file.
function scan() {
  assert.ok(
    device
      .shell(
        'am',
        'broadcast',
        '-a',
        'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
        '-d',
        'file://' + path,
      )
      .includes('Broadcast completed'),
    '系统未接收测试片扫描请求',
  )
}

function indexedSize() {
  const result = device.shell(
    'content',
    'query',
    '--uri',
    'content://media/external/video/media',
    '--projection',
    '_id:_size',
    '--where',
    `"_data='${path}'"`,
  )
  if (/^No result found\.?$/i.test(result)) return null
  const row = /^Row: 0 _id=\d+, _size=(\d+|NULL)$/i.exec(result)
  assert.ok(row, '无法核对本次测试片的唯一 MediaStore 记录')
  return Number(row[1])
}

async function stageMedia(bytes) {
  stage = '复制合成视频并核对 MediaStore 索引'
  const temp = await mkdtemp(join(tmpdir(), 'nearcast-qa-library-'))
  const local = join(temp, file)
  try {
    await writeFile(local, bytes, { flag: 'wx' })
    // No -p. A pre-existing directory must never trigger a push or cleanup.
    assert.equal(device.shell('mkdir', dir), '')
    ownsDirectory = true
    device.adb('push', local, path)
    assert.equal(device.shell('stat', '-c', '%s', path), String(bytes.length))
    scan()
    await until(() => indexedSize() === bytes.length, '系统没有索引本次生成的测试片')
    console.log('PASS · MediaStore 已索引合成视频，字节数一致')
  } finally {
    await rm(local, { force: true })
    await rmdir(temp)
  }
}

async function cleanupMedia() {
  if (!ownsDirectory) return
  device.shell('rm', '-f', path)
  device.shell('rmdir', dir)
  scan()
  await until(() => indexedSize() === null, '测试片已删除，但 MediaStore 索引尚未清除')
  console.log('PASS · 已移除本轮测试文件、空目录和索引')
}

const dpad = (...keys) => device.input('keyevent', ...keys.map((key) => 'KEYCODE_DPAD_' + key))
const back = () => device.input('keyevent', 'KEYCODE_BACK')
const focused = (nodes, label) => nodes.some((n) => n.focused && n.enabled && n.text === label)
const focus = (label) =>
  until(async () => focused(await device.asyncUi(), label), '遥控器未聚焦「' + label + '」')
const pickerReady = () =>
  until(
    async () => (await device.asyncUi()).some((n) => n.enabled && n.text === '选择影片'),
    '没有显示「选择影片」',
  )

async function enter() {
  stage = '配对本轮临时房间'
  const url = app.addresses[0]
  assert.ok(url?.startsWith('http://'), '本机需要私网 IPv4 地址')
  await prepareTvPairing(device, { televisionImage: true, url, code: room.code })
  await dpad('CENTER')
  await until(() => room.state.members.length === 4, '未能进入临时房间')
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await back()
    await wait(500)
  }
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

// The common UI helper omits package, row selection and resource ID. Read them
// only before streaming, and never print a UI dump, filenames or room details.
function snapshot() {
  const xml = device.adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
  return [...xml.matchAll(/<node [^>]+>/g)].map(([tag]) => {
    const attr = (key) => tag.match(new RegExp(' ' + key + '="([^"]*)"'))?.[1] ?? ''
    const [l, t, r, b] = (attr('bounds').match(/-?\d+/g) || []).map(Number)
    return {
      pkg: attr('package'),
      text: attr('text') || attr('content-desc'),
      id: attr('resource-id').split('/').at(-1),
      kind: attr('class').split('.').at(-1),
      selected: attr('selected') === 'true',
      focused: attr('focused') === 'true',
      enabled: attr('enabled') === 'true',
      bounds: attr('bounds'),
      top: t,
      bottom: b,
      x: (l + r) >> 1,
      y: (t + b) >> 1,
      visible: l >= 0 && t >= 0 && r <= 1920 && b <= 1080 && r - l >= 32 && b - t >= 24,
    }
  })
}

function target(nodes, match) {
  const rows = nodes.filter((n) => n.enabled && n.visible && match(n))
  assert.ok(rows.length <= 1, '目标控件不唯一，已停止')
  return rows[0]
}

// Fall back to the exact label's center only if two independent UI snapshots
// agree. Never infer the selected item from key counts or thumbnail position.
async function activate(first, locate, verify) {
  const next = locate(snapshot())
  assert.ok(
    next &&
      first.pkg === next.pkg &&
      first.text === next.text &&
      first.id === next.id &&
      first.bounds === next.bounds,
    '目标控件发生变化，已停止',
  )
  if (verify) await verify(next)
  if (next.focused) await dpad('CENTER')
  else await device.input('tap', next.x, next.y)
  await wait(500)
}

const source = '视频媒体库 · 含已扫描的 U 盘'
const menu = [
  '系统文件 · 本机或 U 盘',
  '文件管理器或网盘应用',
  source,
  '浏览 WebDAV 或 DLNA',
  '输入局域网视频直链',
]
const page = '视频媒体库 · 第 1 页'
const limited = page + ' · 仅限已选视频'
const manage = '管理可访问的视频'

async function selectRow(title, labels, label) {
  assert.ok(label === source || label === file)
  const read = (nodes) => {
    const own = nodes.filter((n) => n.pkg === device.pkg)
    if (!own.some((n) => n.text === title)) return
    const rows = labels.map((text) => target(own, (n) => n.text === text))
    if (!rows.every(Boolean)) return
    assert.ok(
      rows.every((n, i) => !i || rows[i - 1].bottom <= n.top),
      '原生选项顺序异常',
    )
    const selected = rows.filter((n) => n.focused || n.selected)
    assert.ok(selected.length <= 1, '无法确定当前焦点')
    return {
      row: rows[labels.indexOf(label)],
      current: rows.indexOf(selected[0]),
      listFocused: own.some((n) => n.kind.endsWith('ListView') && n.focused),
    }
  }
  const index = labels.indexOf(label)
  const current = () => until(() => read(snapshot()), '未找到本轮测试的原生选项')
  let state = await current()
  if (state.current >= 0 && state.current !== index && state.listFocused) {
    const steps = index - state.current
    await dpad(...Array(Math.abs(steps)).fill(steps > 0 ? 'DOWN' : 'UP'))
    state = await current()
  }
  if (state.current === index && (state.listFocused || state.row.focused)) return dpad('CENTER')
  await activate(state.row, (nodes) => read(nodes)?.row)
}

const controller = /^com\.(?:google\.)?android\.permissioncontroller$/
const picker = /^com\.(?:google\.)?android\.(?:providers\.media\.module|photopicker)$/
async function verifyPrompt(node) {
  const report = await device.inspect('activity', 'activities')
  const top =
    /(?:topResumedActivity|mResumedActivity)[^\n]*?ActivityRecord\{(\S+) u0 ([^/\s]+)\/(\S+)/.exec(
      report,
    )
  assert.ok(
    top && top[2] === node.pkg && top[3].endsWith('GrantPermissionsActivity'),
    '前台不是受信任的系统权限窗口',
  )
  const activity = report
    .split(/\* Hist\s*#\d+:\s*ActivityRecord\{/)
    .find((part) => part.startsWith(top[1] + ' '))
  assert.ok(activity, '无法定位前台权限窗口的活动记录')
  assert.ok(
    /\blaunchedFromPackage=lan\.nearcast\.tv(?:\s|$)/.test(activity),
    '无法确认本次权限请求来自邻享电视',
  )
  assert.ok(
    /\bact=android\.content\.pm\.action\.REQUEST_PERMISSIONS(?:\s|$)/.test(activity),
    '无法核对系统运行时权限请求',
  )
}

function permission(nodes) {
  const system = nodes.filter((n) => controller.test(n.pkg))
  if (!system.length) return
  const prompt = system.map((n) => n.text).join(' ')
  assert.ok(
    prompt.includes('邻享电视') && /videos?|视频/i.test(prompt),
    '系统提示未明确指向邻享电视的视频权限',
  )
  const option = (re) => target(system, (n) => re.test(n.text.trim()))
  const once = option(/^(Only this time|Just this once|仅本次|仅此一次|仅限本次)$/i)
  const partial = option(
    /^(Select (?:photos and )?videos?|Allow limited access|选择(?:照片和)?视频|允许部分访问|仅允许访问所选视频)$/i,
  )
  const full = option(/^(Allow(?: all(?: access)?)?|允许(?:所有|全部|访问所有视频|访问全部视频)?)$/i)
  if (once) return { node: once, mode: '仅本次' }
  if (allowAll && full) return { node: full, mode: '专用测试机完整授权' }
  if (partial) return { node: partial, mode: '仅所选视频' }
  if (full)
    throw Error('此电视仅提供完整授权，未点击。如确认是空白测试机，请显式指定 --allow-test-library')
  throw Error('未识别安全的视频授权选项，已停止')
}

async function openLibrary() {
  await press('选择影片')
  stage = '选择视频媒体库'
  await selectRow('选择观影片源', menu, source)
  stage = '确认视频访问权限及测试片'
  let requested = false,
    managed = false,
    picked = false,
    confirmed = false
  const title = await until(
    async () => {
      const nodes = snapshot()
      const own = nodes.filter((n) => n.pkg === device.pkg)
      const heading = own.find((n) => n.text === page || n.text === limited)
      if (heading && own.some((n) => n.text === file)) return heading.text
      if (own.some((n) => n.text === '暂时无法选择')) throw Error('电视未能读取视频媒体库')
      const manager = (list) => {
        const limitedView = list.some(
          (n) =>
            n.pkg === device.pkg &&
            (n.text === limited || n.text === '当前仅可访问已选视频，暂时没有可读取的视频。'),
        )
        if (limitedView) return target(list, (n) => n.pkg === device.pkg && n.text === manage)
      }
      const access = manager(nodes)
      if (!managed && access) {
        managed = true
        await activate(access, manager)
        return
      }
      const choice = permission(nodes)
      if (choice) {
        assert.ok(!requested, '系统再次请求权限，已停止')
        requested = true
        await activate(choice.node, (list) => permission(list)?.node, verifyPrompt)
        console.log('电视系统权限', choice.mode)
        return
      }
      if (nodes.some((n) => picker.test(n.pkg))) {
        assert.ok(requested || managed, '系统选片窗口来源不明确')
        const locate = (list) =>
          target(
            list,
            (n) =>
              picker.test(n.pkg) &&
              (!picked
                ? n.text === file
                : /^(Add|Select|Done|添加|选择|完成)\s*[(（]1[)）]$/i.test(n.text)),
          )
        const row = locate(nodes)
        assert.ok(row && !confirmed, '系统选择器无法核对唯一测试片或单项确认，未猜测缩略图')
        await activate(row, locate)
        if (picked) confirmed = true
        else picked = true
      }
    },
    '媒体库首页未显示本轮测试片，未选择其他文件',
    35000,
  )
  assert.ok(!room.movie, '在选片前房间已发布影片')
  await selectRow(title, title === limited ? [manage, file] : [file], file)
  console.log('PASS · 从原生 MediaStore 列表选择本轮视频', title)
}

async function exercise() {
  await openLibrary()
  stage = '验证影片预读'
  const movie = await until(() => room.movie, '影片未预读就绪', 36000)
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
  assert.equal(start.id, movie.id)
  stage = '核对左右软件端连续声音'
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
  console.log('PASS · 电视视频媒体库、左右软件端收声、暂停及确认结束')
}

try {
  const bytes = await fixture()
  await device.install()
  await stageMedia(bytes)
  app = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    staticRoot: resolve('artifacts/native-0.7/dist'),
  })
  room = await softwareRoom(app, file)
  await enter()
  await exercise()
} catch (error) {
  console.error('电视媒体库测试停止于', stage)
  throw error
} finally {
  room?.close()
  try {
    device.forceStop()
  } finally {
    try {
      await cleanupMedia()
    } finally {
      await app?.close()
    }
  }
}
