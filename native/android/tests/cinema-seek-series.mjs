// Invoked by cinema-device.mjs --qa --https --tv-image --pair --packaged --hd --seek-series.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { MOVIE_PREROLL, moviePosition } from '../../../shared/cinema.ts'
import { until } from './receiver-emulator.mjs'

const at = (when) => wait(Math.max(0, when - Date.now()))

function checkPhones(samples) {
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
        s.ageMs < 1000,
    )
}

// Display counters belong to one decoder generation. PCM counters live across
// seeks. Compare two readings taken wholly inside the new generation in both cases.
async function measure(run, side, read, picture, checkRun, stats) {
  const zero = run.anchorMs - run.positionMs
  let window = Math.ceil((Math.max(Date.now(), run.anchorMs) - zero) / 5000)
  if (window % 2 !== side) window++
  for (let attempt = 1; attempt <= 3; attempt++, window += 2) {
    const begin = zero + window * 5000
    const sample = async (ms) => {
      await at(begin + ms)
      checkRun()
      const [phones, screen] = await Promise.all([read(), picture()])
      const time = Date.now() - begin
      checkRun()
      checkPhones(phones)
      assert.equal(screen.mode, 'async')
      return { phones, screen, time }
    }
    const before = await sample(950)
    const after = await sample(3300)
    Object.assign(stats, { side, attempt, startMs: before.time, endMs: after.time })
    // Discard only bad observation times. Never retry a missed frame, a silent
    // selected side or a non-silent opposite side from a valid window.
    if (before.time > 1750 || after.time > 4400) {
      console.log('跳转 · 采样超窗', JSON.stringify(stats))
      continue
    }
    stats.updates = after.screen.updates - before.screen.updates
    stats.ageMs = after.screen.ageMs
    stats.phones = after.phones.map((s, i) => ({
      packets: s.accepted - before.phones[i].accepted,
      blocks: s.written - before.phones[i].written,
      signal: s.sound - before.phones[i].sound,
      ageMs: s.ageMs,
    }))
    assert.ok(stats.updates >= 25 && stats.ageMs >= 0 && stats.ageMs < 1000)
    for (const [i, phone] of stats.phones.entries()) {
      assert.ok(phone.packets >= 25 && phone.blocks >= 120)
      if (i === side) assert.ok(phone.signal >= phone.blocks * 0.9)
      else assert.equal(phone.signal, 0)
    }
    return
  }
  throw Error('未取得完整的跳转采样窗')
}

export function createSeekSeries() {
  let watch,
    stats = {},
    stage = '前置检查'
  return {
    observe(movie) {
      watch?.(movie)
    },
    reportFailure(error) {
      // Only fixed script names and line numbers. ADB exceptions can carry a
      // complete deep link, pairing digits or the output of a UI query.
      const source = error?.stack?.match(
        /\b(cinema-(?:device|pair-device|seek-series|fixture)|receiver-(?:connect|emulator))\.mjs:(\d+):\d+/,
      )
      if (source) stats.line = Number(source[2])
      console.error('FAIL · 高清连续跳转', stage, source?.[1] ?? '检查环境', JSON.stringify(stats))
    },
    async run({ room, resumed, ids, read, picture, checkAsleep, seekByRemote }) {
      const started = Date.now()
      let playing = resumed
      function checkPair(m) {
        assert.ok(
          m &&
            m.id === resumed.id &&
            m.ownerId === resumed.ownerId &&
            m.durationMs === resumed.durationMs &&
            m.listeners.length === 2,
        )
        for (const [i, role] of ['left', 'right'].entries()) {
          const phone = m.listeners.find((l) => l.id === ids[i])
          assert.ok(phone && !phone.hold && phone.role === role && phone.audioMs === 0)
        }
      }
      const checkRun = () => {
        const m = room.movie
        checkPair(m)
        assert.equal(room.state.members.length, 4)
        assert.ok(
          m.running &&
            m.epoch === playing.epoch &&
            m.anchorMs === playing.anchorMs &&
            m.positionMs === playing.positionMs,
        )
      }

      await at(playing.anchorMs + 700)
      await checkAsleep()
      checkPhones(await read())
      checkRun()
      try {
        for (let i = 0; i < 20; i++) {
          const deltaMs = i % 2 ? -10000 : 10000
          stats = { step: i + 1, deltaMs, fromEpoch: playing.epoch }
          stage = '遥控器焦点'
          let paused, next
          // Arm before dispatch. The pause and automatic replay acknowledgements
          // may both arrive before the ADB key command returns.
          await seekByRemote(deltaMs, () => {
            checkRun()
            const previous = playing
            const pressed = Date.now()
            stage = '跳转停片'
            watch = (m) => {
              checkPair(m)
              if (m.epoch === previous.epoch) {
                assert.ok(
                  !paused &&
                    m.running &&
                    m.positionMs === previous.positionMs &&
                    m.anchorMs === previous.anchorMs,
                )
                return
              }
              if (m.epoch === previous.epoch + 1) {
                assert.ok(!next && !m.running && m.anchorMs === 0)
                if (paused) return assert.equal(m.positionMs, paused.positionMs)
                paused = m
                const received = Date.now()
                const expected = moviePosition(previous, pressed) + deltaMs
                // The WebView refreshes its position every 180 ms. Bound the
                // target by the key dispatch and ACK clocks, never by UI dump time.
                Object.assign(stats, {
                  pauseEpoch: m.epoch,
                  positionMs: m.positionMs,
                  offsetMs: m.positionMs - expected,
                  ackMs: received - pressed,
                })
                assert.ok(expected > 0 && expected < m.durationMs && stats.ackMs < 2000)
                assert.ok(stats.offsetMs >= -650 && stats.offsetMs <= stats.ackMs + 350)
                stage = '自动恢复'
                return
              }
              assert.ok(paused && m.epoch === previous.epoch + 2 && m.running)
              assert.equal(m.positionMs, paused.positionMs)
              if (next) return assert.equal(m.anchorMs, next.anchorMs)
              next = m
              stats.playEpoch = m.epoch
              stats.restartMs = m.anchorMs - pressed
              assert.ok(
                stats.restartMs >= MOVIE_PREROLL && m.anchorMs <= Date.now() + MOVIE_PREROLL + 5000,
              )
            }
          })
          playing = await until(
            () => {
              // Accessing room.movie also propagates any observer error.
              const m = room.movie
              return next && m.epoch === next.epoch && next
            },
            '未收到停片和自动恢复',
            25000,
          )
          stage = '画面和左右声道'
          // Five windows per combination of direction and active side.
          await measure(playing, Math.floor(i / 2) % 2, read, picture, checkRun, stats)
          await checkAsleep()
          checkRun()
          console.log('PASS · 高清跳转', JSON.stringify(stats))
        }
      } finally {
        watch = undefined
      }
      stage = '掉线保护和清理'
      console.log('PASS · 高清跳转 20 次，左右声道各抽查 10 次', Date.now() - started, 'ms')
      return playing
    },
  }
}
