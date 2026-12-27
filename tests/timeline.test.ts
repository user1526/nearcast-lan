import test from 'node:test'
import assert from 'node:assert/strict'
import { applyAudio, advanceAudio, stopped } from '../server/timeline.ts'
import {
  getNextTrack,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_MS,
  PCM_WINDOW_MS,
  positionAt,
  trackEndAt,
  type AudioTimeline,
  type LoopMode,
} from '../shared/media.ts'
import { LIMITS } from '../shared/protocol.ts'

const list = Array.from({ length: LIMITS.files }, (_, i) => ({
  trackId: String(i),
  durationMs: 1 + ((i * 37) % 1000),
}))
const start = 1_800_000_000_000
function playing(size: number, index: number, loop: LoopMode): AudioTimeline {
  const item = list[index]!
  return {
    ...stopped(12),
    ...item,
    loop,
    playlist: list.slice(0, size),
    positionMs: Math.floor(item.durationMs / 3),
    running: true,
    anchorMs: start,
  }
}

test('延迟的时间线更新等价于按时逐首切换，覆盖三种模式、所有列表容量及边界前后一毫秒', () => {
  for (const mode of ['one', 'off', 'all'] as const) {
    for (let n = 1; n <= list.length; n++) {
      for (let index = 0; index < n; index++) {
        const current = playing(n, index, mode)
        const end = trackEndAt(current)
        assert.strictEqual(advanceAudio(current, end - 1), current)
        let boundary = end
        let active = index
        for (let step = 0; step < n * 2 + 1; step++) {
          const next =
            mode === 'one' ? active : active === n - 1 ? (mode === 'all' ? 0 : -1) : active + 1
          const advanced = advanceAudio(current, boundary)
          assert.equal(advanced.revision, 13)
          assert.equal(advanced.anchorMs, boundary)
          assert.equal(advanced.running, next !== -1)
          assert.equal(advanced.trackId, String(next === -1 ? active : next))
          if (next === -1) {
            assert.equal(advanced.positionMs, list[active]!.durationMs)
            assert.strictEqual(advanceAudio(advanced, boundary + 60_000), advanced)
            break
          }
          active = next
          assert.equal(advanced.positionMs, 0)
          assert.equal(positionAt(advanced, boundary + 1), 1)
          boundary += list[active]!.durationMs
        }
      }
    }
  }
})

test('分段播放与分段上传独立，保留小 M4A 的有效标记并在切换后清除', () => {
  const rows = [
    { mime: 'audio/x-m4a', durationMs: PCM_WINDOW_MS + 1, hint: true, expected: true },
    { mime: 'audio/wav', durationMs: 100_000, hint: true, expected: false },
    { mime: 'audio/mp4', durationMs: PCM_WINDOW_MS, hint: true, expected: false },
    { mime: 'audio/mp4', durationMs: 100_000, hint: true, expected: true },
    { mime: 'audio/m4a', durationMs: 100_000, hint: false, expected: false },
    { mime: 'audio/wav', durationMs: 100_000, size: MAX_AUDIO_BYTES + 1, hint: false, expected: true },
    { mime: 'audio/mpeg', durationMs: MAX_AUDIO_MS + 1, hint: false, expected: true },
    { mime: 'audio/flac', durationMs: 80_000, onDisk: true, hint: false, expected: true },
  ]
  const tracks = rows.map((row, i) => ({
    trackId: String(i),
    durationMs: row.durationMs,
    segmented: row.hint,
  }))
  const audio = applyAudio(
    stopped(),
    { type: 'audio.enqueue', revision: 0, requestId: 1, tracks },
    start,
    (id) => {
      const row = rows[Number(id)]!
      return {
        id,
        authorId: 'local',
        authorName: '主机',
        name: id,
        createdAt: start,
        kind: 'file',
        mime: row.mime,
        size: row.size ?? 4000000,
        ...(row.onDisk ? { segmented: true } : {}),
      }
    },
  )
  assert.equal(audio.segmented, true)
  assert.deepEqual(
    audio.playlist?.map((t) => Boolean(t.segmented)),
    rows.map((r) => r.expected),
  )
  const wav = applyAudio(
    audio,
    { type: 'audio.jump', revision: audio.revision, trackId: '1' },
    start,
    () => undefined,
  )
  assert.equal('segmented' in wav, false)
  const next = advanceAudio({ ...audio, running: true, anchorMs: start }, start + audio.durationMs)
  assert.equal(next.trackId, '1')
  assert.equal('segmented' in next, false)
})

test('完整列表结束后重播从第一首起，播完后新追加的音频优先续播', () => {
  const original = playing(2, 1, 'off')
  const final = advanceAudio(original, trackEndAt(original))
  const play = (audio: AudioTimeline) =>
    applyAudio(audio, { type: 'audio.play', revision: audio.revision }, start + 1000, () => undefined)
  assert.equal(play(final).trackId, list[0]!.trackId)
  const next = { ...final, playlist: list.slice(0, 3) }
  assert.equal(getNextTrack(next)?.trackId, list[2]!.trackId)
  assert.equal(play(next).trackId, list[2]!.trackId)
  assert.equal(play(next).positionMs, 0)
  assert.equal(play(next).anchorMs, start + 1000 + LIMITS.leadMs)
  assert.equal(play({ ...next, loop: 'one' }).trackId, final.trackId)
})

test('主机挂起多个整轮后不偏离原计划，内部无效零时长循环不会阻塞事件循环', () => {
  const room = playing(24, 13, 'all')
  const period = list.reduce((sum, t) => sum + t.durationMs, 0)
  const after = trackEndAt(room) + period * 1_000_000
  const advanced = advanceAudio(room, after + 2)
  assert.equal(advanced.trackId, list[14]!.trackId)
  assert.equal(advanced.anchorMs, after)
  const malformed = { ...room, loop: 'one' as const, durationMs: 0, positionMs: 0 }
  assert.equal(advanceAudio(malformed, after).running, false)
})
