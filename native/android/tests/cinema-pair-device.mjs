// Invoked only by cinema-device.mjs --qa --tv-image --pair.
// Two distinct, guarded phone AVDs. Synthetic alternating L/R pulses are measured
// at the last software block of each APK. The emulator has no physical speaker.
import assert from 'node:assert/strict'
import { freemem } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'

async function hideKeyboard(device) {
  await wait(500)
  if (/mInputShown=true/.test(await device.inspect('input_method'))) {
    await device.input('keyevent', 'KEYCODE_BACK')
    await wait(520)
  }
}

async function tap(device, label) {
  const tab = label === '邻享观影'
  for (let i = 0; i < 8; i++) {
    const nodes = await device.asyncUi()
    const match = (n) =>
      n.enabled &&
      n.x > 0 &&
      n.x < 720 &&
      (n.text === label || (/声道$/.test(label) && n.text.endsWith(label) && n.text.length < 10))
    const target =
      nodes.find((n) => match(n) && n.kind.endsWith('Button')) ||
      nodes.find((n) => match(n) && n.kind === 'TextView')
    if (target && target.y > 195 && target.y < (tab ? 1490 : 1260)) {
      await device.input('tap', target.x, target.y)
      await wait(530)
      return
    }
    if (!tab && i > 0) {
      const up = target && target.y <= 195
      await device.input('swipe', 42, up ? 460 : 1020, 42, up ? 1020 : 460, 420)
    }
    await wait(550)
  }
  throw Error('双机测试缺少可见控件 ' + label)
}

async function enter(device, role, app, room, series) {
  const url = app.addresses[0]
  // The other AVD may have returned to its lock screen during TV setup.
  if (series || !/mWakefulness=Awake/.test(await device.inspect('power'))) await device.wake()
  const prior = new Set(room.state.members.map((m) => m.id))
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
  if (app.approveTestIdentity) await app.approveTestIdentity(device)
  else await device.tap('Button', '继续连接')
  const code = await until(
    async () =>
      (await device.asyncUi()).find(
        (n) =>
          n.kind === 'EditText' && !n.text && n.enabled && n.x > 0 && n.x < 720 && n.y > 0 && n.y < 1440,
      ),
    '未找到空白配对输入框',
  )
  await device.input('tap', code.x, code.y)
  await until(
    async () => (await device.asyncUi()).some((n) => n.kind === 'EditText' && n.focused),
    '配对输入框未聚焦',
  )
  await device.input('text', room.code)
  await hideKeyboard(device)
  await until(
    async () =>
      (await device.asyncUi()).some((n) => n.kind === 'Button' && n.text === '加入空间' && n.enabled),
    '配对码输入未就绪',
  )
  await device.tap('Button', '加入空间')
  const member = await until(() => room.state.members.find((m) => !prior.has(m.id)), '手机没有加入房间')
  await hideKeyboard(device)
  await tap(device, '邻享观影')
  await tap(device, role === 'left' ? '左声道' : '右声道')
  await tap(device, '加入收听')
  await until(
    () => room.movie?.listeners.some((m) => m.id === member.id && m.role === role && !m.hold),
    '手机声道未就绪',
  )
  await device.input('keyevent', 'KEYCODE_SLEEP')
  await until(async () => /mWakefulness=Asleep/.test(await device.inspect('power')), '手机未进入息屏')
  console.log('PASS · ' + role + ' 独立手机已分配声道并息屏')
  return member.id
}

async function sample(device) {
  const report = await device.inspect(...device.serviceArgs)
  return {
    ...device.status(report),
    cinema: /buses=\[false, false, false, true\]/.test(report),
    waiting: report.includes('cinemaWaiting=true'),
    cinemaRemainingMs: Number(/cinemaRemainingMs=(\d+)/.exec(report)?.[1] ?? -1),
  }
}

// The two APK counters are observed asynchronously, not acoustic measurements.
// Check continuity and 5 s channel isolation, and fail on any change of epoch.
async function runHour(devices, room, first, read, nas, picture) {
  const assertPlaying = () => {
    const m = room.movie
    assert.equal(m?.epoch, first.epoch, '长测发生暂停或跳转 ' + m?.positionMs)
    assert.ok(
      m.running && m.listeners.length === 2 && m.listeners.every((l) => !l.hold),
      '长测收听端有暂停或掉线',
    )
  }
  const sampleBoth = async () => {
    const data = await read()
    assertPlaying()
    for (const s of data)
      assert.ok(s.active && s.cinema && !s.paused && !s.waiting, '手机后台播放未保持')
    return { data, time: Date.now() }
  }
  const untilTime = async (t) => {
    while (Date.now() < t) {
      assertPlaying()
      await wait(Math.min(2000, Math.max(1, t - Date.now())))
    }
  }
  let previous = await sampleBoth(),
    isolated = 0
  const start = previous.time,
    totals = previous.data
  let presented = await picture()
  const initial = presented.updates
  const initialLongGaps = presented.longGaps
  console.log('三机连续播放开始', JSON.stringify({ start, epoch: first.epoch, anchor: first.anchorMs }))
  for (let minute = 1; minute <= 60; minute++) {
    const target = start + minute * 60_000
    // Every five minutes re-check that the opposite phone receives packets
    // and continues writing to the OS without emitting the active channel.
    if (minute % 5 === 0) {
      const base = first.anchorMs + Math.floor((target - 16_000 - first.anchorMs) / 10_000) * 10_000
      for (let side = 0; side < 2; side++) {
        const begin = base + side * 5000
        await untilTime(begin + 1050)
        const before = await sampleBoth()
        await untilTime(begin + 3350)
        const after = await sampleBoth()
        assert.ok(before.time - begin < 1900 && after.time - begin < 4560, 'ADB 超出采样窗口')
        for (const [i, s] of after.data.entries()) {
          const prior = before.data[i]
          const blocks = s.written - prior.written
          assert.ok(blocks > 118 && s.accepted - prior.accepted >= 20, '收听在抽查窗口内停顿')
          const signal = s.sound - prior.sound
          if (i === side) assert.ok(signal >= blocks * 0.9, '指定侧未正常发声')
          else assert.equal(signal, 0, '对侧输出了不属于自己的声音')
        }
        isolated++
      }
      await Promise.all(
        devices.map(async (d) => assert.match(await d.inspect('power'), /mWakefulness=Asleep/)),
      )
    }
    await untilTime(target)
    const next = await sampleBoth()
    const elapsed = next.time - previous.time
    const stats = next.data.map((s, i) => {
      const prior = previous.data[i]
      const packets = s.accepted - prior.accepted,
        blocks = s.written - prior.written
      const signal = s.sound - prior.sound,
        rejected = s.rejected - prior.rejected
      assert.ok(
        packets > (elapsed / 40) * 0.95 && blocks > (elapsed / 10) * 0.95,
        '一分钟收听中断 ' + JSON.stringify({ i, packets, blocks, elapsed }),
      )
      assert.ok(
        signal > blocks * 0.43 && signal < blocks * 0.57,
        '双侧信号占比异常 ' + JSON.stringify({ i, signal, blocks }),
      )
      return { packets, blocks, signal, rejected }
    })
    const screen = await picture()
    const updates = screen.updates - presented.updates
    // Each fixture second has 25 frames. Measure the codec render callbacks separately from JS.
    const pictureMs = screen.time - presented.time
    assert.ok(
      updates > (pictureMs / 40) * 0.9,
      '一分钟内画面更新不足 ' + JSON.stringify({ minute, updates, pictureMs, screen }),
    )
    assert.ok(screen.ageMs >= 0 && screen.ageMs < 1000, '电视画面停滞 ' + screen.ageMs)
    presented = screen
    previous = next
    console.log(
      '三机同播',
      JSON.stringify({
        minute,
        ms: next.time - start,
        isolated,
        updates,
        ageMs: screen.ageMs,
        maxGapMs: screen.maxGapMs,
        longGaps: screen.longGaps - initialLongGaps,
        renderP95Ms: screen.renderP95Ms,
        timed: screen.timed,
        submitted: screen.submitted,
        discarded: screen.discarded,
        longestStreak: screen.longestStreak,
        submissionGapMs: screen.submissionGapMs,
        availableMiB: Math.round(freemem() / 1048576),
        stats,
        segments: nas.check(),
      }),
    )
  }
  assert.equal(isolated, 24)
  assert.ok(presented.timed > 100 && presented.renderP95Ms >= 0, '缺少有效的画面提交时刻及渲染时刻')
  console.log(
    'PASS · 60 分钟电视渲染回调次数',
    presented.updates - initial,
    '超过一秒的间隔数',
    presented.longGaps - initialLongGaps,
  )
  console.log(
    'PASS · 电视从模拟 NAS 连播一小时，两部手机持续息屏，24 次交替声道抽查通过',
    previous.data.map((s, i) => ({
      packets: s.accepted - totals[i].accepted,
      blocks: s.written - totals[i].written,
      rejected: s.rejected - totals[i].rejected,
    })),
  )
}

export function pairDevices() {
  const left = emulator({ televisionImage: false, tv: false })
  const right = emulator({ televisionImage: false, tv: false, secondary: true })
  const devices = [left, right]
  const read = () => Promise.all(devices.map(sample))
  const checkAsleep = () =>
    Promise.all(
      devices.map(async (d) => assert.ok(/mWakefulness=Asleep/.test(await d.inspect('power')))),
    )
  const checkWaiting = () =>
    until(async () => {
      const samples = await read()
      return samples.every(
        (s) =>
          s.active && s.cinema && s.standby && s.waiting && !s.paused && s.cinemaRemainingMs > 30000,
      )
    }, '两侧未同时待播')
  const at = async (when) => {
    await wait(Math.max(0, when - Date.now()))
  }
  return {
    async install() {
      for (const d of devices) await d.install()
    },
    async diagnostic() {
      const stats = await Promise.all(
        devices.map(async (d) => {
          const s = await sample(d).catch(() => undefined)
          const asleep = /mWakefulness=Asleep/.test(await d.inspect('power').catch(() => ''))
          return { asleep, ...s }
        }),
      )
      console.error('两侧原生输出', Date.now(), JSON.stringify(stats))
    },
    async run({
      room,
      app,
      press,
      output,
      finish,
      nas,
      endurance = false,
      picture,
      series,
      seekByRemote,
    }) {
      const l = await enter(left, 'left', app, room, series)
      const r = await enter(right, 'right', app, room, series)
      assert.notEqual(l, r)
      assert.equal(room.state.members.length, 4)
      assert.equal(room.movie.listeners.length, 2)
      if (series) await Promise.all([checkAsleep(), checkWaiting()])
      assert.equal((await output()).cinema, false)
      await press('播放影片')
      const first = await until(() => room.movie?.running && room.movie, '电视没有开播')
      assert.equal(first.positionMs, 0)
      let measured = 0
      for (let cycle = 0; cycle < 10 && measured < 4; cycle++) {
        if (cycle % 2 !== measured % 2) continue
        const begin = first.anchorMs + cycle * 5000
        if (Date.now() > begin + 1250) continue
        await at(begin + 900)
        const before = await read()
        const start = Date.now() - begin
        await at(begin + 3340)
        const after = await read()
        const end = Date.now() - begin
        assert.equal(room.movie.epoch, first.epoch, '放映端意外暂停或换代')
        if (end >= 4750 || start >= 1750) {
          console.log('ADB 读取跨越安全采样窗，保留诊断并待下一相同侧重测', { cycle, start, end })
          continue
        }
        const deltas = after.map((s, index) => {
          assert.ok(s.active && s.cinema && !s.paused && !s.waiting)
          const blocks = s.written - before[index].written
          const active = s.sound - before[index].sound
          const frames = s.accepted - before[index].accepted
          assert.ok(
            blocks > 136 && frames > 30,
            '息屏接收/播放中断 ' + JSON.stringify({ cycle, index, blocks, active, frames, start, end }),
          )
          if (index === cycle % 2)
            assert.ok(active >= blocks * 0.9, '当前手机没有输出指定侧信号 ' + active + '/' + blocks)
          else assert.equal(active, 0, '另一侧手机输出了不属于自己的信号')
          return { blocks, active, frames }
        })
        measured++
        console.log('PASS · 息屏交替单侧信号', cycle % 2 ? '右' : '左', { start, end }, deltas)
      }
      assert.equal(measured, 4, '未能取得四个完整的左右交替窗口')
      const observed = await picture()
      assert.ok(
        observed.updates > 200 && observed.ageMs >= 0 && observed.ageMs < 1000,
        '电视画面未持续更新',
      )
      console.log('PASS · 电视画面独立更新', observed)
      assert.equal(observed.mode, 'async', '专用电视未使用异步视频解码')
      if (endurance) await runHour(devices, room, first, read, nas, picture)
      await checkAsleep()
      await press('电视也参与同播')
      await until(
        async () => room.movie.listeners.length === 3 && (await output()).sound > 55,
        '电视未加入原生立体声',
      )
      assert.equal(room.movie.epoch, first.epoch)
      console.log('PASS · 电视加入同播，双手机继续且播放代次不变')
      await press('只用外部音箱')
      await until(
        async () => room.movie.listeners.length === 2 && !(await output()).cinema,
        '电视声音未独立关闭',
      )
      const continued = await read()
      await wait(1750)
      const next = await read()
      assert.ok(next.every((s, i) => s.accepted > continued[i].accepted + 25))
      left.media('pause')
      await until(
        () => !room.movie?.running && room.movie?.listeners.find((x) => x.id === l)?.hold === 'paused',
        '左侧暂停未保护整组播放',
      )
      const paused = room.movie
      await wait(700)
      const held = await read()
      await wait(1350)
      const after = await read()
      assert.equal(paused.epoch, room.movie.epoch)
      assert.equal(paused.positionMs, room.movie.positionMs)
      assert.ok(held.every((s, i) => s.sound === after[i].sound))
      if (series) {
        assert.equal(paused.epoch, first.epoch + 1)
        assert.ok(after.every((s, i) => s.active && s.cinema && (i === 0 ? s.paused : s.waiting)))
      }
      left.media('play')
      await until(() => room.movie?.listeners.every((m) => !m.hold), '暂停的一侧未恢复就绪')
      assert.equal(room.movie.running, false)
      if (series) await checkWaiting()
      await press('播放影片')
      const resumed = await until(
        () => room.movie?.running && room.movie.epoch > paused.epoch && room.movie,
        '恢复后未重新播放',
      )
      assert.equal(resumed.positionMs, paused.positionMs)
      await until(
        async () =>
          (await read()).every(
            (s, i) => s.active && !s.waiting && !s.paused && s.accepted > after[i].accepted + 30,
          ),
        '双侧未同时恢复',
      )
      console.log('PASS · 左侧系统暂停触发电视停片，双侧恢复后从原位置继续', resumed.positionMs)
      let playing = resumed
      if (series) {
        assert.equal(resumed.epoch, paused.epoch + 1)
        playing = await series.run({
          room,
          resumed,
          ids: [l, r],
          devices,
          read,
          picture,
          checkAsleep,
          seekByRemote,
        })
      }
      right.forceStop()
      await until(
        () =>
          !room.movie?.running &&
          room.movie?.listeners.length === 1 &&
          room.movie?.listeners[0].id === l,
        '右侧断开未保护整组播放',
        32000,
      )
      if (series) assert.equal(room.movie.epoch, playing.epoch + 1)
      await finish()
      await until(
        async () => !room.movie && !(await sample(left)).cinema && !(await output()).cinema,
        '结束放映未收回队列',
      )
      console.log('PASS · 右侧掉线保护，结束整场释放所有播放资源，NAS 分段数', nas.check())
    },
    async cleanup() {
      await Promise.all(
        devices.map(async (device) => {
          try {
            device.forceStop()
          } finally {
            await device.wake()
          }
        }),
      )
    },
  }
}
