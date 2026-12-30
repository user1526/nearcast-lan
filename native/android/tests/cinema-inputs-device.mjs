// node native/android/tests/cinema-inputs-device.mjs --qa [--dav] [--dlna] [--local]
// node native/android/tests/cinema-inputs-device.mjs --qa --dav-login
// node native/android/tests/cinema-inputs-device.mjs --qa --hold-picker [--https [--packaged] [--remember]]
// With no selectors, run all three in order. Only the local case copies a generated file to the AVD.
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { mkdtemp, rm, rmdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'
import { directoryNas } from './cinema-inputs-fixture.mjs'
import { testHost } from './cinema-test-host.mjs'

const args = process.argv.slice(2)
const modes = ['dav', 'dlna', 'local']
const reference = args.includes('--reference')
const login = args.includes('--dav-login')
const slowPick = args.includes('--hold-picker')
const secure = args.includes('--https')
const packaged = args.includes('--packaged')
const renew = args.includes('--remember')
assert.ok(
  args.includes('--qa') &&
    (slowPick
      ? args.length === 2 + Number(secure) + Number(packaged) + Number(renew) &&
        (!(packaged || renew) || secure)
      : reference || login
        ? args.length === 2
        : args.every((arg) => ['--qa', '--dav', '--dlna', '--local'].includes(arg))),
  '仅支持 --qa [--dav] [--dlna] [--local]、--qa --dav-login、--qa --hold-picker [--https [--packaged] [--remember]] 或 --qa --reference，禁止指定其他设备、文件或房间',
)
const selected = login ? ['dav'] : modes.filter((mode) => args.includes('--' + mode))
const run = reference || slowPick ? ['local'] : selected.length ? selected : modes
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
process.env.NEARCAST_QA_CANDIDATE ??= '1'
const { fixture, seconds, softwareRoom } = await import('./cinema-fixture.mjs')
// The common guard checks -P 5078, emulator-5680, NearcastQA, qemu, API 35,
// display dimensions and density before any installation, input or file access.
const device = emulator({ televisionImage: false, tv: false })
const file = 'qa' + randomBytes(4).toString('hex') + '.mp4'
const davLogin = login
  ? { user: 'qa' + randomBytes(4).toString('hex'), password: randomBytes(5).toString('hex') }
  : null
let app, room, nas, local
let pickingSince, pickerPeers, softwareIds
let lostWhilePicking = false
let stage = '准备测试'

async function dismissIme() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await device.input('keyevent', 'KEYCODE_BACK')
    await wait(500)
  }
}

async function ui() {
  nas?.check()
  const nodes = await device.asyncUi()
  if (nodes.some((n) => n.text === '暂时无法浏览')) throw Error('原生目录读取失败')
  return nodes
}

async function tap(node) {
  assert.ok(node?.enabled && node.x > 0 && node.x < 720 && node.y > 0 && node.y < 1500, '控件不可见')
  await device.input('tap', node.x, node.y)
  await wait(500)
}

async function row(label) {
  stage = label === '视频 · ' + file ? '选择测试片' : label
  const target = await until(
    async () => (await ui()).find((n) => n.text === label && n.enabled && n.x > 0 && n.y > 0),
    '原生选片未显示「' + stage + '」',
  )
  await tap(target)
}

async function press(label) {
  stage = label
  let up = label !== '选择影片'
  for (let i = 0; i < 7; i++) {
    const target = (await ui()).find(
      (n) => n.text === label && n.enabled && n.kind.endsWith('Button') && n.x > 0,
    )
    if (target && target.y > 195 && target.y < (label === '邻享观影' ? 1490 : 1260)) return tap(target)
    if (target) up = target.y <= 195
    if (label !== '邻享观影' && i > 0)
      await device.input('swipe', 80, up ? 490 : 980, 80, up ? 980 : 490, 400)
    await wait(500)
  }
  throw Error('未找到可操作的「' + label + '」')
}

async function enter() {
  stage = '配对临时房间'
  const url = app.addresses[0]
  if (slowPick) {
    softwareIds = room.state.members.map((m) => m.id)
    assert.equal(softwareIds.length, 3)
  }
  assert.ok(url?.startsWith(secure ? 'https://' : 'http://'), '临时房间需要本机私网 IPv4')
  assert.match(
    device.shell(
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
  if (secure) await app.approveTestIdentity(device)
  else await device.tap('Button', '继续连接')
  if (renew) await device.tap('CheckBox', '记住此设备', (n) => !n.checked)
  await device.tap('EditText', '')
  await device.input('text', room.code)
  await dismissIme()
  await device.tap('Button', '加入空间')
  await until(() => room.state.members.length === 4, '未能进入临时房间')
  await dismissIme()
  await press('邻享观影')
}

async function fillDavLogin(url) {
  async function fields() {
    const nodes = await ui()
    const edits = nodes.filter((n) => n.enabled && n.kind === 'EditText').sort((a, b) => a.y - b.y)
    assert.ok(
      nodes.some((n) => n.text === 'WebDAV 文件夹') &&
        edits.length === 3 &&
        edits[0].text === url &&
        edits[0].y < edits[1].y &&
        edits[1].y < edits[2].y,
    )
    return edits
  }

  // The focused field may lose its hint. Verify the form and focus again with
  // the keyboard dismissed. Never report adb errors containing input arguments.
  try {
    for (const index of [1, 2]) {
      stage = index === 1 ? '填写 WebDAV 临时用户名' : '填写 WebDAV 临时密码'
      const edits = await fields()
      if (index === 2) assert.ok(edits[1].text === davLogin.user)
      await tap(edits[index])
      await dismissIme()
      assert.ok((await fields())[index].focused)
      await device.input('text', index === 1 ? davLogin.user : davLogin.password)
      await dismissIme()
    }
    await row('浏览')
  } catch {
    throw Error('无法在本次 WebDAV 表单中填写并提交临时凭证')
  }
}

async function network(mode) {
  await row('浏览 WebDAV 或 DLNA')
  stage = '明确选择目录协议'
  // No directional keys or guessed coordinates on this menu. Never select the
  // middle row, which would send a real SSDP discovery packet.
  const menu = await until(async () => {
    const nodes = await ui()
    const rows = ['打开 WebDAV 文件夹', '搜索同网 DLNA 媒体服务器', '填写 DLNA 设备描述地址'].map(
      (label) => nodes.find((n) => n.text === label && n.enabled && n.y > 0),
    )
    return rows.every(Boolean) && rows
  }, '无法确认网络菜单中的手填入口')
  assert.ok(menu[0].y + 40 < menu[1].y && menu[1].y + 40 < menu[2].y, '网络片源入口位置不明确')
  await tap(menu[mode === 'dav' ? 0 : 2])
  stage = '填写本机测试地址'
  // Some Android images omit a focused field's hint from the accessibility tree.
  await until(
    async () => (await ui()).find((n) => n.kind === 'EditText')?.focused,
    '原生片源地址输入框没有焦点',
  )
  const url = nas[mode]
  assert.match(url, /^http:\/\/10\.0\.2\.2:\d+\/(dav\/|root\.xml)$/)
  await device.input('text', url)
  await dismissIme()
  assert.ok((await ui()).find((n) => n.kind === 'EditText')?.text === url, '本机测试地址输入有误')
  if (davLogin) await fillDavLogin(url)
  else await row('浏览')
  await row('文件夹 · ' + (mode === 'dav' ? 'QA DAV' : 'QA DLNA'))
  await row('视频 · ' + file)
}

// Operate only inside a newly created, unpredictable child of this QA AVD's
// Download directory. Never enumerate media, grant storage permission, replace
// an existing directory, or recursively delete anything.
async function stageLocal(bytes) {
  stage = '准备系统文件选择器'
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
    'video/*',
  )
  assert.ok(
    /com\.(google\.)?android\.documentsui\//.test(resolved),
    '该镜像没有可识别的系统 DocumentsUI 选片入口',
  )
  const name = 'NearcastQA' + randomBytes(8).toString('hex')
  const directory = '/sdcard/Download/' + name
  const remote = directory + '/' + file
  const indexed = remote.replace('/sdcard/', '/storage/emulated/0/')
  assert.match(remote, /^\/sdcard\/Download\/NearcastQA[0-9a-f]{16}\/qa[0-9a-f]{8}\.mp4$/)
  const temp = await mkdtemp(join(tmpdir(), 'nearcast-qa-document-'))
  const path = join(temp, file)
  const notifyScanner = () => {
    try {
      return device
        .shell(
          'am',
          'broadcast',
          '-a',
          'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
          '-d',
          'file://' + indexed,
        )
        .includes('Broadcast completed')
    } catch {
      return false
    }
  }
  // A completed scan broadcast does not imply that DocumentsUI can see
  // the video yet. Query only the random, owned fixture's exact path.
  const indexedSize = () => {
    const info = device.shell(
      'content',
      'query',
      '--uri',
      'content://media/external/video/media',
      '--projection',
      '_id:_size',
      '--where',
      `"_data='${indexed}'"`,
    )
    if (/^No result found\.?$/i.test(info)) return null
    const row = /^Row: 0 _id=\d+, _size=(\d+|NULL)$/i.exec(info)
    assert.ok(row, '本次测试片索引响应不符合预期')
    return Number(row[1])
  }
  try {
    await writeFile(path, bytes, { flag: 'wx' })
    // mkdir without -p must succeed before our process owns any remote paths.
    assert.equal(device.shell('mkdir', directory), '')
    local = {
      name,
      scanned: false,
      async cleanup() {
        device.shell('rm', '-f', remote)
        device.shell('rmdir', directory)
        notifyScanner()
        await until(() => indexedSize() === null, '测试片索引未清除')
        console.log('PASS · 本轮测试片、空目录和单条媒体索引已清理')
      },
    }
    device.adb('push', path, remote)
    assert.equal(device.shell('stat', '-c', '%s', remote), String(bytes.length))
    local.scanned = notifyScanner()
    await until(() => indexedSize() === bytes.length, '测试片未完成索引')
    console.log('PASS · 系统媒体索引已确认本次样片的字节数', bytes.length)
  } finally {
    await rm(path, { force: true })
    await rmdir(temp)
  }
}

async function chooseLocal() {
  await row('系统文件 · 本机或 U 盘')
  stage = '系统 ACTION_OPEN_DOCUMENT'
  const open = () =>
    device
      .inspect('activity', 'activities')
      .then(
        (report) =>
          /(?:topResumedActivity|mResumedActivity)[^\n]*com\.(?:google\.)?android\.documentsui\//.test(
            report,
          ) && report.includes('android.intent.action.OPEN_DOCUMENT'),
      )
  await until(open, '系统 DocumentsUI 没有接管 OPEN_DOCUMENT', 12000)
  if (slowPick) {
    pickingSince = Date.now()
    pickerPeers = new Set(room.state.members.map((m) => m.id))
    assert.equal(pickerPeers.size, 4)
    for (const seconds of [2, 5, 7, 12, 19, 28, 35, ...(renew ? [65, 92, 110] : [])]) {
      await wait(Math.max(1, pickingSince + seconds * 1000 - Date.now()))
      const foreground = await open()
      const members = room.state.members.map((m) => m.id)
      console.log('选片期间', Date.now() - pickingSince, 'ms', {
        foreground,
        members: members.length,
        movie: !!room.movie,
      })
      if (!foreground) {
        const ui = await device.asyncUi()
        console.error('选片关闭后', {
          busy: ui.some((n) => n.text === '选择并检查影片'),
          idle: ui.some((n) => n.text === '选择影片'),
          lost: ui.some((n) => /断开|重连|掉线|重新连接|连接中/.test(n.text)),
        })
      }
      assert.ok(foreground, '用户尚未选择影片，系统选片窗口已关闭')
      // Android can reclaim this background app's sockets while the system
      // chooser is open. A valid session must return before publishing.
      assert.ok(
        softwareIds.every((id) => members.includes(id)) && members.every((id) => pickerPeers.has(id)),
      )
      assert.deepEqual(room.counts, [0, 0])
      assert.equal(room.movie, undefined)
    }
    console.log('PASS · 系统文件选择器保留至少', renew ? 110 : 35, '秒，无提前发布或发送音频', {
      lostWhilePicking,
    })
    pickingSince = undefined
  }
  const progress = {
    scanner: local.scanned,
    drawer: false,
    downloads: false,
    folder: false,
    recent: false,
    file: false,
  }
  const isFile = (n) => n.text === file || n.text === file.slice(0, -4) || n.text.startsWith(file + ',')
  // Recent can show the indexed file immediately. Otherwise open Downloads and
  // navigate only into the exact folder we just created. Never click another file.
  for (let i = 0; i < 13; i++) {
    const nodes = await device.asyncUi()
    const find = (match) => nodes.find((n) => n.enabled && n.x > 0 && n.y > 0 && n.y < 1500 && match(n))
    const movie = find(isFile)
    const folder = find((n) => n.text === local.name || n.text.startsWith(local.name + ','))
    const roots = find((n) =>
      /^(Show roots|Show navigation drawer|Open navigation drawer|Show locations|显示根目录|打开导航抽屉|显示导航抽屉)$/i.test(
        n.text,
      ),
    )
    const downloads = find((n) => /^(Downloads?|下载|下载内容|下载文件)($|,)/i.test(n.text) && n.y > 150)
    const recent = find((n) => /^(Recent|Recents|最近|最近使用)($|,)/i.test(n.text) && n.y > 160)
    if (!(await open())) {
      // During the first-frame handoff the document picker can restart.
      // Never interact until its foreground identity and request match again.
      if (i < 3) {
        await wait(850)
        continue
      }
      const activities = await device.inspect('activity', 'activities')
      const power = await device.inspect('power')
      console.error('系统选择器已离开前台，未选择文件', {
        screen: /mWakefulness=(\w+)/.exec(power)?.[1],
        document:
          /(?:topResumedActivity|mResumedActivity)[^\n]*com\.(?:google\.)?android\.documentsui\//.test(
            activities,
          ),
        request: activities.includes('android.intent.action.OPEN_DOCUMENT'),
        room: /(?:topResumedActivity|mResumedActivity)[^\n]*lan\.nearcast\//.test(activities),
      })
      break
    }
    if (i < 5)
      console.log('系统文件入口状态', {
        attempt: i + 1,
        nodes: nodes.length,
        roots: !!roots,
        downloads: !!downloads,
        recent: !!recent,
        testFile: !!movie,
        testFolder: !!folder,
      })
    if (movie) {
      progress.file = true
      await tap(movie)
      await wait(650)
      if (await open()) {
        const confirm = (await device.asyncUi()).find(
          (n) => n.enabled && n.kind.endsWith('Button') && /^(Open|Select|打开|选择)$/i.test(n.text),
        )
        if (confirm) await tap(confirm)
      }
      console.log('PASS · 系统文件选择器选中生成视频', progress)
      return
    }
    if (i < 2 && !folder) {
      // Let a cold Recent view finish filling before navigating the drawer.
      await wait(650)
    } else if (folder && !progress.folder) {
      progress.folder = true
      await tap(folder)
    } else if (recent && progress.drawer && !progress.recent) {
      progress.recent = true
      progress.drawer = false
      await tap(recent)
      await wait(1200)
    } else if (progress.drawer && downloads && !progress.downloads) {
      progress.downloads = true
      await tap(downloads)
    } else if (!progress.drawer && !progress.folder && !progress.downloads && roots) {
      progress.drawer = true
      await tap(roots)
    } else await wait(650)
  }
  console.error('系统选片诊断', progress)
  throw Error('DocumentsUI 未列出本次生成的测试片，未打开任何其他文件')
}

// The decoded audio timestamps alone cannot tell whether the phone was
// presenting the picture. Read only this activity's numeric TextureView counters.
async function phonePicture() {
  const report = await device.inspect(
    'activity',
    device.pkg + '/lan.nearcast.RoomActivity',
    'nearcast-cinema',
  )
  const row = report.match(
    /^\s*Nearcast picture updates=(\d+) ageMs=(-?\d+) maxGapMs=(\d+) longGaps=(\d+)\s*$/m,
  )
  assert.ok(row, '没有收到手机画面更新计数')
  const [updates, ageMs, maxGapMs, longGaps] = row.slice(1).map(Number)
  return { updates, ageMs, maxGapMs, longGaps }
}

async function checkReference(epoch) {
  const before = await phonePicture()
  try {
    await room.checkReference(epoch)
  } catch (error) {
    console.error('手机画面停止时', await phonePicture().catch(() => null))
    throw error
  }
  const after = await phonePicture()
  console.log('手机校准片画面计数', { ...after, added: after.updates - before.updates })
  assert.ok(after.updates > before.updates, '手机校准片没有画面更新')
  assert.equal(after.longGaps, before.longGaps, '手机校准片出现一秒以上的画面停顿')
  assert.ok(after.ageMs >= 0 && after.ageMs < 1000, '读取计数时手机校准片画面已停顿')
  assert.equal(room.movie?.epoch, epoch, '读取画面计数时放映已停止')
  console.log('PASS · 手机校准片在原放映代号内更新画面，没有一秒以上间隔')
}

async function exercise(mode, bytes) {
  const label = davLogin ? 'WebDAV Basic 登录' : mode
  console.log('片源测试', label)
  if (mode === 'local') await stageLocal(bytes)
  await press('选择影片')
  if (mode === 'local') await chooseLocal()
  else await network(mode)
  stage = '验证预读与选片'
  const movie = await until(
    () => {
      nas?.check()
      return room.movie
    },
    '影片预读失败',
    35000,
  )
  assert.equal(movie.positionMs, 0)
  assert.equal(movie.running, false)
  if (slowPick) {
    const members = new Set(room.state.members.map((m) => m.id))
    assert.equal(members.size, 4)
    assert.ok(softwareIds.every((id) => members.has(id)))
    assert.ok(!softwareIds.includes(movie.ownerId) && members.has(movie.ownerId))
    if (renew) {
      assert.ok(lostWhilePicking && !pickerPeers.has(movie.ownerId), '本次未触发旧票据到期和重新授权')
      console.log('PASS · 同一房间用已记住的设备续期，仅放映设备票据更新，等候手动开播')
    } else {
      assert.deepEqual(members, pickerPeers)
      console.log('PASS · 原房间与全部原身份已确认，影片等候手动开播')
    }
    assert.deepEqual(room.counts, [0, 0])
  }
  assert.ok(Math.abs(movie.durationMs - seconds * 1000) < 100)
  assert.deepEqual(movie.listeners, [])
  await room.subscribe()
  await press('播放影片')
  await until(() => room.movie?.running && room.movie.epoch > movie.epoch, '未确认播放命令')
  assert.equal(room.movie.id, movie.id)
  stage = '验证实际双声道音轨'
  if (reference) await checkReference(room.movie.epoch)
  else await room.verify(room.movie.epoch)
  await press('结束观影')
  await until(() => !room.movie, '未确认放映结束')
  console.log(
    'PASS ·',
    label,
    '选片、播放、左右声道、结束',
    mode === 'local' ? 'ACTION_OPEN_DOCUMENT' : nas.verify(mode),
  )
}

try {
  const bytes = reference
    ? await readFile(resolve('artifacts/native-0.7/qa-results/Nearcast-AV-check.mp4'))
    : await fixture()
  if (reference)
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      '8800a72dfed7a8d281d6f5766ba0ab5c02198201de6f7ed0f594b74cadfcb0dc',
      '仅接受本次生成的校准片',
    )
  await device.install()
  if (run.some((mode) => mode !== 'local')) nas = await directoryNas(bytes, file, davLogin)
  app = await testHost(secure, { packaged })
  room = await softwareRoom(app, file, {
    onMovie: slowPick
      ? (m, members) => {
          if (pickingSince) {
            assert.ok(!m && members.length >= 3 && members.every(({ id }) => pickerPeers.has(id)))
            if (members.length === 3) lostWhilePicking = true
            console.log('等待选片的房间状态', Date.now() - pickingSince, 'ms', members.length, !!m)
          }
        }
      : undefined,
  })
  await enter()
  for (const mode of run) await exercise(mode, bytes)
} catch (error) {
  console.error('片源测试停止于', stage)
  if (stage.startsWith('验证')) {
    const nodes = await device.asyncUi().catch(() => [])
    const reasons = [
      '片源无法提前读取',
      '无法继续分段读取',
      '本机无法解码',
      '预读超时',
      '片源不受支持',
      '未授予',
      '预读赶不上',
      '已暂停',
      '当前没有',
      '左右声道',
      '断开',
      '画面播放落后',
      '先检查',
      '画面读取跟不上',
      '画面持续落后',
      '画面已中断',
      '观影已切换至后台',
      '片源读取中断',
      '视频预读',
      '预读中断',
    ]
    console.error(
      '原生放映提示',
      reasons.filter((reason) => nodes.some((n) => n.text.includes(reason))),
      '显示状态',
      String(await device.inspect('power')).match(/mWakefulness=\w+/)?.[0],
      '播放位置',
      room?.movie?.positionMs,
    )
  }
  throw error
} finally {
  room?.close()
  try {
    device.forceStop()
  } finally {
    try {
      await local?.cleanup()
    } finally {
      await Promise.all([app?.close(), nas?.close()])
    }
  }
}
