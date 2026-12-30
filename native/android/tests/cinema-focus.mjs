// Invoked only by cinema-listener-device.mjs --qa --focus after the silent AVD checks.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { MOVIE_STEP, moviePosition } from '../../../shared/cinema.ts'
import { focusPackage, withFocusApk } from './fixture-apk.mjs'
import { until } from './receiver-emulator.mjs'

export async function withFocusFixture(device, samePhone, run) {
  const { adb, shell } = device
  function verifyPhone() {
    samePhone()
    assert.equal(shell('am', 'get-current-user'), '0')
  }
  function requireAbsent() {
    verifyPhone()
    assert.equal(shell('pm', 'list', 'packages', '-u', focusPackage), '', '拒绝覆盖已有焦点测试包')
  }
  requireAbsent()
  await withFocusApk(async ({ apk, version }) => {
    function ownsFixture() {
      verifyPhone()
      return shell('dumpsys', 'package', focusPackage)
        .split(/\r?\n/)
        .some((line) => line.trim() === 'versionName=' + version)
    }
    requireAbsent()
    try {
      assert.match(adb('install', '--no-incremental', '--user', '0', apk), /Success/)
      assert.ok(ownsFixture(), '无法确认本次焦点测试包')
      await run(checkFocus)
    } finally {
      // A timed-out install may still have committed. Remove only this run's build.
      if (ownsFixture()) {
        assert.match(adb('uninstall', focusPackage), /Success/)
        requireAbsent()
        console.log('PASS · 已卸载本次无声焦点测试包')
      }
    }
  })
}

// The foreground activity reports the actual request result and attributes. Its
// sticky loss flag and timeout rule out measuring after a premature focus release.
async function command(device, step, release = false) {
  const component = focusPackage + '/' + focusPackage + '.Focus'
  const state = step === 'ready' ? 'idle' : release ? 'released' : 'held'
  const output = await device.asyncShell(
    'am',
    'start',
    '-W',
    '--user',
    '0',
    '-n',
    component,
    '--es',
    'step',
    release ? 'release' : step,
  )
  assert.ok(/Status: ok/.test(output), '没有启动本次焦点测试 Activity')
  return until(
    async () => {
      const report = await device.inspect('activity', component, 'nearcast-focus')
      const line = /QA focus ([^\r\n]+)/.exec(report)?.[1]
      if (!line) return
      const status = Object.fromEntries(line.split(' ').map((item) => item.split('=')))
      if (status.step !== step) return
      assert.equal(status.interrupted, 'false', '测试应用持有焦点期间遭到抢占')
      assert.ok(!['denied', 'aborted'].includes(status.state), '系统拒绝焦点或测试应用提前释放')
      if (status.focused !== 'true' || status.state !== state) return
      if (step !== 'ready') {
        assert.equal(status.result, '1', '未获 AUDIOFOCUS_REQUEST_GRANTED')
        assert.equal(status.usage, '5', '焦点用途不是 USAGE_NOTIFICATION')
        assert.equal(status.gain, step === 'duck' ? '3' : '2', '实际焦点类型不符')
      }
      return status
    },
    '无法确认测试应用焦点 ' + step + ' ' + state,
    6000,
  )
}

async function checkFocus({ device, room, subscribed, sample, playing, sounding, hiddenWindow }) {
  const { id, epoch, anchorMs } = room.movie
  const media = (key) => device.asyncShell('cmd', 'media_session', 'dispatch', key)
  function clock() {
    const m = room.movie
    assert.ok(
      m?.id === id && m.running && m.epoch === epoch && m.anchorMs === anchorMs,
      '焦点变化影响了放映端时钟',
    )
    return { position: moviePosition(m, Date.now()), sent: room.sent, time: performance.now() }
  }
  function progressed(start) {
    const end = clock()
    const ms = end.time - start.time
    assert.ok(end.position - start.position >= ms - 100, '影片计时未持续推进')
    assert.ok(end.sent - start.sent >= (ms / MOVIE_STEP) * 0.9, '放映端发包中断')
    return ms
  }
  async function withGrant(step, measure) {
    await command(device, step)
    console.log('已确认系统授予 USAGE_NOTIFICATION 焦点', step)
    let released
    try {
      await measure()
    } finally {
      released = await command(device, step, true)
    }
    assert.ok(Number(released.heldMs) >= 2000, '焦点授予窗口不足两秒')
    console.log('已归还焦点', step, Number(released.heldMs), 'ms')
  }
  async function resumed(reference, count) {
    const s = await sounding(reference)
    assert.equal(s.pauseCount, count)
    assert.equal(s.resumeOnGain, false)
    assert.equal(s.focusDucked, false)
    assert.equal(subscribed().hold, undefined)
    await hiddenWindow(true)
    clock()
    return s
  }

  // Establish the backgrounded baseline before the first focus request.
  await command(device, 'ready')
  const before = await sounding(await sample())
  await hiddenWindow(true)
  assert.equal(subscribed().hold, undefined)
  const holds = room.holdReports
  let last = before
  await withGrant('duck', async () => {
    let start, first
    let ducked = false,
      paused = false,
      continuous = true,
      fresh = true
    do {
      last = await sample()
      first ??= last
      start ??= clock()
      paused ||= last.paused
      continuous &&= playing(last) && !subscribed().hold
      fresh &&= last.ageMs < 1000 && last.rejected === before.rejected
      ducked ||= last.focusDucked === true
      if (performance.now() - start.time >= 2600) break
      await wait(350)
    } while (true)
    const ms = progressed(start)
    const packets = last.accepted - first.accepted
    const blocks = last.written - first.written
    const signal = last.sound - first.sound
    const reported = room.holdReports - holds
    console.log('提示期间', { packets, blocks, signal, paused, reported, focusDucked: ducked })
    // Check the original regression before requiring the new diagnostic fields,
    // so older APKs fail with the actual pause instead of a missing counter.
    assert.ok(continuous && !reported, 'MAY_DUCK 导致本机暂停、进入待播或向房间上报 hold')
    assert.ok(fresh, '提示期间接收异常')
    assert.ok(packets >= (ms / MOVIE_STEP) * 0.8, '提示期间 PCM 接收中断')
    assert.ok(blocks >= (ms / 10) * 0.8 && signal >= blocks * 0.8, '提示期间有效声音块不足')
    assert.ok(before.pauseCount >= 0, '缺少 pauseCount 诊断')
    assert.equal(last.pauseCount, before.pauseCount, '提示期间出现短暂暂停')
    assert.equal(last.resumeOnGain, false)
    await hiddenWindow(true)
  })
  last = await resumed(last, before.pauseCount)
  assert.equal(room.holdReports, holds, '提示归还焦点时上报 hold')
  console.log('PASS · MAY_DUCK 期间及归还后后台收听和放映持续')

  // The same usage with TRANSIENT must really interrupt this listener. A media
  // pause while interrupted cancels the automatic resume, even if already paused.
  for (const manual of [false, true]) {
    const count = last.pauseCount + 1
    async function paused(auto) {
      const s = await sample()
      assert.ok(s.active && s.engine && s.cinema && s.paused && !s.waiting && !s.standby && !s.hold)
      assert.equal(s.pauseCount, count)
      assert.equal(s.resumeOnGain, auto)
      assert.equal(subscribed().hold, 'paused')
      return s
    }
    async function stillPaused(auto) {
      const start = clock()
      await wait(1900)
      const s = await paused(auto)
      assert.equal(s.accepted, last.accepted)
      assert.equal(s.sound, last.sound)
      progressed(start)
      await hiddenWindow(false)
    }
    await withGrant(manual ? 'manual' : 'transient', async () => {
      await until(
        async () => (await sample()).paused && subscribed().hold === 'paused',
        'TRANSIENT 未触发本机暂停和房间 hold',
        5500,
      )
      await wait(450)
      last = await paused(true)
      if (manual) {
        await media('pause')
        await until(
          async () => (await sample()).resumeOnGain === false,
          '系统媒体暂停未取消自动恢复',
          4500,
        )
      }
      await stillPaused(!manual)
    })
    if (manual) {
      await stillPaused(false)
      await media('play')
    }
    last = await resumed(last, count)
    console.log(
      'PASS ·',
      manual ? '归还焦点后保持手动暂停，媒体播放键恢复' : 'TRANSIENT 本机暂停并自动恢复',
    )
  }
}
