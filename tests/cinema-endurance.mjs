// Run from the project root after building artifacts/native-0.7/dist.
// node tests/cinema-endurance.mjs --quick   (30 s + 2 seeks)
// node tests/cinema-endurance.mjs --full    (60 min + 20 seeks)
// Output is JSON Lines. No files, recordings or browser profiles are retained.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { flashes, makeMovie } from './cinema-endurance-fixture.mjs'
import { probe } from './cinema-endurance-probe.mjs'

const mode = process.argv[2]
assert.ok(['--quick', '--full'].includes(mode) && process.argv.length === 3, 'choose --quick or --full')
const quick = mode === '--quick'
const duration = quick ? 30000 : 3600000
const targets = [
  3979, 7, 1804, 223, 2981, 996, 2559, 28, 3615, 1998, 101, 3706, 1539, 310, 3345, 2882, 1047, 3988, 13,
  2010,
].slice(0, quick ? 2 : 20)
const staticRoot = resolve('artifacts/native-0.7/dist')
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
process.env.NEARCAST_CHROME = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const { harness, click, button } = await import('./browser-kit.mjs')
const log = (type, data) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), type, ...data }))
const digest = async (path) => {
  const hash = createHash('sha256')
  for await (const part of createReadStream(path)) hash.update(part)
  return hash.digest('hex')
}

// One histogram per software metric, with integer-ms nearest-rank p95.
function histogram() {
  let count = 0,
    max = 0
  const bins = new Uint32Array(5001)
  return {
    add(delta) {
      const ms = Math.abs(delta)
      assert.ok(Number.isInteger(ms) && ms < bins.length, 'invalid timing sample ' + delta)
      bins[ms]++
      count++
      max = Math.max(max, ms)
    },
    summary() {
      let p95 = 0,
        remaining = Math.ceil(count * 0.95)
      while (remaining > bins[p95]) remaining -= bins[p95++]
      return { count, p95, max }
    },
  }
}

function counters() {
  const lr = histogram(),
    pulseLR = histogram(),
    fixedOriginAV = histogram(),
    leftAV = histogram(),
    rightAV = histogram()
  return {
    lr,
    missed: 0,
    unpaired: 0,
    flash(left, right, picture, rawOriginAt) {
      pulseLR.add(left - right)
      fixedOriginAV.add(left - rawOriginAt)
      leftAV.add(left - picture)
      rightAV.add(right - picture)
    },
    report() {
      return {
        lrMs: lr.summary(),
        observedPulseLRMs: pulseLR.summary(),
        leftVsEdgeMs: leftAV.summary(),
        rightVsEdgeMs: rightAV.summary(),
        diagnosticLeftVsFixedOriginMs: fixedOriginAV.summary(),
        missedFlashCallbacks: this.missed,
        unpairedFutureFramesAtFlush: this.unpaired,
      }
    },
  }
}

// Join independent phones and the picture by (epoch, PTS). Keep only
// outstanding schedules and the next 1.45 s of flash markers in memory.
function measurements() {
  const waiting = new Map()
  const events = []
  const totals = counters()
  const byEpoch = new Map()
  let highWater = 0
  return {
    events,
    collect(peers) {
      for (const { role, samples } of peers) {
        for (const [epoch, pts, at, rawOriginAt] of samples) {
          const key = epoch + '/' + pts
          const entry = waiting.get(key) ?? { epoch, pts }
          assert.ok(!entry[role], role + ' reused frame ' + key)
          entry[role] = at
          if (role === 'picture') entry.rawOriginAt = rawOriginAt
          waiting.set(key, entry)
        }
      }
      highWater = Math.max(highWater, waiting.size)
      assert.ok(highWater < 384, 'unbounded schedule backlog')
      const now = Date.now()
      for (const [key, entry] of waiting) {
        const { left, right, picture, pts, epoch } = entry
        if (!byEpoch.has(epoch)) {
          assert.ok(byEpoch.size <= targets.length, 'unexpected epoch')
          byEpoch.set(epoch, counters())
        }
        const current = byEpoch.get(epoch)
        if (left && right) {
          if (!entry.paired) {
            totals.lr.add(left - right)
            current.lr.add(left - right)
          }
          entry.paired = true
          if (picture) {
            totals.flash(left, right, picture, entry.rawOriginAt)
            current.flash(left, right, picture, entry.rawOriginAt)
            // Keep 100 audit samples spread across continuous playback.
            if (events.length < 100 && pts >= (events.length * duration) / 100)
              events.push([epoch, pts, left, right, picture])
          } else if (flashes.includes(pts % 1000)) {
            const stopped = peers[0].runs.find((r) => r.epoch === epoch)?.stop
            if (!stopped && now - left < 1500) continue
            if (!stopped || stopped > left) {
              totals.missed++
              current.missed++
            }
          }
        } else {
          // A seek can cancel one extra future frame on either native queue.
          const stopped = peers[0].runs.find((r) => r.epoch === epoch)?.stop
          if (stopped && !peers.slice(1).every((p) => p.runs.find((r) => r.epoch === epoch)?.flushed))
            continue
          if (!stopped && now - (left || right || picture) < 1500) continue
          assert.ok(stopped && (left || right) > stopped, 'unmatched frame ' + key)
          totals.unpaired++
          current.unpaired++
        }
        waiting.delete(key)
      }
    },
    epoch: (id) => byEpoch.get(id).report(),
    report: () => ({ ...totals.report(), peakJoinEntries: highWater }),
  }
}

// Read only this Playwright launch's process IDs. No scans for existing
// browsers. Abort growth before any individual process consumes a gigabyte.
async function memory(cdp) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  const ids = processInfo.map((p) => p.id).filter((id) => Number.isSafeInteger(id) && id > 0)
  assert.ok(ids.length)
  const { stdout } = await promisify(execFile)(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-Process -Id ' +
        ids.join(',') +
        ' -ErrorAction SilentlyContinue | ' +
        'Measure-Object -Property PrivateMemorySize64 -Maximum -Sum | Select-Object Sum,Maximum | ConvertTo-Json -Compress',
    ],
    { windowsHide: true, timeout: 10000 },
  )
  const { Sum, Maximum } = JSON.parse(stdout)
  const mib = (bytes) => Math.ceil(bytes / 1048576)
  const info = {
    nodeRssMiB: mib(process.memoryUsage.rss()),
    edgePrivateMiB: mib(Sum),
    edgeLargestMiB: mib(Maximum),
  }
  assert.ok(info.nodeRssMiB < 640 && Maximum > 0 && info.edgeLargestMiB < 768, JSON.stringify(info))
  return info
}

async function openRoom(h, file) {
  async function device(role, pin) {
    const page = await h.page(role, ...(pin ? [390, 844] : [1280, 800]))
    page.setDefaultTimeout(15000)
    await page.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === h.app.url) return route.continue()
      h.errors.push(role + ' unexpected request')
      return route.abort()
    })
    await page.addInitScript(probe(role, h.app.url))
    await page.goto(h.app.url + (pin ? '/?join=1' : ''))
    if (pin) {
      await page.getByLabel('设备名称').fill(role)
      await page.getByLabel('配对码', { exact: true }).fill(pin)
      await click(page, '加入空间')
      await page.locator('h1').filter({ hasText: '共享空间' }).waitFor()
    }
    return page
  }
  const host = await device('picture')
  const pin = (await host.getByTestId('pair-code').first().textContent()).replace(/\D/g, '')
  assert.equal(pin.length, 6)
  const phones = await Promise.all(['left', 'right'].map((role) => device(role, pin)))
  const pages = [host, ...phones]
  await Promise.all(
    pages.map(async (p) => {
      await p
        .getByRole('navigation')
        .getByRole('button', { name: '邻享观影', exact: true })
        .first()
        .click()
      await p.getByRole('heading', { name: '邻享观影', level: 1 }).waitFor()
    }),
  )
  const chooser = host.waitForEvent('filechooser')
  await click(host, '选择影片')
  await (await chooser).setFiles(file)
  await button(host, '结束观影').waitFor()
  await Promise.all(
    phones.map(async (p, i) => {
      const channel = p.getByRole('group', { name: '选择观影声道' }).getByRole('button', {
        name: i === 0 ? /左声道/ : /右声道/,
      })
      await channel.click()
      assert.equal(await channel.getAttribute('aria-pressed'), 'true')
      await click(p, '加入收听')
      await button(p, '停止收听').waitFor()
      assert.equal(await p.locator('.cinema video').count(), 0)
    }),
  )
  await host.getByText('2 台 · 左右已分配').waitFor()
  await host.bringToFront()
  await host.locator('.film-stage video').scrollIntoViewIfNeeded()
  return pages
}

async function run(h, file, size) {
  const pages = await openRoom(h, file)
  const [host, ...phones] = pages
  const browser = host.context().browser()
  const cdp = await browser.newBrowserCDPSession()
  log('ready', { browser: browser.version(), ...(await memory(cdp)) })
  const metrics = measurements()
  async function sample() {
    const peers = await Promise.all(pages.map((p) => p.evaluate(() => window.takeEndurance())))
    assert.deepEqual(h.errors, [])
    for (const p of peers) {
      assert.ok(!p.error, JSON.stringify(p.error))
      assert.ok(!p.issue, p.role + ' ' + p.issue)
    }
    metrics.collect(peers)
    return peers
  }
  async function waitFor(predicate) {
    const timeout = performance.now() + 15000
    for (;;) {
      const peers = await sample()
      if (predicate(peers)) return peers
      assert.ok(
        performance.now() < timeout,
        'timeout ' + JSON.stringify(peers.map((p) => p.runs.at(-1))),
      )
      await sleep(150)
    }
  }
  const started =
    (n, point) =>
    ([v, l, r]) =>
      [v, l, r].every((p) => p.runs.length === n && p.current && p.runs.at(-1).start === point) &&
      !v.paused &&
      v.position >= point + 1100 &&
      v.runs.at(-1).frames > 0
  const check = (peers, i) => {
    const [v, l, r] = peers.map((p) => p.runs[i])
    assert.ok(
      v.frames > 0 && Math.abs(v.playingMs) < 150 && Number.isFinite(v.firstFrameMs),
      'picture startup ' + JSON.stringify(v),
    )
    for (const p of [l, r]) {
      assert.equal(p.epoch, v.epoch)
      assert.equal(p.anchor, v.anchor)
      assert.equal(p.start, v.start)
      assert.ok(p.frames > 25 && p.wire >= p.frames && p.firstLead > 900)
    }
    return {
      epoch: v.epoch,
      anchorMs: v.anchor,
      startMs: v.start,
      playingMs: v.playingMs,
      firstPresentedMs: v.firstFrameMs,
      firstPresentedPts: v.firstFramePts,
      wallMinusOriginMs: v.wallMinusOrigin,
      pictureFrames: v.frames,
      maxPictureGapMs: v.maxGap,
      wirePackets: [l.wire, r.wire],
      nativeFrames: [l.frames, r.frames],
      firstLeadMs: [l.firstLead, r.firstLead],
      minLeadMs: [l.minLead, r.minLead],
      maxQueueIntervalMs: [l.maxGap, r.maxGap],
    }
  }
  const initial = await sample()
  assert.ok(initial[0].paused && initial[0].maxRead > 0 && initial[0].maxRead < size / 2)
  await click(host, '播放影片')
  await waitFor(started(1, 0))
  const begin = performance.now()
  const interval = quick ? 10000 : 60000
  let next = interval
  for (;;) {
    await sleep(1000)
    const peers = await sample()
    const elapsed = Math.floor(performance.now() - begin)
    const info = check(peers, 0)
    assert.ok(
      peers.every((p) => p.current === info.epoch && p.runs.length === 1),
      'unexpected interruption',
    )
    assert.ok(!peers[0].paused && Math.abs(peers[0].position - (Date.now() - info.anchorMs)) < 800)
    assert.ok(
      peers.slice(1).every((p) => Date.now() - p.runs[0].lastWall < 1500),
      'native queue stalled',
    )
    if (elapsed >= next) {
      log('progress', { elapsedMs: elapsed, ...info, ...metrics.report(), ...(await memory(cdp)) })
      next += interval
    }
    if (elapsed >= duration) {
      const result = metrics.report()
      log('events', {
        fields: ['epoch', 'ptsMs', 'leftAtUnixMs', 'rightAtUnixMs', 'edgeEstimatedUnixMs'],
        rows: metrics.events,
      })
      log('continuous', {
        elapsedMs: elapsed,
        mediaMs: peers[0].position,
        ...info,
        ...result,
        droppedPictureFrames: peers[0].dropped,
        maxBlobRead: peers[0].maxRead,
        peakPendingPackets: peers.slice(1).map((p) => p.peakPending),
      })
      assert.ok(peers[0].position >= duration && result.lrMs.count >= duration / 40)
      assert.equal(metrics.events.length, 100)
      assert.ok(result.observedPulseLRMs.count >= 100 && result.lrMs.p95 <= 5)
      break
    }
  }

  const slider = host.getByRole('slider', { name: '影片进度', exact: true })
  for (const [index, second] of targets.entries()) {
    const point = second * 1000
    await slider.fill(String(point))
    const peers = await waitFor(started(index + 2, point))
    log('seek', { index: index + 1, ...check(peers, index + 1) })
  }
  await click(host, '暂停影片')
  const peers = await waitFor(
    (ps) => ps.every((p) => !p.current) && ps.slice(1).every((p) => p.runs.at(-1).flushed),
  )
  for (let i = 0; i <= targets.length; i++) {
    const [v, l, r] = peers.map((p) => p.runs[i])
    assert.ok(l.flushed && r.flushed && l.wire === r.wire && Math.abs(l.frames - r.frames) <= 2)
    if (i < targets.length) assert.equal(v.stopPosition, targets[i] * 1000)
    // Unlike live progress, these counts include all commands up to flush.
    const result = metrics.epoch(v.epoch)
    log('epoch', { index: i, ...check(peers, i), ...result })
    assert.equal(result.lrMs.count, Math.min(l.frames, r.frames))
    assert.ok(result.observedPulseLRMs.count > 0, 'no flash observed for epoch ' + v.epoch)
  }
  await click(host, '结束观影')
  await Promise.all(phones.map((p) => button(p, '选择影片').waitFor()))
  await waitFor((ps) => ps.slice(1).every((p) => p.opened === 1 && p.closed === 1))
  const totals = metrics.report()
  assert.ok(totals.lrMs.p95 <= 5)
  log('intervals', {
    fields: ['epoch', 'ptsMs', 'intervalMs'],
    // Callback gaps are diagnostic. A queue may stay comfortably ahead
    // even during a long dispatch interval. An actual late frame fails.
    over120ms: peers.map(({ role, gapCount, firstGaps }) => ({ role, gapCount, firstGaps })),
    droppedPictureFrames: peers[0].dropped,
  })
  log('pass', {
    mode,
    scope: 'all playback epochs, including seeks',
    seeks: targets.length,
    ...totals,
    wirePackets: peers.slice(1).map((p) => p.runs.reduce((a, r) => a + r.wire, 0)),
    nativeFrames: peers.slice(1).map((p) => p.runs.reduce((a, r) => a + r.frames, 0)),
    wireGaps: 0,
    reusedPackets: 0,
    wrongSamples: 0,
    lateNativeFrames: 0,
    ...(await memory(cdp)),
  })
}

const directory = await mkdtemp(join(tmpdir(), 'nearcast-endurance-'))
try {
  const { file, size } = await makeMovie(directory)
  log('start', {
    mode,
    duration,
    seeks: targets.length,
    node: process.version,
    scope: 'loopback Edge display estimates and mock Android queues only, no acoustic measurement',
    movieBytes: size,
    movieSHA256: await digest(file),
    clientSHA256: await digest(join(staticRoot, 'app.js')),
  })
  const h = await harness({ staticRoot })
  try {
    await run(h, file, size)
  } finally {
    await h.close()
  }
} catch (e) {
  log('fail', { error: String(e.stack || e).slice(0, 2000) })
  process.exitCode = 1
} finally {
  for (const name of ['cycle.mp4', 'private-endurance.mp4'])
    await rm(join(directory, name), { force: true })
  await rmdir(directory)
}
