// Synthetic projector and independent observer. No media files, microphone or system volume API.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import WebSocket from 'ws'
import { credentials, serverEvent, VERSION } from '../../../shared/protocol.ts'
import { encodeLiveFrame, LIVE_BYTES, LIVE_FRAME_MS } from '../../../shared/live.ts'
import {
  MOVIE_ADVANCE,
  MOVIE_STEP,
  movieAdvance,
  moviePacket,
  moviePosition,
} from '../../../shared/cinema.ts'
import { until } from './receiver-emulator.mjs'

// A few low-level, zero-mean impulses per 10 ms mixer block on one channel only.
function pulses(role) {
  const data = Buffer.alloc(LIVE_BYTES)
  for (let frame = 0; frame < LIVE_BYTES / 4; frame += 480) {
    for (const n of [47, 151, 273, 368]) {
      const i = (frame + n) * 4 + (role === 'right' ? 2 : 0)
      data.writeInt16LE(120, i)
      data.writeInt16LE(-120, i + 4)
    }
  }
  return data
}

export async function listenerRoom(app, role) {
  const headers = { 'X-Nearcast': '1', Origin: app.url, 'Content-Type': 'application/json' }
  const { code, cinema } = await (await fetch(app.url + '/api/info', { headers })).json()
  assert.equal(cinema, true)
  assert.match(code, /^\d{6}$/)
  const peers = []
  let fault, timer, liveTimer
  let holdReports = 0
  const listenerStates = []
  const check = () => {
    if (fault) throw fault
  }
  const close = () => {
    clearInterval(timer)
    clearTimeout(liveTimer)
    for (const socket of peers) socket.terminate()
  }
  async function join(host) {
    const response = await fetch(app.url + '/api/join', {
      method: 'POST',
      headers,
      body: JSON.stringify({ code, kind: 'desktop', name: host ? 'QA放映' : 'QA观察', host }),
    })
    assert.equal(response.status, 200)
    const ticket = credentials.parse(await response.json())
    const socket = new WebSocket(app.url.replace('http', 'ws') + '/ws', { origin: app.url })
    peers.push(socket)
    let state
    socket.on('error', (error) => {
      fault ??= error
    })
    socket.on('message', (raw, binary) => {
      try {
        assert.ok(!binary, '未订阅设备不应收到影片音频')
        const event = serverEvent.parse(JSON.parse(raw))
        if (event.type === 'error') throw Error(event.code)
        if (event.type === 'room.state') {
          state = event.room
          // The independent observer also catches holds cleared between device samples.
          if (!host && state.cinema) {
            const { listeners } = state.cinema
            if (listeners.some((listener) => listener.hold)) holdReports++
            // Keep transitions, including a brief false "ready" before "paused".
            const status = listeners.length ? (listeners[0].hold ?? 'ready') : 'absent'
            if (listenerStates.at(-1) !== status) listenerStates.push(status)
          }
        }
      } catch (error) {
        fault ??= error
      }
    })
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
    const send = (packet) => socket.send(JSON.stringify(packet))
    send({ type: 'session.hello', version: VERSION, token: ticket.token })
    await until(() => {
      check()
      return state
    }, '临时客户端入房失败')
    return {
      id: ticket.id,
      socket,
      send,
      get state() {
        check()
        return state
      },
    }
  }

  try {
    const host = await join(true)
    const observer = await join(false)
    const id = randomUUID()
    host.send({ type: 'cinema.offer', id, durationMs: 900000 })
    await until(() => observer.state.cinema?.id === id, '测试放映端未能选片')
    const selected = pulses(role)
    const other = pulses(role === 'left' ? 'right' : 'left')
    const liveId = randomUUID()
    const live = () => observer.state.live?.find((source) => source.id === liveId)
    let packet = selected,
      sent = 0
    const guest = () => observer.state.members.find((m) => m.id !== host.id && m.id !== observer.id)
    return {
      code,
      close,
      get member() {
        return guest()
      },
      get movie() {
        return observer.state.cinema
      },
      get sent() {
        return sent
      },
      get holdReports() {
        return holdReports
      },
      get listenerStates() {
        check()
        return [...listenerStates]
      },
      async startLive() {
        host.send({ type: 'live.publish', id: liveId, source: 'app', label: '应用声音测试' })
        await until(live, '测试放映端未开启应用声音')
        let sequence = 0
        let next = performance.now()
        const feed = () => {
          if (fault || host.socket.readyState !== WebSocket.OPEN) return
          // Alternate sides so any saved left, right or difference route has signal.
          const pcm = sequence % 2 === 0 ? selected : other
          host.socket.send(encodeLiveFrame({ id: liveId, sequence: sequence++, playAt: 0, pcm }))
          const now = performance.now()
          next = Math.max(next + LIVE_FRAME_MS, now - 3 * LIVE_FRAME_MS)
          liveTimer = setTimeout(feed, Math.max(0, next - now))
        }
        feed()
      },
      get receivingLive() {
        return live()?.listeners.includes(guest()?.id) === true
      },
      async stopLive() {
        clearTimeout(liveTimer)
        host.send({ type: 'live.stop', id: liveId })
        await until(() => !live(), '测试房间未停止应用声音')
      },
      async isolate() {
        await until(() => guest(), '模拟器配对失败')
        host.send({ type: 'room.lock', locked: true })
        await until(() => observer.state.locked, '临时房间未锁定')
        assert.equal(observer.state.members.length, 3)
        assert.equal(guest().volume, undefined)
        assert.deepEqual(this.movie.listeners, [])
      },
      async granted() {
        await until(() => {
          const v = guest()?.volume
          return v?.hostId === host.id && v.seq === 1 && v.ack === v.seq
        }, '没有收到设备原生调音授权确认')
      },
      // Exercise only the temporary grant. Restore 100% of the original app limit
      // before disconnecting, including when the assertion inside the window fails.
      async withGroup(group, fn) {
        const {
          id,
          volume: { grant },
        } = guest()
        async function set(level) {
          const seq = guest().volume.seq
          host.send({ type: 'volume.group', group: level, targets: [{ id, grant }] })
          await until(() => {
            const v = guest()?.volume
            return v?.grant === grant && v.group === level && v.ack === v.seq && v.seq > seq
          }, '设备没有确认组内音量 ' + level)
        }
        try {
          await set(group)
          await fn()
        } finally {
          if (guest()?.volume?.grant === grant && guest().volume.group !== 100) await set(100)
        }
      },
      opposite(enabled) {
        packet = enabled ? other : selected
      },
      async play() {
        const { epoch, positionMs, running } = this.movie
        assert.ok(!running)
        host.send({ type: 'cinema.play', id, epoch, positionMs, videoMs: 0 })
        const start = await until(() => {
          const m = host.state.cinema
          return m?.running && m.epoch !== epoch && m
        }, '未开启影片时钟')
        assert.equal(start.positionMs, positionMs)
        let next = start.positionMs
        // Use the host's actual anchor. The first packets precede presentation.
        // Subsequent packets remain 40 ms apart regardless of Node timer jitter.
        const feed = () => {
          if (fault || host.socket.readyState !== WebSocket.OPEN) return
          const target = positionMs + Date.now() - start.anchorMs + MOVIE_ADVANCE + movieAdvance(start)
          while (next < Math.min(start.durationMs, target)) {
            host.socket.send(moviePacket(id, start.epoch, next, packet))
            next += MOVIE_STEP
            sent++
          }
        }
        timer = setInterval(feed, 20)
        feed()
        await until(() => this.movie?.epoch === start.epoch, '未确认放映状态')
      },
      async pause() {
        clearInterval(timer)
        const positionMs = moviePosition(this.movie, Date.now())
        const { epoch } = this.movie
        host.send({ type: 'cinema.pause', id, epoch, positionMs })
        await until(() => this.movie?.epoch > epoch && !this.movie.running, '暂停未生效')
        assert.equal(this.movie.positionMs, positionMs)
        assert.ok(positionMs > 0)
      },
      async disconnect() {
        clearInterval(timer)
        // Drop only the temporary projector socket. Keep the observer and APK
        // online to prove server-side revocation before any device force-stop.
        host.socket.terminate()
        await until(
          () => !this.movie && !observer.state.members.some((m) => m.id === host.id),
          '放映端断开后观影仍在继续',
        )
        assert.ok(guest() && !guest().volume, '断线未撤销调音授权或收听设备已掉线')
      },
    }
  } catch (error) {
    close()
    throw error
  }
}
