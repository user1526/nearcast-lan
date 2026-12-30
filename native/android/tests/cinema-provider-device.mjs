// node native/android/tests/cinema-provider-device.mjs --qa [--tv-image] [--hold-picker] [--https]
// Disposable QA AVDs only. No external files, URLs, devices, accounts or grants.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { testHost } from './cinema-test-host.mjs'
import { provider, withProviderApk } from './fixture-apk.mjs'
import { prepareTvPairing } from './receiver-connect.mjs'
import { emulator, until } from './receiver-emulator.mjs'

const args = process.argv.slice(2)
const tv = args.includes('--tv-image')
const holdPicker = args.includes('--hold-picker')
const secure = args.includes('--https')
assert.ok(
  args[0] === '--qa' &&
    new Set(args).size === args.length &&
    args.slice(1).every((flag) => ['--tv-image', '--hold-picker', '--https'].includes(flag)),
  '仅支持 --qa [--tv-image] [--hold-picker] [--https]',
)
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
process.env.NEARCAST_QA_CANDIDATE ??= '1'
const { fixture, seconds, softwareRoom } = await import('./cinema-fixture.mjs')
// Verifies the AVD name, emulator flag, API, size, density and TV features on
// the dedicated ADB server before any installation, input or cleanup.
const device = emulator({ televisionImage: tv, tv })
const { adb, shell, input, asyncUi } = device
const dpad = (...keys) => input('keyevent', ...keys.map((key) => 'KEYCODE_DPAD_' + key))
const focused = (nodes, text) => nodes.some((n) => n.focused && n.enabled && n.text === text)
const focus = (label) => until(async () => focused(await asyncUi(), label), '未聚焦「' + label + '」')
let app, room
let softwareIds, ownerId
let fileChosen = false
let lostWhilePicking = false
let stage = '检查测试环境'

function requireAbsent() {
  assert.equal(shell('am', 'get-current-user'), '0')
  assert.equal(shell('pm', 'list', 'packages', '-u', provider), '', '测试包已存在，拒绝覆盖或卸载')
}

function ownsProvider(version) {
  assert.equal(shell('am', 'get-current-user'), '0')
  return shell('dumpsys', 'package', provider)
    .split(/\r?\n/)
    .some((line) => line.trim() === 'versionName=' + version)
}

async function dismissIme() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await input('keyevent', 'KEYCODE_BACK')
    await wait(500)
  }
}

async function enter() {
  stage = '配对临时房间'
  const url = app.addresses[0]
  const { approveTestIdentity } = app
  if (holdPicker) {
    await until(() => room.state.members.length === 3, '测试主机和左右声道未入房')
    softwareIds = room.state.members.map((m) => m.id)
  }
  if (tv) {
    await prepareTvPairing(device, { televisionImage: true, url, code: room.code, approveTestIdentity })
    await dpad('CENTER')
  } else {
    assert.match(
      shell(
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'nearcast://room?address=' + encodeURIComponent(url),
        device.pkg,
      ),
      /Status: ok/,
    )
    await device.tap('Button', '进入房间')
    if (secure) await approveTestIdentity(device)
    else await device.tap('Button', '继续连接')
    await device.tap('EditText', '')
    await input('text', room.code)
    await dismissIme()
    await device.tap('Button', '加入空间')
  }
  await until(() => room.state.members.length === 4, '未能进入本次临时房间')
  if (holdPicker) {
    ownerId = room.state.members.find((m) => !softwareIds.includes(m.id))?.id
    assert.ok(ownerId, '未能识别本次放映设备')
    observeRoom(room.movie, room.state.members)
  }
  await dismissIme()
  if (tv) {
    const nav = ['共享空间', '共享记录', '屏幕共享', '音频同播', '邻享观影']
    const current = await until(
      async () => (await asyncUi()).find((n) => n.focused && nav.includes(n.text)),
      '电视未聚焦导航栏',
    )
    const distance = nav.indexOf('邻享观影') - nav.indexOf(current.text)
    if (distance) await dpad(...Array(distance).fill('DOWN'))
    await focus('邻享观影')
    await dpad('CENTER')
  } else await press('邻享观影')
  await until(async () => (await asyncUi()).some((n) => n.text === '选择影片'), '没有进入观影页')
}

async function press(label) {
  stage = label
  if (tv) {
    const landing = label === '选择影片' ? label : room.movie?.running ? '暂停影片' : '播放影片'
    const nodes = await asyncUi()
    if (!focused(nodes, label)) {
      if (!focused(nodes, landing)) {
        if (!focused(nodes, '邻享观影')) {
          await input('keyevent', 'KEYCODE_BACK')
          await focus('邻享观影')
        }
        await dpad('CENTER')
        await focus(landing)
      }
      if (label === '结束观影') await dpad('UP', 'UP')
      await focus(label)
    }
    return dpad('CENTER')
  }
  let up = label !== '选择影片'
  for (let i = 0; i < 7; i++) {
    const button = (await asyncUi()).find(
      (n) => n.text === label && n.enabled && n.kind.endsWith('Button') && n.x > 0 && n.x < 720,
    )
    if (button && button.y > 195 && button.y < (label === '邻享观影' ? 1490 : 1260))
      return input('tap', button.x, button.y)
    if (button) up = button.y <= 195
    if (label !== '邻享观影' && i > 0) await input('swipe', 80, up ? 490 : 980, 80, up ? 980 : 490, 400)
    await wait(500)
  }
  throw Error('未找到可操作的「' + label + '」')
}

// System picker navigation needs package and resource ID, which asyncUi omits.
// Never dump the hierarchy, media labels, addresses or pairing details to logs.
function snapshot() {
  const xml = adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
  return [...xml.matchAll(/<node [^>]+>/g)].map(([tag]) => {
    const attr = (key) => tag.match(new RegExp(' ' + key + '="([^"]*)"'))?.[1] ?? ''
    const [l, t, r, b] = (attr('bounds').match(/-?\d+/g) || []).map(Number)
    return {
      pkg: attr('package'),
      text: attr('text') || attr('content-desc'),
      id: attr('resource-id').split('/').at(-1),
      kind: attr('class').split('.').at(-1),
      enabled: attr('enabled') === 'true',
      selected: attr('selected') === 'true' || attr('focused') === 'true',
      bounds: attr('bounds'),
      visible:
        l >= 0 &&
        t >= 0 &&
        r <= (tv ? 1920 : 720) &&
        b <= (tv ? 1080 : 1560) &&
        r - l >= 24 &&
        b - t >= 20,
      x: (l + r) >> 1,
      y: (t + b) >> 1,
    }
  })
}

function unique(nodes, match) {
  const targets = nodes.filter((n) => n.enabled && n.visible && match(n))
  assert.ok(targets.length <= 1, '目标选项不唯一，已停止')
  return targets[0]
}

// A stale coordinate in a system picker could select another app or file.
async function tap(node) {
  const next = unique(
    snapshot(),
    (n) => n.pkg === node.pkg && n.id === node.id && n.text === node.text && n.bounds === node.bounds,
  )
  assert.ok(next, '目标控件发生变化，未点击')
  await input('tap', next.x, next.y)
  await wait(600)
}

// Observe every state, including a publication withdrawn between UI samples.
// Only the background Android member may temporarily lose its socket.
function observeRoom(movie, members) {
  if (!fileChosen) assert.ok(!movie, '选中可定位测试片前房间已发布影片')
  if (!ownerId) return
  const ids = new Set(members.map((m) => m.id))
  assert.ok(
    members.length === ids.size &&
      ids.size === (ids.has(ownerId) ? 4 : 3) &&
      softwareIds.every((id) => ids.has(id)),
    '选片期间原房间成员身份发生变化',
  )
  if (!ids.has(ownerId)) lostWhilePicking = true
  if (movie) assert.ok(ids.size === 4 && movie.ownerId === ownerId, '原放映设备尚未恢复就发布影片')
}

async function waitInPicker(kind) {
  stage = '等待测试提供器 · ' + kind
  const start = performance.now()
  let activityId
  lostWhilePicking = room.state.members.length === 3
  // Read only. No key events, taps, wakeups or re-entry while the picker is open.
  for (const second of kind === 'pipe' ? [0, 6, 12] : [0, 6, 12, 19, 28, 35]) {
    await wait(Math.max(1, Math.ceil(start + second * 1000 - performance.now())))
    const activities = await device.inspect('activity', 'activities')
    const top =
      /(?:topResumedActivity|mResumedActivity)[^\n]*?ActivityRecord\{(\S+) u0 ([^/\s]+)\/(\S+)/.exec(
        activities,
      )
    assert.ok(
      top && top[2] === provider && ['.Picker', provider + '.Picker'].includes(top[3]),
      '尚未选择文件，测试提供器已离开前台',
    )
    activityId ??= top[1]
    assert.ok(top[1] === activityId, '等待选片期间测试提供器的活动已被替换')
    const nodes = await asyncUi()
    assert.ok(
      nodes.some((n) => n.kind === 'Button' && n.enabled && n.text === 'QA ' + kind),
      '测试提供器的目标按钮已不可用',
    )
    assert.ok(!room.movie, '等待选片期间已发布影片')
    assert.deepEqual(room.counts, [0, 0])
  }
  console.log('PASS · 测试提供器保持可操作，未发布影片或发送音频', {
    kind,
    elapsedMs: Math.floor(performance.now() - start),
    lostWhilePicking,
  })
}

// TV selection uses the D-pad. The QA provider is the only app we may launch.
async function choose(label, kind) {
  await press('选择影片')
  stage = '文件管理器或网盘应用'
  const row = await until(() => {
    const nodes = snapshot().filter((n) => n.pkg === device.pkg)
    if (nodes.some((n) => n.text === '选择观影片源'))
      return unique(nodes, (n) => n.text === '文件管理器或网盘应用')
  }, '未找到文件管理器入口')
  await tap(row)
  stage = '选择指定的测试文件提供器'
  const expected = label + ' · ' + provider
  const dialog = () => {
    const nodes = snapshot().filter((n) => n.pkg === device.pkg)
    if (nodes.some((n) => n.text === '选择文件管理器或网盘应用')) return nodes
  }
  const apps = await until(dialog, '未列出可用的选片应用')
  const locate = (nodes) => unique(nodes, (n) => n.text === expected)
  const target = locate(apps)
  assert.ok(target, '未找到本次测试提供器，未选择其他应用或文件')
  if (tv) {
    let nodes = apps
    for (let i = 0; i < 6 && !locate(nodes)?.selected; i++) {
      const current = nodes.find((n) => n.selected && n.id === target.id)
      await dpad(current && current.y > target.y ? 'UP' : 'DOWN')
      nodes = await until(dialog, '电视选片窗口已改变')
    }
    assert.ok(locate(nodes)?.selected, '遥控器未选中测试提供器')
    await dpad('CENTER')
  } else await tap(target)
  stage = '打开临时应用'
  const own = await until(() => {
    const nodes = snapshot().filter((n) => n.pkg === provider && n.kind === 'Button')
    if (unique(nodes, (n) => n.text === 'QA pipe')) return nodes
  }, '系统未打开选中的提供器')
  assert.ok(!room.movie, '选片前房间已发布影片')
  const pipe = unique(own, (n) => n.text === 'QA pipe')
  const file = unique(own, (n) => n.text === 'QA file')
  assert.equal(!!file, kind === 'file', '未核实提供器曾打开本次测试管道')
  if (holdPicker) await waitInPicker(kind)
  stage = '返回测试 ' + kind
  fileChosen = kind === 'file'
  await tap(kind === 'pipe' ? pipe : file)
  console.log('PASS · ACTION_GET_CONTENT', kind, tv ? '遥控选择' : '触屏选择')
}

async function exercise(label) {
  await choose(label, 'pipe')
  stage = '拒绝不可定位的管道'
  await until(
    async () => {
      const nodes = await asyncUi()
      assert.ok(!room.movie, '不可定位的管道被发布到了房间')
      return nodes.some((n) => n.text.includes('片源无法提前读取'))
    },
    '没有明确提示无法提前读取',
    26000,
  )
  assert.deepEqual(room.counts, [0, 0])
  await choose(label, 'file')
  stage = '验证文件片段预读'
  const movie = await until(() => room.movie, '可定位的文件未能预读', 36000)
  if (holdPicker) {
    observeRoom(movie, room.state.members)
    assert.deepEqual(room.counts, [0, 0])
    console.log('PASS · 原四个成员及放映设备身份一致，等待手动开播')
  }
  assert.ok(
    !movie.running && movie.positionMs === 0 && Math.abs(movie.durationMs - seconds * 1000) < 100,
  )
  assert.deepEqual(movie.listeners, [])
  await room.subscribe()
  await press('播放影片')
  const start = await until(
    () => room.movie?.running && room.movie.epoch > movie.epoch && room.movie,
    '未确认开始放映',
  )
  assert.equal(start.id, movie.id)
  stage = '核对双端连续声音'
  await room.verify(start.epoch)
  await press('结束观影')
  if (tv) {
    await focus('继续观影')
    await dpad('RIGHT')
    await focus('确认结束')
    await dpad('CENTER')
  }
  await until(() => !room.movie, '未确认放映结束')
  console.log('PASS · 拒绝不可定位管道，可定位片段预读、开播、左右声道及结束')
}

requireAbsent()
await withProviderApk(await fixture(), async ({ apk, version, label, file }) => {
  stage = '安装测试提供器'
  requireAbsent()
  let started = false
  try {
    assert.match(adb('install', '--no-incremental', '--user', '0', apk), /Success/)
    assert.ok(ownsProvider(version), '无法确认本次测试提供器')
    stage = '启动 0.7.0 测试房间'
    await device.install()
    started = true
    app = await testHost(secure)
    room = await softwareRoom(app, file, { onMovie: holdPicker ? observeRoom : undefined })
    await enter()
    await exercise(label)
  } catch (error) {
    console.error('文件管理器选片测试停止于', stage)
    throw error
  } finally {
    try {
      room?.close()
      if (started) device.forceStop()
    } finally {
      try {
        // Also handles an install whose ADB client timed out after committing.
        // Never uninstall a package with a different per-run identity.
        if (ownsProvider(version)) {
          assert.match(adb('uninstall', provider), /Success/)
          requireAbsent()
          console.log('PASS · 已卸载本次临时提供器及内置样片')
        }
      } finally {
        await app?.close()
      }
    }
  }
})
