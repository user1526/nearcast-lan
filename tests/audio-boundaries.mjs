// Render the production rolling scheduler without an audio output or a
// network connection. A constant level on each side exposes both a dropped
// tail (0) and a double-rendered sample (the sum of adjacent levels).
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium, webkit } from 'playwright-core'

const bundle = await build({
  entryPoints: ['client/audio/pcm-voice.ts'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'nearcastSchedule',
  write: false,
})

async function render({ input, output, rate, startFraction }) {
  const context = new OfflineAudioContext(1, Math.round(output * 6.1), output)
  const gain = context.createGain()
  gain.connect(context.destination)
  const buffers = Array.from({ length: 3 }, (_, i) => {
    const buffer = context.createBuffer(1, input * 2, input)
    buffer.getChannelData(0).fill((i + 1) / 8)
    return buffer
  })
  const start = (32 + startFraction) / output
  const asset = {
    durationMs: 6000,
    cached(index) {
      return buffers[index]
    },
  }
  const errors = []
  const voice = window.nearcastSchedule.PcmVoice.start({
    asset,
    context,
    output: gain,
    track: { anchorMs: start * 1000, positionMs: 0, durationMs: 6000 },
    ended: () => {},
    failed: (_, reason) => errors.push(reason),
    nowMs: 0,
  })
  // An initial correction at a render quantum boundary. Keep its exact
  // integrated position when evaluating the next two blocks.
  const change = 128 / output
  voice.setRate(rate, change)
  const targets = [2, 4, 6].map((sec) => (change + (sec - (change - start)) / rate) * output)
  const clip = await context.startRendering()
  const data = clip.getChannelData(0)
  const edges = []
  for (const [i, target] of targets.entries()) {
    const before = (i + 1) / 8,
      after = i === 2 ? 0 : (i + 2) / 8
    let invalid = 0,
      transition = -1,
      changed = false
    for (let j = Math.round(target) - 540; j <= Math.round(target) + 540; j++) {
      if (Math.abs(data[j] - after) < 1e-5) {
        if (!changed) transition = j
        changed = true
      } else if (changed || Math.abs(data[j] - before) > 1e-5) invalid++
    }
    edges.push({ invalid, offset: transition - target })
  }
  voice.stop()
  return { edges, errors }
}

for (const engine of process.argv.includes('--webkit') ? [chromium, webkit] : [chromium]) {
  const options = process.env.NEARCAST_CHROME
    ? { executablePath: process.env.NEARCAST_CHROME }
    : { channel: 'chrome' }
  const browser = await engine.launch(
    engine === webkit
      ? { headless: true }
      : {
          ...options,
          headless: true,
          chromiumSandbox: true,
          args: ['--mute-audio', '--disable-background-networking'],
        },
  )
  try {
    const page = await browser.newPage()
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    let total = 0,
      invalid = 0,
      latest = 0
    const misses = []
    for (const [input, output] of [
      [44100, 48000],
      [48000, 44100],
      [48000, 48000],
      [96000, 48000],
      [96000, 44100],
    ]) {
      for (const rate of [0.995, 0.9955, 1, 1.0019, 1.005])
        for (const startFraction of [0.18, 0.81]) {
          const opts = { input, output, rate, startFraction }
          const { edges, errors } = await page.evaluate(render, opts)
          assert.deepEqual(errors, [])
          for (const [index, edge] of edges.entries()) {
            total++
            if (edge.invalid || Math.abs(edge.offset) > 1.1) misses.push({ ...opts, index, ...edge })
            invalid += edge.invalid
            latest = Math.max(latest, Math.abs(edge.offset))
          }
        }
    }
    console.log(
      engine.name(),
      total,
      '处接缝与停止点，异常样本',
      invalid,
      '最大定位偏差',
      latest.toFixed(3),
      '个采样周期',
    )
    if (misses.length) console.table(misses.slice(0, 12))
    assert.equal(misses.length, 0, '跨块渲染存在间断、叠加或位置偏差')
  } finally {
    await browser.close()
  }
}
console.log('PASS · 实际滚动播放器分数起点、采样率转换和 ±0.5% 内变速接缝')
