import { installBridge } from './cinema-room-fixture.mjs'
import { flashes, leftOnly, rightOnly, seconds } from './cinema-endurance-fixture.mjs'

// Install before the app. Reuse the real asynchronous MessageChannel from
// the short test, replacing only its two unbounded event collectors.
export function probe(role, origin) {
  const options = { role, origin, flashes, leftOnly, rightOnly, seconds }
  const platform = role === 'picture' ? 'windows' : 'android'
  return {
    content: `(${installBridge})({ platform: "${platform}" });(${observe})(${JSON.stringify(options)})`,
  }
}

function observe({ role, origin, flashes, leftOnly, rightOnly, seconds }) {
  const desktop = role === 'picture'
  const side = role === 'left' ? 0 : 1
  const samples = []
  const stats = {
    role,
    runs: [],
    opened: 0,
    closed: 0,
    peakPending: 0,
    maxRead: 0,
    gapCount: 0,
    firstGaps: [],
  }
  let movie, run, pending, sink, error, cancelPicture
  let sequence = 0
  function fail(message) {
    error ??= { role, message, epoch: movie?.epoch, nextSeq: sequence, wall: Date.now() }
  }
  function record(epoch, pts, at, rawOriginAt) {
    if (samples.length >= 256) return fail('test observer fell behind')
    samples.push([epoch, pts, at, rawOriginAt])
  }
  function interval(batch, pts, now) {
    if (batch.lastWall) {
      const gap = now - batch.lastWall
      batch.maxGap = Math.max(batch.maxGap, gap)
      if (gap > 120) {
        stats.gapCount++
        if (stats.firstGaps.length < 5) stats.firstGaps.push([batch.epoch, pts, gap])
      }
    }
    batch.lastWall = now
  }
  function room(m) {
    if (m && m.durationMs !== seconds * 1000) return fail('wrong movie duration')
    if (m?.epoch === movie?.epoch) return
    if (m?.running) {
      if (
        !movie ||
        movie.running ||
        movie.positionMs !== m.positionMs ||
        m.epoch !== movie.epoch + 1 ||
        !m.listeners.some((l) => l.role === 'left') ||
        !m.listeners.some((l) => l.role === 'right')
      )
        return fail('missing paused epoch or listener')
      if (stats.runs.length >= 21) return fail('unexpected extra playback')
      run = { epoch: m.epoch, anchor: m.anchorMs, start: m.positionMs, wire: 0, frames: 0, maxGap: 0 }
      stats.runs.push(run)
      pending = []
    } else {
      if (run) {
        cancelPicture?.()
        cancelPicture = undefined
        run.stop = Date.now()
        run.stopPosition = m?.positionMs
        if (!m || m.epoch !== run.epoch + 1) return fail('running epoch ended unexpectedly')
      }
      run = undefined
      pending = undefined
    }
    movie = m
  }

  // Inspect the packet before the product handles it. Retain only the small
  // difference between the server's 2200 ms and the native 1450 ms lookahead.
  function packet(data) {
    if (desktop || !run || data.byteLength !== 7728) return fail('unexpected binary packet')
    const head = new DataView(data)
    const id = String.fromCharCode(...new Uint8Array(data, 4, 36))
    if (head.getUint32(0) !== 0x4e434331 || id !== movie.id || head.getUint32(40) !== run.epoch)
      return fail('foreign NCC1 stream or stale epoch')
    const pts = head.getUint32(44)
    const expected = run.start + run.wire * 40
    if (pts !== expected) return fail('wire gap or reused packet: expected ' + expected + ', got ' + pts)
    if (pending.length >= 128) return fail('unconsumed packet backlog at ' + pts)
    run.wire++
    pending.push(new Int16Array(data, 48))
    stats.peakPending = Math.max(stats.peakPending, pending.length)
  }
  window.WebSocket = class extends WebSocket {
    constructor(url, ...args) {
      if (String(url) !== origin.replace('http:', 'ws:') + '/ws') throw new Error('non-test socket')
      super(url, ...args)
      this.addEventListener('message', ({ data }) => {
        if (error) return
        if (data instanceof ArrayBuffer) return packet(data)
        if (/private-endurance|blob:/.test(data)) return fail('private movie shared')
        const event = JSON.parse(data)
        if (event.type === 'room.state') room(event.room.cinema)
        if (event.type === 'error') fail(event.message)
      })
      this.addEventListener('close', () => {
        if (movie) fail('room disconnected')
      })
    }
  }

  window.cinemaProbe.events.push = (m) => {
    if (m.id !== 'cinema' || error) return
    if (desktop) return fail('unexpected local monitor')
    if (m.type === 'open') {
      if (stats.opened++ || m.rate !== 48000 || m.channels !== 2) fail('bad native open')
      return
    }
    if (!stats.opened || stats.closed) return fail('closed native queue')
    if (m.type === 'close') return stats.closed++
    if (m.type === 'flush') {
      if (sink) sink.batch.flushed = true
      sink = undefined
      return
    }
    if (m.type !== 'pcm') return
    // MessageChannel commands from the previous epoch can still be in
    // transit when a new room state arrives. Only a native flush ends a run.
    sink ??= { batch: run, packets: pending }
    const { batch, packets } = sink
    if (!batch || batch.flushed || m.seq !== sequence++)
      return fail('native sequence gap, missing flush or replay')
    const pts = batch.start + batch.frames * 40
    const source = packets.shift()
    if (!source || !Number.isInteger(m.at) || Math.abs(m.at - batch.anchor - batch.frames * 40) >= 15)
      return fail(
        'native packet missing or mistimed at ' + pts + ', at=' + m.at + ', anchor=' + batch.anchor,
      )
    const bytes = atob(m.pcm)
    if (bytes.length !== 7680) return fail('partial native packet')
    let power = 0
    for (let i = 0; i < bytes.length; i += 4) {
      const value = source[(i >> 1) + side] & 65535
      if (
        (bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8)) !== value ||
        (bytes.charCodeAt(i + 2) | (bytes.charCodeAt(i + 3) << 8)) !== value
      )
        return fail('wrong sample or channel at ' + pts + ' byte ' + i)
      power += source[(i >> 1) + side] ** 2
    }
    const pulse = flashes.includes(pts % 1000) || pts % 1000 === (side ? rightOnly : leftOnly)
    const level = pulse ? (5200 + 400 * (Math.floor(pts / 1000) % 8)) / Math.SQRT2 : 0
    const rms = Math.sqrt(power / 1920)
    if (Math.abs(rms - level) > 450)
      return fail('pulse mismatch at ' + pts + ': ' + rms + ' vs ' + level)
    const lead = m.at - m.wall
    if (!batch.frames) batch.firstLead = lead
    batch.minLead = Math.min(batch.minLead ?? lead, lead)
    if (lead <= 0) return fail('late native queue at ' + pts + ' by ' + -lead + ' ms')
    interval(batch, pts, m.wall)
    batch.frames++
    record(batch.epoch, pts, m.at)
  }

  window.cinemaProbe.video.push = (e) => {
    if (!desktop || !e.muted || e.volume !== 0) fail('unexpected local video or audio')
    if (run && e.type === 'playing') run.playingMs ??= e.wall - run.anchor
  }
  if (desktop) {
    // AudioTrack / WASAPI accept wall-clock dates. expectedDisplayTime lives on
    // performance.now()'s timeline. A fixed timeOrigin conversion accumulates
    // every OS time correction for the rest of an hour-long test. Measure the
    // clocks together on every sample and keep the fixed-origin value as a
    // second diagnostic. Don't use the product's clock or its timing helper.
    function presentationTime(deadline) {
      let bestSpan = Infinity,
        delta
      for (let n = 0; n < 3; n++) {
        const before = performance.now()
        const wall = Date.now()
        const after = performance.now()
        if (after - before < bestSpan) {
          bestSpan = after - before
          delta = wall - (after + before) / 2
        }
      }
      return Math.round(deadline + delta)
    }
    const read = Blob.prototype.arrayBuffer
    Blob.prototype.arrayBuffer = function () {
      stats.maxRead = Math.max(stats.maxRead, this.size)
      return read.call(this)
    }
    // Sample only the flashed frames. This is Edge's display-time estimate,
    // never a camera measurement. Sample a pixel in the blue bar.
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    // The player may load the movie before it is attached to the stage.
    document.addEventListener(
      'playing',
      (event) => {
        const v = event.target
        if (!(v instanceof HTMLVideoElement) || !run || cancelPicture) return
        const batch = run
        let callback = v.requestVideoFrameCallback(function frame(_, metadata) {
          if (batch !== run || error) return
          callback = v.requestVideoFrameCallback(frame)
          if (v.paused || run.playingMs === undefined) return
          const pts = Math.round(metadata.mediaTime * 1000)
          const rawOriginAt = Math.round(performance.timeOrigin + metadata.expectedDisplayTime)
          const at = presentationTime(metadata.expectedDisplayTime)
          run.wallMinusOrigin = at - rawOriginAt
          run.firstFrameMs ??= at - run.anchor
          run.firstFramePts ??= pts
          run.frames++
          interval(run, pts, at)
          if (flashes.includes(pts % 1000)) {
            ctx.drawImage(v, 150, 10, 1, 1, 0, 0, 1, 1)
            if (Math.min(...ctx.getImageData(0, 0, 1, 1).data) >= 230)
              record(run.epoch, pts, at, rawOriginAt)
          }
        })
        cancelPicture = () => v.cancelVideoFrameCallback(callback)
      },
      true,
    )
  }

  window.takeEndurance = () => {
    const v = document.querySelector('.film-stage video')
    if (v && (!v.muted || !v.defaultMuted || v.volume || !v.src.startsWith('blob:')))
      fail('local picture must stay private and muted')
    return {
      ...stats,
      error,
      samples: samples.splice(0),
      current: run?.epoch,
      position: v && Math.round(v.currentTime * 1000),
      paused: v?.paused,
      dropped: v?.getVideoPlaybackQuality().droppedVideoFrames,
      issue: document.querySelector('.film-issue')?.textContent,
    }
  }
}
