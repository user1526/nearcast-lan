// Standalone loopback check. Generates the real HD file, with no ADB or room.
import assert from 'node:assert/strict'
import { startNas } from './cinema-fixture.mjs'

const block = 256 * 1024
const nas = await startNas({ alternating: true, endurance: true, hd: true })
try {
  const url = new URL(nas.url)
  url.hostname = '127.0.0.1'
  const size = nas.timing.bytes
  let tag
  const request = (start, length) =>
    fetch(url, {
      headers: { Range: `bytes=${start}-${start + length - 1}`, ...(tag && { 'If-Range': tag }) },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
  async function read(start, length = block) {
    const res = await request(start, length)
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${start + length - 1}/${size}`)
    assert.equal(Number(res.headers.get('content-length')), length)
    tag ??= res.headers.get('etag')
    assert.ok(tag && res.headers.get('etag') === tag)
    const data = Buffer.from(await res.arrayBuffer())
    assert.equal(data.length, length)
    return data
  }

  // The two generated tracks have constant sample durations. A priming edit,
  // missing sample or timestamp discontinuity at any join fails this check.
  function checkTrack(data, count, rate) {
    const mdhd = data.indexOf('mdhd')
    const stts = data.indexOf('stts')
    assert.ok(mdhd > 0 && data[mdhd + 4] === 0 && stts > mdhd)
    const timescale = data.readUInt32BE(mdhd + 16)
    assert.equal(data.readUInt32BE(mdhd + 20), 4000 * timescale)
    assert.equal(data.readUInt32BE(stts + 8), 1)
    assert.equal(data.readUInt32BE(stts + 12), count)
    assert.equal(data.readUInt32BE(stts + 16) * rate, timescale)
    const edit = data.indexOf('elst')
    if (edit >= 0 && edit < mdhd) {
      assert.equal(data[edit + 4], 0)
      assert.equal(data.readUInt32BE(edit + 8), 1)
      assert.equal(data.readInt32BE(edit + 16), 0)
    }
  }

  const head = await read(0)
  assert.equal(head.toString('ascii', 4, 8), 'ftyp')
  // FFmpeg's fast-start MP4 places its v0 movie header and AVC profile in the first block.
  const mvhd = head.indexOf('mvhd')
  const avc = head.indexOf('avcC')
  assert.ok(mvhd > 0 && head[mvhd + 4] === 0 && avc > mvhd)
  assert.equal(head.readUInt32BE(mvhd + 20) / head.readUInt32BE(mvhd + 16), 4000)
  assert.equal(head[avc + 5], 66, 'H.264 Baseline')
  const video = head.indexOf('avc1', mvhd)
  assert.ok(video > mvhd && video < avc)
  assert.equal(head.readUInt16BE(video + 28), 1280)
  assert.equal(head.readUInt16BE(video + 30), 720)
  checkTrack(head, 100000, 25)
  await read(size - 73, 73)
  const track = head.indexOf('trak') - 4
  assert.ok(track > mvhd)
  const audio = await read(track + head.readUInt32BE(track), 4096)
  assert.ok(audio.indexOf('mp4a') > 0)
  checkTrack(audio, 187500, 48000 / 1024)
  const mid = Math.floor(size / 2)
  const [first, overlap, repeat, again] = await Promise.all([
    read(mid),
    read(mid + block / 2),
    read(mid),
    read(0),
  ])
  assert.ok(again.equals(head) && repeat.equals(first))
  assert.ok(first.subarray(block / 2).equals(overlap.subarray(0, block / 2)))
  assert.equal((await request(0, block + 1)).status, 416)
  assert.equal(nas.check(), 7)
  const stats = nas.timing
  assert.equal(stats.completed, 7)
  assert.equal(stats.served, 5 * block + 73 + 4096)
  assert.equal(stats.uniqueBytes, 2.5 * block + 73 + 4096)
  assert.equal(stats.repeatedBytes, 2.5 * block)
  assert.equal(stats.repeatRatio, stats.repeatedBytes / stats.uniqueBytes)
  assert.equal(stats.ratio, stats.served / stats.uniqueBytes)
  console.log('PASS · 高清长片首尾、并发分段和重复流量统计', stats)
} finally {
  await nas.close()
}
