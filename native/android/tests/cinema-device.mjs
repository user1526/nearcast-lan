// From repository root: node native/android/tests/cinema-device.mjs --qa [--https] [--tv-image [--nas-stall | --steady-hd | --high-rate | --pair [--endurance | --hd]]]
// TV watchdog: --qa --https --tv-image (--picture-retry | --picture-retry-offline)
// Windows: --qa --https --tv-image --pair --packaged [--endurance] [--hd]
// Windows: --qa --https --tv-image --pair --packaged --hd (--seek-series | --retune)
// NEARCAST_QA_CANDIDATE=1 uses the signed candidate instead of release. No AVD startup,
// root, CA, system volume changes, media library access, screenshots or file pushes.
import assert from 'node:assert/strict'
import { testHost } from './cinema-test-host.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'
import { prepareTvPairing } from './receiver-connect.mjs'

const args = process.argv.slice(2)
const interruptNas = args.includes('--nas-stall')
const retryOffline = args.includes('--picture-retry-offline')
const pictureRetry = args.includes('--picture-retry') || retryOffline
if (pictureRetry)
  assert.ok(
    args.length === 4 && ['--qa', '--https', '--tv-image'].every((flag) => args.includes(flag)),
    '停帧测试仅支持 --qa --https --tv-image (--picture-retry | --picture-retry-offline)',
  )
const highRate = args.includes('--high-rate')
const steady = args.includes('--steady-hd') || highRate
const packaged = args.includes('--packaged')
const endurance = args.includes('--endurance')
const seekSeries = args.includes('--seek-series')
const retune = args.includes('--retune')
if (seekSeries || retune)
  assert.ok(
    packaged && args.includes('--hd') && seekSeries !== retune && args.length === 7,
    '请使用 --qa --https --tv-image --pair --packaged --hd 再选 --seek-series 或 --retune',
  )
if (packaged)
  assert.ok(
    ['--qa', '--https', '--tv-image', '--pair'].every((flag) => args.includes(flag)) &&
      !args.includes('--play-only'),
    '--packaged 仅支持 --qa --https --tv-image --pair [--endurance] [--hd]',
  )
assert.ok(
  args.includes('--qa') &&
    args.every((arg) =>
      [
        '--qa',
        '--https',
        '--tv-image',
        '--play-only',
        '--pair',
        '--packaged',
        '--endurance',
        '--hd',
        '--seek-series',
        '--retune',
        '--nas-stall',
        '--picture-retry',
        '--picture-retry-offline',
        '--steady-hd',
        '--high-rate',
      ].includes(arg),
    ) &&
    (!interruptNas || (args.includes('--tv-image') && !args.includes('--pair'))) &&
    (!steady || (args.includes('--tv-image') && !args.includes('--pair') && !interruptNas)) &&
    (!args.includes('--hd') || (args.includes('--pair') && (!endurance || packaged))) &&
    (!endurance || args.includes('--pair')) &&
    (!args.includes('--pair') || args.includes('--tv-image')),
  '仅支持 --qa [--https] [--tv-image [--nas-stall | --steady-hd | --high-rate | --pair [--endurance | --hd]]]，--endurance 与 --hd 同用需要 --packaged，禁止指定其他设备、端口或房间',
)
// Both fixtures import the edition flag through shared media code.
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const hd = args.includes('--hd') || interruptNas || pictureRetry || steady
const retry = pictureRetry
  ? (await import('./cinema-picture-retry.mjs')).createPictureRetry({ offline: retryOffline })
  : undefined
const hdEndurance = hd && endurance
const longMovie = endurance || seekSeries || retune
const expectedSeconds = longMovie
  ? (await import('../../../tests/cinema-endurance-fixture.mjs')).seconds
  : retry?.seconds
const tv = args.includes('--tv-image')
const { seconds, highRateSeconds, softwareRoom, startNas, tvDiagnostics } =
  await import('./cinema-fixture.mjs')
const series = seekSeries
  ? (await import('./cinema-seek-series.mjs')).createSeekSeries()
  : retune
    ? (await import('./cinema-retune.mjs')).createRetuneSeries()
    : undefined
let device, pair
const key = (...keys) => device.input('keyevent', ...keys.map((k) => 'KEYCODE_' + k))
const dpad = (...keys) => key(...keys.map((k) => 'DPAD_' + k))
const button = (n) => n.kind.endsWith('Button') && n.enabled
const focused = (nodes, text) => nodes.some((n) => n.focused && n.text === text)
const visible = async (text) =>
  until(
    async () => {
      const nodes = await device.asyncUi()
      return nodes.some((n) => n.text.includes(text)) && nodes
    },
    '没有出现「' + text + '」',
  )
let app, room, nas, latestPicture

async function closeIme() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await key('BACK')
    await wait(500)
  }
}

async function enter() {
  const url = app.addresses[0]
  const { approveTestIdentity } = app
  if (tv) {
    await prepareTvPairing(device, { televisionImage: true, url, code: room.code, approveTestIdentity })
    await dpad('CENTER')
  } else {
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
    if (approveTestIdentity) await approveTestIdentity(device)
    else await device.tap('Button', '继续连接')
    await device.tap('EditText', '')
    await device.input('text', room.code)
    await closeIme()
    await device.tap('Button', '加入空间')
  }
  await until(() => room.state.members.length === (pair ? 2 : 4), '未能进入临时房间')
  await closeIme()
  if (tv) {
    const nav = ['共享空间', '共享记录', '屏幕共享', '音频同播', '邻享观影']
    const nodes = await visible('邻享观影')
    const current = nav.findIndex((text) => focused(nodes, text))
    assert.ok(current >= 0, '电视配对后焦点未停留在导航栏')
    if (current < 4) await dpad(...Array(4 - current).fill('DOWN'))
    await until(async () => focused(await device.asyncUi(), '邻享观影'), '遥控器未到达观影入口')
    await dpad('CENTER')
  } else {
    const tab = await until(
      async () =>
        (await device.asyncUi()).find(
          (n) => button(n) && n.text === '邻享观影' && n.y > 180 && n.y < 1490,
        ),
      '未找到手机观影入口',
    )
    await device.input('tap', tab.x, tab.y)
  }
  await visible('选择影片')
  console.log('PASS ·', tv ? '电视遥控器' : '手机', '配对并进入邻享观影')
}

// Always locate the visible control in this WebView. Never tap an offscreen item
// through the fixed phone toolbar or bottom navigation.
async function phonePress(label, up) {
  for (let i = 0; i < 6; i++) {
    const nodes = await device.asyncUi()
    const target = nodes.find((n) => button(n) && n.text === label && n.x > 0 && n.x < 720)
    if (target && target.y > 195 && target.y < 1265) {
      console.log('可见按钮', label, target.x, target.y)
      await device.input('tap', target.x, target.y)
      return
    }
    if (target) up = target.y <= 195
    await device.input('swipe', 80, up ? 490 : 980, 80, up ? 950 : 520, 400)
    await wait(500)
  }
  throw Error('手机未找到可操作的「' + label + '」')
}

// BACK selects the current navigation item. OK returns to the preferred film
// control even after a seek or a dialog removed the previously focused button.
async function press(label, up = false) {
  console.log('操作 ·', label)
  if (!tv) return phonePress(label, up)
  const landing = label === '选择影片' ? label : room.movie?.running ? '暂停影片' : '播放影片'
  let nodes = await device.asyncUi()
  if (!focused(nodes, label)) {
    if (!focused(nodes, landing)) {
      if (!focused(nodes, '邻享观影')) {
        await key('BACK')
        await until(async () => focused(await device.asyncUi(), '邻享观影'), '电视未返回观影导航')
      }
      await dpad('CENTER')
      await until(async () => focused(await device.asyncUi(), landing), '电视未聚焦「' + landing + '」')
    }
    if (label === '前进 10 秒') await dpad('RIGHT')
    if (label === '结束观影') await dpad('UP', 'UP')
    if (label.endsWith('参与同播') || label === '只用外部音箱') {
      await dpad('DOWN')
      nodes = await device.asyncUi()
      if (!focused(nodes, label)) await dpad(label === '只用外部音箱' ? 'LEFT' : 'RIGHT')
    }
  }
  if (!series || !focused(nodes, label))
    await until(async () => focused(await device.asyncUi(), label), '遥控器未聚焦「' + label + '」')
  await dpad('CENTER')
}

// Re-read the transport after each re-prime. Disabling a seek button usually
// returns focus to play/pause, but it can stay on the previous seek button.
async function seekByRemote(deltaMs, beforeCenter) {
  const controls = ['后退 10 秒', '暂停影片', '前进 10 秒']
  const target = deltaMs > 0 ? 2 : 0
  const control = async () =>
    (await device.asyncUi()).find((n) => n.enabled && n.focused && controls.includes(n.text))
  const current = await until(control, '遥控器焦点不在播放控件')
  const from = controls.indexOf(current.text)
  if (from !== target) {
    await dpad(...Array(Math.abs(target - from)).fill(target > from ? 'RIGHT' : 'LEFT'))
    await until(async () => (await control())?.text === controls[target], '没有聚焦指定跳转键')
  }
  // Exclude navigation and slow UI hierarchy reads from the seek position check.
  beforeCenter()
  await dpad('CENTER')
}

async function choose(url) {
  await press('选择影片')
  const target = '输入局域网视频直链'
  const menu = await visible(target)
  if (tv) {
    // A native ListView exposes focus on the list, not the selected row.
    await dpad('DOWN', 'DOWN', 'DOWN', 'DOWN', 'CENTER')
  } else {
    const row = menu.find((n) => n.text === target && n.x > 0 && n.y > 0)
    assert.ok(row, '直链选项不可见')
    await device.input('tap', row.x, row.y)
  }
  await until(
    async () => (await device.asyncUi()).some((n) => n.focused && n.kind === 'EditText'),
    '原生直链输入框没有焦点',
  )
  await device.input('text', url)
  await closeIme()
  const nodes = await visible('打开')
  assert.ok(
    nodes.some((n) => n.kind === 'EditText' && n.text === url),
    '未正确输入测试片源',
  )
  if (tv) {
    await dpad('DOWN')
    if (!focused(await device.asyncUi(), '打开')) await dpad('RIGHT')
    assert.ok(focused(await device.asyncUi(), '打开'), '遥控器无法确认视频地址')
    await dpad('CENTER')
  } else await device.tap('Button', '打开')
}

async function output() {
  const report = await device.inspect(...device.serviceArgs)
  return { ...device.status(report), cinema: /buses=\[false, false, false, true\]/.test(report) }
}

async function picture() {
  const report = await tvDiagnostics(device)
  const match =
    /Nearcast picture updates=(\d+) ageMs=(-?\d+) maxGapMs=(\d+) longGaps=(\d+) renderP95Ms=(-?\d+) timed=(\d+) mode=(async|sync)/.exec(
      report,
    )
  assert.ok(match, '无法取得电视端画面更新计数')
  const releases = /submitted=(\d+) discarded=(\d+) longestStreak=(\d+) submissionGapMs=(\d+)/.exec(
    report,
  )
  latestPicture = {
    updates: Number(match[1]),
    ageMs: Number(match[2]),
    maxGapMs: Number(match[3]),
    longGaps: Number(match[4]),
    renderP95Ms: Number(match[5]),
    timed: Number(match[6]),
    mode: match[7],
    ...(releases && {
      submitted: Number(releases[1]),
      discarded: Number(releases[2]),
      longestStreak: Number(releases[3]),
      submissionGapMs: Number(releases[4]),
    }),
    time: Date.now(),
  }
  if (hdEndurance) assert.equal(latestPicture.mode, 'async', '高清长测期间电视切换了解码方式')
  return latestPicture
}

async function play() {
  const { epoch, positionMs } = room.movie
  await press('播放影片', true)
  await until(() => room.movie?.running && room.movie.epoch > epoch, '放映端未开始播放')
  const started = room.movie
  assert.equal(started.positionMs, positionMs)
  await room.verify(started.epoch)
  return started
}

async function playToEnd(first) {
  // No UI hierarchy dumps, screen grabs or input from the start of the clip until
  // the end. Sample the native counters ten seconds before the end.
  await until(
    () => {
      assert.equal(room.movie?.epoch, first.epoch, '高清片意外暂停')
      return Date.now() - first.anchorMs >= first.durationMs - 10000
    },
    '高清片进度异常',
    first.durationMs,
  )
  const screen = await picture()
  const elapsed = screen.time - first.anchorMs
  console.log('高清片连续播放', { elapsed, screen, packets: room.counts })
  assert.equal(screen.mode, 'async')
  assert.ok(screen.updates > (elapsed / 40) * 0.9 && screen.ageMs >= 0 && screen.ageMs < 1000)
  const end = await until(() => room.movie && !room.movie.running && room.movie, '没有到达片尾', 17000)
  assert.equal(end.id, first.id)
  assert.equal(end.positionMs, end.durationMs)
  const expected = Math.ceil(first.durationMs / 40)
  assert.deepEqual(room.counts, [expected, expected], '片尾存在音频缺口')
  console.log('PASS · 高清片完整播至片尾', {
    packets: room.counts,
    ranges: nas.check(),
    nas: nas.timing,
  })
  if (highRate) assert.ok(nas.timing.ratio <= 1.25, '高码率连续播放重复下载过多')
  await finish()
}

async function testNasInterruption(first) {
  // Hold the next uncached byte range on the loopback NAS. Leave the room and
  // both receivers online. Require a real cancellation before serving new requests.
  nas.suspend()
  await until(() => nas.blocked > 0, '尚未发出新的视频请求')
  const lost = Date.now()
  const paused = await until(
    () => room.movie && !room.movie.running && room.movie.epoch > first.epoch && room.movie,
    'NAS 中断后没有保护暂停',
    12000,
  )
  assert.equal(paused.id, first.id)
  assert.equal(paused.listeners.length, 2)
  await until(() => nas.firstCancelled, '没有撤销旧播放代的请求', 3500)
  console.log('PASS · NAS 中断保护暂停且旧读取已取消', {
    afterMs: Date.now() - lost,
    positionMs: paused.positionMs,
    held: nas.blocked,
  })
  const before = room.counts
  // Keep the NAS unavailable beyond both native and WebView read deadlines.
  // The old behavior immediately sought again and lost the whole room.
  const requested = nas.blocked
  await wait(30000)
  assert.equal(nas.blocked, requested, '保护暂停后仍不断请求离线 NAS')
  assert.equal(room.movie?.id, first.id, '长时间断网丢失了影片')
  assert.equal(room.movie.epoch, paused.epoch)
  assert.equal(room.movie.positionMs, paused.positionMs)
  assert.deepEqual(room.movie.listeners, paused.listeners)
  assert.deepEqual(room.counts, before)
  await visible('已保留进度')
  console.log('PASS · NAS 暂停后持续离线 30 秒，保留原位置和两侧收听，没有新请求或音频包')
  nas.resume()
  await wait(1100)
  assert.deepEqual(room.counts, before, '网络恢复后旧音频继续播放')
  assert.equal(room.movie.epoch, paused.epoch)
  const recovered = await play()
  assert.equal(recovered.id, first.id)
  assert.equal(recovered.positionMs, paused.positionMs)
  await until(
    () => {
      assert.equal(room.movie?.epoch, recovered.epoch, '恢复后再次中断')
      return nas.check() > 35
    },
    '恢复后的高清片未持续读取',
    30000,
  )
  const state = await picture()
  assert.equal(state.mode, 'async')
  assert.ok(state.updates > 5 && state.ageMs >= 0 && state.ageMs < 1000)
  console.log('PASS · 同一影片从暂停点恢复，声音与画面继续', state)
  return recovered
}

async function exercise() {
  if (!args.includes('--play-only') && !pair && !steady && !retry) {
    await choose(nas.stream)
    await until(() => nas.streams > 0, 'NAS 没有收到测试请求')
    await visible('片源无法提前读取')
    assert.equal(room.movie, undefined)
    console.log('PASS · 不接受忽略 Range 的 HTTP 200，房间仍未发布影片')
  }
  await choose(nas.url)
  const movie = await until(() => room.movie, '放映设备未能解码并预读影片', 36000)
  assert.ok(
    Math.abs(movie.durationMs - (expectedSeconds ?? (highRate ? highRateSeconds : seconds)) * 1000) <
      100,
  )
  assert.equal(movie.running, false)
  assert.equal(movie.positionMs, 0)
  assert.deepEqual(movie.listeners, [])
  if (pair)
    return pair.run({ room, app, nas, press, output, finish, endurance, picture, series, seekByRemote })
  await room.subscribe()
  console.log('PASS · 预读就绪，默认只用外部音箱')
  if (retry) return retry.run({ room, nas, play, picture, output, visible, finish })

  let first = await play()
  if (steady) return playToEnd(first)
  if (interruptNas) {
    first = await testNasInterruption(first)
    first = await pauseDuringTvSeek(first)
  }
  assert.equal((await output()).cinema, false)
  await press('暂停影片', true)
  const paused = await until(
    () => room.movie && !room.movie.running && room.movie.epoch > first.epoch && room.movie,
    '放映未暂停',
  )
  assert.ok(
    paused.positionMs - first.positionMs >= 500 &&
      paused.positionMs - first.positionMs <= Date.now() - first.anchorMs + 1000,
    '暂停点与实际播放进度不符',
  )
  await wait(250)
  const before = room.counts
  await wait(1100)
  assert.deepEqual(room.counts, before, '暂停后仍在发送声音')
  assert.equal(room.movie.positionMs, paused.positionMs)
  console.log('PASS · 暂停后进度与双端包数保持不变', { positionMs: paused.positionMs, packets: before })

  await press('前进 10 秒', true)
  await until(() => room.movie?.epoch > paused.epoch, '未确认前进 10 秒')
  assert.equal(room.movie.positionMs, paused.positionMs + 10000)
  assert.equal(room.movie.running, false)
  await press(tv ? '电视也参与同播' : '本机也参与同播')
  await until(
    () => room.movie.listeners.some((l) => l.id === movie.ownerId && l.role === 'stereo'),
    '本机未加入回听',
  )
  assert.equal(room.movie.listeners.length, 3)
  const resumed = await play()
  const sample = await until(async () => {
    const s = await output()
    return s.active && s.cinema && !s.paused && s.sound > 40 && s.accepted > 30 && s
  }, '原生观影通道没有回听信号')
  console.log('PASS · 跳转、恢复与本机立体声回听', {
    accepted: sample.accepted,
    signalBlocks: sample.sound,
  })
  await press('只用外部音箱')
  await until(
    async () => room.movie?.listeners.length === 2 && !(await output()).cinema,
    '本机回听未释放',
  )
  const reference = room.counts
  await wait(1800)
  assert.equal(room.movie.epoch, resumed.epoch)
  assert.ok(
    room.counts.every((n, i) => n >= reference[i] + 25),
    '关闭回听后外部声音中断',
  )
  await finish()
  console.log('PASS · 回听关闭后外部音箱继续，结束观影释放资源', {
    ranges: nas.check(),
    packets: room.counts,
  })
}
// A synthetic movie's next ten seconds are outside the current read-ahead.
// Hold these bytes just long enough to press the actual TV media pause key.
async function pauseDuringTvSeek(running) {
  const before = running.positionMs + Date.now() - running.anchorMs
  const prior = nas.blocked
  nas.suspend()
  const startedAt = Date.now()
  let paused, counts
  try {
    await key('MEDIA_FAST_FORWARD')
    paused = await until(
      () => room.movie?.epoch === running.epoch + 1 && !room.movie.running && room.movie,
      '遥控快进未进入预读',
      2500,
    )
    assert.ok(Math.abs(paused.positionMs - before - 10000) < 1100, '快进位置错误')
    await until(() => nas.blocked > prior, '快进未触发新片段请求', 1800)
    counts = room.counts
    await key('MEDIA_PAUSE')
    await wait(300)
    assert.ok(Date.now() - startedAt < 4500, '按键未能赶上预读窗口')
  } finally {
    nas.resume()
  }
  await visible('已就绪')
  await wait(2000)
  assert.equal(room.movie.epoch, paused.epoch, '电视忽略了预读期间的暂停')
  assert.equal(room.movie.positionMs, paused.positionMs)
  assert.deepEqual(room.counts, counts, '暂停后仍向两侧发送声音')
  const next = await play()
  assert.equal(next.epoch, paused.epoch + 1)
  assert.equal(next.positionMs, paused.positionMs)
  console.log('PASS · 电视遥控器在快进预读时暂停，等手动确认后从目标位置继续', {
    positionMs: next.positionMs,
    packetsWhenPaused: counts,
  })
  return next
}
async function finish() {
  // A movie already at its natural end closes directly. All other TV exits
  // must focus the safe, non-destructive action before explicit confirmation.
  const ended = !room.movie.running && room.movie.positionMs === room.movie.durationMs
  await press('结束观影', true)
  if (tv && !ended) {
    await until(async () => focused(await device.asyncUi(), '继续观影'), '确认弹窗未聚焦安全选项')
    await dpad('RIGHT')
    await until(async () => focused(await device.asyncUi(), '确认结束'), '无法确认结束放映')
    await dpad('CENTER')
  }
  await until(() => !room.movie, '房间未结束观影')
  await visible('选择影片')
  assert.equal((await output()).cinema, false)
  if (tv && ended) console.log('PASS · 片尾可直接退出，回到选片入口且本机输出关闭')
}

async function reportFailure(error) {
  // Restrict diagnostics to control labels. Never dump credentials, URLs or the full UI.
  await pair?.diagnostic()
  if (packaged) {
    // ADB errors may include a deep link or the digits typed into a pairing form.
    const location = error.stack?.match(/(?:cinema-[a-z-]+|receiver-[a-z-]+)\.mjs:\d+:\d+/)?.[0]
    throw Error('Windows 打包主机三机测试失败 · ' + (location ?? '请检查测试环境'))
  }
  const nodes = await device.asyncUi().catch(() => [])
  console.error('影片状态', room?.movie?.epoch, room?.movie?.running, room?.movie?.positionMs)
  console.error('双端包数与计时', room?.counts, room?.timing, nas?.timing)
  if (tv) console.error(await tvDiagnostics(device).catch(() => '无法获取电视统计'))
  console.error(
    '播放提示',
    nodes
      .filter(
        (n) =>
          /^(无法|已暂停|主机没有|未能|片源|请使用|读取|预读|画面|本机无法|连接中断|该视频|本机不支持|服务器|影片|房间|由于|正在准备|音频输出|左右声道)/.test(
            n.text,
          ) && !/[/:]/.test(n.text),
      )
      .map((n) => n.text.slice(0, 82)),
  )
  console.error(
    '观影控件',
    nodes
      .filter(
        (n) =>
          (button(n) || n.focused) &&
          /观影|影片|直链|播放|前进|暂停|同播|音箱|取消|打开|配对|进入房间|加入空间|选择|局域网/.test(
            n.text,
          ),
      )
      .map((n) => [n.kind, n.text.slice(0, 18), n.focused, n.x, n.y]),
  )
  throw error
}

async function run() {
  // The common guard runs before any install or input. It checks -P 5078, emulator serial,
  // AVD name, ro.kernel.qemu, API, physical dimensions/density and TV Leanback support.
  device = emulator({ televisionImage: tv, tv })
  if (args.includes('--pair')) pair = (await import('./cinema-pair-device.mjs')).pairDevices()
  const openNas = () =>
    startNas({ alternating: !!pair, endurance: longMovie, hd, highRate, pictureRetry: retry })
  // Prepare the large disk fixture before waking the three AVDs or pairing anyone.
  if (series) nas = await openNas()
  try {
    await device.install()
    await pair?.install()
    nas ??= await openNas()
    app = await testHost(args.includes('--https'), { packaged })
    room = await softwareRoom(app, nas.file, {
      hostOnly: !!pair,
      onMovie: series?.observe ?? retry?.observe,
    })
    await enter()
    await exercise()
    if (hd) assert.ok(nas.check() > 35, '高清片未满足预期的分段读取量')
    if (hdEndurance)
      assert.ok(nas.timing.uniqueBytes >= (3600 * 3_000_000) / 8, '高清长测未读取一小时的有效视频数据')
  } catch (error) {
    if (series) throw error
    await reportFailure(error)
  } finally {
    try {
      room?.close()
      device.forceStop()
    } finally {
      await Promise.all([pair?.cleanup(), app?.close(), nas?.close()])
      if (hdEndurance && nas)
        console.log(
          '高清长测 · 模拟 NAS 总量与最近一次播放中画面',
          JSON.stringify({ nas: nas.timing, screen: latestPicture }),
        )
    }
  }
}

// Keep guard, input and cleanup errors inside the same privacy boundary.
if (series)
  await run().catch((error) => {
    series.reportFailure(error)
    process.exitCode = 1
  })
else await run()
