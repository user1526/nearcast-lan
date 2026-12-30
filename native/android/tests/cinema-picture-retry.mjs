// Invoked by cinema-device.mjs --qa --https --tv-image --picture-retry[-offline].
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { children, one, text } from '../../../client/audio/m4a-index.ts'
import { MOVIE_PREROLL, moviePosition } from '../../../shared/cinema.ts'
import { until } from './receiver-emulator.mjs'

const seconds = 40

// Check the actual muxer output. The two 25 fps AVC blocks must contain no
// audio, even with different AAC packet sizes or a different FFmpeg build.
function videoBlocks(bytes, blockSize) {
  const boxes = children(new DataView(bytes.buffer, bytes.byteOffset, bytes.length))
  const tables = {}
  for (const { tag, body } of children(one(boxes, 'moov'))) {
    if (tag !== 'trak') continue
    const media = children(one(children(body), 'mdia'))
    const type = text(one(media, 'hdlr'), 8, 4)
    tables[type] = children(one(children(one(media, 'minf')), 'stbl'))
  }
  const audio = one(tables.soun, 'stco')
  let offset = one(tables.vide, 'stco').getUint32(8)
  for (let i = 0; i < audio.getUint32(4); i++)
    assert.ok(audio.getUint32(8 + i * 4) < offset, '测试片必须先排完音轨再写视频')
  const sizes = one(tables.vide, 'stsz')
  assert.equal(sizes.getUint32(4), 0)
  assert.equal(sizes.getUint32(8), seconds * 25)
  const requested = [10 * 25, 22 * 25]
  const targets = []
  for (let i = 0; i < seconds * 25; i++) {
    const end = offset + sizes.getUint32(12 + i * 4)
    const start = Math.ceil(offset / blockSize) * blockSize
    if (targets.length < requested.length && i >= requested[targets.length] && start < end)
      targets.push({ start, frameMs: i * 40 })
    offset = end
  }
  assert.equal(offset, bytes.length, '视频样本没有连续排列至片尾')
  assert.equal(targets.length, requested.length)
  return targets
}

export function createPictureRetry({ offline = false } = {}) {
  let targets, watch
  return {
    seconds,
    prepare(bytes, blockSize) {
      targets = videoBlocks(bytes, blockSize).slice(0, offline ? 1 : 2)
      console.log('合成片 · 指定停帧视频段', targets)
      return new Set(targets.map((t) => t.start))
    },
    observe(movie, members) {
      watch?.(movie, members)
    },
    async run({ room, nas, play, picture, output, visible, finish }) {
      const initial = room.movie
      const members = room.state.members.map((m) => m.id).sort()
      assert.equal(members.length, 4)
      assert.deepEqual(initial.listeners.map((l) => l.role).sort(), ['left', 'right'])
      const changes = [{ movie: initial }]
      // Capture every public room snapshot. Both ACKs can arrive between polls.
      watch = (movie, current) => {
        assert.ok(
          movie &&
            movie.id === initial.id &&
            movie.ownerId === initial.ownerId &&
            movie.durationMs === initial.durationMs &&
            isDeepStrictEqual(current.map((m) => m.id).sort(), members) &&
            isDeepStrictEqual(movie.listeners, initial.listeners),
          '影片、放映设备或左右听众发生变化',
        )
        const prev = changes.at(-1).movie
        if (prev.epoch === movie.epoch) return assert.ok(isDeepStrictEqual(prev, movie))
        assert.equal(movie.epoch, prev.epoch + 1)
        assert.equal(movie.running, !prev.running)
        const at = Date.now()
        if (movie.running) {
          assert.equal(movie.positionMs, prev.positionMs, '续播没有使用房间暂停点')
          assert.ok(Math.abs(movie.anchorMs - at - MOVIE_PREROLL) < 500, '开播预读窗口异常')
        } else {
          assert.equal(movie.anchorMs, 0)
          assert.ok(Math.abs(moviePosition(prev, at) - movie.positionMs) < 750, '保护暂停点偏离播放进度')
          // Wait for the room's first pause ACK so the original audio cursor
          // stays healthy. Polling here could miss the automatic read of byte 0.
          if (offline && changes.length === 2) nas.suspend()
        }
        changes.push({ movie, at, reads: nas.reads.length })
      }
      const transition = (index, label) => until(() => room.movie && changes[index], label, 20000)

      async function checkPlaying(run) {
        assert.equal(room.movie.epoch, run.epoch)
        const before = await picture()
        const counts = room.counts
        await wait(2400)
        const screen = await picture()
        assert.equal((await output()).cinema, false, '放映端误加入回听')
        assert.equal(room.movie.epoch, run.epoch, '正常播放窗口内意外切换播放状态')
        assert.equal(screen.mode, 'async')
        assert.ok(screen.ageMs >= 0 && screen.ageMs < 1000 && screen.updates - before.updates >= 40)
        assert.ok(
          room.counts.every((n, i) => n >= counts[i] + 40),
          '两侧没有持续收到音频',
        )
        console.log('PASS · 电视画面和两侧音频持续更新', {
          epoch: run.epoch,
          updates: screen.updates - before.updates,
          ageMs: screen.ageMs,
          packets: room.counts,
        })
      }

      async function checkPause(index, run) {
        const pause = await transition(index * 2 + 2, '没有收到保护暂停')
        const target = targets[index]
        const read = nas.reads.find((r) => r.start === target.start)
        assert.ok(read && !read.finished && read.requestedAt < pause.at, '暂停前没有阻塞指定视频段')
        await until(() => read.cancelledAt, '旧视频读取没有被取消', 2000)
        const heldMs = read.cancelledAt - read.requestedAt
        assert.ok(heldMs >= 400 && heldMs < 5000, '视频读取未在 HTTP 读超时前被看门狗取消')
        const { positionMs } = pause.movie
        assert.ok(positionMs >= target.frameMs - 1000 && positionMs <= target.frameMs + 2000)
        const leads = room.throughMs(run.epoch).map((end) => end - positionMs)
        assert.ok(
          leads.every((ms) => ms > 130),
          '保护暂停时音频余量不足',
        )
        console.log('PASS · 视频读取取消且两侧有音频余量', { positionMs, heldMs, leads })
        return pause
      }

      async function checkOffline(paused) {
        const counts = room.counts
        function checkStopped() {
          assert.equal(room.movie.epoch, paused.movie.epoch, 'NAS 掉线后意外切换播放状态')
          assert.deepEqual(room.counts, counts, '保护暂停时仍在发包')
        }
        await until(() => nas.blocked > 0, '未发起自动预读', 4000)
        // Keep the NAS offline through the native and WebView timeouts. One
        // transport retry of the same validated range is allowed within a turn.
        await until(
          () => {
            checkStopped()
            return Date.now() - paused.at >= 25000
          },
          '未完成掉线观察',
          30000,
        )
        await visible('已保留进度')
        checkStopped()
        const attempts = nas.reads.slice(paused.reads)
        assert.equal(attempts.length, nas.blocked)
        assert.ok(attempts.length >= 1 && attempts.length <= 2, '自动预读请求次数异常')
        assert.ok(
          attempts.every(
            (r) => r.start === 0 && r.end === nas.reads[0].end && !r.finished && r.cancelledAt,
          ),
          '自动预读没有撤销全部首段请求',
        )
        assert.ok(attempts[0].cancelledAt - attempts[0].requestedAt >= 4500, '首段未等到读取超时')
        const reads = nas.check()
        nas.resume()
        await wait(2500)
        checkStopped()
        assert.equal(nas.reads.length, reads, 'NAS 恢复后未经操作就重新读取')
        console.log('PASS · 自动预读时掉线 25 秒，恢复网络后仍保持暂停', {
          positionMs: paused.movie.positionMs,
          attempts: attempts.length,
        })
        return paused
      }

      async function checkCooldown(paused) {
        const resumed = await transition(3, '未从首次停帧自动恢复')
        const fresh = nas.reads.slice(paused.reads, resumed.reads)
        assert.ok(
          fresh.some((r) => r.start === 0 && r.finished),
          '自动恢复未重新读取首段',
        )
        nas.check()
        console.log('PASS · 首次停帧后携带 If-Range 重读首段并自动续播', {
          positionMs: resumed.movie.positionMs,
          restartMs: resumed.at - paused.at,
        })
        await room.verify(resumed.movie.epoch)
        await checkPlaying(resumed.movie)

        const second = await checkPause(1, resumed.movie)
        assert.ok(second.at - paused.at < 120000)
        const counts = room.counts
        await visible('画面持续落后')
        await visible('已保留进度')
        await wait(4000)
        assert.equal(room.movie.epoch, second.movie.epoch, '两分钟内重复自动播放')
        assert.equal(nas.reads.length, second.reads, '第二次停帧后仍在自动读取')
        assert.deepEqual(room.counts, counts, '保持暂停时仍在发包')
        return second
      }

      try {
        const first = await play()
        await checkPlaying(first)
        const paused = await checkPause(0, first)
        // The first stall is early enough that block zero still fits in the
        // minimum 24-block TV cache. The next read must validate it again.
        assert.ok(paused.reads < 24, '首次停帧前的读取量已达到缓存上限')
        assert.equal(nas.reads.slice(0, paused.reads).filter((r) => r.start === 0).length, 1)
        const stop = offline ? await checkOffline(paused) : await checkCooldown(paused)
        const before = nas.reads.length
        const manual = await play()
        assert.equal(manual.epoch, stop.movie.epoch + 1)
        if (offline) {
          assert.ok(
            nas.reads.slice(before).some((r) => r.start === 0 && r.finished),
            '手动续播没有成功重读首段',
          )
          await until(
            () => {
              assert.equal(room.movie.epoch, manual.epoch, '手动续播后再次中断')
              return nas.check() > 35
            },
            '手动续播后未持续读取高清片',
            15000,
          )
        }
        await checkPlaying(manual)
        console.log(
          offline
            ? 'PASS · 掉线恢复后遥控器原位续播'
            : 'PASS · 两分钟内再次停帧保持暂停，遥控器原位续播',
          { ranges: nas.check() },
        )
      } finally {
        watch = undefined
      }
      await finish()
    },
  }
}
