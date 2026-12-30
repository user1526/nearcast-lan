// Optional integration test: set NEARCAST_FFMPEG to a local FFmpeg binary.
// Only generated video patterns and diagnostic tones are used. No server,
// capture device, browser profile or audio output is required.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const bundle = await build({
  entryPoints: ['client/cinema/windows.ts'],
  bundle: true,
  globalName: 'cinema',
  write: false,
})

const browser = await chromium.launch({
  ...(process.env.NEARCAST_CHROME
    ? { executablePath: process.env.NEARCAST_CHROME }
    : { channel: 'msedge' }),
  chromiumSandbox: true,
  headless: true,
  args: ['--mute-audio', '--disable-background-networking'],
})
try {
  const page = await browser.newPage()
  const requests = []
  page.on('request', (req) => {
    if (!req.url().startsWith('blob:')) requests.push(req.url())
  })
  await page.setContent('<input type="file"><video muted playsinline></video>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  for (const rate of [48000, 44100, 32000]) {
    const directory = await mkdtemp(join(tmpdir(), 'nearcast-cinema-'))
    const path = join(directory, 'fixture.mp4')
    try {
      execFileSync(
        process.env.NEARCAST_FFMPEG || 'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          ...(rate === 32000 ? ['-itsoffset', '0.32'] : []),
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=160x96:rate=25:duration=8',
          ...(rate === 44100 ? ['-itsoffset', '0.48'] : []),
          '-f',
          'lavfi',
          '-i',
          'aevalsrc=0.2*sin(2*PI*233*t)|0.05*sin(2*PI*751*t):s=' + rate + ':d=7',
          '-c:v',
          'libx264',
          '-threads',
          '1',
          '-pix_fmt',
          'yuv420p',
          '-fps_mode',
          'passthrough',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          ...(rate === 44100 ? ['-movflags', '+faststart'] : []),
          path,
        ],
        { timeout: 30000, windowsHide: true },
      )
      await page.setInputFiles('input', path)
      const result = await page.evaluate(async () => {
        const file = document.querySelector('input').files[0]
        const video = document.querySelector('video')
        let largest = 0
        const original = Blob.prototype.arrayBuffer
        Blob.prototype.arrayBuffer = function () {
          largest = Math.max(largest, this.size)
          return original.call(this)
        }
        const url = URL.createObjectURL(file)
        let movie
        try {
          movie = await cinema.openWindowsMovie(file)
          const loaded = new Promise((resolve, reject) => {
            video.onloadedmetadata = resolve
            video.onerror = () => reject(new Error('video decode failed'))
          })
          video.src = url
          await loaded
          const initial = await movie.read(0, 750)
          const onset = Math.floor(initial.findIndex((v) => Math.abs(v) > 1200) / 2) / 48
          const data = await movie.read(925, 2000)
          function measure(side) {
            let energy = 0,
              crossings = 0
            for (let i = side; i < data.length; i += 2) {
              energy += data[i] ** 2
              if (data[i - 2] <= 0 && data[i] > 0) crossings++
            }
            return { rms: Math.round(Math.sqrt(energy / (data.length / 2))), hz: crossings / 2 }
          }
          const tail = await movie.read(movie.durationMs - 50, 200)
          await movie.read(5050, 1600)
          const repeated = await movie.read(925, 2000)
          const packet = await movie.read(1980, 40)
          const ctrl = new AbortController()
          ctrl.abort()
          const aborted = await movie.read(0, 40, ctrl.signal).catch((e) => e.name)
          movie.close()
          const closed = await movie.read(0, 40).catch((e) => e.name)
          return {
            muted: video.muted,
            duration: movie.durationMs,
            actualDuration: video.duration * 1000,
            audio: movie.audioStartMs,
            video: movie.videoStartMs,
            onset,
            left: measure(0),
            right: measure(1),
            repeated: repeated.length === 192000 && data.every((v, i) => v === repeated[i]),
            packet: packet.length === 3840 && packet.every((v, i) => v === data[i + (1980 - 925) * 96]),
            padded: tail.length === 19200 && tail.every((v) => v === 0),
            bounded: largest < file.size / 2,
            aborted,
            closed,
          }
        } finally {
          movie?.close()
          Blob.prototype.arrayBuffer = original
          video.removeAttribute('src')
          video.load()
          URL.revokeObjectURL(url)
        }
      })
      assert.ok(result.muted && result.bounded && result.padded)
      assert.ok(Math.abs(result.duration - result.actualDuration) <= 2)
      assert.ok(Math.abs(result.onset - (rate === 44100 ? 480 : 0)) < 2)
      assert.ok(Math.abs(result.audio - (rate === 44100 ? 456 : 0)) <= 1)
      assert.equal(result.video, rate === 32000 ? 320 : 0)
      assert.ok(Math.abs(result.left.rms - 4634) < 300 && Math.abs(result.right.rms - 1159) < 100)
      assert.ok(Math.abs(result.left.hz - 233) < 2 && Math.abs(result.right.hz - 751) < 2)
      assert.ok(result.repeated && result.packet)
      assert.equal(result.aborted, 'AbortError')
      assert.equal(result.closed, 'AbortError')
      assert.deepEqual(requests, [])
      console.log('PASS muted H.264 / AAC', rate, 'Hz to stereo PCM16 48 kHz', result)
    } finally {
      await page.setInputFiles('input', [])
      await rm(path, { force: true })
      await rmdir(directory)
    }
  }
  if (process.argv.includes('--reference')) {
    await page.setInputFiles('input', 'artifacts/native-0.7/qa-results/Nearcast-AV-check.mp4')
    const result = await page.evaluate(async () => {
      const file = document.querySelector('input').files[0]
      const movie = await cinema.openWindowsMovie(file)
      try {
        const onsets = [[], []]
        for (let second = 0; second < 120; second += 2) {
          const block = await movie.read(second * 1000, 2000)
          for (let side = 0; side < 2; side++)
            for (let i = side; i < block.length; i += 2) {
              if (Math.abs(block[i]) < 500) continue
              onsets[side].push(second * 1000 + (i - side) / 96)
              i += 9600
            }
        }
        return onsets
      } finally {
        movie.close()
      }
    })
    for (const [side, times] of result.entries()) {
      assert.equal(times.length, 105)
      const max = Math.max(
        ...times.map((at, i) => Math.abs(at - 1000 * ((i < 5 ? (side ? 10 : 5) : 10) + i))),
      )
      console.log('Windows AAC', side, '105 个脉冲最大起点误差 ms', max)
      assert.ok(max <= 1)
    }
    assert.deepEqual(result[0].slice(5), result[1].slice(5))
    assert.deepEqual(requests, [])
    console.log('PASS Windows 5 left, 5 right, 100 simultaneous reference pulses')
  }
} finally {
  await browser.close()
}
