import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveRoom } from '../server/live.ts'
import { command, type Member } from '../shared/protocol.ts'
import {
  decodeLiveFrame,
  encodeLiveFrame,
  LIVE_BYTES,
  LIVE_FRAME_MS,
  LIVE_HEADER,
  LIVE_PACKET,
  LIVE_LEAD_MS,
  LIVE_PER_DEVICE,
  LIVE_ROOM_MAX,
  type LiveFrame,
} from '../shared/live.ts'

const time = 1_887_771_234_567
const id = (n: number) => '12345678-90ab-4cde-a123-' + n.toString(16).padStart(12, '0')
const member = (n: number, host = false): Member => ({
  id: id(n + 100),
  name: '测试终端' + n,
  kind: 'desktop',
  host,
  listening: false,
  readyFor: null,
})
const owner = member(1)
const receiver = member(2)
const other = member(3)
const host = member(4, true)
const publish = (n: number) =>
  ({ type: 'live.publish', source: 'tab', label: '测试来源' + n, id: id(n) }) as const
const listen = (n: number, enabled = true) => ({ type: 'live.listen', enabled, id: id(n) }) as const
const stop = (n: number) => ({ type: 'live.stop', id: id(n) }) as const

function frame(n: number, sequence: number, playAt = 0) {
  const pcm = new Uint8Array(LIVE_BYTES)
  pcm.set([0x00, 0x80, 0xff, 0x7f])
  return encodeLiveFrame({ id: id(n), sequence, playAt, pcm })
}

function fixture() {
  const room = new LiveRoom()
  const sent: { to: string; frame: LiveFrame }[] = []
  const forward = (who: Member, packet: Uint8Array, at = time) => {
    room.forward(who.id, packet, at, (to, data) => {
      const frame = decodeLiveFrame(data)
      assert.ok(frame)
      sent.push({ to, frame })
    })
  }
  return { room, sent, forward }
}

test('实时帧头 · 边界、非整数时戳、非法来源、长度和协议版本', () => {
  const original = frame(1, 0xffffffff, Number.MAX_SAFE_INTEGER)
  assert.equal(LIVE_HEADER, 52)
  assert.equal(original.length, LIVE_PACKET)
  assert.equal(decodeLiveFrame(original)?.sequence, 0xffffffff)
  assert.equal(decodeLiveFrame(original)?.playAt, Number.MAX_SAFE_INTEGER)
  const malformed = [NaN, Infinity, -Infinity, -1, 2.5, Number.MAX_SAFE_INTEGER + 1]
  for (const playAt of malformed) {
    assert.throws(() => frame(1, 0, playAt), /无效/)
    const bad = original.slice()
    new DataView(bad.buffer).setFloat64(44, playAt)
    assert.equal(decodeLiveFrame(bad), null)
  }
  for (const sequence of [...malformed, 0x1_0000_0000]) assert.throws(() => frame(1, sequence), /无效/)
  for (const name of ['short', id(1).toUpperCase(), id(1).replaceAll('-', 'z')]) {
    assert.throws(
      () => encodeLiveFrame({ id: name, pcm: new Uint8Array(LIVE_BYTES), sequence: 0, playAt: 0 }),
      /无效/,
    )
    assert.equal(command.safeParse({ ...publish(1), id: name }).success, false)
  }
  for (const diff of [-1, 1]) {
    assert.throws(
      () =>
        encodeLiveFrame({ id: id(1), pcm: new Uint8Array(LIVE_BYTES + diff), sequence: 0, playAt: 0 }),
      /无效/,
    )
    assert.equal(decodeLiveFrame(new Uint8Array(LIVE_PACKET + diff)), null)
  }
  for (const [offset, value] of [
    [3, 50],
    [4, 0],
    [14, 65],
    [39, 255],
  ] as const) {
    const bad = original.slice()
    bad[offset] = value
    assert.equal(decodeLiveFrame(bad), null)
  }
})

test('实时转发 · 发布归属不可抢占，只有已订阅成员收到原始 PCM 和主机指定的播放时刻', () => {
  const { room, forward, sent } = fixture()
  assert.equal(room.change(owner, publish(1), time), true)
  for (const candidate of [owner, other, host]) {
    assert.throws(() => room.change(candidate, publish(1), time), { code: 'source', status: 409 })
  }
  assert.throws(() => room.change(owner, listen(1), time), { code: 'role', status: 403 })
  assert.throws(() => room.change(other, stop(1), time), { code: 'role', status: 403 })
  assert.throws(() => room.change(other, listen(2), time), { code: 'missing', status: 404 })
  forward(owner, frame(1, 0))
  assert.equal(sent.length, 0)
  assert.equal(room.change(receiver, listen(1), time), true)
  assert.equal(room.change(receiver, listen(1), time), false)
  const snapshot = room.snapshot()
  snapshot[0]!.listeners.push(other.id)
  snapshot[0]!.ownerId = other.id
  assert.deepEqual(room.snapshot()[0]?.listeners, [receiver.id])
  assert.equal(room.snapshot()[0]?.ownerId, owner.id)
  for (const unauthorized of [receiver, other, host]) forward(unauthorized, frame(1, 1), time + 40)
  forward(owner, frame(1, 1, time + 40), time + 40)
  forward(owner, frame(1, 1).slice(2), time + 40)
  forward(owner, frame(2, 1), time + 40)
  assert.equal(sent.length, 0)
  const input = frame(1, 1)
  forward(owner, input, time + 43)
  assert.deepEqual(
    sent.map((s) => s.to),
    [receiver.id],
  )
  assert.equal(sent[0]!.frame.playAt, time + LIVE_LEAD_MS + 40)
  assert.equal(decodeLiveFrame(input)!.playAt, 0)
  assert.deepEqual(sent[0]!.frame.pcm, input.subarray(LIVE_HEADER))
  assert.equal(room.change(other, listen(1), time), true)
  forward(owner, frame(1, 2), time + 79)
  assert.deepEqual(
    sent.slice(1).map((s) => s.to),
    [receiver.id, other.id],
  )
  assert.deepEqual(sent[1]!.frame, sent[2]!.frame)
  assert.equal(room.change(receiver, listen(1, false), time), true)
  assert.equal(room.change(receiver, listen(1, false), time), false)
  forward(owner, frame(1, 3), time + 120)
  assert.deepEqual(
    sent.slice(3).map((s) => s.to),
    [other.id],
  )
  assert.equal(room.change(host, stop(1), time), true)
  assert.equal(room.change(receiver, listen(1, false), time), false)
  assert.equal(room.change(owner, stop(1), time), false)
  assert.equal(room.change(other, publish(1), time), true)
  assert.deepEqual(room.snapshot()[0]?.listeners, [])
  room.change(receiver, listen(1), time)
  forward(owner, frame(1, 4))
  assert.equal(sent.length, 4, '旧所有者的迟到帧不可进入重新发布的同名来源')
})

test('实时转发 · uint32 回绕、重复、乱序、丢帧和链路停顿后的主机重新对时', () => {
  const { room, forward, sent } = fixture()
  room.change(owner, publish(1), time)
  room.change(receiver, listen(1), time)
  const send = (sequence: number, elapsed: number) => forward(owner, frame(1, sequence), time + elapsed)
  send(0xfffffffe, 0)
  send(0xffffffff, 35)
  send(0, 83)
  send(0, 90)
  send(0xffffffff, 105)
  send(0x80000000, 110)
  send(2, 160)
  send(3, 320) // 120 ms error is still within the cadence window.
  send(4, 361) // 121 ms must reset the anchor.
  send(5, 395)
  send(6, 2100)
  send(7, 2146)
  assert.deepEqual(
    sent.map((s) => s.frame.sequence),
    [0xfffffffe, 0xffffffff, 0, 2, 3, 4, 5, 6, 7],
  )
  assert.deepEqual(
    sent.map((s) => s.frame.playAt - time - LIVE_LEAD_MS),
    [0, 40, 80, 160, 200, 361, 401, 2100, 2140],
  )
})

test('实时转发 · 仅有效新帧续期，最后一个有效帧后 15 秒释放来源', () => {
  const { room, forward, sent } = fixture()
  room.change(owner, publish(1), time)
  room.change(owner, publish(2), time)
  forward(owner, frame(1, 5), time + 3000)
  assert.equal(room.sweep(time + 14999), false)
  assert.equal(room.sweep(time + 15000), true)
  assert.deepEqual(
    room.snapshot().map((s) => s.id),
    [id(1)],
  )
  room.change(receiver, listen(1), time + 15001)
  forward(owner, frame(1, 5), time + 17000)
  forward(other, frame(1, 6), time + 17500)
  assert.equal(room.sweep(time + 17999), false)
  assert.equal(room.sweep(time + 18000), true)
  assert.equal(room.sweep(time + 18000), false)
  forward(owner, frame(1, 6), time + 18001)
  assert.equal(sent.length, 0)
  assert.deepEqual(room.snapshot(), [])
})

test('实时转发 · 成员离开同时移除其发布和所有订阅，其他成员之间的音频继续', () => {
  const { room, forward, sent } = fixture()
  room.change(owner, publish(1), time)
  room.change(owner, publish(2), time)
  room.change(other, publish(3), time)
  room.change(owner, listen(3), time)
  room.change(receiver, listen(1), time)
  room.change(receiver, listen(3), time)
  room.drop(owner.id)
  assert.deepEqual(
    room.snapshot().map((s) => [s.id, s.listeners]),
    [[id(3), [receiver.id]]],
  )
  forward(owner, frame(1, 0))
  forward(other, frame(3, 0))
  assert.deepEqual(
    sent.map((s) => s.to),
    [receiver.id],
  )
  room.drop(receiver.id)
  forward(other, frame(3, 1), time + 40)
  assert.equal(sent.length, 1)
  assert.deepEqual(room.snapshot()[0]?.listeners, [])
  room.clear()
  assert.deepEqual(room.snapshot(), [])
})

test('实时转发 · 每台三路、每房八路，停止或离开可归还名额', () => {
  assert.equal(LIVE_PER_DEVICE, 3)
  assert.equal(LIVE_ROOM_MAX, 8)
  const { room } = fixture()
  for (let n = 1; n <= 3; n++) room.change(owner, publish(n), time)
  assert.throws(() => room.change(owner, publish(4), time), { code: 'limit', status: 409 })
  for (let n = 4; n <= 6; n++) room.change(other, publish(n), time)
  for (let n = 7; n <= 8; n++) room.change(host, publish(n), time)
  assert.equal(room.snapshot().length, 8)
  assert.throws(() => room.change(receiver, publish(9), time), { code: 'limit', status: 409 })
  room.change(owner, stop(1), time)
  assert.ok(room.change(receiver, publish(9), time))
  room.drop(other.id)
  assert.equal(room.snapshot().length, 5)
  assert.ok(room.change(owner, publish(10), time))
})

test('实时转发 · 突发流量按来源限流，稳定 40 ms 节拍无丢包', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: time })
  const { room, forward, sent } = fixture()
  for (const n of [1, 2]) {
    room.change(owner, publish(n), time)
    room.change(receiver, listen(n), time)
  }
  for (let k = 0; k < 30; k++) forward(owner, frame(1, k))
  assert.equal(sent.length, 18)
  forward(owner, frame(2, 0))
  assert.equal(sent.at(-1)!.frame.id, id(2))
  for (let k = 0; k < 125; k++) {
    t.mock.timers.tick(LIVE_FRAME_MS)
    forward(owner, frame(1, k + 30), Date.now())
  }
  assert.equal(sent.length, 18 + 1 + 125)
  assert.equal(sent.at(-1)!.frame.sequence, 154)
})
