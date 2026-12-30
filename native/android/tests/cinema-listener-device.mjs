// node native/android/tests/cinema-listener-device.mjs --qa [--tv-image] [--https] [--smoke] [--long | --expire]
// node native/android/tests/cinema-listener-device.mjs --qa --volume-keys [--smoke]
// node native/android/tests/cinema-listener-device.mjs --qa --focus
// node native/android/tests/cinema-listener-device.mjs --qa --mixed
// Set NEARCAST_QA_CANDIDATE=1 for the candidate APK. No user-provided host, port,
// credentials, media or settings commands. Only the silent QA phone can get volume keys.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { testHost } from './cinema-test-host.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { prepareTvPairing } from './receiver-connect.mjs'
import { emulator, until } from './receiver-emulator.mjs'

const args = process.argv.slice(2)
const volumeKeys = args.includes('--volume-keys')
const focus = args.includes('--focus')
const mixed = args.includes('--mixed')
const options =
  focus || mixed
    ? ['--qa', focus ? '--focus' : '--mixed']
    : volumeKeys
      ? ['--qa', '--smoke', '--volume-keys']
      : ['--qa', '--tv-image', '--https', '--smoke', '--long', '--expire']
assert.ok(
  args.includes('--qa') &&
    new Set(args).size === args.length &&
    !(args.includes('--expire') && args.includes('--long')) &&
    args.every((arg) => options.includes(arg)),
  '仅支持 --qa [--tv-image] [--https] [--smoke] [--long | --expire]、--qa --volume-keys [--smoke] 或 --qa --focus|--mixed',
)
const tv = args.includes('--tv-image')
const role = tv ? 'right' : 'left'
const side = tv ? '右声道' : '左声道'
const dwellMs = args.includes('--smoke') ? 5000 : 80000
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { listenerRoom } = await import('./cinema-listener-room.mjs')
const { MOVIE_ADVANCE, movieAdvance } = await import('../../../shared/cinema.ts')
// All commands use the common AVD guard: -P 5078, serial, name, qemu, API, display
// and Leanback on TV. It runs before installation or input. Never start an emulator.
const phonePid = (focus || mixed) && silentPhonePid()
if (focus || mixed) assert.ok(phonePid, '焦点和混合收听测试仅限已启动的无声 NearcastQA 手机')
const device = emulator({ televisionImage: tv, tv })
let app, room

// Check the owner of the emulator console port. Never log command lines or dumpsys audio.
function silentPhonePid() {
  if ((!volumeKeys && !focus && !mixed) || tv || process.platform !== 'win32') return
  const check = String.raw`
    $ErrorActionPreference = 'Stop'
    $dir = (Resolve-Path -LiteralPath 'artifacts/native-0.6/qa/sdk/emulator/qemu/windows-x86_64').Path
    $owners = @(Get-NetTCPConnection -LocalPort 5680 -State Listen | Select-Object -ExpandProperty OwningProcess -Unique)
    if ($owners.Count -ne 1) { exit 1 }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($owners[0])"
    if ($proc.Name -notmatch '^qemu-system-x86_64(-headless)?\.exe$' -or
        (Split-Path -Parent $proc.ExecutablePath) -ne $dir) { exit 1 }
    $line = $proc.CommandLine -replace '"', ''
    if ($line -cmatch '\s-avd\s+NearcastQA(\s|$)' -and $line -match '\s-port\s+5680(\s|$)' -and
        $line -match '\s-no-audio(\s|$)' -and $line -match '\s-no-snapshot(\s|$)') { $proc.ProcessId }
  `
  const { status, stdout } = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', check],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    },
  )
  if (status === 0 && /^[1-9]\d*$/.test(stdout.trim())) return Number(stdout)
}

async function mediaLevel() {
  let report, get
  try {
    report = await device.inspect('audio')
    get = device.shell('cmd', 'media_session', 'volume', '--stream', 3, '--get')
  } catch {
    throw Error('无法查询临时模拟器的媒体音量和输出路由')
  }
  const music = report.split(/^\s*- STREAM_MUSIC:\s*$/m)[1]?.split(/^\s*- STREAM_/m)[0] ?? ''
  const match = /volume is (\d+) in range \[(\d+)\.\.(\d+)\]/i.exec(get)
  assert.ok(match, '无法读取系统媒体音量')
  const [current, min, max] = match.slice(1).map(Number)
  assert.ok(min <= current && current <= max && max > min, '系统媒体音量范围异常')
  const muted = !current || /^\s*Muted[^:\r\n]*:\s*true\s*$/im.test(music)
  const speaker =
    /^\s*Devices:\s*speaker(?:\(2\))?\s*$/im.test(music) && /^\s*Muted:\s*false\s*$/im.test(music)
  return { current, min, max, muted, speaker }
}

async function checkVolumeKeys() {
  const pid = silentPhonePid()
  const original = await mediaLevel()
  const { current, min, max, muted, speaker } = original
  const label = (value) => (muted ? '系统已静音' : '系统' + value + '/' + max)
  const visible = async (value) =>
    (await device.asyncUi()).some((n) => n.y > 0 && n.text.replace(/\s/g, '') === label(value))
  // Reveal the local level before scrolling down to the grant button.
  for (let i = 0; i < 2 && !(await visible(current)); i++) {
    await device.input('swipe', 42, 1020, 42, 620, 400)
    await wait(500)
  }
  await until(() => visible(current), '邻享未显示当前系统媒体音量')
  const unchanged = async () =>
    assert.deepEqual(await mediaLevel(), original, '系统媒体音量或路由已变化')
  if (!pid || !speaker || muted || current <= min + 1 || current >= max) {
    console.log('只读核对通过 · 未确认无声模拟器、独立扬声器或可恢复余量，跳过音量键')
    return unchanged
  }
  const lowered = { ...original, current: current - 1 }
  assert.ok(silentPhonePid() === pid, '无声模拟器已变化')
  await unchanged()
  try {
    device.key('VOLUME_DOWN')
    await wait(700)
    assert.deepEqual(await mediaLevel(), lowered, '系统媒体音量未降低一档')
    await until(() => visible(lowered.current), '邻享未跟随系统媒体音量降低', 9000)
  } finally {
    // Never blindly send UP after an input timeout, a mute or a route change.
    assert.ok(silentPhonePid() === pid, '恢复前无声模拟器已变化')
    const level = await mediaLevel()
    if (level.current !== current) {
      assert.deepEqual(level, lowered, '恢复前媒体音量或路由异常，禁止提高音量')
      device.key('VOLUME_UP')
      await wait(700)
    }
    await unchanged()
    await until(() => visible(current), '邻享未跟随系统媒体音量恢复', 9000)
  }
  console.log('PASS · 本机媒体音量键降低一档并恢复，系统与邻享读数一致')
  return unchanged
}

async function dismissKeyboard() {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await device.input('keyevent', 'KEYCODE_BACK')
    await wait(500)
  }
}

async function tapControl(label) {
  const tab = label === '邻享观影' || label === '音频同播'
  const matches = (n) =>
    n.enabled &&
    n.x > 0 &&
    n.y > 0 &&
    (n.text === label ||
      (label === '应用声音' && /^应用声音\s*·\s*1$/.test(n.text)) ||
      (label === side && n.text.endsWith(side) && n.text.length < 10))
  // On WebView an aria-pressed control can be a ToggleButton. Scroll at the
  // outer gutter, away from all volume and delay controls.
  for (let i = 0; i < 9; i++) {
    const nodes = await device.asyncUi()
    const target =
      nodes.find((n) => matches(n) && n.kind.endsWith('Button')) ||
      nodes.find((n) => matches(n) && n.kind === 'TextView')
    if (target && target.y > (tv ? 40 : 195) && target.y < (tv ? 950 : tab ? 1490 : 1260)) {
      await device.input('tap', target.x, target.y)
      await wait(500)
      return
    }
    if (!tab && i > 0) {
      const up = target && target.y <= (tv ? 40 : 195)
      const x = tv ? 402 : 42,
        bottom = tv ? 815 : 1020,
        top = tv ? 360 : 465
      await device.input('swipe', x, up ? top : bottom, x, up ? bottom : top, 400)
    }
    await wait(500)
  }
  throw Error('未找到可操作的「' + label + '」')
}

async function chooseTV() {
  const nav = ['共享空间', '共享记录', '屏幕共享', '音频同播', '邻享观影']
  const current = await until(
    async () => (await device.asyncUi()).find((n) => n.focused && nav.includes(n.text)),
    '电视未聚焦房间导航',
  )
  const dpad = (...keys) => device.input('keyevent', ...keys.map((k) => 'KEYCODE_DPAD_' + k))
  await dpad(...Array(4 - nav.indexOf(current.text)).fill('DOWN'), 'CENTER')
  const roles = ['左声道', '立体声', '右声道']
  const active = await until(
    async () =>
      (await device.asyncUi()).find((n) => n.focused && roles.some((text) => n.text.includes(text))),
    '电视未聚焦观影声道',
  )
  const index = roles.findIndex((text) => active.text.includes(text))
  if (index !== 2) await dpad(...Array(2 - index).fill('RIGHT'))
  await until(
    async () => (await device.asyncUi()).some((n) => n.focused && n.text.includes(side)),
    '遥控器未到达右声道',
  )
  await dpad('CENTER')
  await wait(350)
  await dpad('DOWN')
  await until(
    async () => (await device.asyncUi()).some((n) => n.focused && n.text === '加入收听'),
    '遥控器未到达加入收听',
  )
  await dpad('CENTER')
}

async function enter(beforeCinema) {
  const url = app.addresses[0]
  const { approveTestIdentity } = app
  if (tv) {
    await prepareTvPairing(device, { televisionImage: true, url, code: room.code, approveTestIdentity })
    device.key('DPAD_CENTER')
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
    await dismissKeyboard()
    await device.tap('Button', '加入空间')
  }
  await room.isolate()
  await dismissKeyboard()
  await beforeCinema?.()
  if (tv) await chooseTV()
  else {
    await tapControl('邻享观影')
    await tapControl(side)
    await tapControl('加入收听')
  }
  await until(() => room.movie?.listeners.length === 1, '模拟器没有加入影片收听')
  subscribed()
  console.log('PASS · 前台选择', side, '并加入待播放影片')
}

function subscribed() {
  assert.equal(room.movie?.listeners.length, 1)
  const item = room.movie.listeners[0]
  assert.equal(item.id, room.member?.id)
  assert.equal(item.role, role)
  return item
}

// Observe counters only. Keep dumpsys asynchronous so it cannot starve the
// projector's 40 ms packet clock or the two local WebSocket clients.
async function sample() {
  const report = await device.inspect(...device.serviceArgs)
  const output = device.status(report)
  if (focus || mixed) {
    const flag = (key) => {
      const value = new RegExp(key + '=(true|false)').exec(report)?.[1]
      return value && value === 'true'
    }
    output.resumeOnGain = flag('resumeOnGain')
    output.focusDucked = flag('focusDucked')
    output.pauseCount = Number(/pauseCount=(\d+)/.exec(report)?.[1] ?? -1)
    output.both = /buses=\[false, true, false, true\]/.test(report)
  }
  return {
    ...output,
    cinema: /buses=\[false, false, false, true\]/.test(report),
    waiting: report.includes('cinemaWaiting=true'),
    remaining: Number(/cinemaRemainingMs=(\d+)/.exec(report)?.[1] ?? (output.missing ? 0 : -1)),
    engine: report.includes('Nearcast pcm '),
  }
}

function waiting(s) {
  return (
    s.active &&
    s.engine &&
    s.cinema &&
    s.waiting &&
    s.standby &&
    !s.hold &&
    !s.paused &&
    s.remaining > 0 &&
    s.remaining <= 600000
  )
}

function playing(s) {
  return (
    s.active &&
    s.engine &&
    s.cinema &&
    !s.waiting &&
    !s.standby &&
    !s.hold &&
    !s.paused &&
    s.remaining === 0
  )
}

async function waitForSample(condition, message) {
  return until(async () => {
    const s = await sample()
    return condition(s) && s
  }, message)
}

async function standby(checkMedia) {
  const before = await waitForSample(waiting, '原生观影未进入独立待播状态')
  const sampledAt = performance.now()
  assert.equal(before.accepted, 0)
  assert.equal(before.sound, 0)
  assert.ok(before.remaining > 550000, '待播窗口应为十分钟')
  console.log('检查待播', dwellMs / 1000, '秒，剩余', before.remaining, 'ms')
  await tapControl('允许房主调音')
  await room.granted()
  const start = performance.now()
  // Two volume changes trigger room snapshots. Neither may refresh the deadline.
  await room.withGroup(75, async () => {
    await wait(1000)
    await checkMedia?.()
  })
  let previous = before
  do {
    await wait(Math.min(15000, Math.max(1, dwellMs - (performance.now() - start))))
    const current = await sample()
    subscribed()
    assert.ok(waiting(current), '待播时错误释放原生观影服务')
    assert.ok(current.remaining < previous.remaining, '重复房间快照重置了待播期限')
    assert.equal(current.accepted, 0)
    assert.equal(current.sound, 0)
    assert.equal(room.sent, 0)
    console.log('待播剩余', current.remaining, 'ms')
    previous = current
  } while (performance.now() - start < dwellMs)
  const elapsed = performance.now() - sampledAt
  assert.ok(before.remaining - previous.remaining >= elapsed - 3000, '调音消息延长了待播期限')
  console.log('PASS · 原生调音已确认并恢复，待播倒计时持续下降', dwellMs / 1000, '秒')
  // Do not change the Android timeout. Wake a screen that dimmed on its own
  // before explicitly testing the playing -> screen-off transition.
  if (!/mWakefulness=Awake/.test(await device.inspect('power'))) await device.wake()
  assert.match(await device.inspect('power'), /mWakefulness=Awake/)
}

async function screenOff() {
  assert.match(await device.inspect('power'), /mWakefulness=Asleep/)
}

async function hiddenWindow(servingAudio) {
  const activity = tv ? 'TvRoomActivity' : 'RoomActivity'
  const report = await device.inspect(
    'activity',
    device.pkg + '/lan.nearcast.' + activity,
    'nearcast-cinema',
  )
  assert.ok(
    report.includes('Nearcast room windowVisible=false servingAudio=' + servingAudio),
    '熄屏的窗口状态和原生收听生命周期不一致',
  )
}

// Cross the five-minute background lifecycle boundary without sending input.
// Only sample device state and counters. No device policy or battery changes.
async function endurance() {
  const clock = performance.now()
  const started = await sample()
  const webview = await device.inspect('webviewupdate')
  console.log('WebView', /Current WebView package.*?([0-9]+(?:\.[0-9]+){3})/.exec(webview)?.[1])
  const diagnostics = async () => {
    const [power, idle, battery] = await Promise.all(
      ['power', 'deviceidle', 'battery'].map((key) => device.inspect(key)),
    )
    console.log('电源状态', {
      charging: /powered: true/.test(battery),
      state: /mState=(\w+)/.exec(idle)?.[1],
      light: /mLightState=(\w+)/.exec(idle)?.[1],
      standby: /mLowPowerStandbyActive=(\w+)/.exec(power)?.[1],
      held: /PARTIAL_WAKE_LOCK.*nearcast/i.test(power),
    })
  }
  await diagnostics()
  let issues = 0
  for (const seconds of [
    60, 120, 180, 240, 280, 295, 302, 307, 315, 330, 350, 370, 420, 480, 540, 565, 600, 635,
  ]) {
    await wait(Math.max(1, seconds * 1000 - (performance.now() - clock)))
    const s = await sample()
    const audible = s.sound - started.sound
    const ok =
      playing(s) &&
      room.movie?.listeners.length === 1 &&
      s.ageMs < 1000 &&
      audible >= seconds * 95 &&
      s.accepted - started.accepted >= seconds * 24 &&
      s.rejected === started.rejected
    console.log(
      '熄屏长测',
      JSON.stringify({ seconds, ok, joined: !!room.member, sent: room.sent, ...s }),
    )
    await screenOff()
    if (!ok || [295, 315, 565, 635].includes(seconds)) {
      await diagnostics()
      await hiddenWindow(true)
    }
    if (!ok && ++issues >= 4) break
  }
  assert.equal(issues, 0, '熄屏后音频输出或房间连接中断')
  console.log('PASS · 熄屏连续收听超过十分钟')
}

async function measureOutput(label, audible) {
  await screenOff()
  subscribed()
  const first = await sample()
  assert.ok(playing(first))
  const sent = room.sent
  await wait(2600)
  const last = await sample()
  await screenOff()
  const frames = last.accepted - first.accepted
  const blocks = last.written - first.written
  const signal = last.sound - first.sound
  console.log('熄屏采样', label, {
    sent: room.sent - sent,
    frames,
    blocks,
    signal,
    rejected: last.rejected - first.rejected,
  })
  assert.ok(playing(last) && frames >= 42 && blocks >= 190, '熄屏后 PCM 接收或写入中断')
  assert.equal(last.rejected, first.rejected)
  if (audible) assert.ok(signal >= blocks * 0.8, '目标声道有效块不足')
  else assert.equal(signal, 0, '应静音的通道存在输出')
  return last
}

async function sounding(reference) {
  return waitForSample(
    (s) => playing(s) && s.sound >= reference.sound + 60 && s.accepted >= reference.accepted + 25,
    '未能持续播放影片目标声道',
  )
}

async function roomPause() {
  await room.pause()
  await waitForSample(waiting, '影片暂停未回到观影待播')
  await wait(550)
  const before = await sample()
  const sent = room.sent
  await wait(1800)
  const after = await sample()
  assert.ok(waiting(after) && after.remaining < before.remaining)
  assert.ok(after.parked && after.cpuHeld && after.wifiHeld === false)
  assert.equal(after.written, before.written, '待播期间仍在写入静音')
  await hiddenWindow(true)
  assert.equal(after.accepted, before.accepted)
  assert.equal(after.sound, before.sound)
  assert.equal(room.sent, sent)
  subscribed()
  await screenOff()
  await room.play()
  await sounding(after)
  await measureOutput('放映端暂停后继续', true)
}

async function mediaPause() {
  const epoch = room.movie.epoch
  device.media('pause')
  await waitForSample((s) => s.active && s.cinema && s.paused && !s.standby, '媒体键未暂停本机')
  await wait(800)
  const before = await sample()
  const sent = room.sent
  await wait(2000)
  const after = await sample()
  assert.ok(after.active && after.cinema && after.paused && !after.waiting)
  assert.ok(after.parked && after.cpuHeld === false && after.wifiHeld === false)
  assert.equal(after.written, before.written, '本机暂停后仍在写入静音')
  await hiddenWindow(false)
  assert.equal(after.sound, before.sound)
  assert.equal(after.accepted, before.accepted)
  assert.ok(
    room.movie.running && room.movie.epoch === epoch && room.sent > sent + 30,
    '系统暂停影响了放映端',
  )
  await screenOff()
  device.media('play')
  await sounding(after)
  await hiddenWindow(true)
  await measureOutput('系统媒体键暂停后继续', true)
}

// A room with an idle presenter must not retain the foreground service forever.
// Use the native deadline observed before screen-off. No shortened timer in the APK.
async function expire() {
  const initial = await sample()
  assert.ok(waiting(initial))
  const deadline = performance.now() + initial.remaining
  await device.input('keyevent', 'KEYCODE_SLEEP')
  await until(async () => /mWakefulness=Asleep/.test(await device.inspect('power')), '未进入熄屏状态')
  for (const left of [360000, 240000, 90000, 10000]) {
    await wait(Math.max(0, deadline - performance.now() - left))
    const s = await sample()
    assert.ok(waiting(s) && s.accepted === 0 && s.sound === 0)
    assert.ok(Math.abs(s.remaining - left) < 3500, '待播失去固定时限')
    await hiddenWindow(true)
    await screenOff()
    subscribed()
    console.log('熄屏待播剩余', s.remaining, 'ms')
  }
  await waitForSample(
    (s) => s.missing && !s.active && !s.cinema && !s.waiting && !s.engine && s.remaining === 0,
    '超过十分钟仍占用原生观影服务',
  )
  assert.ok(performance.now() >= deadline - 1200, '服务提前结束')
  await until(() => !!room.member && room.movie?.listeners.length === 0, '原生待播超时未退出观影收听')
  await hiddenWindow(false)
  await screenOff()
  console.log('PASS · 观影待播十分钟后退出收听并释放前台服务，房间连接仍在')
}

async function mixedPause() {
  let paused
  await enter(async () => {
    await room.startLive()
    await tapControl('音频同播')
    await tapControl('应用声音')
    await tapControl('收听')
    const before = await waitForSample(
      (s) => room.receivingLive && s.active && s.live && !s.paused && s.accepted >= 25 && s.sound >= 40,
      '应用声音没有在手机持续输出',
    )
    assert.deepEqual(room.listenerStates, ['absent'])
    assert.ok(before.pauseCount >= 0)
    await device.asyncShell('cmd', 'media_session', 'dispatch', 'pause')
    await waitForSample((s) => s.active && s.live && s.paused, '媒体键未暂停应用声音')
    await wait(600)
    paused = await sample()
    assert.equal(paused.pauseCount, before.pauseCount + 1)
    assert.ok(paused.active && paused.live && paused.paused && room.receivingLive)
    console.log('PASS · 应用声音正常输出后通过媒体会话暂停')
  })

  function stillPaused(s) {
    assert.deepEqual(room.listenerStates, ['absent', 'paused'], '观影入组曾短暂就绪、退出或自动恢复')
    assert.equal(subscribed().hold, 'paused')
    assert.ok(s.active && s.engine && s.paused && s.resumeOnGain === false)
    assert.equal(s.pauseCount, paused.pauseCount)
    assert.equal(s.accepted, paused.accepted)
    assert.equal(s.sound, paused.sound)
  }
  const both = await waitForSample((s) => s.both && s.waiting, '应用声音暂停时未能同时加入观影')
  assert.ok(room.receivingLive)
  stillPaused(both)
  // Remove the live signal before testing recovery. Only movie PCM can satisfy sounding().
  await room.stopLive()
  stillPaused(await waitForSample((s) => s.cinema && s.waiting, '停止应用声音后丢失观影待播'))
  await room.play()
  await waitForSample((s) => s.cinema && !s.waiting, '手机未收到放映端开播状态')
  await wait(Math.max(0, room.movie.anchorMs - Date.now()) + 1400)
  const silent = await sample()
  assert.ok(silent.cinema && room.movie.running && room.sent > 30)
  stillPaused(silent)
  console.log('PASS · 左声道首次入组即报本机暂停，结束应用声音和开播均未解除暂停')

  await device.asyncShell('cmd', 'media_session', 'dispatch', 'play')
  await until(() => !subscribed().hold, '主动恢复后左声道仍在暂停')
  const resumed = await sounding(silent)
  assert.equal(resumed.pauseCount, paused.pauseCount)
  assert.deepEqual(room.listenerStates, ['absent', 'paused', 'ready'])
  await room.disconnect()
  await released()
  console.log('PASS · 主动恢复后仅影片左声道持续输出，放映端断开后服务释放')
}

async function exercise(checkFocus) {
  if (mixed) return mixedPause()
  await enter()
  if (checkFocus) {
    const before = await waitForSample(waiting, '原生观影未进入独立待播状态')
    await room.play()
    await sounding(before)
    await checkFocus({ device, room, subscribed, sample, playing, sounding, hiddenWindow })
    await room.disconnect()
    await released()
    return
  }
  const checkMedia = volumeKeys ? await checkVolumeKeys() : undefined
  await standby(checkMedia)
  if (args.includes('--expire')) return expire()
  const before = await sample()
  await room.play()
  await sounding(before)
  await device.input('keyevent', 'KEYCODE_SLEEP')
  await until(async () => /mWakefulness=Asleep/.test(await device.inspect('power')), '未进入熄屏状态')
  await measureOutput(side + '单侧脉冲', true)
  await hiddenWindow(true)
  if (args.includes('--long')) await endurance()
  // Drain the entire scheduled lead, local synchronization and per-route delay
  // before measuring leakage from the unselected side.
  const listener = subscribed()
  room.opposite(true)
  await wait(
    MOVIE_ADVANCE +
      movieAdvance(room.movie) +
      Math.max(0, listener.audioMs) +
      (listener.tailMs ?? 0) +
      950,
  )
  const quiet = await measureOutput('仅对侧有脉冲', false)
  room.opposite(false)
  await sounding(quiet)
  await roomPause()
  await mediaPause()
  let muted
  await room.withGroup(0, async () => {
    await wait(650)
    muted = await measureOutput('邻享组内静音', false)
    await checkMedia?.()
  })
  await sounding(muted)
  await measureOutput('邻享组内恢复', true)
  await room.disconnect()
  await checkMedia?.()
  await released()
  await hiddenWindow(false)
  await screenOff()
  console.log(
    'PASS ·',
    tv ? '电视' : '手机',
    side,
    '熄屏收听、暂停恢复、组内调音、断开撤权并释放原生播放',
    { packets: room.sent },
  )
}

async function released() {
  await waitForSample(
    (s) => s.missing && !s.active && !s.cinema && !s.waiting && !s.engine && s.remaining === 0,
    '放映端断开后未释放原生观影服务',
  )
}

async function run(checkFocus) {
  try {
    await device.install()
    app = await testHost(args.includes('--https'))
    room = await listenerRoom(app, role)
    await exercise(checkFocus)
  } catch (error) {
    if (tv)
      console.error(
        '电视遥控焦点',
        (await device.asyncUi().catch(() => []))
          .filter(
            (n) => n.focused && /收听|观影|声道|音量|配对|播放|同播/.test(n.text) && n.text.length < 30,
          )
          .map((n) => [n.text, n.kind, n.x, n.y]),
      )
    console.error('末次服务计数', await sample().catch(() => null))
    throw error
  } finally {
    room?.close()
    try {
      device.forceStop()
      if (!checkFocus) await device.wake()
    } finally {
      await app?.close()
    }
  }
}

if (focus) {
  const { withFocusFixture } = await import('./cinema-focus.mjs')
  await withFocusFixture(device, () => assert.equal(silentPhonePid(), phonePid, '无声模拟器已变化'), run)
} else await run()
