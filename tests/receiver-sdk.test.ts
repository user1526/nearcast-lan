import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { LIVE_BYTES, encodeLiveFrame } from '../shared/live.ts'
import {
  connectReceiver,
  type ReceivedPCM,
  type ReceiverEvents,
  type ReceiverSnapshot,
} from '../shared/receiver-node.ts'
import { startRoom } from './integration-fixtures.ts'

test('Node receiver needs explicit LAN origin, pairing code and cleartext opt-in', async () => {
  const options = { address: 'http://127.0.0.1:4777', name: 'R', code: '012345' }
  await assert.rejects(connectReceiver(options), /HTTP/)
  for (const address of [
    'https://example.org',
    'https://1.1.1.1',
    'https://192.168.3.3/?code=000000',
    'https://name:secret@192.168.2.3',
    'file:///tmp',
    'https://192.168.3.2/redirect',
  ])
    await assert.rejects(connectReceiver({ ...options, address }), /局域网/)
  await assert.rejects(connectReceiver({ ...options, allowHttp: true, code: '123' }), /配对码/)
})
test('Node receiver negotiates the API, synchronizes clocks, enforces consent and subscribes to an explicit live source', async (t) => {
  const h = await startRoom(t)
  const host = await h.member('主机', true)
  const resp = await h.request('/api/v1/capabilities')
  assert.equal(resp.status, 200)
  const caps = await resp.json()
  assert.deepEqual(caps.limits, { members: 16, liveSources: 8, livePerDevice: 3 })
  assert.deepEqual(caps.speakers.roles, ['stereo', 'left', 'right', 'mono', 'rearLeft', 'rearRight'])
  for (const key of ['code', 'certificate', 'addresses', 'roomId', 'token', 'members'])
    assert.ok(!(key in caps))
  const id = randomUUID()
  host.send({ type: 'live.publish', id, label: '校验', source: 'app' })
  await host.state((room) => room.live?.length === 1)
  const r = await connectReceiver({
    address: h.url,
    allowHttp: true,
    name: 'SDK endpoint',
    code: h.code,
    role: 'mono',
  })
  t.after(async () => {
    await r.close()
  })
  const snap = r.snapshot()
  assert.deepEqual(snap.speaker, { role: 'mono', allowHost: false })
  assert.deepEqual(snap.sources, [{ id, label: '校验', ownerId: host.id, listening: false }])
  assert.ok(r.clock().samples)
  const next = (event: string) => once(r.events, event, { signal: AbortSignal.timeout(4000) })
  await host.refused({ type: 'speaker.assign', id: r.id, role: 'right' })
  r.configure('left', true)
  await next('state')
  assert.equal(r.snapshot().speaker.allowHost, true)
  host.send({ type: 'speaker.assign', id: r.id, role: 'right' })
  await next('state')
  assert.equal(r.snapshot().speaker.assigned, 'right')
  assert.throws(() => r.listen(randomUUID()), /不在线/)
  r.listen(id)
  await next('state')
  assert.equal(r.snapshot().sources[0]?.listening, true)
  const packet = next('frame')
  const pcm = new Uint8Array(LIVE_BYTES).fill(34)
  host.ws.send(encodeLiveFrame({ id, sequence: 0, playAt: 0, pcm }))
  const [frame] = (await packet) as [ReceivedPCM]
  assert.equal(frame.id, id)
  assert.ok(frame.localAtMs > Date.now() + 500 && frame.localAtMs < Date.now() + 2500)
  assert.ok(Math.abs(frame.localAtMs - frame.playAt) < 1000)
  assert.equal(frame.targetAtMs, frame.localAtMs)
  assert.equal(frame.music, undefined)
  assert.equal(frame.centerMs, undefined)
  assert.equal(frame.role, 'right')
  assert.equal(Buffer.compare(pcm, frame.pcm), 0)
  r.configure('left')
  await next('state')
  assert.deepEqual(r.snapshot().speaker, { role: 'left', allowHost: false })
  r.listen(id, false)
  await next('state')
  assert.equal(r.snapshot().sources[0]?.listening, false)
  assert.equal(await r.close(), 1000)
  await host.state((room) => room.members.length === 1)
})

test('Node receiver keeps music at 1 s while following live preset changes per source', async (t) => {
  const h = await startRoom(t)
  const host = await h.member('主机', true)
  const song = randomUUID()
  const app = randomUUID()
  host.send({ type: 'live.publish', id: song, label: '音乐', source: 'tab', music: true })
  host.send({ type: 'live.publish', id: app, label: '应用', source: 'app', centerMs: 3000 })
  await host.state((room) => room.live?.length === 2)
  const r = await connectReceiver({
    address: h.url,
    allowHttp: true,
    name: 'SDK timing',
    code: h.code,
  })
  t.after(async () => {
    await r.close()
  })
  const initial = r.snapshot()
  const source = (state: ReceiverSnapshot, id: string) => state.sources.find((s) => s.id === id)!
  assert.equal(source(initial, song).music, true)
  assert.equal(source(initial, song).centerMs, undefined)
  assert.equal(source(initial, app).centerMs, 3000)
  assert.equal(source(initial, app).music, undefined)

  const pcm = new Uint8Array(LIVE_BYTES)
  const send = (id: string, sequence: number) =>
    host.ws.send(encodeLiveFrame({ id, sequence, playAt: 0, pcm }))
  const next = async <K extends 'frame' | 'state'>(event: K) => {
    const [value] = await once(r.events, event, { signal: AbortSignal.timeout(4000) })
    return value as ReceiverEvents[K][0]
  }

  // A backfill request changes which packets arrive, never their target times.
  send(song, 0)
  await host.flush()
  const backfill = next('frame')
  r.listen(song, true, 5000)
  const first = await backfill
  assert.equal(first.id, song)
  assert.equal(first.music, true)
  assert.equal(first.centerMs, undefined)
  assert.equal(first.targetAtMs, first.localAtMs - 500)

  const listening = next('state')
  r.listen(app)
  assert.equal(source(await listening, app).listening, true)
  let sequence = 0
  for (const centerMs of [3000, 5000, 1000] as const) {
    if (centerMs !== 3000) {
      const changed = next('state')
      host.send({ type: 'sync.window', scope: 'live', centerMs })
      const state = await changed
      assert.equal(source(state, app).centerMs, centerMs)
      assert.equal(source(state, song).music, true)
      assert.equal(source(state, song).centerMs, undefined)
    }
    const packet = next('frame')
    send(app, sequence++)
    const frame = await packet
    assert.equal(frame.id, app)
    assert.equal(frame.music, undefined)
    assert.equal(frame.centerMs, centerMs)
    assert.equal(frame.targetAtMs - frame.localAtMs, centerMs - 1500)
    if (centerMs === 5000) {
      const music = next('frame')
      send(song, 1)
      const current = await music
      assert.equal(current.music, true)
      assert.equal(current.targetAtMs, current.localAtMs - 500)
    }
  }
  assert.equal(source(initial, app).centerMs, 3000)
  assert.equal(source(r.snapshot(), app).centerMs, 1000)
})
