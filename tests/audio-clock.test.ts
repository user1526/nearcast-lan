import assert from 'node:assert/strict'
import test from 'node:test'
import { RoomClock, positionAt, type AudioTimeline } from '../client/audio/index.ts'

test('audio · shared timeline waits for its anchor, clamps both ends and freezes on pause', () => {
  const track: AudioTimeline = {
    revision: 4,
    trackId: 'song',
    positionMs: 500,
    durationMs: 5_000,
    anchorMs: 3_000,
    running: true,
  }
  assert.equal(positionAt(track, 100), 500)
  assert.equal(positionAt(track, 3_000), 500)
  assert.equal(positionAt(track, 3_500), 1_000)
  assert.equal(positionAt(track, 25_000), 5_000)
  assert.equal(positionAt({ ...track, running: false }, 25_000), 500)
  assert.equal(positionAt({ ...track, positionMs: -10 }, 3_000), 0)
  assert.equal(positionAt({ ...track, trackId: null }, 25_000), 0)
})

test('audio · four timestamps remove server processing and compensate either direction', () => {
  let local = 0
  const clock = new RoomClock(() => local)
  assert.deepEqual(clock.stats(), { rttMs: null, offsetMs: 0, samples: 0 })
  clock.observe(1_000, 1_155, 1_165, 1_020)
  assert.deepEqual(clock.stats(), { rttMs: 10, offsetMs: 150, samples: 1 })
  local = 1_050
  assert.equal(clock.now(), 1_200)
  clock.reset()
  assert.equal(clock.now(), local)
  clock.observe(1_100, 1_002, 1_002, 1_104)
  assert.equal(clock.now(), 950)
})

test('audio · reject malformed timestamps, stale packets and large asymmetric delays', () => {
  const clock = new RoomClock(() => 0)
  for (const invalid of [
    [0, 0, 1, Number.NaN],
    [1, 1, 1, 0],
    [0, 10, 1, 1],
    [0, 0, 9, 2],
    [0, 0, 0, 11_000],
  ] as const)
    clock.observe(invalid[0], invalid[1], invalid[2], invalid[3])
  assert.equal(clock.stats().samples, 0)
  clock.observe(100, 111, 111, 102) // +10
  clock.observe(80, 101, 101, 82) // stale
  clock.observe(200, 401, 401, 402) // +100, queued response
  clock.observe(500, 512, 512, 504) // +10
  assert.equal(clock.now(), 10)
  assert.equal(clock.stats().samples, 3)
  for (let i = 1; i <= 24; i++) clock.observe(i * 1_000, i * 1_000 + 11, i * 1_000 + 11, i * 1_000 + 2)
  assert.equal(clock.stats().samples, 12)
  clock.observe(60_000, 60_501, 60_501, 60_002)
  assert.deepEqual(clock.stats(), { rttMs: 2, offsetMs: 500, samples: 1 })
})

test('audio · two low-latency samples recover from a clock step', () => {
  const clock = new RoomClock(() => 0)
  for (let t = 0; t < 10; t++) clock.observe(t, t, t, t)
  clock.observe(10, 2_011, 2_011, 12)
  assert.equal(clock.now(), 0)
  clock.observe(20, 2_021, 2_021, 22)
  assert.equal(clock.now(), 2_000)
})

test('audio · wake probes correct a 50 ms step without following a pair of slow packets', () => {
  const clock = new RoomClock(() => 0)
  for (let t = 0; t < 10; t++) clock.observe(t, t, t, t)
  clock.observe(10, 110, 110, 110)
  clock.observe(120, 220, 220, 220)
  assert.equal(clock.now(), 0)
  clock.observe(300, 351, 351, 302)
  assert.equal(clock.now(), 0)
  clock.observe(500, 551, 551, 502)
  assert.equal(clock.now(), 50)
})
