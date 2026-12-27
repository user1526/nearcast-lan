import assert from 'node:assert/strict'
import test from 'node:test'
import { MediaCursor } from '../client/audio/media-clock.ts'

test('media clock · a short initial ready-state plateau never forces an extra seek', () => {
  const cursor = new MediaCursor()
  for (let at = 60; at < 1300; at += 60) {
    cursor.observe(at, at - 15 - Math.min(280, Math.max(0, at - 360)))
  }
  assert.ok(cursor.done)
  assert.equal(cursor.corrected(1705, 2000), 1985)
  assert.equal(cursor.corrected(2205, 2500), 2485)
  assert.equal(cursor.corrected(2985, 3000), 2985)
  assert.equal(cursor.corrected(3510, 4000), 3510, 'a later unrelated stall must remain visible')
})

test('media clock · a real seek, throttling or buffering never reuses a cursor estimate', () => {
  for (const samples of [
    [
      [60, 50],
      [120, 110],
      [180, 110],
      [240, 110],
      [300, 110],
      [360, 350],
    ],
    [
      [60, 50],
      [120, 110],
      [180, 110],
      [240, 110],
      [300, 110],
      [360, 175],
      [420, 230],
    ],
    [
      [60, 50],
      [120, 110],
      [180, 110],
      [240, 110],
      [740, 550],
      [800, 610],
    ],
    [
      [60, 50],
      [120, 110],
      [180, 110],
      [240, 110],
      [300, 110],
      [360, 1],
      [420, 61],
    ],
    [
      [60, 50],
      [120, 110],
      [180, 110],
      [240, 110],
      [300, 110],
      [360, 110],
      [420, 110],
      [480, 110],
      [540, 110],
      [600, 110],
      [660, 170],
    ],
    [
      [60, 50],
      [120, 110],
      [180, 170],
      [240, 230],
      [300, 290],
      [360, 350],
      [920, 670],
    ],
  ]) {
    const cursor = new MediaCursor()
    for (const [at, position] of samples) {
      if (at === 300 && samples.length === 7) cursor.cancel()
      cursor.observe(at!, position!)
    }
    assert.equal(cursor.corrected(1550, 2000), 1550)
  }
})
