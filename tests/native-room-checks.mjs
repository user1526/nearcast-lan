// No port is opened. Only the in-memory Room, typed event codec and fake sockets are used.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { Room } from '../server/room.ts'
import { decodeLiveFrame, encodeLiveFrame, LIVE_BYTES } from '../shared/live.ts'

class Socket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  frames = []
  events = []
  close(code) {
    if (this.readyState !== 1) return
    this.closeCode = code
    this.readyState = 3
    this.emit('close', code)
  }
  send(payload, options) {
    if (options?.binary) this.frames.push(decodeLiveFrame(payload))
    else this.events.push(JSON.parse(payload))
  }
  terminate() {
    this.close(1006)
  }
  cmd(type, fields) {
    this.emit('message', Buffer.from(JSON.stringify({ type, ...fields })), false)
  }
  pcm(id, sequence) {
    const pcm = new Uint8Array(LIVE_BYTES).fill(sequence)
    this.emit('message', Buffer.from(encodeLiveFrame({ id, sequence, playAt: 0, pcm })), true)
  }
  get room() {
    return this.events.findLast((e) => e.type === 'room.state').room
  }
  get last() {
    return this.events.at(-1)
  }
}
function connect(room, ticket, local = false, version = 3) {
  const socket = new Socket()
  Object.assign(socket, ticket)
  room.attach(socket, local)
  socket.cmd('session.hello', { token: ticket.token, version })
  return socket
}
function enter(room, name, host = false) {
  const ticket = room.join(
    { name, kind: host ? 'desktop' : 'phone', code: room.code, host },
    'test',
    host,
  )
  return connect(room, ticket, host)
}
function makeRoom(t) {
  const room = new Room()
  t.after(() => room.dispose())
  return room
}

test('Protocol v3 admission, host seat reservation, duplicate ticket, release and reuse', (t) => {
  const room = makeRoom(t)
  const guests = Array.from({ length: 15 }, (_, i) => enter(room, 'guest-' + i))
  assert.throws(() => enter(room, 'more'), { code: 'full' })
  const host = enter(room, 'host', true)
  assert.equal(host.room.members.length, 16)
  assert.throws(() => enter(room, 'more'), { code: 'full' })
  const ticket = { id: guests[0].id, token: guests[0].token }
  assert.equal(connect(room, ticket).closeCode, 4009)
  assert.equal(connect(room, ticket, false, 2).closeCode, 4001)
  assert.equal(host.room.members.length, 16)
  assert.equal(
    guests[0].events.some((e) => e.type === 'room.code'),
    false,
  )
  guests[0].cmd('session.leave')
  assert.equal(host.room.members.length, 15)
  assert.equal(enter(room, 'new').room.members.length, 16)
})

test('Three sources per member, eight per room, no unsolicited PCM and no slow-peer head of line blocking', (t) => {
  const room = makeRoom(t)
  const owners = ['A', 'B', 'C'].map((name) => enter(room, name))
  const rx = ['active', 'slow', 'silent'].map((name) => enter(room, name))
  const ids = Array.from({ length: 9 }, () => randomUUID())
  const pub = (who, id) => who.cmd('live.publish', { id, label: 'music', source: 'app' })
  for (let n = 0; n < 3; n++) pub(owners[0], ids[n])
  pub(owners[0], ids[3])
  assert.equal(owners[0].last.code, 'limit')
  for (let n = 3; n < 8; n++) pub(owners[Math.floor(n / 3)], ids[n])
  pub(owners[2], ids[8])
  assert.equal(owners[2].last.code, 'limit')
  assert.equal(rx[0].room.live.length, 8)
  for (const receiver of rx.slice(0, 2)) receiver.cmd('live.listen', { id: ids[0], enabled: true })
  rx[1].bufferedAmount = 192 * 1024
  for (let i = 1; i <= 10; i++) owners[0].pcm(ids[0], i)
  assert.deepEqual(
    rx.map((s) => s.frames.length),
    [10, 0, 0],
  )
  for (const [i, f] of rx[0].frames.entries()) {
    assert.equal(f.pcm[0], i + 1)
    assert.ok(f.playAt > 0)
    if (i) assert.equal(f.playAt - rx[0].frames[i - 1].playAt, 40)
  }
  rx[1].bufferedAmount = 0
  owners[0].pcm(ids[0], 11)
  assert.deepEqual(
    rx.map((s) => s.frames.length),
    [11, 1, 0],
  )
  rx[0].cmd('live.listen', { id: ids[0], enabled: false })
  owners[0].pcm(ids[0], 12)
  assert.deepEqual(
    rx.map((s) => s.frames.length),
    [11, 2, 0],
  )
  owners[0].terminate()
  assert.equal(rx[0].room.live.length, 5)
  pub(owners[2], ids[8])
  assert.equal(rx[0].room.live.length, 6)
})

test('Speaker assignment needs local opt-in, may be cancelled, and disappears on host disconnection', (t) => {
  const room = makeRoom(t)
  const host = enter(room, 'host', true)
  const rx = enter(room, 'receiver')
  const assign = () => host.cmd('speaker.assign', { id: rx.id, role: 'rearLeft' })
  const allow = (allowHost) => rx.cmd('speaker.configure', { role: 'stereo', allowHost })
  const current = () => rx.room.members.find((m) => m.id === rx.id).speaker
  assign()
  assert.equal(host.last.code, 'speaker_access')
  allow(true)
  assign()
  assert.deepEqual(current(), { role: 'stereo', allowHost: true, assigned: 'rearLeft' })
  allow(false)
  assert.deepEqual(current(), { role: 'stereo', allowHost: false })
  allow(true)
  assign()
  host.terminate()
  assert.deepEqual(current(), { role: 'stereo', allowHost: false })
  const restoredHost = connect(room, { id: host.id, token: host.token }, true)
  restoredHost.cmd('speaker.assign', { id: rx.id, role: 'left' })
  assert.equal(restoredHost.last.code, 'speaker_access')
})

test('Remembered-device restore only as guest, lock, voluntary exit, removal and code rotation', (t) => {
  const room = makeRoom(t)
  const host = enter(room, 'host', true)
  const device = { name: 'receiver', kind: 'tablet' }
  for (const action of ['session.leave', 'room.kick', 'room.rotate']) {
    const rx = enter(room, device.name)
    const secret = room.rememberDevice(rx.token)
    rx.terminate()
    host.cmd('room.lock', { locked: true })
    assert.throws(() => room.restoreDevice(device, secret), { code: 'locked' })
    host.cmd('room.lock', { locked: false })
    const current = connect(room, room.restoreDevice(device, secret))
    assert.equal(current.room.members.find((m) => m.id === current.id).host, false)
    if (action === 'session.leave') current.cmd(action)
    else if (action === 'room.kick') host.cmd(action, { id: current.id })
    else {
      host.cmd(action)
      assert.equal(current.readyState, 1)
      assert.throws(() => room.rememberDevice(current.token), { code: 'device' })
    }
    assert.throws(() => room.restoreDevice(device, secret), { code: 'device' })
  }
})
