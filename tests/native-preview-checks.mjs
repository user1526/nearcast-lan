// No other edition is activated by this test process.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rmdir, rm, rename, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setImmediate as drain, setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { writeFile } from 'node:fs/promises'
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { nativeEdition } = await import('../shared/edition.ts')
const { monitorTiming, monitorTarget, liveOffset, restoreMonitor } = await import('../shared/monitor.ts')
const { liveDelayForOutput, LIVE_LEAD_MS, LIVE_HISTORY_MS } = await import('../shared/timing.ts')
const { command } = await import('../shared/protocol.ts')
const { LivePlayout } = await import('../client/live/playout.ts')
const { LiveBackfill } = await import('../server/live-backfill.ts')
const { RememberedDevices, DEVICE_SECONDS } = await import('../server/devices.ts')
const { LIVE_PACKET, LIVE_BYTES } = await import('../shared/live.ts')
const { captureStamp } = await import('../client/links/monitor-video.ts')
const { ScreenAudio } = await import('../client/links/stream-audio.ts')
const { applyAudio, stopped } = await import('../server/timeline.ts')
const { startPoint } = await import('../client/audio/voice.ts')
const { Room } = await import('../server/room.ts')

test('Three windows, a single host lead, bounded offsets, invalid settings and timestamps', () => {
  assert.equal(nativeEdition, true)
  assert.equal(LIVE_HISTORY_MS, 10000)
  for (const center of [1000, 3000, 5000]) {
    for (let v = -center; v <= center; v += 50) {
      assert.equal(monitorTarget(v, center), center + v)
      assert.equal(liveOffset(v, center) + LIVE_LEAD_MS, center + v)
      for (const lead of [0, 200, 1200, 1500]) {
        const target = LIVE_LEAD_MS + liveDelayForOutput(liveOffset(v, center), lead)
        assert.equal(target, Math.max(center + v, lead + 100, 500))
      }
    }
    assert.equal(monitorTiming({ buffer: center, video: 8001, audio: -8400 }).video, center)
    assert.equal(monitorTiming({ buffer: center, video: 8001, audio: -8400 }).audio, -center)
    assert.ok(command.safeParse({ type: 'sync.window', scope: 'both', centerMs: center }).success)
  }
  assert.deepEqual(restoreMonitor('bad'), { buffer: 3000, video: 0, audio: 0 })
  assert.equal(captureStamp(2000, 1912), 1912)
  for (const invalid of [-1, Infinity, NaN, 600, 7001, undefined])
    assert.equal(captureStamp(5000, invalid), 5000)
  assert.ok(!command.safeParse({ type: 'sync.window', scope: 'both', centerMs: 9999 }).success)
  const message = { type: 'live.listen', enabled: true, id: randomUUID() }
  assert.ok(command.safeParse({ ...message, bufferMs: 10000 }).success)
  assert.ok(!command.safeParse({ ...message, bufferMs: 10001 }).success)
})
function screenSetup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const contexts = []
  class Context extends EventTarget {
    state = 'suspended'
    baseLatency = 0.01
    outputLatency = 0
    destination = {}
    started = Date.now()
    input = { connect() {}, disconnect() {} }
    delay = { ...this.input, delayTime: { value: 0 } }
    constructor() {
      super()
      contexts.push(this)
    }
    get currentTime() {
      return (Date.now() - this.started) / 1000
    }
    get delayMs() {
      return Math.round(this.delay.delayTime.value * 1000)
    }
    createMediaStreamSource() {
      return this.input
    }
    createDelay() {
      return this.delay
    }
    async resume() {
      this.state = 'running'
    }
    async close() {
      this.state = 'closed'
    }
  }
  for (const [key, value] of Object.entries({ AudioContext: Context, MediaStream: class {} })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const changes = []
  const errors = []
  const leads = []
  const video = { muted: false, play: async () => {} }
  const audio = new ScreenAudio(video, {
    onChange: (enabled) => changes.push(enabled),
    onError: (message) => errors.push(message),
    onOutputLead: (ms) => leads.push(ms),
  })
  t.after(() => audio.dispose())
  const open = async (ms) => {
    const track = { readyState: 'live' }
    audio.configure(track, ms, true)
    audio.toggle()
    await drain()
    const ctx = contexts.at(-1)
    assert.equal(ctx?.state, 'running')
    return { track, ctx }
  }
  const advance = (ms) => {
    for (let i = 0; i < ms; i += 10) t.mock.timers.tick(10)
  }
  return { audio, video, open, advance, errors, changes, leads }
}

test('Screen output latency settles before the first manual +50 ms step', async (t) => {
  const { audio, open, advance, errors, leads } = screenSetup(t)
  const { ctx, track } = await open(3000)
  // The renderer reports zero during construction and even on resume.
  assert.equal(ctx.delayMs, 2990)
  advance(100)
  ctx.outputLatency = 0.053
  advance(1400)
  assert.equal(ctx.delayMs, 2937)
  assert.equal(leads.at(-1), 63)
  audio.configure(track, 3050, true)
  assert.equal(ctx.delayMs, 2987)
  // A transient read without a route change must not alter the manual step.
  ctx.outputLatency = 0
  audio.configure(track, 3000, true)
  assert.equal(ctx.delayMs, 2937)
  assert.equal(leads.at(-1), 63)
  assert.deepEqual(errors, [])
})

test('Screen output recalibrates on a sink change and when the renderer resumes', async (t) => {
  const { open, advance, errors, leads } = screenSetup(t)
  const { ctx } = await open(3000)
  advance(2500)
  ctx.outputLatency = 0.089
  ctx.dispatchEvent(new Event('sinkchange'))
  advance(2500)
  assert.equal(ctx.delayMs, 2901)
  assert.equal(leads.at(-1), 99)
  ctx.state = 'suspended'
  ctx.onstatechange()
  await drain()
  assert.equal(ctx.state, 'running')
  ctx.onstatechange()
  advance(100)
  ctx.outputLatency = 0.111
  advance(1400)
  assert.equal(ctx.delayMs, 2879)
  assert.equal(leads.at(-1), 121)
  assert.deepEqual(errors, [])
})

test('A delayed screen latency probe cannot retime a new stream or unmute a closed graph', async (t) => {
  const { audio, video, open, advance, changes, errors, leads } = screenSetup(t)
  const timers = t.mock.method(globalThis, 'setTimeout')
  const { ctx: first } = await open(3000)
  const late = timers.mock.calls.filter(({ arguments: [, ms] }) => ms < 1500)
  const replay = () => {
    for (const {
      arguments: [fn, , ...args],
    } of late)
      fn(...args)
  }
  timers.mock.restore()
  assert.ok(late.length)
  advance(10)
  const { ctx: second } = await open(1000)
  assert.equal(first.state, 'closed')
  first.outputLatency = 0.137
  second.outputLatency = 0.053
  // Replay even a cancelled callback, as if it had already been dispatched.
  const before = second.delayMs
  replay()
  first.dispatchEvent(new Event('sinkchange'))
  assert.equal(second.delayMs, before)
  advance(1500)
  assert.equal(second.delayMs, 937)
  audio.mute()
  assert.equal(second.state, 'closed')
  assert.equal(second.onstatechange, null)
  assert.equal(video.muted, true)
  const updates = leads.length
  second.dispatchEvent(new Event('sinkchange'))
  replay()
  advance(5000)
  assert.equal(leads.length, updates)
  assert.deepEqual(changes, [true, false, true, false])
  assert.deepEqual(errors, [])
})

test('Live PCM can move back across played samples, never after clear or on auto-drift correction', () => {
  const active = new Set()
  const context = {
    state: 'running',
    currentTime: 0,
    baseLatency: 0,
    outputLatency: 0,
    createGain: () => ({ connect() {}, disconnect() {} }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(1920) }),
    createBufferSource: () => ({
      playbackRate: {},
      connect() {},
      disconnect() {
        active.delete(this)
      },
      stop() {},
      start(when) {
        this.when = when
        active.add(this)
      },
    }),
  }
  const output = new LivePlayout(context)
  const initial = Date.now()
  for (let i = 0; i < 310; i++) {
    context.currentTime = i * 0.04
    output.push(initial + 40 * i + 1500, new Uint8Array(LIVE_BYTES), initial + 40 * i, -1000)
  }
  assert.ok(active.size <= 14)
  output.retime(initial + 12360, 8500, false)
  assert.ok(active.size <= 14)
  output.retime(initial + 12360, 8500, true)
  assert.ok(active.size >= 6 && active.size <= 20)
  assert.ok(Math.min(...[...active].map((node) => node.when)) - context.currentTime < 0.042)
  output.retime(initial + 12360, -1000, true)
  assert.ok(active.size <= 14)
  const earliest = Math.min(...[...active].map((node) => node.when))
  assert.ok(earliest - context.currentTime < 0.042)
  output.clear()
  output.retime(initial + 12360, 8500, true)
  assert.equal(active.size, 0)
  output.dispose()
})
test('Eight blocked backfills drain fairly, newest live packets stay ordered, unsubscribe removes pending packets', async (t) => {
  let blocked = true
  const messages = []
  const pump = new LiveBackfill(
    () => (blocked ? 2 ** 21 : 0),
    (b) => messages.push([b[0], b[1]]),
  )
  t.after(() => pump.close())
  const sources = Array.from({ length: 8 }, (_, i) => ({ id: String(i), listeners: ['r'] }))
  const now = Date.now()
  for (const source of sources) {
    pump.request(source.id, 10000)
    for (let i = 0; i < 250; i++) {
      const b = new Uint8Array(LIVE_PACKET)
      b[0] = Number(source.id)
      b[1] = i
      pump.append(source.id, b, now + (i - 249) * 40)
    }
  }
  await wait(25)
  assert.equal(messages.length, 0)
  pump.prune(sources.slice(1), 'r')
  blocked = false
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && messages.filter((entry) => entry[1] === 249).length < 7) await wait(40)
  assert.deepEqual(
    messages.slice(0, 7).map((message) => message[0]),
    [1, 2, 3, 4, 5, 6, 7],
  )
  assert.equal(
    messages.some((message) => message[0] === 0),
    false,
  )
  for (let i = 1; i < 8; i++) {
    const samples = messages.filter((m) => m[0] === i).map((m) => m[1])
    assert.equal(samples.at(-1), 249)
    assert.ok(samples.length > 175)
    for (let n = 1; n < samples.length; n++) assert.equal(samples[n], samples[n - 1] + 1)
  }
})
test('Permanent and monthly device lifetimes, failed persistence, revoke and restored host', async (t) => {
  const directory = await mkdtemp(resolve('artifacts/native05-authorization-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'db')
  const devices = new RememberedDevices(file)
  const permanent = devices.issue(undefined, true)
  const month = devices.issue()
  assert.ok(!(await readFile(file, 'utf8')).includes(permanent.secret))
  let time = Date.now()
  t.mock.method(Date, 'now', () => time)
  time += DEVICE_SECONDS * 1000 + 1
  const loaded = new RememberedDevices(file)
  assert.equal(loaded.lookup(month.secret), undefined)
  assert.equal(loaded.lookup(permanent.secret), permanent.digest)
  assert.ok(loaded.permanent(loaded.lookup(permanent.secret)))
  t.mock.method(console, 'warn', () => {})
  await rename(file, file + '.bak')
  await mkdir(file)
  assert.throws(() => loaded.issue(permanent.digest, true))
  assert.equal(loaded.lookup(permanent.secret), permanent.digest)
  loaded.revoke(permanent.digest)
  assert.throws(() => loaded.confirmRevocation(), { code: 'device_storage' })
  assert.equal(loaded.lookup(permanent.secret), undefined)
  await rmdir(file)
  await rename(file + '.bak', file)
  loaded.revoke()
  loaded.confirmRevocation()
  assert.equal(new RememberedDevices(file).lookup(permanent.secret), undefined)
  const room = new Room(undefined, loaded)
  t.after(() => room.dispose())
  const person = { kind: 'phone', name: '手机' }
  const auth = room.join({ ...person, code: room.code }, 'local', false)
  const secret = room.rememberDevice(auth.token, undefined, true)
  room.locked = true
  assert.throws(() => room.restoreDevice(person, secret), { code: 'locked' })
  room.locked = false
  assert.ok(room.restoreDevice(person, secret))
  loaded.clear()
  assert.throws(() => room.restoreDevice(person, secret), { code: 'device' })
})
test('An unreadable grant store can only be reset by an explicit successful clear', async (t) => {
  const dir = await mkdtemp(resolve('artifacts/native05-unreadable-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.method(console, 'warn', () => {})
  const path = join(dir, 'db')
  const saved = new RememberedDevices(path).issue(undefined, true)
  await rename(path, path + '.good')
  await mkdir(path)
  const broken = new RememberedDevices(path)
  assert.equal(broken.persistent, false)
  assert.throws(() => broken.issue())
  broken.clear()
  assert.throws(() => broken.confirmRevocation(), { code: 'device_storage' })
  await rmdir(path)
  await rename(path + '.good', path)
  broken.revoke()
  assert.ok(new RememberedDevices(path).lookup(saved.secret))
  broken.clear()
  broken.confirmRevocation()
  assert.equal(new RememberedDevices(path).lookup(saved.secret), undefined)
  await writeFile(path, '{}')
  assert.ok(new RememberedDevices(path).storageFailed)
})
test('App resume probes the old socket, preserves healthy sessions and only drops a stale peer', async (t) => {
  const room = new Room()
  t.after(() => room.dispose())
  const phone = { kind: 'phone', name: '手机' }
  const ticket = room.join({ ...phone, code: room.code }, 'phone', false)
  const key = room.rememberDevice(ticket.token)
  let probes = 0
  class Socket extends EventEmitter {
    readyState = 1
    bufferedAmount = 0
    ping() {
      probes++
    }
    terminate() {
      this.readyState = 3
      this.emit('close')
    }
    send() {}
    close() {
      this.terminate()
    }
  }
  const ws = new Socket()
  room.attach(ws, false)
  ws.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'session.hello', token: ticket.token, version: 3 })),
    false,
  )
  await room.checkPreviousDevice(key, true)
  assert.equal(probes, 0)
  const attempts = [room.checkPreviousDevice(key), room.checkPreviousDevice(key)]
  assert.equal(probes, 1)
  ws.emit('pong')
  await Promise.all(attempts)
  assert.throws(() => room.restoreDevice(phone, key), { code: 'connected' })
  const second = room.checkPreviousDevice(key)
  assert.equal(probes, 2)
  await second
  assert.equal(ws.readyState, 3)
  assert.ok(room.restoreDevice(phone, key).token)
})
test('A lost mobile projection releases its seat immediately without signing out the receiver', (t) => {
  const room = new Room()
  t.after(() => room.dispose())
  const phone = { kind: 'phone', name: '手机' }
  const receiver = room.join({ ...phone, code: room.code }, 'receiver', false)
  const key = room.rememberDevice(receiver.token)
  function connect(token) {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send() {},
      close() {},
    })
    room.attach(ws, false)
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'session.hello', token, version: 3 })), false)
    return ws
  }
  const listening = connect(receiver.token)
  for (let i = 0; i < 20; i++) {
    const ticket = room.join({ ...phone, code: room.code }, 'sender', false, true)
    const socket = connect(ticket.token)
    socket.emit('close')
  }
  const sender = connect(room.restoreDevice(phone, key, true).token)
  assert.throws(() => room.restoreDevice(phone, key, true), { code: 'connected' })
  sender.emit('close')
  assert.ok(room.restoreDevice(phone, key, true).token)
  assert.throws(() => room.restoreDevice(phone, key), { code: 'connected' })
  listening.emit('close')
  assert.ok(room.restoreDevice(phone, key).token)
})
test('Playlist advance never cuts the first sample from short files', () => {
  const trackId = randomUUID()
  const track = { trackId, durationMs: 2000 }
  const list = { ...stopped(), ...track, playlist: [track] }
  const now = 10000
  for (const delay of [-5000, -3000, -1000, 0, 3000, 5000]) {
    for (const hardware of [0, 200, 1200, 1500]) {
      const lead = Math.max(400, hardware + 400 - delay)
      const start = applyAudio(list, { type: 'audio.play', revision: 0 }, now, () => {}, lead)
      const point = startPoint(0, start, now + hardware - delay + 399)
      assert.equal(point.offsetMs, 0)
      assert.ok(point.when > 0)
    }
  }
})
