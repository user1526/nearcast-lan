import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { click, silentWave } from './browser-kit.mjs'
import { AUDIO_PART_BYTES, MAX_AUDIO_BYTES, trackEndAt } from '../shared/media.ts'

// Constant diagnostic levels 1 → 2 → 3 → 4 → 5. The test harness always
// silences the final output after the analyser. No music or device input.
export function pcmPlaylist(seconds, bits, rate) {
  const step = (level) => (bits === 24 ? Buffer.from([0, 0, 8 * level]) : Buffer.from([0, 8 * level]))
  const wave = silentWave(seconds, rate, 2, bits)
  const twoSeconds = ((rate * 2 * bits) / 8) * 2
  wave.fill(step(2), 44, 44 + twoSeconds)
  wave.fill(step(3), 44 + twoSeconds, 44 + 2 * twoSeconds)
  wave.fill(step(4), 44 + 2 * twoSeconds)
  return [
    {
      name: '01-intro.wav',
      mimeType: 'audio/wav',
      buffer: silentWave(5, 48000).fill(Buffer.from([0, 8]), 44),
    },
    { name: '02-rolling.wav', mimeType: 'audio/wav', buffer: wave },
    {
      name: '03-tail.wav',
      mimeType: 'audio/wav',
      buffer: silentWave(6, 48000).fill(Buffer.from([0, 40]), 44),
    },
  ]
}

// Use the system encoder on macOS unless NEARCAST_FFMPEG selects FFmpeg.
// Low-level, deterministic dither prevents constant samples from compressing
// to a few KiB. No file from outside the temporary directory is ever read.
export async function encodedFixture(wave, bits, format) {
  const directory = await mkdtemp(join(tmpdir(), 'nearcast-encode-'))
  try {
    const input = join(directory, 'fixture.wav')
    const flac = format === 'FLAC'
    const output = join(directory, flac ? 'fixture.flac' : 'fixture.m4a')
    let state = 21
    const width = bits / 8
    for (let i = 44; i < wave.length; i += width) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      const mask = bits === 16 ? (state >>> 22) - 512 : (state >>> 15) - 65536
      wave.writeIntLE(wave.readIntLE(i, width) + mask, i, width)
    }
    await writeFile(input, wave)
    const ffmpeg = process.env.NEARCAST_FFMPEG
    const options = { timeout: 60000, windowsHide: true }
    if (process.platform === 'darwin' && !ffmpeg) {
      execFileSync(
        '/usr/bin/afconvert',
        flac
          ? ['-f', 'flac', '-d', 'flac', input, output]
          : ['-f', 'm4af', '-d', 'aac', '-b', '192000', input, output],
        options,
      )
    } else {
      const codec = flac
        ? ['-c:a', 'flac', '-sample_fmt', bits === 24 ? 's32' : 's16']
        : ['-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '192000', '-use_editlist', '1']
      execFileSync(
        ffmpeg || 'ffmpeg',
        ['-nostdin', '-loglevel', 'error', '-i', input, ...codec, output],
        options,
      )
    }
    return {
      name: flac ? '02-rolling.flac' : '02-indexed.m4a',
      mimeType: flac ? 'audio/flac' : 'audio/mp4',
      buffer: await readFile(output),
    }
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
}
async function inspect(device, target, a) {
  const mix = await device.page.evaluate(
    async ({ target, a }) => {
      // A stalled audio graph can freeze while Date.now continues. Keep the
      // normal 85 ms bound, and report missing edges independently of skew.
      const delay = target + 200 - Date.now()
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      const { samples, at, sampleRate, gain, latency } = window.latestFrame()
      const scale = gain / 16
      const change = samples.findIndex((v, i) => i >= 256 && v > (a + 0.5) * scale)
      const around = samples.slice(Math.max(0, change - 500), change + 500)
      return {
        before: Math.round(samples[change - 300] / scale),
        after: Math.round(samples[change + 300] / scale),
        silence: around.filter((v) => v < a * scale * 0.35).length,
        overlap: around.filter((v) => v > (a + 1 + a * 0.55) * scale).length,
        error: at + latency - ((samples.length - change) / sampleRate) * 1000 - target,
        observedAt: at - target,
        rate: sampleRate,
        change,
        edges: [samples[50] / scale, samples.at(-50) / scale],
      }
    },
    { target, a },
  )
  assert.ok(mix.change >= 500, device.name + ' 未在采样窗口中检测到接缝 ' + JSON.stringify(mix))
  console.log(
    device.name,
    a + '→' + (a + 1),
    mix.rate,
    'Hz，额外静音 / 重叠样本',
    mix.silence,
    '/',
    mix.overlap,
    '切换偏差',
    mix.error.toFixed(2),
    'ms',
  )
  assert.equal(mix.before, a, JSON.stringify(mix))
  assert.equal(mix.after, a + 1, JSON.stringify(mix))
  assert.ok(mix.silence <= 2 && mix.overlap <= 2, JSON.stringify(mix))
  assert.ok(Math.abs(mix.error) < 85, JSON.stringify(mix))
  return mix.error
}
async function boundaryAt(devices, time, code) {
  const offsets = await Promise.all(devices.map((d) => inspect(d, time, code)))
  const spread = Math.max(...offsets) - Math.min(...offsets)
  assert.ok(spread < 80, '同轮切换时刻不一致')
  console.log('软件渲染时刻极差', spread.toFixed(2), 'ms')
}
async function rendered(devices, level) {
  await Promise.all(
    devices.map(async (d) => {
      const value = await d.page.evaluate(() => {
        const { samples, gain } = window.latestFrame()
        return Math.round((samples.at(-128) * 16) / gain)
      })
      assert.equal(value, level, d.name + ' 实际声音与房间播放状态不符')
    }),
  )
}
export async function verifyPcm({
  devices,
  until,
  large,
  last,
  transfers,
  boundary,
  rate,
  bits,
  seconds,
  format,
  fullSize,
}) {
  const { page } = devices[0]
  const block = ((rate * bits) / 8) * 4
  await until(
    async () =>
      (await Promise.all(devices.map((d) => d.sample()))).every(
        (s) => s.buffers.filter((b) => b.duration === 2).length >= 3,
      ),
    '未提前排定三个样本块',
  )
  for (const requests of transfers.values()) {
    const ready = requests.filter((r) => r.status === 206)
    if (format === 'WAV')
      assert.deepEqual(
        ready.map((r) => r.size),
        [65536, block, block, block],
      )
    else
      assert.ok(
        ready.every((r) => r.range && r.size <= AUDIO_PART_BYTES) &&
          ready.reduce((total, r) => total + r.size, 0) < fullSize / 5,
        '压缩音频预载范围过大',
      )
    assert.ok(
      ready.every((r) => r.at < boundary - 250),
      '预载过晚',
    )
  }
  await boundaryAt(devices, boundary, 1)
  await until(() => devices.every((d) => d.room.audio.trackId === large.trackId), '未能切入大文件')
  await Promise.all(
    devices.map((d) => d.page.getByText(format + ' 分段预解码', { exact: true }).waitFor()),
  )
  await boundaryAt(devices, boundary + 2000, 2)
  await boundaryAt(devices, boundary + 4000, 3)
  await click(page, '暂停同播')
  await until(() => devices.every((d) => !d.room.audio.running), '暂停未同步')
  await sleep(150)
  await rendered(devices, 0)
  await click(page, '同步播放')
  await until(() => devices.every((d) => d.room.audio.running), '分段恢复未同步')
  const resumed = devices[0].room.audio
  await until(() => Date.now() > resumed.anchorMs + 300, '等待恢复超时')
  await rendered(devices, 4)
  const target = seconds * 1000 - 4500
  const bar = page.getByLabel('房间播放进度')
  await bar.fill(String(target))
  await bar.press('Enter')
  await until(() => devices.every((d) => d.room.audio.positionMs === target), '分段跳转未同步')
  const seek = devices[0].room.audio
  await until(() => Date.now() > seek.anchorMs + 300, '跳转未启动')
  await rendered(devices, 4)
  await page.getByText(devices.length + ' / ' + devices.length + ' 台已预载').waitFor()
  const end = trackEndAt(seek)
  await boundaryAt(devices, end, 4)
  await until(() => devices.every((d) => d.room.audio.trackId === last.trackId), '未切回尾曲')
  for (const d of devices) {
    assert.equal(d.room.audio.anchorMs, end)
    const sample = await d.sample()
    assert.equal(sample.streams.length, 0, d.name + ' 误用了浏览器原生解码')
    assert.ok(sample.decoded.length >= 2)
    if (format === 'AAC')
      assert.ok(
        sample.decoded.every((n) => n <= AUDIO_PART_BYTES),
        '不应将 M4A 整体交给浏览器解码',
      )
    assert.ok([...sample.decoded, ...sample.reads].every((bytes) => bytes <= MAX_AUDIO_BYTES))
    assert.ok(sample.buffers.filter((b) => b.duration === 2).length >= 5, d.name + ' 未使用滚动缓冲')
    assert.ok(sample.buffers.some((b) => b.duration === 2 && Math.abs(b.at - boundary) < 85))
    assert.ok(
      sample.buffers.some(
        (b) =>
          b.duration === 2 &&
          Math.abs(b.at - seek.anchorMs) < 85 &&
          Math.abs(b.offset - (target % 2000) / 1000) < 0.002,
      ),
    )
  }
  for (const ranges of transfers.values()) {
    assert.ok(ranges.every((r) => r.range && r.status === 206 && r.size <= AUDIO_PART_BYTES))
    if (format !== 'WAV') {
      const bytes = ranges.reduce((sum, r) => sum + r.size, 0)
      assert.ok(bytes < fullSize / 3, '压缩音频跳转时读取了过多内容')
      assert.ok(
        ranges.some((r) => Number(r.range.slice(6).split('-')[0]) > fullSize * 0.75),
        '压缩音频未读取末段',
      )
      console.log(format, '分段读取', ranges.length, '次，合计', bytes, '字节')
      continue
    }
    assert.ok(ranges.every((r) => r.size <= block))
    assert.ok(ranges.reduce((sum, r) => sum + r.size, 0) < block * 14, '远距离跳转下载了不相干的样本块')
    assert.ok(
      ranges.some((r) => r.range.startsWith('bytes=' + (44 + Math.floor(target / 2000) * block) + '-')),
      '未直达远端区间',
    )
  }
  await click(page, '暂停同播')
  console.log(
    'PASS ·',
    devices.length,
    '端',
    rate,
    'Hz',
    format === 'AAC' ? 'AAC-LC' : bits + ' 位 ' + format,
    '分段预取、连续跨块、暂停恢复、远距定位和混排',
  )
}
