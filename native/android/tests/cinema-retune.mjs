// Invoked by cinema-device.mjs --qa --https --tv-image --pair --packaged --hd --retune.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { MOVIE_PREROLL, moviePosition } from '../../../shared/cinema.ts'
import { until } from './receiver-emulator.mjs'

const at = (when) => wait(Math.max(0, when - Date.now()))
const label = '本机声音补偿'
const reset = label + '归零'

// The guarded phone is 720 x 1560. Only scroll at the outer gutter. WebView
// can expose a slider with its value as text and a separate accessible label.
async function control(phone, clearing, stats) {
  for (let i = 0; i < 8; i++) {
    const nodes = await phone.asyncUi()
    const title = nodes.find((n) => n.text === label && n.kind !== 'SeekBar')
    const button = nodes.find((n) => n.text === reset && n.kind.endsWith('Button'))
    const step = nodes.find((n) => n.text === label + ' +50ms' && n.kind.endsWith('Button'))
    const bars = nodes.filter(
      (n) =>
        n.kind === 'SeekBar' &&
        n.enabled &&
        (n.text.includes(label) ||
          (button &&
            ((title && Math.abs(title.y - button.y) < 45 && n.x > title.x) ||
              (step && step.y > n.y && step.y - n.y <= 125)) &&
            n.x < button.x &&
            n.y >= button.y - 30 &&
            n.y <= button.y + 125)),
    )
    const target = clearing ? button : bars.length === 1 && bars[0]
    stats.ui = {
      attempt: i + 1,
      titleY: title?.y,
      resetY: button?.y,
      stepY: step?.y,
      barY: bars[0]?.y,
      matched: bars.length,
    }
    if (target?.enabled && target.y > 235 && target.y < 1240 && target.x > 75 && target.x < 690)
      return target
    const anchor = target || button || title
    const above = anchor
      ? anchor.y <= 235
      : nodes.some((n) => ['左右音箱精调', '音量与授权', '出声设备'].includes(n.text))
    if (i && nodes.some((n) => n.text === '邻享观影' || n.text.includes(label)))
      await phone.input('swipe', 42, above ? 460 : 1020, 42, above ? 1020 : 460, 420)
    await wait(520)
  }
  throw Error('未找到观影声音补偿控件')
}

function checkPhones(samples) {
  assert.equal(samples.length, 2)
  for (const s of samples)
    assert.ok(
      s.active &&
        s.cinema &&
        !s.paused &&
        !s.standby &&
        !s.waiting &&
        s.cinemaRemainingMs === 0 &&
        s.accepted > 0 &&
        s.written > 0 &&
        s.ageMs >= 0 &&
        s.ageMs < 1000,
    )
}

// Observe two full seconds strictly inside each 5 s interval. Use media
// position, including the non-zero seek point, to determine the active side.
async function measure(playing, shifted, read, picture, check, stats) {
  const zero = playing.anchorMs - playing.positionMs
  let window = Math.ceil((Math.max(Date.now(), playing.anchorMs) - zero) / 5000)
  const sample = async () => {
    check()
    const [phones, screen] = await Promise.all([read(), picture()])
    const time = Date.now()
    check()
    checkPhones(phones)
    assert.equal(screen.mode, 'async')
    return { time, phones, screen }
  }
  for (let n = 0; n < 2; n++, window++) {
    for (let attempt = 1; ; attempt++, window += 2) {
      const start = zero + window * 5000
      await at(start + 950)
      const before = await sample()
      await wait(2000)
      const after = await sample()
      const side = window % 2
      const result = {
        side,
        attempt,
        startMs: before.time - start,
        endMs: after.time - start,
      }
      stats.sample = result
      // Retry only if ADB overran the observation window. A real signal,
      // transport or picture failure in a valid window always fails the test.
      if (result.startMs > 1750 || result.endMs > 4400) {
        assert.ok(attempt < 3)
        continue
      }
      result.updates = after.screen.updates - before.screen.updates
      result.ageMs = after.screen.ageMs
      result.phones = after.phones.map((s, i) => ({
        packets: s.accepted - before.phones[i].accepted,
        blocks: s.written - before.phones[i].written,
        signal: s.sound - before.phones[i].sound,
      }))
      assert.ok(result.updates >= 25 && result.ageMs >= 0 && result.ageMs < 1000)
      for (const [i, phone] of result.phones.entries()) {
        assert.ok(phone.packets > 30 && phone.blocks > 136)
        if (shifted ? side === 0 : i === side) assert.ok(phone.signal >= phone.blocks * 0.9)
        else assert.equal(phone.signal, 0)
      }
      console.log('PASS · 观影音频', shifted ? '右侧提前 5 秒' : '归零', JSON.stringify(result))
      break
    }
  }
}

export function createRetuneSeries() {
  let watch
  let stage = '前置检查'
  const stats = {}
  return {
    observe(movie, members) {
      watch?.(movie, members)
    },
    reportFailure(error) {
      // Never print a command, exception message, UI hierarchy, ID or address.
      const source = error?.stack?.match(
        /\b(cinema-(?:device|pair-device|retune|fixture)|receiver-(?:connect|emulator))\.mjs:(\d+):\d+/,
      )
      if (source) stats.line = Number(source[2])
      console.error('FAIL · 观影右侧调音', stage, source?.[1] ?? '检查环境', JSON.stringify(stats))
    },
    async run({ room, resumed, ids, read, picture, checkAsleep, devices }) {
      const right = devices[1]
      let pressed, adjusted, paused, playing, clearing, restored
      let dirty = false
      const sleep = async () => {
        await right.input('keyevent', 'KEYCODE_SLEEP')
        await until(async () => /mWakefulness=Asleep/.test(await right.inspect('power')), '未息屏')
        await checkAsleep()
      }
      const check = () => watch(room.movie, room.state.members)
      // Check every snapshot, including transient holds that may clear before
      // the swipe command returns. Exactly one pause and restart are allowed.
      watch = (m, members) => {
        assert.ok(
          m &&
            m.id === resumed.id &&
            m.ownerId === resumed.ownerId &&
            m.durationMs === resumed.durationMs &&
            members.length === 4 &&
            m.listeners.length === 2,
        )
        const [l, r] = ids.map((id) => m.listeners.find((s) => s.id === id))
        assert.ok(l && r && l.role === 'left' && r.role === 'right' && l.audioMs === 0)
        stats.epoch = m.epoch
        stats.audioMs = r.audioMs
        stats.held = Number(!!l.hold) + Number(!!r.hold)
        assert.equal(stats.held, 0)
        if (m.epoch === resumed.epoch) {
          assert.ok(!paused && m.running && m.anchorMs === resumed.anchorMs)
          assert.equal(m.positionMs, resumed.positionMs)
          if (!adjusted && r.audioMs === 0) return
          assert.ok(pressed && r.audioMs === -5000)
          if (!adjusted) {
            adjusted = Date.now()
            stats.adjustMs = adjusted - pressed
            stage = '等待电视暂停'
          }
          return
        }
        assert.ok(adjusted)
        if (m.epoch === resumed.epoch + 1) {
          assert.ok(!playing && !m.running && !m.anchorMs && r.audioMs === -5000)
          if (paused) return assert.equal(m.positionMs, paused.positionMs)
          paused = m
          stats.positionMs = m.positionMs
          stats.pauseMs = Date.now() - adjusted
          assert.ok(stats.pauseMs < 2000)
          assert.ok(Math.abs(moviePosition(resumed, Date.now()) - m.positionMs) < 650)
          stage = '等待电视自动续播'
          return
        }
        assert.ok(paused && m.running && m.epoch === resumed.epoch + 2)
        assert.equal(m.positionMs, paused.positionMs)
        if (!playing) {
          stats.leadMs = m.anchorMs - Date.now()
          assert.ok(Math.abs(stats.leadMs - MOVIE_PREROLL - 5000) < 650)
          playing = m
        }
        assert.equal(m.anchorMs, playing.anchorMs)
        if (clearing && r.audioMs === 0) restored = m
        else assert.ok(!restored && r.audioMs === -5000)
      }
      try {
        await at(resumed.anchorMs + 1200)
        await checkAsleep()
        checkPhones(await read())
        check()
        stage = '右机定位本机声音补偿'
        await right.wake()
        const bar = await control(right, false, stats)
        check()
        stage = '右机滑到提前 5 秒'
        pressed = Date.now()
        dirty = true
        await right.input('swipe', bar.x, bar.y, 24, bar.y, 450)
        await until(
          () => {
            check()
            return playing
          },
          '未自动恢复',
          25000,
        )
        console.log('PASS · 右机提前 5 秒，电视重新预读并自动续播', JSON.stringify(stats))
        stage = '息屏检查双侧同时有声和静音'
        await sleep()
        await measure(playing, true, read, picture, check, stats)
        await checkAsleep()
        stage = '右机本机声音补偿归零'
        await right.wake()
        const button = await control(right, true, stats)
        check()
        clearing = true
        await right.input('tap', button.x, button.y)
        await until(() => {
          check()
          return restored
        }, '归零未确认')
        dirty = false
        stage = '息屏检查左右恢复交替'
        await sleep()
        // Let the old 5 s of advance drain before checking steady delivery.
        await wait(5000)
        await measure(restored, false, read, picture, check, stats)
        await checkAsleep()
        check()
        stage = '掉线保护和清理'
        return restored
      } finally {
        watch = undefined
        if (dirty) {
          // The room observer may already be faulted. Restore only via the
          // named reset button and preserve the original failure diagnostic.
          stats.cleanupTap = 0
          try {
            await right.wake()
            const button = await control(right, true, {})
            await right.input('tap', button.x, button.y)
            stats.cleanupTap = 1
            await wait(650)
          } catch {}
        }
      }
    },
  }
}
