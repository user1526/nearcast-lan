import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'

export const seconds = 4000
export const flashes = [80, 320, 560, 800]
export const leftOnly = 200
export const rightOnly = 680
const ffmpeg = process.env.NEARCAST_FFMPEG || 'D:/tools/FormatFactory/ffmpeg.exe'
const hdSeedLimit = 20 * 1024 * 1024
const hdMovieLimit = 1800 * 1024 * 1024

function encode(args, input, timeout = 45000) {
  return execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    input,
    windowsHide: true,
    timeout,
    maxBuffer: 1024 * 1024,
  })
}

// Exactly 375 AAC access units per 8 seconds. Encode just that short cycle,
// remove the encoder's one priming packet once, then loop by stream copy.
// Repeating an MP4 that still has priming would introduce a gap at each join.
function diagnosticAudio(cycle, alternating) {
  const pcm = Buffer.alloc(cycle * 1000 * 192)
  for (let second = 0; second < cycle; second++) {
    if (alternating) {
      const right = second % 10 >= 5
      for (let i = 0; i < 48000; i++) {
        const value = Math.round(
          (right ? 960 : 1280) * Math.sin((2 * Math.PI * (right ? 950 : 350) * i) / 48000),
        )
        pcm.writeInt16LE(value, (second * 48000 + i) * 4 + (right ? 2 : 0))
      }
      continue
    }
    for (const ms of [...flashes, leftOnly, rightOnly]) {
      for (let i = 0; i < 40 * 48; i++) {
        const index = (second * 1000 + ms) * 192 + i * 4
        const amplitude = 5200 + 400 * second
        const value = Math.round(amplitude * Math.sin((2 * Math.PI * 900 * i) / 48000))
        if (ms !== rightOnly) pcm.writeInt16LE(value, index)
        if (ms !== leftOnly) pcm.writeInt16LE(value, index + 2)
      }
    }
  }
  const data = encode(
    [
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      'pipe:0',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-threads',
      '1',
      '-f',
      'adts',
      'pipe:1',
    ],
    pcm,
  )
  let first,
    count = 0
  for (let i = 0; i < data.length; count++) {
    assert.equal(data.readUInt16BE(i) & 0xfff0, 0xfff0)
    const size = (data.readUInt32BE(i + 2) >>> 5) & 8191
    assert.ok(size > 7 && i + size <= data.length)
    if (!count) first = size
    i += size
  }
  assert.equal(count, (cycle * 48000) / 1024 + 1, 'unexpected AAC encoder delay')
  return data.subarray(first)
}

export async function makeMovie(directory, { alternating = false, hd = false } = {}) {
  // A multiple of both 8 and 10 keeps the 5-second side switches aligned
  // to the same media axis over the full hour on the three test AVDs.
  const cycle = alternating ? 40 : 8
  const repeats = seconds / cycle
  assert.ok(Number.isInteger(repeats) && repeats > 0 && repeats <= (hd ? 100 : 500))
  if (hd) {
    assert.equal(alternating, true)
    const { bavail, bsize } = await statfs(directory)
    assert.ok(bavail * bsize >= hdMovieLimit + hdSeedLimit, '高清长测临时目录需要 1820 MiB 可用空间')
  }
  const seed = join(directory, 'cycle.mp4')
  const file = join(directory, 'private-endurance.mp4')
  const enable = flashes.map((ms) => 'eq(mod(n,25),' + ms / 40 + ')').join('+')
  encode(
    [
      '-filter_threads',
      '1',
      '-f',
      'lavfi',
      '-i',
      (hd ? 'testsrc2=size=1280x720:rate=25:duration=' : 'smptebars=size=160x96:rate=25:duration=') +
        cycle,
      '-f',
      'aac',
      '-i',
      'pipe:0',
      ...(hd ? [] : ['-vf', "drawbox=c=white:t=fill:enable='" + enable + "'"]),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-threads',
      '1',
      '-bf',
      '0',
      '-g',
      '25',
      ...(hd
        ? [
            '-profile:v',
            'baseline',
            '-preset',
            'ultrafast',
            '-b:v',
            '3200k',
            '-maxrate',
            '4000k',
            '-bufsize',
            '4M',
            '-fs',
            String(hdSeedLimit),
          ]
        : ['-crf', '30']),
      '-c:a',
      'copy',
      '-bsf:a',
      'aac_adtstoasc',
      seed,
    ],
    diagnosticAudio(cycle, alternating),
    hd ? 120000 : undefined,
  )
  if (hd) {
    const { size } = await stat(seed)
    assert.ok(size < hdSeedLimit && size * repeats < hdMovieLimit, '高清循环片段超出容量上限')
  }
  encode(
    [
      '-stream_loop',
      String(repeats - 1),
      '-i',
      seed,
      '-threads',
      '1',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-fs',
      hd ? String(hdMovieLimit) : '64M',
      file,
    ],
    undefined,
    hd ? 120000 : undefined,
  )
  const { size } = await stat(file)
  assert.ok(size < (hd ? hdMovieLimit : 64 * 1024 * 1024), 'test movie exceeded size limit')
  if (hd) {
    const mbps = (size * 8) / seconds / 1000000
    assert.ok(mbps > 3 && mbps < 3.6, '高清长测样片码率异常 ' + mbps)
  }
  return { file, size }
}
