// Fully occupied local room, one synthetic live source, actual WebSocket transport.
// Intentionally separate from the fast suite. No system output or LAN listener.
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { LIMITS } from '../shared/protocol.ts'
import { LIVE_BYTES, LIVE_FRAME_MS, encodeLiveFrame } from '../shared/live.ts'
import { connectReceiver } from '../shared/receiver-node.ts'
import { startRoom } from './integration-fixtures.ts'

test(
  'One publisher, 15 real WebSocket receivers, a shared timeline and an explicit unsubscribe',
  { timeout: 40000 },
  async (t) => {
    const h = await startRoom(t)
    const host = await h.member('源', true)
    const id = randomUUID()
    host.send({ type: 'live.publish', id, label: '诊断', source: 'app' })
    await host.state((s) => s.live?.length === 1)
    const receivers = []
    const frames = 250
    const playAt = Array(frames)
    const lead = []
    const notices = []
    let count = 0
    try {
      for (let i = 1; i < LIMITS.members; i++) {
        const endpoint = await connectReceiver({
          address: h.url,
          name: '接收器' + i,
          code: h.code,
          allowHttp: true,
        })
        const row = { endpoint, next: 0 }
        receivers.push(row)
        endpoint.events.on('notice', (code) => notices.push(code))
        endpoint.events.on('frame', (frame) => {
          assert.equal(frame.id, id)
          assert.equal(frame.sequence, row.next++)
          assert.equal(frame.pcm.length, LIVE_BYTES)
          assert.equal(frame.pcm[1234], frame.sequence % 256)
          playAt[frame.sequence] ??= frame.playAt
          assert.equal(frame.playAt, playAt[frame.sequence])
          lead.push(frame.localAtMs - Date.now())
          count++
        })
        endpoint.listen(id)
      }
      const full = await host.state((s) => s.live?.[0]?.listeners.length === receivers.length)
      assert.equal(full.members.length, LIMITS.members)
      const overflow = await h.joinRequest({ name: '超额', kind: 'phone', code: h.code })
      assert.equal(overflow.status, 409)
      const started = performance.now()
      for (let sequence = 0; sequence < frames; sequence++) {
        await delay(Math.max(0, started + sequence * LIVE_FRAME_MS - performance.now()))
        host.ws.send(
          encodeLiveFrame({
            id,
            sequence,
            playAt: 0,
            pcm: new Uint8Array(LIVE_BYTES).fill(sequence % 256),
          }),
        )
      }
      for (let i = 0; count < frames * receivers.length && i < 100; i++) await delay(20)
      assert.equal(count, frames * receivers.length)
      for (const { next } of receivers) assert.equal(next, frames)
      for (let i = 1; i < frames; i++) assert.ok(playAt[i] > playAt[i - 1])
      assert.deepEqual(notices, [])
      lead.sort((a, b) => a - b)
      assert.ok(lead[0] > 0, '超出默认排程时间')
      console.log(
        'PASS ·',
        receivers.length,
        '个接收端各收到',
        frames,
        '包，合计',
        count,
        '份，每个序号的主机时间戳一致。回环到达时剩余排程时间最小值 / 中位数',
        Math.round(lead[0]),
        '/',
        Math.round(lead[Math.floor(count / 2)]),
        'ms',
      )
      for (const { endpoint } of receivers) endpoint.listen(id, false)
      await host.state((s) => s.live?.[0]?.listeners.length === 0)
      host.send({ type: 'live.stop', id })
      await host.state((s) => s.live?.length === 0)
    } finally {
      await Promise.all(receivers.map(({ endpoint }) => endpoint.close()))
    }
    await host.state((s) => s.members.length === 1)
  },
)
