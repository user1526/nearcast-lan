// In-memory room sockets and a silent Web Audio stub. No device, network or capture.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { Nearcast } = await import('../client/controller.ts')
const { LiveController } = await import('../client/live/controller.ts')
const { setupNative } = await import('../client/native.ts')
const { Room } = await import('../server/room.ts')
const { stopped } = await import('../server/timeline.ts')
const { liveAudience } = await import('../shared/live.ts')
const { command, serverEvent, VERSION } = await import('../shared/protocol.ts')

test('按已确认订阅统计跟随，排除自己、未上报、过期档位、重复报告和已断开的连接', (t) => {
  const room = new Room()
  t.after(() => room.dispose())
  let state,
    broadcasts = 0
  const connect = (name) => {
    const ticket = room.join({ name, code: room.code, kind: 'phone' }, name, false)
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send(raw) {
        const event = serverEvent.parse(JSON.parse(raw))
        assert.equal(event.type, 'room.state')
        state = event.room.live
        broadcasts++
      },
      close() {},
      terminate() {},
    })
    room.attach(socket, false)
    const send = (message) => socket.emit('message', Buffer.from(JSON.stringify(message)), false)
    send({ type: 'session.hello', token: ticket.token, version: VERSION })
    return {
      id: ticket.id,
      send,
      listen: (id, enabled = true, monitor = false) =>
        send({ type: 'live.listen', id, enabled, ...(monitor && { monitor }) }),
      follow: (ids, centerMs = 1000) => send({ type: 'live.follow', ids, centerMs }),
      close: () => socket.emit('close'),
    }
  }
  const owner = connect('sender'),
    app = connect('app'),
    old = connect('old')
  const a = randomUUID(),
    b = randomUUID()
  for (const id of [a, b]) {
    owner.send({ type: 'live.publish', label: 'app', source: 'app', centerMs: 1000, id })
    owner.listen(id, true, true)
    old.listen(id)
  }
  owner.follow([a, b])
  app.follow([a, b])
  assert.deepEqual(liveAudience(state), { total: 1, following: 0 })
  app.listen(a)
  app.follow([a, b], 5000)
  assert.deepEqual(liveAudience(state), { total: 2, following: 0 })
  app.follow([a, a, b])
  assert.deepEqual(
    state.map((s) => s.followers),
    [[app.id], []],
  )
  const before = broadcasts
  app.follow([a])
  assert.equal(broadcasts, before)
  app.listen(b)
  app.follow([a, b])
  assert.deepEqual(liveAudience(state), { total: 2, following: 1 })
  assert.deepEqual(liveAudience(state, app.id), { total: 1, following: 0 })
  owner.send({ type: 'sync.window', scope: 'live', centerMs: 3000 })
  app.follow([a, b], 1000)
  assert.deepEqual(liveAudience(state), { total: 2, following: 0 })
  app.follow([a, b], 3000)
  app.listen(b, false)
  app.listen(b)
  assert.deepEqual(
    state.map((s) => s.followers),
    [[app.id], []],
  )
  app.close()
  assert.deepEqual(liveAudience(state), { total: 1, following: 0 })
  old.close()
  assert.deepEqual(liveAudience(state), { total: 0, following: 0 })
  assert.equal(
    command.safeParse({ type: 'live.follow', ids: [a], centerMs: 1000, member: old.id }).success,
    false,
  )
  assert.equal(
    command.safeParse({ type: 'live.follow', ids: Array(9).fill(a), centerMs: 1000 }).success,
    false,
  )
})

test('只上报实际独立跟随的来源，低延迟、手选、多路冲突、配套伴音和旧主机均不混算', async (t) => {
  globalThis.location = { href: 'http://127.0.0.1/' }
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  globalThis.AudioContext = class {
    state = 'running'
    currentTime = 0
    destination = {}
    createGain() {
      return { connect() {}, disconnect() {}, gain: { setTargetAtTime() {} } }
    }
    async resume() {}
    async close() {}
  }
  const client = new Nearcast()
  t.after(() => client.dispose())
  const viewer = randomUUID()
  const track = (centerMs) => ({
    id: randomUUID(),
    ownerId: randomUUID(),
    source: 'app',
    label: '声音',
    centerMs,
    listeners: [],
    followers: [],
  })
  const a = track(3000),
    b = track(1000)
  const room = {
    members: [viewer, a.ownerId, b.ownerId].map((id) => ({
      id,
      name: id.slice(0, 8),
      listening: false,
      readyFor: null,
    })),
    live: [a, b],
    screenOwnerId: b.ownerId,
    screenCenter: 1000,
    items: [],
    audio: stopped(),
    locked: false,
  }
  const sent = []
  client.send = (message) => {
    sent.push(message)
    return true
  }
  client.auth = { id: viewer }
  client.update({ phase: 'online', id: viewer, info: { nativeSync: true } })
  const live = client.live
  live.center = 3000
  const reports = () => sent.filter((m) => m.type === 'live.follow')
  const state = async () => {
    client.applyState(room)
    await setImmediate()
  }
  await state()
  await live.listen(a.id)
  assert.deepEqual(reports(), [])
  a.listeners = [viewer]
  await state()
  assert.deepEqual(reports(), [{ type: 'live.follow', centerMs: 3000, ids: [a.id] }])
  a.followers = [viewer]
  await state()
  client.setLiveDelay(150)
  await setImmediate()
  assert.equal(reports().length, 1)
  live.setFast(true)
  await setImmediate()
  assert.deepEqual(reports().at(-1).ids, [])
  live.setFast(false)
  await setImmediate()
  assert.deepEqual(reports().at(-1).ids, [a.id])
  client.setLiveCenter(3000)
  await setImmediate()
  assert.deepEqual(reports().at(-1).ids, [])
  client.followLive()
  await setImmediate()
  assert.deepEqual(reports().at(-1).ids, [a.id])
  await live.listen(b.id)
  b.listeners = [viewer]
  await state()
  assert.deepEqual(reports().at(-1).ids, [])
  client.relayTiming(b.ownerId, 1000, 1000, true)
  await setImmediate()
  assert.deepEqual(reports().at(-1).ids, [a.id])
  client.relayTiming(undefined)
  await setImmediate()
  assert.deepEqual(reports().at(-1).ids, [])
  a.centerMs = 1000
  await state()
  assert.deepEqual(reports().at(-1), { type: 'live.follow', ids: [a.id, b.id].sort(), centerMs: 1000 })
  assert.equal(sent.filter((m) => m.type === 'live.listen').length, 2)
  const before = reports().length
  delete a.followers
  delete b.followers
  await state()
  live.setFast(true)
  await setImmediate()
  live.setFast(false)
  await setImmediate()
  assert.equal(reports().length, before)
  assert.deepEqual(liveAudience([a]), { total: 1, following: undefined })
})

test('同机两入口只跳回仍在收听的来源，不重新订阅或泄漏房间凭证', async (t) => {
  let offer
  const packets = [],
    sent = []
  globalThis.location = { hash: '#overview' }
  globalThis.window = {
    addEventListener(type, callback) {
      if (type === 'message') offer = callback
    },
  }
  window.top = window
  setupNative()
  const port = { postMessage: (raw) => packets.push(JSON.parse(raw)) }
  offer({ source: null, isTrusted: true, data: 'nearcast.android', ports: [port] })
  const dispatch = (message) => port.onmessage({ data: { v: 1, ...message } })
  dispatch({ type: 'ready', platform: 'android', enabled: false, leadMs: 200 })
  const live = new LiveController({
    now: Date.now,
    binary: assert.fail,
    error: assert.fail,
    followsWindow: () => true,
    send: (message) => {
      sent.push(message)
      return true
    },
  })
  t.after(() => live.dispose())
  // No hardware playback for this routing test.
  live.engine.listen = async () => {}
  const id = randomUUID(),
    self = randomUUID()
  const source = {
    id,
    ownerId: randomUUID(),
    source: 'app',
    label: 'app',
    listeners: [],
    followers: [],
    centerMs: 1000,
  }
  live.center = 1000
  live.observe([source], self)
  dispatch({ type: 'senderMonitor', ids: [], shared: [id] })
  await live.listen(id)
  assert.deepEqual(packets.at(-1), { v: 1, type: 'liveSources', ids: [id], member: self })
  source.listeners = [self]
  live.observe([source], self)
  await setImmediate()
  assert.equal(sent.length, 1)
  dispatch({ type: 'liveControls', id: randomUUID() })
  assert.equal(location.hash, '#overview')
  dispatch({ type: 'liveControls', id })
  assert.equal(location.hash, 'audio')
  assert.equal(live.focus, id)
  live.clearFocus()
  live.setScreenDelay(source.ownerId, 1000)
  location.hash = '#screen'
  dispatch({ type: 'liveControls', id })
  assert.equal(location.hash, '#screen')
  assert.equal(sent.length, 1)
  dispatch({ type: 'senderMonitor', ids: [id], shared: [id] })
  assert.equal(live.focus, undefined)
  assert.equal(live.receiving(id), undefined)
  await live.listen(id)
  dispatch({ type: 'liveControls', id })
  assert.equal(live.focus, undefined)
  assert.equal(sent.length, 2)
  assert.deepEqual(sent.at(-1), { type: 'live.listen', id, enabled: false })
})
