// Control only the disposable, unprivileged emulators used in the native suite.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import project from '../../../package.json' with { type: 'json' }

export function playbackLifecycle(report, component) {
  // A blank, partial or timed-out dump is not evidence that the service was released.
  const missing =
    !report.includes('Nearcast playback') &&
    !report.includes('Nearcast pcm ') &&
    report.split(/\r?\n/).some((line) => line.trim() === 'No services match: ' + component)
  const flag = (key) => {
    const value = new RegExp('\\b' + key + '=(true|false)\\b').exec(report)?.[1]
    return value && value === 'true'
  }
  return { missing, cpuHeld: flag('cpuHeld'), wifiHeld: flag('wifiHeld'), parked: flag('parked') }
}

export async function until(check, label, limit = 18000) {
  const deadline = Date.now() + limit
  do {
    const result = await check()
    if (result) return result
    await wait(350)
  } while (Date.now() < deadline)
  throw new Error(label)
}

export function testPackage(tv) {
  const preview = globalThis.__NEARCAST_NATIVE_PREVIEW__ === true
  const version = preview ? project.version : '0.4.0'
  const name = 'Nearcast-' + (tv ? 'TV' : 'Android') + '-' + version + '.apk'
  if (process.env.NEARCAST_QA_CANDIDATE === '1') {
    const series = version.split('.').slice(0, 2).join('.')
    return 'artifacts/native-' + series + '/candidate/' + name
  }
  const archive = 'release-archive/' + version
  return (version !== project.version && existsSync(archive) ? archive : 'release') + '/' + name
}

export function emulator({ televisionImage, tv, secondary = false }) {
  assert.ok(!televisionImage || tv)
  assert.ok(!secondary || (!televisionImage && !tv))
  const serial = televisionImage ? 'emulator-5682' : secondary ? 'emulator-5684' : 'emulator-5680'
  const adb = (...args) =>
    execFileSync('adb', ['-P', '5078', '-s', serial, ...args.map(String)], {
      // Let the test driver redact connection details before reporting ADB failures.
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 25000,
      maxBuffer: 4194304,
    }).trim()
  const shell = (...args) => adb('shell', ...args)
  assert.match(
    adb('emu', 'avd', 'name'),
    televisionImage ? /^NearcastTVQA\s+OK$/ : secondary ? /^NearcastRightQA\s+OK$/ : /^NearcastQA\s+OK$/,
  )
  assert.equal(shell('getprop', 'ro.kernel.qemu'), '1')
  assert.equal(shell('getprop', 'ro.build.version.sdk'), televisionImage ? '36' : '35')
  assert.equal(
    shell('wm', 'size'),
    televisionImage ? 'Physical size: 1920x1080' : 'Physical size: 720x1560',
  )
  assert.equal(shell('wm', 'density'), 'Physical density: 320')
  if (televisionImage)
    assert.match(shell('pm', 'list', 'features'), /feature:android\.software\.leanback/)
  const key = (k) => shell('input', 'keyevent', 'KEYCODE_' + k)
  const media = (k) => shell('cmd', 'media_session', 'dispatch', k)

  const pkg = tv ? 'lan.nearcast.tv' : 'lan.nearcast'
  const forceStop = () => shell('am', 'force-stop', pkg)
  const wake = async () => {
    key('WAKEUP')
    await wait(650)
    if (!televisionImage) key('MENU')
    await wait(600)
  }
  function ui() {
    return parseUi(adb('exec-out', 'uiautomator', 'dump', '/dev/tty'))
  }
  function parseUi(xml) {
    return [...xml.matchAll(/<node [^>]+>/g)].map(([v]) => {
      const get = (k) => v.match(new RegExp(' ' + k + '="([^"]*)"'))?.[1] ?? ''
      const [l, t, r, b] = (get('bounds').match(/\d+/g) || []).map(Number)
      return {
        text: get('text') || get('content-desc') || get('hint'),
        kind: get('class').split('.').at(-1),
        focused: get('focused') === 'true',
        enabled: get('enabled') === 'true',
        checked: get('checked') === 'true',
        x: (l + r) >> 1,
        y: (t + b) >> 1,
      }
    })
  }
  async function tap(kind, text, select = () => true) {
    const node = await until(
      () =>
        ui().find(
          (n) => n.x > 0 && n.y > 0 && n.y < 1440 && n.kind === kind && n.text === text && select(n),
        ),
      '缺少 ' + (text || kind),
    )
    shell('input', 'tap', node.x, node.y)
    await wait(550)
  }
  const serviceArgs = ['activity', 'service', pkg + '/lan.nearcast.RoomPlaybackService']
  function status(report = shell('dumpsys', ...serviceArgs)) {
    function read(key) {
      return Number(new RegExp(key + '=(\\d+)').exec(report)?.[1] || 0)
    }
    return {
      ...playbackLifecycle(report, serviceArgs[2]),
      active: report.includes('foreground=true'),
      paused: report.includes('paused=true'),
      standby: report.includes('standby=true'),
      hold: report.includes('playlistHold=true'),
      remaining: read('holdRemainingMs'),
      playlist: /buses=\[true,/.test(report),
      live: /buses=\[\w+, true,/.test(report),
      accepted: read('accepted'),
      ageMs: read('ageMs'),
      rejected: read('rejected'),
      written: read('writtenFrames') / 480,
      sound: read('signalBlocks'),
    }
  }
  function asleep() {
    assert.match(shell('dumpsys', 'power'), /mWakefulness=Asleep/)
  }

  // The sender and test room share the Node event loop. Sample counters
  // asynchronously so dumpsys cannot stall audio forwarding.
  async function inspect(...args) {
    return query('shell', 'dumpsys', ...args)
  }
  async function query(...args) {
    const { stdout } = await promisify(execFile)(
      'adb',
      ['-P', '5078', '-s', serial, ...args.map(String)],
      { windowsHide: true, timeout: 24000, maxBuffer: 4194304 },
    )
    return stdout
  }

  async function install() {
    assert.match(adb('install', '-r', testPackage(tv)), /Success/)
    await wake()
    forceStop()
  }
  return {
    adb,
    shell,
    asyncShell: (...args) => query('shell', ...args),
    key,
    media,
    pkg,
    forceStop,
    wake,
    ui,
    tap,
    serviceArgs,
    status,
    asleep,
    inspect,
    install,
    sample: async () => status(await inspect(...serviceArgs)),
    asyncUi: async () => parseUi(await query('exec-out', 'uiautomator', 'dump', '/dev/tty')),
    input: (...args) => query('shell', 'input', ...args),
  }
}
