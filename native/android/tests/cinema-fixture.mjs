// No device access here. A loopback-only NAS and software listeners for cinema-device.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, open, readFile, rm, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { routeMovie } from '../../../client/cinema/output.ts'
import { MOVIE_STEP, readMovie } from '../../../shared/cinema.ts'
import { credentials, serverEvent, VERSION } from '../../../shared/protocol.ts'
import { until } from './receiver-emulator.mjs'

export const seconds = 120
export const highRateSeconds = 60
const blockSize = 256 * 1024

export async function tvDiagnostics(device) {
  const report = await device.inspect(
    'activity',
    device.pkg + '/lan.nearcast.TvRoomActivity',
    'nearcast-cinema',
  )
  return report
    .split(/\r?\n/)
    .find((s) => /^\s*Nearcast picture [a-zA-Z0-9 =-]+$/.test(s))
    ?.trim()
}

async function openEndurance({ alternating, hd, highRate }) {
  assert.ok(alternating && !highRate)
  const { makeMovie, seconds } = await import('../../../tests/cinema-endurance-fixture.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'nearcast-cinema-qa-'))
  let handle
  const close = async () => {
    try {
      await handle?.close()
    } finally {
      for (const name of ['private-endurance.mp4', 'cycle.mp4'])
        await rm(join(dir, name), { force: true })
      await rmdir(dir)
    }
  }
  try {
    const { file, size } = await makeMovie(dir, { alternating: true, hd })
    handle = await open(file, 'r')
    return { handle, size, seconds, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function fixture({
  alternating = false,
  endurance = false,
  hd = false,
  highRate = false,
  pictureRetry,
} = {}) {
  if (pictureRetry) assert.ok(hd && !alternating && !endurance && !highRate)
  if (endurance) {
    assert.ok(!hd, '高清长测仅支持通过 startNas 分段读取')
    const movie = await openEndurance({ alternating, hd, highRate })
    try {
      return await movie.handle.readFile()
    } finally {
      await movie.close()
    }
  }
  const duration = pictureRetry?.seconds ?? (highRate ? highRateSeconds : seconds)
  const dir = await mkdtemp(join(tmpdir(), 'nearcast-cinema-qa-'))
  const file = join(dir, 'pattern.mp4')
  try {
    // Low-level diagnostic signals, no music. L sweeps +4 Hz/s to identify the actual
    // position after a seek. R stays at 950 Hz and a different amplitude.
    execFileSync(
      process.env.NEARCAST_FFMPEG || 'D:/tools/FormatFactory/ffmpeg.exe',
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        (hd
          ? 'testsrc2=size=1280x720:rate=25:duration='
          : alternating
            ? 'testsrc2=size=640x360:rate=24:duration='
            : 'testsrc2=size=192x112:rate=20:duration=') + duration,
        '-f',
        'lavfi',
        '-i',
        (alternating
          ? "aevalsrc='0.04*sin(2*PI*350*t)*lt(mod(t,10),5)|0.03*sin(2*PI*950*t)*gte(mod(t,10),5)':s=48000:d="
          : 'aevalsrc=0.04*sin(2*PI*(250*t+2*t*t))|0.015*sin(2*PI*950*t):s=48000:d=') + duration,
        '-c:v',
        'libx264',
        '-profile:v',
        'baseline',
        '-threads',
        '2',
        '-preset',
        hd ? 'ultrafast' : 'veryfast',
        ...(highRate
          ? [
              '-b:v',
              '22000k',
              '-minrate',
              '22000k',
              '-maxrate',
              '22000k',
              '-bufsize',
              '11M',
              '-x264-params',
              'nal-hrd=cbr:force-cfr=1',
            ]
          : hd
            ? ['-b:v', '3200k', '-maxrate', '4000k', '-bufsize', '4M']
            : []),
        '-g',
        highRate ? '75' : hd ? '25' : '20',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-movflags',
        '+faststart',
        // Mux all AAC before AVC without shifting either track's timestamps.
        ...(pictureRetry
          ? ['-audio_preload', String((duration + 1) * 1000000), '-max_interleave_delta', '0']
          : []),
        file,
      ],
      { windowsHide: true, timeout: hd ? 120000 : 45000 },
    )
    return await readFile(file)
  } finally {
    await rm(file, { force: true })
    await rmdir(dir)
  }
}

export async function startNas(options) {
  if (!options?.endurance || !options.hd) return serveNas(options, { bytes: await fixture(options) })
  const disk = await openEndurance(options)
  try {
    return await serveNas(options, { disk })
  } catch (error) {
    await disk.close()
    throw error
  }
}

// A long run stops well before EOF. Count the union of completed responses,
// including overlaps and the partial last block from the initial seek probe.
function coveredBytes(reads) {
  let total = 0
  let next = 0
  for (const { start, end } of reads.filter((r) => r.finished).sort((a, b) => a.start - b.start)) {
    total += Math.max(0, end + 1 - Math.max(start, next))
    next = Math.max(next, end + 1)
  }
  return total
}

async function serveNas(options, { bytes, disk }) {
  const size = disk?.size ?? bytes.length
  assert.ok(size > 3 * blockSize)
  const holds = options?.pictureRetry?.prepare(bytes, blockSize)
  const delays = options?.highRate
    ? [10, 20, 6, 50, 8, 30, 12]
    : options?.hd
      ? [30, 90, 45, 120, 60, 220, 80]
      : []
  if (delays.length) {
    if (options.highRate) {
      const mbps = (size * 8) / highRateSeconds / 1000000
      assert.ok(mbps > 20 && mbps < 24, '高码率样片生成异常 ' + mbps)
      console.log('高码率 · 三秒关键帧间隔', mbps.toFixed(2), 'Mb/s')
    } else if (disk) {
      console.log(
        '高清长测 · 磁盘分段读取',
        disk.seconds,
        '秒',
        ((size * 8) / disk.seconds / 1000000).toFixed(2),
        'Mb/s',
      )
    } else {
      const scale = (options.pictureRetry?.seconds ?? seconds) / seconds
      assert.ok(size > 36 * 1024 * 1024 * scale && size < 72 * 1024 * 1024 * scale)
    }
    console.log('模拟 NAS · 1280×720 25 fps', { bytes: size, responseDelaysMs: delays })
  }
  const file = 'qa' + randomBytes(5).toString('hex') + '.mp4'
  const tag = '"nearcast-qa-film"'
  const reads = []
  let suspended = false
  const waiting = new Set()
  let blocked = 0
  let firstCancelled = false
  let slowestResponseMs = 0
  let served = 0
  let largestReadGapMs = 0
  let lastReadAt = 0
  let streams = 0
  let violation
  const server = createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    if (req.headers.authorization || req.headers.cookie) violation = 'NAS 请求携带了房间凭证'
    if (req.method !== 'GET' || !match) violation = '必须按字节分段请求视频'
    if (violation) return res.writeHead(400).end()
    if (bytes && req.url === '/stream.mp4') {
      // The same valid movie, served as an unseekable stream. Never accept it as a Range source.
      streams++
      return res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': size }).end(bytes)
    }
    if (req.url !== '/' + file) return res.writeHead(404).end()
    const start = Number(match[1])
    const requestedEnd = Number(match[2])
    const end = Math.min(size - 1, requestedEnd)
    if (start > end || requestedEnd - start >= blockSize) return res.writeHead(416).end()
    const requestedAt = Date.now()
    if (lastReadAt) largestReadGapMs = Math.max(largestReadGapMs, requestedAt - lastReadAt)
    lastReadAt = requestedAt
    const read = { start, end, validator: req.headers['if-range'], finished: false }
    reads.push(read)
    // Only the first request for each selected video block is withheld. The TV
    // must cancel it. A new extractor can immediately read the same block.
    if (holds?.delete(start)) {
      read.requestedAt = requestedAt
      res.once('close', () => {
        read.cancelledAt = Date.now()
      })
      return
    }
    res.once('finish', () => {
      read.finished = true
      served += end - start + 1
      slowestResponseMs = Math.max(slowestResponseMs, Date.now() - requestedAt)
    })
    const deliver = async () => {
      try {
        let data
        if (disk) {
          // Independent offsets for the audio and video extractors sharing this descriptor.
          data = Buffer.alloc(end - start + 1)
          for (let offset = 0; offset < data.length;) {
            const { bytesRead } = await disk.handle.read(
              data,
              offset,
              data.length - offset,
              start + offset,
            )
            if (res.destroyed) return
            assert.ok(bytesRead > 0)
            offset += bytesRead
          }
        } else data = bytes.subarray(start, end + 1)
        res
          .writeHead(206, {
            'Content-Type': 'video/mp4',
            'Accept-Ranges': 'bytes',
            ETag: tag,
            'Content-Length': data.length,
            'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
          })
          .end(data)
      } catch {
        violation = '模拟 NAS 读取分段失败'
        res.destroy()
      }
    }
    if (suspended) {
      const first = ++blocked === 1
      read.requestedAt = requestedAt
      waiting.add(deliver)
      res.once('close', () => {
        if (!waiting.delete(deliver)) return
        read.cancelledAt = Date.now()
        if (first) firstCancelled = true
      })
    } else if (!delays.length) deliver()
    else {
      const timer = setTimeout(
        () => {
          if (!res.destroyed) deliver()
        },
        delays[(reads.length - 1) % delays.length],
      )
      res.once('close', () => clearTimeout(timer))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://10.0.2.2:' + server.address().port
  return {
    url: origin + '/' + file,
    stream: origin + '/stream.mp4',
    file,
    ...(holds && { reads }),
    get timing() {
      const uniqueBytes = disk ? coveredBytes(reads) : undefined
      return {
        requests: reads.length,
        largestReadGapMs,
        slowestResponseMs,
        bytes: size,
        unique: new Set(reads.map((r) => r.start)).size,
        served,
        ratio: disk ? (uniqueBytes ? served / uniqueBytes : 0) : served / size,
        ...(disk && {
          completed: reads.filter((r) => r.finished).length,
          uniqueBytes,
          repeatedBytes: served - uniqueBytes,
          repeatRatio: uniqueBytes ? (served - uniqueBytes) / uniqueBytes : 0,
        }),
      }
    },
    suspend() {
      suspended = true
    },
    get blocked() {
      return blocked
    },
    get firstCancelled() {
      return firstCancelled
    },
    resume() {
      suspended = false
      for (const deliver of waiting) deliver()
      waiting.clear()
    },
    get streams() {
      return streams
    },
    check() {
      assert.equal(violation, undefined)
      assert.equal(reads[0]?.start, 0)
      assert.equal(reads[1]?.end, size - 1)
      assert.ok(
        reads.slice(1).every((r) => r.validator === tag),
        '未携带 If-Range',
      )
      assert.ok(new Set(reads.map((r) => r.start)).size >= 3, '没有读取视频中段')
      return reads.length
    },
    async close() {
      try {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closed
      } finally {
        await disk?.close()
      }
    },
  }
}

// Room messages and packets are observed through the public API, with no Room hooks.
export async function softwareRoom(app, file, { hostOnly = false, onMovie } = {}) {
  const headers = { Origin: app.url, 'X-Nearcast': '1', 'Content-Type': 'application/json' }
  const info = await (await fetch(app.url + '/api/info', { headers })).json()
  assert.equal(info.cinema, true, '需要 0.6 观影主机')
  assert.match(info.code, /^\d{6}$/)
  const sockets = []
  let previousRoles
  let fault
  function check() {
    if (fault) throw fault
    assert.ok(
      sockets.every((ws) => ws.readyState === WebSocket.OPEN),
      '软件客户端意外断开',
    )
  }
  async function peer(name, role) {
    const response = await fetch(app.url + '/api/join', {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: role ? 'phone' : 'desktop', host: !role, name, code: info.code }),
    })
    assert.equal(response.status, 200)
    const { id, token } = credentials.parse(await response.json())
    const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws', { origin: app.url })
    sockets.push(ws)
    const send = (request) => ws.send(JSON.stringify(request))
    const client = {
      id,
      role,
      state: undefined,
      packets: [],
      listen: () => send({ type: 'cinema.listen', id: client.state.cinema.id, role, audioMs: 0 }),
    }
    ws.on('error', (error) => {
      fault ??= error
    })
    ws.on('message', (raw, binary) => {
      try {
        if (!binary) {
          assert.ok(!raw.includes(file) && !raw.includes('10.0.2.2:'), '房间公开了 NAS 文件或地址')
          const event = serverEvent.parse(JSON.parse(raw))
          if (event.type === 'error') throw Error(event.code)
          if (event.type === 'room.state') {
            if (!role) onMovie?.(event.room.cinema, event.room.members)
            if (hostOnly && !role) {
              const movie = event.room.cinema
              const status = JSON.stringify({
                members: event.room.members.length,
                epoch: movie?.epoch,
                playing: movie?.running,
                listeners: movie?.listeners.map((l) => [l.role, l.hold ?? 'ready']),
              })
              if (status !== previousRoles) {
                console.log('同播状态', Date.now(), status)
                previousRoles = status
              }
            }
            client.state = event.room
          }
          return
        }
        assert.ok(role, '未订阅的主机收到了音频')
        const movie = client.state.cinema
        const frame = readMovie(raw, movie)
        assert.ok(
          frame && raw.length === 7728 && raw.toString('ascii', 0, 4) === 'NCC1',
          'NCC1 帧与当前放映不匹配',
        )
        const last = client.packets.at(-1)
        const expected = last?.epoch === movie.epoch ? last.positionMs + MOVIE_STEP : movie.positionMs
        assert.equal(frame.positionMs, expected, '音频丢帧、倒序或跨越了暂停点')
        client.packets.push({ ...frame, epoch: movie.epoch, receivedAt: Date.now() })
      } catch (error) {
        fault ??= error
      }
    })
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
    send({ type: 'session.hello', token, version: VERSION })
    await until(() => {
      check()
      return client.state
    }, '软件客户端入房失败')
    return client
  }
  const close = () => sockets.forEach((ws) => ws.terminate())
  try {
    const host = await peer('QA主机')
    const pair = hostOnly ? [] : [await peer('QA左', 'left'), await peer('QA右', 'right')]
    return {
      get state() {
        check()
        return host.state
      },
      get movie() {
        check()
        return host.state.cinema
      },
      get counts() {
        check()
        return pair.map((p) => p.packets.length)
      },
      throughMs(epoch) {
        check()
        return pair.map((p) => {
          const last = p.packets.findLast((f) => f.epoch === epoch)
          assert.ok(last, '本次播放没有收到声音')
          return last.positionMs + MOVIE_STEP
        })
      },
      get timing() {
        const arrivals = pair[0]?.packets ?? []
        const last = arrivals.at(-1)
        if (!last) return undefined
        let minLead = Infinity,
          largestGap = 0
        for (let i = arrivals.length - 1; i >= 0 && arrivals[i].epoch === last.epoch; i--) {
          const packet = arrivals[i]
          minLead = Math.min(minLead, packet.at - packet.receivedAt)
          if (i && arrivals[i - 1].epoch === last.epoch)
            largestGap = Math.max(largestGap, packet.receivedAt - arrivals[i - 1].receivedAt)
        }
        return {
          throughMs: last.positionMs + MOVIE_STEP,
          minLead,
          largestGap,
          lastLeadMs: last.at - last.receivedAt,
          lastEpoch: last.epoch,
        }
      },
      code: info.code,
      close,
      async subscribe() {
        await until(() => pair.every((p) => p.state.cinema), '左右客户端没有获知片源')
        for (const client of pair) client.listen()
        await until(
          () => pair.every((p) => this.movie.listeners.some((l) => l.id === p.id && l.role === p.role)),
          '左右声道分配失败',
        )
      },
      async checkReference(epoch) {
        assert.equal(pair.length, 2)
        let lastSecond = 0
        const timing = () => {
          const arrivals = pair[0].packets
          let maxGap = 0,
            minLead = Infinity,
            onset = null
          for (let i = 1; i < arrivals.length; i++) {
            const packet = arrivals[i]
            maxGap = Math.max(maxGap, packet.receivedAt - arrivals[i - 1].receivedAt)
            minLead = Math.min(minLead, packet.at - packet.receivedAt)
            if (onset === null && packet.positionMs >= 4500 && packet.positionMs <= 5500) {
              for (let k = 0; k < 1920; k++)
                if (Math.abs(packet.pcm.readInt16LE(k * 4)) >= 500) {
                  onset = packet.positionMs + k / 48
                  break
                }
            }
          }
          return { maxGap, minLead, onset, lastLeadNow: arrivals.at(-1)?.at - Date.now() }
        }
        await until(
          () => {
            if (this.movie?.epoch !== epoch)
              console.error('播放暂停', {
                positionMs: this.movie?.positionMs,
                running: this.movie?.running,
                counts: this.counts,
                timing: timing(),
              })
            assert.equal(this.movie?.epoch, epoch, '测试片意外停止')
            const available = Math.floor(Math.min(...this.counts) / 25)
            if (available - lastSecond >= 30) {
              console.log('校准片源已预读到', available, '秒', timing())
              lastSecond = available
            }
            return available >= 116
          },
          '未连续收到整段校准片',
          144000,
        )
        console.log('预读余量', timing())
        const channels = pair.map((p, side) => {
          const frames = p.packets.filter((f) => f.epoch === epoch)
          const onsets = []
          const signal = (i) =>
            Math.abs(frames[Math.floor(i / 1920)].pcm.readInt16LE((i % 1920) * 4 + side * 2))
          for (let i = 0; i < 115 * 48000; i++) {
            if (signal(i) < 500) continue
            onsets.push(i / 48)
            i += 4800
          }
          assert.equal(onsets.length, 105)
          return onsets.map((at, i) => at - 1000 * ((i < 5 ? (side ? 10 : 5) : 10) + i))
        })
        const max = channels.map((ch) => Math.max(...ch.map(Math.abs)))
        console.log('Android AAC 预读 210 个脉冲最大起点误差 ms', max)
        assert.ok(
          max.every((n) => n < 5),
          '音频与校准片原始 PTS 偏离',
        )
        assert.deepEqual(channels[0].slice(5), channels[1].slice(5), '左右同时脉冲采样点不同')
        console.log('PASS · 实际校准片 5 次左、5 次右、100 次双侧')
      },
      async verify(epoch) {
        // Check both browser-side mappings on the actual Android-decoded stereo frames.
        const frames = () => pair.map((p) => p.packets.filter((f) => f.epoch === epoch))
        await until(
          () => {
            assert.equal(this.movie?.epoch, epoch, '放映意外停止或跳转')
            return frames().every((items) => items.length >= 100)
          },
          '没有连贯收到 4 秒影片声音',
          13000,
        )
        const [left, right] = frames()
        for (let n = 0; n < 100; n++) {
          assert.equal(left[n].at, right[n].at)
          assert.ok(left[n].pcm.equals(right[n].pcm), '两客户端音频帧内容不同')
        }
        assert.ok(
          left[0].receivedAt < left[0].at && right[0].receivedAt < right[0].at,
          '开播前未收到预读帧',
        )
        const l = measure(left.slice(5, 55), 'left')
        const r = measure(right.slice(5, 55), 'right')
        const expected = 250 + 4 * (left[5].positionMs / 1000 + 1)
        assert.ok(Math.abs(l.hz - expected) < 7 && Math.abs(r.hz - 950) < 8, '解码声道或音轨定位错误')
        assert.ok(l.rms > 700 && r.rms > 240 && l.rms > 2 * r.rms, '左右声道静音或幅度异常')
        console.log('PASS · 双端连续 NCC1 音频', {
          epoch,
          startMs: left[0].positionMs,
          packets: [left.length, right.length],
          left: l,
          right: r,
        })
      },
    }
  } catch (error) {
    close()
    throw error
  }
}

function measure(frames, role) {
  let energy = 0,
    count = 0,
    crossings = 0,
    previous = 0
  for (const frame of frames) {
    // ws supplies Buffers whose slice() aliases the packet. Use the same Uint8Array
    // semantics as the receiver so channel mapping never edits the captured bytes.
    const bytes = routeMovie(new Uint8Array(frame.pcm), role)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let i = 0; i < bytes.length; i += 4) {
      const sample = view.getInt16(i, true)
      assert.equal(view.getInt16(i + 2, true), sample)
      if (previous <= 0 && sample > 0) crossings++
      previous = sample
      energy += sample * sample
      count++
    }
  }
  return { rms: Math.round(Math.sqrt(energy / count)), hz: (crossings * 48000) / count }
}
