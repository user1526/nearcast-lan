// Exercise the WebView/native message boundary without starting a WebView,
// touching a real media file or opening an audio device.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'

globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { moviePacket, readMovie, MOVIE_PREROLL } = await import('../shared/cinema.ts')
const { CinemaRoom } = await import('../server/cinema.ts')
const { stopped } = await import('../server/timeline.ts')
const { VERSION, LIMITS } = await import('../shared/protocol.ts')
const { LIVE_BYTES } = await import('../shared/live.ts')
const { Nearcast } = await import('../client/controller.ts')
const { browserPlatform } = await import('../client/platform.ts')
const { RoomClock } = await import('../client/audio/clock.ts')
const { RoomVolume } = await import('../client/audio/room-volume.ts')
const { initSpeakers, setSpeakerVolume, speakerGraph } = await import('../client/audio/speakers.ts')
const { CinemaController } = await import('../client/cinema/controller.ts')
const { CinemaOutput, routeMovie } = await import('../client/cinema/output.ts')
const { setupNative, observeNative } = await import('../client/native.ts')

let offerPort
const storage = new Map()
const window = {
  setTimeout: (...args) => setTimeout(...args),
  setInterval: (...args) => setInterval(...args),
  addEventListener: (_, fn) => {
    offerPort = fn
  },
}
window.top = window
for (const [key, value] of Object.entries({
  window,
  location: new URL('http://127.0.0.1:4777/?join=1#cinema'),
  innerWidth: 1920,
  innerHeight: 1080,
  navigator: { userAgent: 'NearcastAndroid NearcastTV' },
  localStorage: {
    getItem: (name) => storage.get(name) ?? null,
    setItem: (name, value) => storage.set(name, value),
    removeItem: (name) => storage.delete(name),
  },
})) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true })
  after(() => {
    if (old) Object.defineProperty(globalThis, key, old)
    else Reflect.deleteProperty(globalThis, key)
  })
}
setupNative()

const offset = 713
function measure(clock, delta = offset) {
  const now = Date.now()
  clock.observe(now, now + delta, now + delta, now)
}
function bridge(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1700000000000 })
  storage.clear()
  initSpeakers(false)
  const posted = []
  const port = { close() {}, postMessage: (json) => posted.push(JSON.parse(json)) }
  offerPort({ source: null, isTrusted: true, data: 'nearcast.android', ports: [port] })
  const emit = (type, fields = {}) => port.onmessage({ data: JSON.stringify({ v: 1, type, ...fields }) })
  const ready = (fields) =>
    emit('ready', {
      platform: 'tv',
      enabled: true,
      cinema: true,
      cinemaPcm: true,
      roomGain: true,
      leadMs: 200,
      ...fields,
    })
  ready()
  const clock = new RoomClock(() => Date.now())
  measure(clock)
  const list = (type) => posted.filter((p) => p.type === type)
  const last = (type) => list(type).at(-1)
  const commands = []
  const packets = []
  const issues = []
  const transport = {
    clock,
    send: (cmd) => Boolean(commands.push(cmd)),
    packet: (bytes) => Boolean(packets.push(bytes)),
    notify: (message) => issues.push(message),
  }
  const activate = () => emit('active', { id: 'cinema' })
  return { emit, ready, list, last, posted, clock, commands, packets, issues, transport, activate }
}

test('Native presentation time ignores a JS scheduling interruption between the clock reads', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 })
  let calls = 0
  const clock = new RoomClock(() => {
    if (++calls === 2) t.mock.timers.tick(53)
    return Date.now()
  })
  measure(clock)
  const { now, wall, offset: delta } = clock.nativeTime()
  assert.equal(delta, -offset)
  assert.equal(now, Date.now() + offset)
  assert.equal(wall, Date.now())
  assert.equal(calls, 3)
})

function movie(clock, ahead = 950) {
  return {
    id: randomUUID(),
    ownerId: randomUUID(),
    epoch: 7,
    running: true,
    positionMs: 103,
    anchorMs: clock.now() + ahead,
    durationMs: 120000,
    listeners: [],
  }
}
const stereo = new Uint8Array(LIVE_BYTES)
const data = new DataView(stereo.buffer)
for (let i = 0; i < LIVE_BYTES; i += 4) {
  data.setInt16(i, -32768 + i / 4, true)
  data.setInt16(i + 2, 32767 - i / 4, true)
}
const encoded = Buffer.from(stereo).toString('base64')
function frame(m, n = 0) {
  return moviePacket(m.id, m.epoch, m.positionMs + n * 40, stereo)
}
function output(t) {
  const env = bridge(t)
  const out = new CinemaOutput(env.clock, () => {}, env.transport.notify)
  const off = observeNative((event) => out.handle(event))
  t.after(() => {
    off()
    out.close()
  })
  out.open(() => {})
  return { ...env, out }
}

test('PCM16 routes both copies of the selected side exactly, including minimum and maximum samples', () => {
  const original = stereo.slice()
  const left = routeMovie(stereo, 'left')
  const right = routeMovie(stereo, 'right')
  for (let i = 0; i < LIVE_BYTES; i += 4) {
    for (const j of [0, 1]) {
      assert.equal(left[i + j], original[i + j])
      assert.equal(left[i + 2 + j], original[i + j])
      assert.equal(right[i + j], original[i + 2 + j])
      assert.equal(right[i + 2 + j], original[i + 2 + j])
    }
  }
  assert.deepEqual(routeMovie(stereo, 'stereo'), original)
  assert.deepEqual(stereo, original)
})

test('Both local intent and room admission are required, joining another movie requires fresh consent', (t) => {
  const { clock, transport, commands, list, last, emit, activate } = bridge(t)
  const ctrl = new CinemaController(transport)
  t.after(() => ctrl.dispose())
  const self = randomUUID()
  const m = movie(clock)
  const listener = { id: self, role: 'left', audioMs: 0 }
  const admitted = { ...m, listeners: [listener] }
  ctrl.observe({ cinema: admitted }, self)
  ctrl.receive(frame(m))
  assert.equal(list('open').length, 0)
  ctrl.observe({ cinema: m }, self)
  ctrl.listen(true, 'left')
  assert.deepEqual(last('open'), { type: 'open', id: 'cinema', rate: 48000, channels: 2, v: 1 })
  emit('active', { id: 'live' })
  assert.deepEqual(commands, [])
  activate()
  assert.deepEqual(commands, [
    { type: 'cinema.listen', id: m.id, role: 'left', audioMs: 0, preload: true },
  ])
  ctrl.receive(frame(m))
  assert.equal(list('pcm').length, 0)
  ctrl.observe({ cinema: admitted }, self)
  ctrl.receive(frame(m))
  assert.equal(last('pcm').pcm, Buffer.from(routeMovie(stereo, 'left')).toString('base64'))
  ctrl.setRole('right')
  assert.equal(last('pcm').pcm, Buffer.from(routeMovie(stereo, 'right')).toString('base64'))
  assert.equal(last('pcm').at, m.anchorMs - offset)
  const count = list('pcm').length
  ctrl.listen(false)
  assert.equal(commands.at(-1).role, null)
  assert.equal(last('close').id, 'cinema')
  ctrl.observe({ cinema: admitted }, self)
  ctrl.receive(frame(m, 1))
  assert.equal(list('pcm').length, count)
  ctrl.listen(true)
  activate()
  ctrl.observe({ cinema: admitted }, self)
  assert.equal(ctrl.received, true)
  const replacement = { ...admitted, id: randomUUID() }
  ctrl.observe({ cinema: replacement }, self)
  ctrl.receive(frame(replacement))
  assert.equal(ctrl.listening, false)
  assert.equal(list('pcm').length, count)
})

for (const failure of ['disabled mixer', 'rejected channel change']) {
  test('A ' + failure + ' unsubscribes and destroys cached PCM before reopening', (t) => {
    const { clock, transport, commands, list, ready, activate } = bridge(t)
    const ctrl = new CinemaController(transport)
    t.after(() => ctrl.dispose())
    const self = randomUUID()
    const m = movie(clock)
    const listeners = [{ id: self, role: 'left', audioMs: 0 }]
    ctrl.observe({ cinema: m }, self)
    ctrl.listen(true, 'left')
    activate()
    ctrl.observe({ cinema: { ...m, listeners } }, self)
    ctrl.receive(frame(m))
    assert.equal(list('pcm').length, 1)
    if (failure === 'disabled mixer') {
      ready({ enabled: false })
    } else {
      ctrl.setRole('right')
      ctrl.reject('cinema.listen')
    }
    assert.equal(ctrl.listening, false)
    assert.equal(ctrl.received, false)
    const unsubscribe = commands.at(-1)
    const count = list('pcm').length
    ctrl.observe({ cinema: m }, self)
    ready()
    ctrl.listen(true)
    activate()
    assert.equal(list('pcm').length, count, 'no cached PCM before fresh admission')
    assert.deepEqual(unsubscribe, { type: 'cinema.listen', id: m.id, role: null, audioMs: 0 })
  })
}

test('No unclocked or excessively early PCM reaches native playback, bounded even before clock sync', (t) => {
  const { out, clock, activate, list } = output(t)
  const m = movie(clock, 90)
  clock.reset()
  out.sync(m, 'stereo', 0)
  activate()
  // 15.2s of unclocked audio exceeds the receiver's 336-frame window.
  for (let n = 0; n < 380; n++) out.receive(frame(m, n))
  assert.equal(list('pcm').length, 0)
  // A cap applied at first sync is too late on a connection that never syncs.
  assert.ok(out.frames.length <= 336)
  measure(clock)
  t.mock.timers.tick(50)
  assert.equal(list('pcm').length, 0)
  t.mock.timers.tick(450)
  const queued = list('pcm')
  assert.ok(queued.length > 0)
  assert.ok(queued[0].at >= m.anchorMs - offset + 44 * 40)
  assert.ok(queued.at(-1).at <= Date.now() + 1450)
  for (const [i, item] of queued.entries()) {
    assert.equal(item.pcm, encoded)
    assert.equal(item.id, 'cinema')
    assert.equal(item.at, queued[0].at + i * 40)
    assert.equal(item.seq, queued[0].seq + i)
  }
})

test('Late or replayed PCM is skipped, pause and arbitrary seek flush both queues, close stays silent', (t) => {
  const { out, clock, activate, posted, list, last, issues } = output(t)
  activate()
  const m = movie(clock, -80)
  out.sync(m, 'stereo', 0)
  posted.length = 0
  for (const n of [0, 1, 2, 2, 4, 3]) out.receive(frame(m, n))
  assert.deepEqual(
    list('pcm').map((p) => p.at),
    [Date.now(), Date.now() + 80],
  )
  assert.equal(out.lost, 1)
  assert.equal(list('pcm')[1].seq - list('pcm')[0].seq, 2, 'preserve one missing media packet')
  out.receive(frame(m, 50))
  const pause = { ...m, epoch: 8, running: false }
  out.sync(pause, 'stereo', 0)
  out.receive(frame(m, 51))
  out.receive(frame(pause))
  assert.equal(posted.at(-1).type, 'flush')
  assert.equal(out.sent, 0)
  const seek = { ...m, epoch: 9, positionMs: 12347, anchorMs: clock.now() + 2450 }
  out.sync(seek, 'stereo', -1000)
  assert.equal(list('flush').length, 2)
  out.receive(frame(m, 52))
  out.receive(frame(seek))
  assert.equal(out.sent, 1)
  assert.equal(last('pcm').at, Date.now() + 1450)
  t.mock.timers.tick(2100)
  assert.equal(list('pcm').length, 3)
  out.close()
  out.receive(frame(seek, 70))
  activate()
  t.mock.timers.tick(7000)
  assert.equal(posted.at(-1).type, 'close')
  assert.deepEqual(issues, [])
})

test('Reconfiguring an output retains the selected channel, cached future samples and local pause', (t) => {
  const { out, activate, ready, emit, clock, list, last, posted, issues } = output(t)
  activate()
  const m = movie(clock)
  out.sync(m, 'right', 80)
  emit('action', { action: 'pause' })
  out.receive(frame(m))
  ready({ reconfiguring: true, enabled: false })
  out.receive(frame(m, 1))
  ready({ leadMs: 250 })
  out.receive(frame(m, 2))
  activate()
  assert.equal(out.paused, true)
  assert.equal(list('pcm').length, 0)
  emit('action', { action: 'play' })
  const at = m.anchorMs - offset + 80
  assert.deepEqual(
    list('pcm').map((p) => p.at),
    [at, at + 40, at + 80],
  )
  assert.equal(last('pcm').pcm, Buffer.from(routeMovie(stereo, 'right')).toString('base64'))
  posted.length = 0
  ready({ leadMs: 300 })
  activate()
  out.receive(frame(m, 3))
  assert.equal(last('pcm').at, at + 120)
  assert.deepEqual(issues, [])
})

for (const platform of ['android', 'tv']) {
  test(platform + ' joins an already paused mixer without advertising a ready speaker', (t) => {
    const { emit, ready, clock, transport, list, commands } = bridge(t)
    ready({ platform })
    const ctrl = new CinemaController(transport)
    t.after(() => ctrl.dispose())
    const self = randomUUID()
    const m = movie(clock)
    ctrl.observe({ cinema: m }, self)
    emit('action', { action: 'pause' })
    ctrl.listen(true, 'left')
    emit('active', { id: 'cinema', paused: true })
    assert.deepEqual(
      commands.map((m) => m.hold),
      ['paused'],
    )
    assert.equal(ctrl.output.paused, true)
    ctrl.observe(
      { cinema: { ...m, listeners: [{ id: self, role: 'left', audioMs: 0, hold: 'paused' }] } },
      self,
    )
    ctrl.receive(frame(m))
    t.mock.timers.tick(200)
    assert.equal(list('pcm').length, 0)
    // A redundant pause would turn a transient focus loss into a manual pause.
    assert.equal(list('action').length, 0)
    emit('action', { action: 'play' })
    assert.equal(ctrl.output.paused, false)
    assert.equal(list('pcm').length, 1)
    assert.deepEqual(
      commands.map((m) => m.hold),
      ['paused', undefined],
    )
  })
}

test('Movie standby follows the room pause, and route reconfiguration preserves the local pause', (t) => {
  const { out, clock, activate, ready, emit, list, last } = output(t)
  const initial = { ...movie(clock), running: false }
  activate()
  out.sync(initial, 'left', 0)
  out.sync(initial, 'left', 20)
  assert.deepEqual(
    list('standby').map((p) => p.waiting),
    [true],
  )
  t.mock.timers.tick(80_000)
  out.sync({ ...movie(clock), epoch: 8 }, 'left', 20)
  assert.deepEqual(
    list('standby').map((p) => p.waiting),
    [true, false],
  )
  emit('action', { action: 'pause' })
  ready({ reconfiguring: true, enabled: false })
  ready({ tailMs: 250 })
  activate()
  assert.equal(last('action').action, 'pause')
  assert.equal(last('standby').waiting, false)
  assert.equal(out.paused, true)
})

test('A 1 ms trim refills pending positive output delays without serving expired history', (t) => {
  const { out, clock, ready, activate, posted, list } = output(t)
  ready({ tailMs: 1000 })
  activate()
  const m = movie(clock, -2000)
  out.sync(m, 'right', 0)
  for (let i = 0; i < 90; i++) out.receive(frame(m, i))
  posted.length = 0
  out.sync(m, 'right', 1)
  const replay = list('pcm')
  assert.equal(replay[0].at, Date.now() - 1039)
  assert.ok(replay.every((v, i) => v.at === replay[0].at + i * 40 && v.at + 1040 > Date.now()))
})

test('A room clock step requeues only unexpired samples at the corrected local time', (t) => {
  const { out, activate, clock, posted, list } = output(t)
  activate()
  const m = movie(clock, 150)
  out.sync(m, 'stereo', 0)
  for (let n = 0; n < 6; n++) out.receive(frame(m, n))
  posted.length = 0
  measure(clock, offset + 230)
  measure(clock, offset + 230)
  out.receive(frame(m, 6))
  assert.equal(posted[0].type, 'flush')
  assert.deepEqual(
    list('pcm').map((p) => p.at - Date.now()),
    [0, 40, 80, 120, 160],
  )
})

test('Both extremes of audio compensation keep the same room anchor and use a short native queue', (t) => {
  const { clock, out, activate, last, list } = output(t)
  activate()
  const m = movie(clock, MOVIE_PREROLL + 5000)
  const anchor = m.anchorMs - offset
  out.sync(m, 'stereo', -5000)
  out.receive(frame(m))
  assert.equal(list('pcm').length, 0)
  t.mock.timers.tick(250)
  assert.equal(last('pcm').at, anchor - 5000)
  out.sync(m, 'stereo', 5000)
  t.mock.timers.tick(9500)
  assert.equal(list('pcm').length, 1)
  t.mock.timers.tick(500)
  assert.equal(list('pcm').length, 2)
  assert.equal(last('pcm').at, anchor + 5000)
  assert.equal(last('pcm').pcm, encoded)
  assert.equal(list('flush').length, 2)
})

test('TV builds a bounded local reserve before launch and honors the maximum offset separation', (t) => {
  const { transport, commands, emit, last } = bridge(t)
  const ctrl = new CinemaController(transport)
  t.after(() => ctrl.dispose())
  ctrl.observe({}, randomUUID())
  ctrl.choose()
  emit('cinemaReady', { name: 'private-file.mp4', durationMs: 60000, reserveMs: 90000 })
  const { epoch } = last('cinemaSeek')
  assert.equal(last('cinemaRead').untilMs, 5000)
  emit('cinemaPrimed', { epoch })
  for (let n = 0; n < 88; n++) emit('cinemaFrame', { epoch, positionMs: n * 40, pcm: encoded })
  assert.equal(commands.length, 0)
  emit('cinemaFrame', { epoch, positionMs: 3520, pcm: encoded })
  assert.equal(commands.length, 1)
  assert.equal(commands[0].type, 'cinema.offer')
  assert.ok(!JSON.stringify(commands).includes('reserveMs'))
  ctrl.source.readForPlayback(6400, 0)
  assert.equal(last('cinemaRead').untilMs, 9000)
  ctrl.source.readForPlayback(14000, 10000)
  assert.equal(last('cinemaRead').untilMs, 14000)
  ctrl.source.readForPlayback(16000, 9000)
  assert.equal(last('cinemaRead').untilMs, 16000)
  ctrl.source.readForPlayback(18000, 1600)
  assert.equal(last('cinemaRead').untilMs, 19000)
  ctrl.source.readForPlayback(20000, -2000)
  assert.equal(last('cinemaRead').untilMs, 22600)
  ctrl.source.seek(59737)
  const second = last('cinemaSeek')
  assert.notEqual(second.epoch, epoch)
  assert.equal(last('cinemaRead').untilMs, 60000)
  emit('cinemaPrimed', { epoch: second.epoch })
  for (let i = 0; i < 7; i++)
    emit('cinemaFrame', { epoch: second.epoch, positionMs: 59737 + i * 40, pcm: encoded })
  assert.equal(ctrl.source.ready, true)
})

test('The extra TV reserve does not change mobile, legacy or malformed input pre-roll', (t) => {
  const { transport, emit, ready, last } = bridge(t)
  for (const [platform, reserveMs] of [
    ['android', 2600],
    ['tv', undefined],
    ['tv', -2500],
    ['tv', 1.5],
  ]) {
    ready({ platform })
    const ctrl = new CinemaController(transport)
    ctrl.observe({}, randomUUID())
    ctrl.choose()
    emit('cinemaReady', { name: 'clip.mp4', durationMs: 60000, reserveMs })
    assert.equal(last('cinemaRead').untilMs, 2400)
    ctrl.dispose()
  }
})

function nativePicker({ emit, last }) {
  const picked = (reserveMs) => emit('cinemaReady', { name: 'local.mp4', durationMs: 60_000, reserveMs })
  const frames = ({ epoch, positionMs }, count = 24) => {
    for (let n = 0; n < count; n++)
      emit('cinemaFrame', { epoch, positionMs: positionMs + n * 40, pcm: encoded })
  }
  const prime = (seek = last('cinemaSeek'), count) => {
    emit('cinemaPrimed', { epoch: seek.epoch })
    frames(seek, count)
  }
  return { picked, frames, prime }
}

function choosingMovie(t, platform) {
  const env = bridge(t)
  if (platform) env.ready({ platform })
  const ctrl = new CinemaController(env.transport)
  t.after(() => ctrl.dispose())
  const ownerId = randomUUID()
  ctrl.observe({}, ownerId)
  ctrl.choose()
  return { ...env, ctrl, ownerId, ...nativePicker(env) }
}

for (const platform of ['android', 'tv']) {
  for (const order of ['before', 'after']) {
    test(`${platform} resumes one picker result received ${order} reconnect`, (t) => {
      const { ctrl, ownerId, picked, frames, emit, list, last, commands } = choosingMovie(t, platform)
      ctrl.detach(true)
      ctrl.detach(true)
      if (order === 'before') {
        picked()
        ctrl.detach(true)
      }
      assert.equal(ctrl.selecting, true)
      assert.equal(list('cinemaSeek').length, 0)
      assert.equal(list('cinemaRead').length, 0)
      assert.deepEqual(commands, [])

      ctrl.observe({}, ownerId)
      if (order === 'after') {
        assert.equal(list('cinemaSeek').length, 0)
        picked()
      }
      const seek = last('cinemaSeek')
      assert.equal(seek?.positionMs, 0)
      assert.equal(last('cinemaRead')?.epoch, seek.epoch)
      ctrl.observe({}, ownerId)
      picked()
      frames(seek)
      assert.deepEqual(commands, [], 'wait for the picture as well as the audio')
      emit('cinemaPrimed', { epoch: seek.epoch })
      assert.equal(commands.length, 1)
      assert.ok(commands[0].id)
      ctrl.observe({}, ownerId)
      emit('cinemaPrimed', { epoch: seek.epoch })
      assert.equal(list('cinemaPick').length, 1)
      assert.equal(list('cinemaSeek').length, 1)
      assert.equal(list('cinemaClose').length, 0)
      assert.deepEqual(commands, [{ type: 'cinema.offer', id: commands[0].id, durationMs: 60_000 }])
    })
  }
}

test('A picked movie waits for both the original room member and a visible screen', (t) => {
  const { ctrl, ownerId, picked, list, last, commands, issues } = choosingMovie(t, 'android')
  ctrl.visible(false)
  ctrl.detach(true)
  picked()
  ctrl.visible(true)
  ctrl.visible(false)
  ctrl.observe({}, ownerId)
  t.mock.timers.tick(30_000)
  assert.equal(list('cinemaSeek').length, 0)
  assert.equal(list('cinemaRead').length, 0)
  assert.deepEqual(commands, [])
  assert.deepEqual(issues, [])
  ctrl.visible(true)
  ctrl.visible(true)
  assert.equal(list('cinemaSeek').length, 1)
  assert.equal(last('cinemaSeek').positionMs, 0)
  assert.equal(last('cinemaRead').epoch, last('cinemaSeek').epoch)
})

test('Cancelling the native picker offline requires a fresh selection after reconnect', (t) => {
  const { ctrl, ownerId, emit, picked, list, commands } = choosingMovie(t, 'android')
  ctrl.detach(true)
  assert.equal(ctrl.selecting, true)
  emit('cinemaCancel')
  assert.equal(ctrl.selecting, false)
  ctrl.choose()
  assert.equal(list('cinemaPick').length, 1, 'no new picker while disconnected')
  ctrl.observe({}, ownerId)
  picked()
  assert.equal(list('cinemaSeek').length, 0)
  assert.deepEqual(commands, [])
  ctrl.choose()
  assert.equal(list('cinemaPick').length, 2)
})

for (const [reason, invalidate] of [
  ['leaving the room', ({ ctrl }) => ctrl.detach()],
  ['a changed identity', ({ ctrl }) => ctrl.observe({}, randomUUID())],
  ['another movie', ({ ctrl, clock, ownerId }) => ctrl.observe({ cinema: movie(clock) }, ownerId)],
]) {
  test('An offline picker result is discarded after ' + reason, (t) => {
    const env = choosingMovie(t)
    const { ctrl, ownerId, picked, list, commands } = env
    ctrl.detach(true)
    picked()
    assert.equal(ctrl.selecting, true)
    invalidate(env)
    assert.equal(ctrl.selecting, false)
    assert.equal(list('cinemaClose').length, 1)
    ctrl.observe({}, ownerId)
    picked()
    assert.equal(list('cinemaSeek').length, 0)
    assert.equal(list('cinemaRead').length, 0)
    assert.deepEqual(commands, [])
  })
}

for (const stage of ['preroll', 'offer confirmation']) {
  test('A temporary disconnect during ' + stage + ' releases the local movie', (t) => {
    const { ctrl, ownerId, picked, prime, last, list, commands, issues } = choosingMovie(t)
    picked()
    const seek = last('cinemaSeek')
    if (stage === 'offer confirmation') prime(seek)
    assert.deepEqual(
      commands.map((cmd) => cmd.type),
      stage === 'preroll' ? [] : ['cinema.offer'],
    )
    const sent = commands.slice()
    ctrl.detach(true)
    assert.equal(ctrl.selecting, false)
    assert.equal(list('cinemaClose').length, 1)
    ctrl.observe({}, ownerId)
    prime(seek)
    t.mock.timers.tick(30_000)
    assert.equal(list('cinemaSeek').length, 1)
    assert.deepEqual(commands, sent)
    assert.deepEqual(issues, [])
  })
}

function roomSocket() {
  return {
    readyState: WebSocket.CONNECTING,
    bufferedAmount: 0,
    sent: [],
    send(raw) {
      this.sent.push(JSON.parse(raw))
    },
    open() {
      this.readyState = WebSocket.OPEN
      this.onopen()
    },
    close() {
      this.readyState = WebSocket.CLOSED
    },
    end(code) {
      this.close()
      this.onclose({ code })
    },
    confirm(id, cinema) {
      const me = { id, name: '测试端', kind: 'phone', host: false, listening: false, readyFor: null }
      const members = [me]
      if (cinema && cinema.ownerId !== id) members.push({ ...me, id: cinema.ownerId, name: '放映端' })
      const room = {
        members,
        items: [],
        locked: false,
        screenOwnerId: null,
        relayId: null,
        audio: stopped(),
        cinema,
      }
      this.onmessage({ data: JSON.stringify({ type: 'room.state', room }) })
    },
  }
}

async function roomPicker(t, { platform = 'android', tls = true, remember = true, nativeOrigin } = {}) {
  const env = bridge(t)
  const picker = nativePicker(env)
  // The WebView uses a loopback gateway even when the host supports HTTPS.
  const origin = nativeOrigin ?? (tls ? 'https' : 'http') + '://192.168.1.8:4777'
  env.ready({ platform, origin })
  const info = {
    version: VERSION,
    roomId: randomUUID(),
    local: false,
    lan: true,
    tls,
    cinema: true,
    locked: false,
    addresses: [],
    deviceMemory: 'room',
  }
  const initial = { id: randomUUID(), token: 'x'.repeat(43) }
  const renewed = { id: randomUUID(), token: 'y'.repeat(43) }
  const sockets = []
  const files = {
    info: async () => ({ ...info }),
    join: async () => initial,
    restoreDevice: async () => renewed,
    forgetDevice: async () => {},
  }
  const client = new Nearcast({
    ...browserPlatform,
    files,
    socket() {
      const socket = roomSocket()
      sockets.push(socket)
      return socket
    },
  })
  t.after(() => client.dispose())
  await client.start()
  await client.join('测试端', '123456', false, remember)
  info.remembered = remember
  sockets[0].open()
  sockets[0].confirm(initial.id)
  assert.equal(client.snapshot().phase, 'online')
  client.cinema.choose()
  assert.equal(env.list('cinemaPick').length, 1)

  const expire = async (whileOffline) => {
    sockets[0].end(1006)
    // No JS timers run while Android suspends the WebView in the file picker.
    t.mock.timers.setTime(Date.now() + LIMITS.resumeMs + 1)
    whileOffline?.()
    client.retry()
    sockets[1].open()
    assert.equal(sockets[1].sent[0].token, initial.token)
    sockets[1].end(4001)
    await setImmediate()
  }
  const cinemaCommands = () => sockets.flatMap((s) => s.sent.filter((c) => c.type.startsWith('cinema.')))
  const noRead = () => {
    assert.equal(env.list('cinemaSeek').length, 0)
    assert.equal(env.list('cinemaRead').length, 0)
    assert.deepEqual(cinemaCommands(), [])
  }
  const discarded = () => {
    assert.equal(client.cinema.selecting, false)
    assert.equal(env.list('cinemaClose').length, 1)
    picker.picked()
    noRead()
  }
  return {
    ...env,
    ...picker,
    client,
    info,
    files,
    initial,
    renewed,
    sockets,
    expire,
    cinemaCommands,
    noRead,
    discarded,
  }
}

for (const platform of ['android', 'tv']) {
  test(`${platform} renews a remembered HTTPS picker only after the new member is confirmed`, async (t) => {
    const { client, initial, renewed, sockets, expire, picked, prime, list, noRead, cinemaCommands } =
      await roomPicker(t, { platform })
    await expire(platform === 'android' ? picked : undefined)
    const next = sockets[2]
    next.open()
    assert.deepEqual(next.sent, [{ type: 'session.hello', version: VERSION, token: renewed.token }])
    sockets[1].confirm(initial.id)
    noRead()
    next.confirm(renewed.id)
    assert.equal(client.snapshot().phase, 'online')
    assert.equal(client.snapshot().id, renewed.id)
    if (platform === 'tv') {
      noRead()
      picked()
    }
    assert.equal(list('cinemaSeek').length, 1)
    assert.equal(list('cinemaSeek')[0].positionMs, 0)
    assert.deepEqual(cinemaCommands(), [])
    prime()
    next.confirm(renewed.id)
    const offer = next.sent.find((c) => c.type === 'cinema.offer')
    assert.ok(offer?.id)
    assert.deepEqual(cinemaCommands(), [{ type: 'cinema.offer', id: offer.id, durationMs: 60_000 }])
  })
}

for (const [reason, options, change] of [
  ['a restarted host', {}, ({ info }) => (info.roomId = randomUUID())],
  ['revoked credentials', {}, ({ info }) => (info.remembered = false)],
  ['an HTTP session', { tls: false }, ({ info }) => (info.tls = true)],
  ['an HTTP native room reporting TLS', { nativeOrigin: 'http://192.168.1.8:4777' }],
  ['an unknown native endpoint', { nativeOrigin: '' }],
  [
    'a changed native endpoint',
    {},
    ({ ready }) => ready({ platform: 'android', origin: 'https://192.168.1.9:4777' }),
  ],
  ['an unremembered session', { remember: false }, ({ info }) => (info.remembered = true)],
  [
    'a failed renewal',
    {},
    ({ files }) => {
      files.restoreDevice = async () => {
        throw new Error('房间已锁定')
      }
    },
  ],
]) {
  test('Expired picker grants no access after ' + reason, async (t) => {
    const env = await roomPicker(t, options)
    change?.(env)
    await env.expire()
    if (env.sockets[2]) {
      env.sockets[2].open()
      env.sockets[2].confirm(env.renewed.id)
    }
    env.discarded()
  })
}

for (const key of ['roomId', 'remembered', 'cinema', 'tls']) {
  test('A change to ' + key + ' during device renewal invalidates the pending picker', async (t) => {
    const { client, files, info, renewed, expire, picked, sockets, discarded } = await roomPicker(t)
    const auth = Promise.withResolvers()
    files.restoreDevice = () => auth.promise
    await expire()
    assert.equal(client.snapshot().phase, 'joining')
    assert.equal(client.cinema.selecting, true)
    picked()
    info[key] = key === 'roomId' ? randomUUID() : false
    auth.resolve(renewed)
    await setImmediate()
    if (sockets[2]) {
      sockets[2].open()
      sockets[2].confirm(renewed.id)
    }
    discarded()
  })
}

test('A hidden native window before the stage mounts cannot start the first read', async (t) => {
  const { ctrl, emit, picked, list, ownerId } = choosingMovie(t, 'android')
  emit('roomWindow', { visible: false })
  try {
    picked()
    ctrl.detach(true)
    ctrl.observe({}, ownerId)
    assert.equal(list('cinemaSeek').length, 0)
    assert.equal(list('cinemaRead').length, 0)
  } finally {
    emit('roomWindow', { visible: true })
  }
  ctrl.visible(true)
  assert.equal(list('cinemaSeek').length, 1)
})

test('Cancelling the picker during renewal still lets the device reconnect without the movie', async (t) => {
  const { files, renewed, expire, sockets, client, emit, discarded } = await roomPicker(t)
  const auth = Promise.withResolvers()
  files.restoreDevice = () => auth.promise
  await expire()
  emit('cinemaCancel')
  auth.resolve(renewed)
  await setImmediate()
  sockets[2].open()
  sockets[2].confirm(renewed.id)
  assert.equal(client.snapshot().phase, 'online')
  discarded()
})

test('Leaving during the post-renewal room check prevents late re-entry and local reads', async (t) => {
  const { files, client, renewed, info, expire, sockets, picked, discarded } = await roomPicker(t)
  const check = Promise.withResolvers()
  files.restoreDevice = async () => {
    files.info = () => check.promise
    return renewed
  }
  await expire()
  picked()
  client.leave()
  check.resolve({ ...info })
  await setImmediate()
  assert.equal(sockets.length, 2)
  assert.equal(client.snapshot().phase, 'join')
  discarded()
})

test('If the post-renewal room check fails, the selected movie is discarded', async (t) => {
  const { files, renewed, expire, picked, discarded } = await roomPicker(t)
  files.restoreDevice = async () => {
    files.info = async () => {
      throw new Error('主机暂时不可达')
    }
    return renewed
  }
  await expire(picked)
  discarded()
})

for (const reason of ['missing member', 'another movie']) {
  test('The first room state after renewal invalidates the picker with ' + reason, async (t) => {
    const { clock, initial, renewed, expire, picked, sockets, discarded } = await roomPicker(t)
    await expire(picked)
    sockets[2].open()
    if (reason === 'missing member') sockets[2].confirm(initial.id)
    else sockets[2].confirm(renewed.id, movie(clock))
    discarded()
  })
}

test('Device renewal never resumes a local read already started before disconnect', async (t) => {
  const { renewed, expire, sockets, picked, prime, list, last, cinemaCommands } = await roomPicker(t)
  picked()
  const seek = last('cinemaSeek')
  assert.equal(last('cinemaRead').epoch, seek.epoch)
  await expire()
  sockets[2].open()
  sockets[2].confirm(renewed.id)
  prime(seek)
  assert.equal(list('cinemaClose').length, 1)
  assert.equal(list('cinemaSeek').length, 1)
  assert.deepEqual(cinemaCommands(), [])
})

test('A renewed socket timeout discards the picker even if retry eventually succeeds', async (t) => {
  const { client, renewed, sockets, expire, picked, noRead, discarded } = await roomPicker(t)
  await expire()
  sockets[2].open()
  picked()
  noRead()
  t.mock.timers.tick(8000)
  assert.equal(client.snapshot().phase, 'failed')
  assert.equal(sockets[2].readyState, WebSocket.CLOSED)
  discarded()
  client.retry()
  sockets[2].confirm(renewed.id)
  sockets[3].open()
  sockets[3].confirm(renewed.id)
  assert.equal(client.snapshot().phase, 'online')
  noRead()
})

function preparingMovie(
  t,
  { platform, reserveMs, videoMs = 0, roles = ['left', 'right'], timing, held } = {},
) {
  const env = choosingMovie(t, platform)
  const { ctrl, ownerId, picked, prime, last, commands, clock } = env
  picked(reserveMs)
  prime(last('cinemaSeek'), 60)
  const { id } = commands[0]
  // Choose the speakers before the play request. Replacing a pair while the
  // reply is in flight is a distinct cancellation path tested below.
  const listeners = roles.map((role, i) => ({
    role,
    id: randomUUID(),
    audioMs: 0,
    ...timing,
    ...(held && i && { hold: 'paused' }),
  }))
  const base = {
    id,
    ownerId,
    epoch: 1,
    positionMs: 0,
    durationMs: 60_000,
    listeners,
    running: false,
    anchorMs: 0,
  }
  const active = { ...base, epoch: 2, running: true, anchorMs: clock.now() + MOVIE_PREROLL }
  ctrl.observe({ cinema: base }, ownerId)
  if (videoMs) ctrl.setVideo(videoMs)
  ctrl.play()
  const update = (movie) => ctrl.observe({ cinema: movie }, ownerId)
  return { ...env, active, base, update }
}

test('Leaving during play confirmation never starts hidden video or the old audio epoch', (t) => {
  const { ctrl, active, update, last, list, commands, packets } = preparingMovie(t)
  ctrl.visible(false)
  update(active)
  assert.equal(commands.at(-1).type, 'cinema.pause')
  assert.equal(list('cinemaPlay').length, 0)
  assert.equal(packets.length, 0)
  update({ ...active, running: false, epoch: 3 })
  t.mock.timers.tick(30_000)
  assert.equal(ctrl.owns, true)
  assert.equal(list('cinemaSeek').length, 1)
  ctrl.visible(true)
  assert.equal(last('cinemaSeek').positionMs, 0)
  assert.equal(list('cinemaSeek').length, 2)
  assert.equal(list('cinemaPlay').length, 0)
})

for (const reason of ['drop', 'paused', 'late', 'while starting']) {
  test('Losing the last available stereo output pauses the film: ' + reason, (t) => {
    const { active, update, commands, issues } = preparingMovie(t, { roles: ['stereo'] })
    const sole = active.listeners[0]
    if (reason !== 'while starting') update(active)
    update({
      ...active,
      listeners: reason === 'drop' || reason === 'while starting' ? [] : [{ ...sole, hold: reason }],
    })
    assert.equal(commands.at(-1).type, 'cinema.pause')
    assert.match(issues.at(-1), /出声设备/)
  })
}

for (const kind of ['drop', 'paused', 'late', 'advance', 'drag']) {
  test('Group re-primes or pauses on ' + kind + ' without a false NAS error', (t) => {
    const { ctrl, active, update, commands, issues } = preparingMovie(t)
    update(active)
    if (kind === 'drag') {
      for (let i = 1; i <= 20; i++) {
        ctrl.setVideo(50 * i)
        t.mock.timers.tick(16)
      }
    } else {
      const [left, right] = active.listeners
      update({
        ...active,
        listeners:
          kind === 'drop'
            ? [left]
            : [left, { ...right, ...(kind === 'advance' ? { audioMs: -5000 } : { hold: kind }) }],
      })
    }
    assert.equal(commands.at(-1).type, 'cinema.pause')
    assert.equal(commands.filter((c) => c.type === 'cinema.pause').length, 1)
    if (kind === 'advance' || kind === 'drag') assert.deepEqual(issues, [])
    else assert.match(issues[0], /左右声道/)
  })
}

for (const cancel of [false, true]) {
  const result = cancel ? 'allows cancellation' : 're-primes the pair'
  test('Advancing one playing speaker by 5 s ' + result, (t) => {
    const { transport, activate, clock, emit, last, list, packets, issues } = bridge(t)
    const room = new CinemaRoom()
    const devices = new Map()
    const requests = []
    function device() {
      const id = randomUUID()
      const client = new CinemaController({
        ...transport,
        send: (cmd) => Boolean(requests.push({ id, cmd })),
      })
      client.observe({}, id)
      devices.set(id, client)
      t.after(() => client.dispose())
      return client
    }
    const tv = device()
    const left = device()
    const right = device()
    function deliver(type) {
      const request = requests.shift()
      assert.equal(request?.cmd.type, 'cinema.' + type)
      assert.ok(room.change({ id: request.id }, request.cmd, clock.now()))
      const cinema = structuredClone(room.state)
      for (const [id, client] of devices) client.observe({ cinema }, id)
      return cinema
    }
    function decode() {
      const { epoch, untilMs } = last('cinemaRead')
      for (let positionMs = tv.source.loadedUntil; positionMs < untilMs; positionMs += 40)
        emit('cinemaFrame', { epoch, positionMs, pcm: encoded })
    }
    function prime() {
      emit('cinemaPrimed', { epoch: last('cinemaSeek').epoch })
      decode()
    }
    function advance(ms) {
      for (let elapsed = 0; elapsed < ms; elapsed += 40) {
        t.mock.timers.tick(40)
        decode()
        for (const bytes of packets.splice(0))
          room.forward(room.state.ownerId, bytes, clock.now(), (id, data) =>
            devices.get(id).receive(data),
          )
      }
    }

    tv.choose()
    emit('cinemaReady', { name: 'movie.mp4', durationMs: 60_000 })
    prime()
    deliver('offer')
    left.listen(true, 'left')
    right.listen(true, 'right')
    activate()
    deliver('listen')
    deliver('listen')
    tv.play()
    const playing = deliver('play')
    advance(3200)
    assert.ok(left.output.sent && right.output.sent)
    assert.deepEqual(requests, [])

    // Use the receiver's real report. A synthetic -5000 ms listener snapshot
    // would miss the old 2.2 s send window being mistaken for starvation.
    right.setAudio(-5000)
    advance(240)
    const adjusted = deliver('listen')
    assert.deepEqual(
      adjusted.listeners.map((l) => [l.role, l.audioMs, l.hold]),
      [
        ['left', 0, undefined],
        ['right', -5000, undefined],
      ],
    )
    assert.deepEqual(issues, [])
    assert.ok(tv.canPauseStart)
    const paused = deliver('pause')
    assert.equal(paused.positionMs, clock.now() - playing.anchorMs)
    assert.equal(last('cinemaSeek').positionMs, paused.positionMs)
    if (cancel) tv.pause()
    prime()
    if (cancel) {
      t.mock.timers.tick(500)
      assert.deepEqual(requests, [])
      assert.equal(list('cinemaPlay').length, 1)
      assert.equal(packets.length, 0)
      tv.play()
    }
    const first = list('pcm').length
    const resumed = deliver('play')
    assert.equal(resumed.positionMs, paused.positionMs)
    assert.equal(resumed.anchorMs, clock.now() + MOVIE_PREROLL + 5000)
    assert.equal(last('cinemaPlay').at, resumed.anchorMs - offset)
    advance(400)
    assert.ok(right.output.sent > 0)
    assert.equal(left.output.sent, 0)
    advance(5000)
    assert.ok(left.output.sent > 0)
    const pcm = list('pcm').slice(first)
    for (const [role, trim] of [
      ['right', -5000],
      ['left', 0],
    ]) {
      const bytes = Buffer.from(routeMovie(stereo, role)).toString('base64')
      assert.equal(pcm.find((p) => p.pcm === bytes)?.at, resumed.anchorMs - offset + trim)
    }
    assert.deepEqual(requests, [])
    assert.deepEqual(issues, [])
  })
}

for (const reason of ['repeated advance', 'manual pause', 'stale input']) {
  test('A large speaker advance cannot hide a real interruption: ' + reason, (t) => {
    const { clock, activate, emit, transport, commands } = bridge(t)
    const phone = new CinemaController(transport)
    t.after(() => phone.dispose())
    const self = randomUUID()
    const m = movie(clock, 0)
    phone.observe({ cinema: m }, self)
    phone.listen(true, 'right')
    activate()
    const listeners = [{ id: self, role: 'right', audioMs: 0 }]
    phone.observe({ cinema: { ...m, listeners } }, self)
    for (let n = 0; n < 105; n++) {
      if (n >= 55) t.mock.timers.tick(40)
      phone.receive(frame(m, n))
    }
    assert.ok(phone.output.sent && !phone.output.hold)
    if (reason === 'stale input') {
      t.mock.timers.tick(600)
      phone.setAudio(-5000)
      assert.equal(commands.at(-1).hold, 'late')
      return
    }

    phone.setAudio(-3000)
    assert.equal(phone.output.hold, undefined)
    if (reason === 'manual pause') {
      // The pause must be reported even before the trim debounce expires.
      emit('action', { action: 'pause' })
      assert.equal(commands.at(-1).hold, 'paused')
      t.mock.timers.tick(2000)
      assert.equal(commands.at(-1).hold, 'paused')
      return
    }

    // No new epoch arrives. A second large trim with fresh input must not
    // restart the 1800 ms timer when the link subsequently goes silent.
    t.mock.timers.tick(400)
    phone.receive(frame(m, 105))
    phone.setAudio(-5000)
    t.mock.timers.tick(1400)
    assert.equal(commands.at(-1).audioMs, -5000)
    assert.equal(commands.at(-1).hold, undefined)
    t.mock.timers.tick(42)
    assert.equal(commands.at(-1).hold, 'late')
  })
}

test('Losing one side during the first play request suppresses both picture and packets', (t) => {
  const { active, update, commands, issues, packets, list } = preparingMovie(t)
  update({ ...active, listeners: active.listeners.slice(0, 1) })
  assert.equal(commands.at(-1).type, 'cinema.pause')
  assert.match(issues.at(-1), /左右声道/)
  assert.equal(packets.length, 0)
  assert.equal(list('cinemaPlay').length, 0)
})

function playingMovie(t, { early, ...options } = {}) {
  const env = preparingMovie(t, { videoMs: 80, ...options })
  const { active, update, last, emit, packets, clock } = env
  update(active)
  if (!early) t.mock.timers.tick(MOVIE_PREROLL + 180)
  assert.ok(packets.length > 0)
  packets.length = 0
  const stall = (fields) =>
    emit('cinemaStall', {
      epoch: last('cinemaSeek').epoch,
      reason: 'picture',
      message: '画面卡顿',
      ...fields,
    })
  // Simulate a host correction to the requested pause position.
  const paused = { ...active, epoch: 3, running: false, positionMs: 117, anchorMs: 0 }
  const resumed = { ...paused, epoch: 4, running: true, anchorMs: clock.now() + MOVIE_PREROLL }
  return { ...env, stall, paused, resumed }
}

test('Seeking and immediately cancelling retires the countdown before the pause reply', (t) => {
  const { ctrl, active, paused, update, last, list, packets, commands } = playingMovie(t, {
    early: true,
  })
  const armed = last('cinemaPlay')
  ctrl.seek(10000)
  ctrl.pause()
  assert.deepEqual(
    list('cinemaSuspend').map((m) => m.epoch),
    [armed.epoch],
  )
  ctrl.clockChanged()
  t.mock.timers.tick(MOVIE_PREROLL + 1000)
  assert.equal(list('cinemaPlay').length, 1)
  assert.equal(commands.at(-1).epoch, active.epoch)
  assert.equal(packets.length, 0)
  update({ ...paused, positionMs: 10000 })
  assert.equal(last('cinemaSeek').positionMs, 10000)
  assert.equal(ctrl.canPauseStart, false)
})

for (const [stage, reason] of [
  ['pause reply', 'pause'],
  ['pause reply', 'left loss'],
  ['preroll', 'pause'],
  ['preroll', 'native pause'],
  ['play reply', 'pause'],
  ['play reply', 'native stop'],
  ['play reply', 'background'],
  ['play reply', 'left loss'],
  ['play reply', 'video trim'],
]) {
  test('Ordinary restart during ' + stage + ' stays paused after ' + reason, (t) => {
    const { ctrl, active, paused, resumed, update, prime, emit, commands, list, packets } =
      playingMovie(t)
    const pausing = stage === 'pause reply'
    const starting = stage === 'play reply'
    if (starting) ctrl.setVideo(1080)
    else ctrl.seek(pausing ? 10_100 : 0)
    assert.equal(commands[2].type, 'cinema.pause')
    const point = { ...paused, positionMs: commands[2].positionMs + 17 }
    if (!pausing) update(point)
    if (starting) {
      prime()
      assert.equal(commands.at(-1).type, 'cinema.play')
    }
    const canPause = ctrl.canPauseStart
    if (reason === 'pause') ctrl.pause()
    else if (reason === 'video trim') ctrl.setVideo(1081)
    else if (reason === 'background') {
      ctrl.visible(false)
      ctrl.visible(true)
    } else if (reason === 'left loss') {
      const current = pausing ? active : point
      update({ ...current, listeners: [current.listeners[1]] })
      update(current)
    } else emit('action', { action: reason === 'native pause' ? 'pause' : 'stop' })

    let stopped = point
    if (starting) {
      update({ ...resumed, positionMs: point.positionMs })
      assert.equal(commands.at(-1).type, 'cinema.pause')
      assert.equal(commands.at(-1).epoch, resumed.epoch)
      stopped = { ...point, epoch: 5, positionMs: point.positionMs + 9 }
    }
    if (pausing || starting) update(stopped)
    prime()
    t.mock.timers.tick(500)
    assert.equal(commands.length, starting ? 5 : 3)
    assert.equal(list('cinemaPlay').length, 1)
    assert.equal(packets.length, 0)
    assert.ok(ctrl.source.ready && !ctrl.inFlight && !ctrl.canPauseStart)
    ctrl.play()
    assert.equal(commands.at(-1).type, 'cinema.play')
    assert.equal(commands.at(-1).epoch, stopped.epoch)
    assert.equal(commands.at(-1).positionMs, stopped.positionMs)
    assert.equal(canPause, true)
  })
}

test('An ordinary seek during TV cooldown uses the latest picture trim from preroll', (t) => {
  const { ctrl, stall, paused, resumed, update, prime, commands, last, clock } = playingMovie(t)
  stall()
  update(paused)
  prime()
  update(resumed)
  t.mock.timers.tick(MOVIE_PREROLL + 180)
  ctrl.seek(10_217)
  assert.equal(commands.at(-1).type, 'cinema.pause')
  update({ ...paused, epoch: 5, positionMs: 10_217 })
  ctrl.setVideo(180)
  prime()
  assert.equal(commands.at(-1).type, 'cinema.play')
  assert.equal(commands.at(-1).videoMs, 180)
  const anchorMs = clock.now() + MOVIE_PREROLL
  update({ ...resumed, epoch: 6, positionMs: 10_217, anchorMs })
  assert.equal(last('cinemaPlay').at, anchorMs - offset + 180)
  assert.equal(ctrl.canPauseStart, false)
})

test('TV picture recovery waits for both room replies and fresh picture and audio reserve', (t) => {
  const { ctrl, active, paused, resumed, update, stall, emit, list, last, commands, packets, frames } =
    playingMovie(t, { reserveMs: 1040 })
  const old = last('cinemaSeek')
  stall({ epoch: old.epoch - 1 })
  assert.equal(commands.length, 2)
  assert.equal(ctrl.recovering, false)
  stall()
  assert.ok(ctrl.recovering && ctrl.inFlight)
  assert.equal(last('cinemaSuspend').epoch, old.epoch)
  assert.deepEqual(commands[2], { type: 'cinema.pause', id: active.id, epoch: 2, positionMs: 100 })
  update(active)
  stall({ epoch: old.epoch })
  t.mock.timers.tick(150)
  assert.equal(list('cinemaSeek').length, 1)
  assert.equal(packets.length, 0)
  update(paused)
  const seek = last('cinemaSeek')
  assert.notEqual(seek.epoch, old.epoch)
  assert.equal(seek.positionMs, paused.positionMs)
  assert.equal(seek.recoverPicture, true)
  emit('cinemaPrimed', { epoch: old.epoch })
  frames({ ...seek, epoch: old.epoch })
  assert.equal(ctrl.source.loadedUntil, paused.positionMs)
  frames(seek, 50)
  assert.equal(commands.length, 3)
  emit('cinemaPrimed', { epoch: seek.epoch })
  assert.deepEqual(commands[3], {
    type: 'cinema.play',
    id: active.id,
    epoch: 3,
    positionMs: paused.positionMs,
    videoMs: 80,
  })
  assert.ok(ctrl.recovering && ctrl.inFlight)
  assert.equal(list('cinemaPlay').length, 1)
  assert.equal(packets.length, 0)
  update(resumed)
  assert.ok(!ctrl.recovering && !ctrl.inFlight && !ctrl.interrupted)
  assert.equal(last('cinemaPlay').epoch, seek.epoch)
  assert.equal(last('cinemaPlay').at, resumed.anchorMs - offset + 80)
  assert.ok(packets.length > 0)
  assert.deepEqual(readMovie(packets[0], resumed), {
    positionMs: paused.positionMs,
    at: resumed.anchorMs,
    pcm: stereo,
  })
  assert.ok(packets.every((p) => readMovie(p, resumed)))
  assert.equal(commands.length, 4)
})

test('A TV also listening locally ignores old PCM without reporting an underrun while pausing', (t) => {
  const { ctrl, active, update, clock, emit, activate, frames, prime, packets, commands, last, list } =
    preparingMovie(t)
  ctrl.listen(true)
  activate()
  const self = { id: active.ownerId, role: 'stereo', audioMs: 0 }
  const running = { ...active, listeners: [...active.listeners, self] }
  update(running)
  const { epoch } = last('cinemaSeek')
  frames({ epoch, positionMs: 2400 }, 100)
  // Loop back 500 ms of audio ahead of the picture. Leave the rest in transit.
  let next = 0
  for (let i = 0; i < 110; i++) {
    t.mock.timers.tick(40)
    while (next < packets.length && readMovie(packets[next], running).at <= clock.now() + 500)
      ctrl.receive(packets[next++])
  }
  const sent = list('pcm').length
  assert.ok(sent > 0 && next + 1 < packets.length && !ctrl.output.hold)
  emit('cinemaStall', { epoch, reason: 'picture', message: '画面卡顿' })
  assert.equal(ctrl.recovering, true)
  const published = packets.length
  t.mock.timers.tick(100)
  ctrl.receive(packets[next++])
  update({ ...running })
  t.mock.timers.tick(100)
  ctrl.receive(packets[next])
  assert.equal(list('pcm').length, sent)
  assert.equal(packets.length, published)
  assert.ok(!commands.some((c) => c.hold === 'late'))
  const paused = { ...running, epoch: 3, running: false, positionMs: ctrl.position(), anchorMs: 0 }
  update(paused)
  prime()
  const resumed = { ...paused, epoch: 4, running: true, anchorMs: clock.now() + MOVIE_PREROLL }
  update(resumed)
  ctrl.receive(packets[published])
  t.mock.timers.tick(250)
  assert.equal(last('pcm').at, resumed.anchorMs - offset)
  assert.equal(last('pcm').pcm, encoded)
})

for (const [name, options, reason] of [
  ['phone', { platform: 'android' }, 'picture'],
  ['legacy stall', {}, undefined],
  ['audio read failure', {}, 'read'],
  ['unknown reason', {}, 'picture-stall'],
  ['before the anchor', { early: true }, 'picture'],
  ['held output', { held: true }, 'picture'],
  ['left alone', { roles: ['left'] }, 'picture'],
  ['right alone', { roles: ['right'] }, 'picture'],
  ['left with stereo', { roles: ['left', 'stereo'] }, 'picture'],
  ['right with stereo', { roles: ['right', 'stereo'] }, 'picture'],
  ['exhausted audio reserve', { exhausted: true }, 'picture'],
]) {
  test('No automatic picture retry for ' + name, (t) => {
    const { ctrl, paused, update, stall, list, commands } = playingMovie(t, options)
    // Deliver the native event before the next sender tick can flag the underrun.
    if (options.exhausted) t.mock.timers.setTime(Date.now() + 2400)
    stall({ reason })
    assert.equal(ctrl.recovering, false)
    assert.equal(commands.at(-1).type, 'cinema.pause')
    update(paused)
    t.mock.timers.tick(30_000)
    assert.ok(ctrl.interrupted && !ctrl.recovering && !ctrl.inFlight)
    assert.equal(list('cinemaSeek').length, 1)
  })
}

for (const [name, cancel] of [
  ['pause', ({ ctrl }) => ctrl.pause()],
  [
    'background',
    ({ ctrl }) => {
      ctrl.visible(false)
      ctrl.visible(true)
    },
  ],
  ['native pause', ({ emit }) => emit('action', { action: 'pause' })],
  ['native stop', ({ emit }) => emit('action', { action: 'stop' })],
  ['output timing change', ({ ready }) => ready({ leadMs: 250 })],
  ['output disabled', ({ ready }) => ready({ enabled: false })],
  ['second picture stall', ({ stall }) => stall()],
  ['read failure', ({ stall }) => stall({ reason: 'read' })],
  ['preroll timeout', (_, t) => t.mock.timers.tick(25_000)],
  ['film end', ({ update, paused }) => update({ ...paused, epoch: 4, positionMs: paused.durationMs })],
  ['replacement', ({ update, paused }) => update({ ...paused, id: randomUUID() })],
]) {
  test('TV recovery stops during preroll on ' + name, (t) => {
    const env = playingMovie(t)
    const { ctrl, stall, update, paused, prime, last, list, commands, packets } = env
    stall()
    update(paused)
    const seek = last('cinemaSeek')
    assert.ok(ctrl.recovering && ctrl.inFlight)
    cancel(env, t)
    assert.equal(ctrl.recovering, false)
    prime(seek)
    t.mock.timers.tick(30_000)
    assert.ok(!ctrl.recovering && !ctrl.inFlight)
    assert.equal(list('cinemaSeek').length, 2)
    assert.equal(commands.filter((c) => c.type === 'cinema.play').length, 1)
    assert.equal(packets.length, 0)
  })
}

test('Cancelling before the TV pause reply leaves the source suspended', (t) => {
  const { ctrl, stall, update, paused, list, commands } = playingMovie(t)
  stall()
  assert.ok(ctrl.recovering && ctrl.inFlight)
  ctrl.pause()
  update(paused)
  t.mock.timers.tick(30_000)
  assert.ok(!ctrl.recovering && !ctrl.inFlight)
  assert.equal(list('cinemaSeek').length, 1)
  assert.equal(commands.length, 3)
})

for (const [change, listeners, localEdit] of [
  ['user pause', null, (ctrl) => ctrl.pause()],
  ['picture trim', null, (ctrl) => ctrl.setVideo(81)],
  ['left audio trim', ([l, r]) => [{ ...l, audioMs: -1 }, r]],
  ['right output timing change', ([l, r]) => [l, { ...r, leadMs: 250 }]],
  ['left pause', ([l, r]) => [{ ...l, hold: 'paused' }, r]],
  ['right underrun', ([l, r]) => [l, { ...r, hold: 'late' }]],
  ['left removal', ([, r]) => [r]],
  [
    'channel swap',
    ([l, r]) => [
      { ...l, role: 'right' },
      { ...r, role: 'left' },
    ],
  ],
  ['listener replacement', ([l, r]) => [l, { ...r, id: randomUUID() }]],
]) {
  test('Late TV play reply after ' + change + ' immediately re-pauses without PCM', (t) => {
    const { ctrl, stall, update, paused, resumed, last, prime, frames, commands, packets, list } =
      playingMovie(t, { reserveMs: 1040 })
    stall()
    update(paused)
    const seek = last('cinemaSeek')
    prime(seek, 49)
    assert.equal(commands.length, 3)
    frames({ ...seek, positionMs: seek.positionMs + 49 * 40 }, 1)
    assert.equal(commands.at(-1).type, 'cinema.play')
    if (localEdit) localEdit(ctrl)
    else update({ ...paused, listeners: listeners(paused.listeners) })
    assert.equal(ctrl.recovering, false)
    update(paused)
    update(resumed)
    assert.equal(commands.at(-1).type, 'cinema.pause')
    assert.equal(commands.at(-1).epoch, resumed.epoch)
    update({ ...paused, epoch: 5 })
    t.mock.timers.tick(30_000)
    assert.ok(!ctrl.recovering && !ctrl.inFlight)
    assert.equal(list('cinemaPlay').length, 1)
    assert.equal(packets.length, 0)
  })
}

for (const [name, videoMs, timing, remaining, starts] of [
  ['past anchor', 80, {}, -500, false],
  ['default speaker lead', 80, {}, 279, false],
  ['exact default margin', 80, {}, 280, true],
  ['early picture', -400, {}, 479, false],
  ['delayed audio and picture', 80, { audioMs: 350 }, 79, false],
  ['exact minimum margin', 80, { audioMs: 350 }, 80, true],
  ['early audio', 80, { leadMs: 400, audioMs: -100 }, 579, false],
  ['exact early audio margin', 80, { leadMs: 400, audioMs: -100 }, 580, true],
]) {
  test('TV stereo recovery checks the remaining start margin for ' + name, (t) => {
    const { ctrl, paused, resumed, stall, update, prime, commands, packets, list } = playingMovie(t, {
      roles: ['stereo'],
      videoMs,
      timing,
    })
    stall()
    update(paused)
    prime()
    assert.ok(ctrl.recovering && commands.at(-1).type === 'cinema.play')
    t.mock.timers.tick(MOVIE_PREROLL - remaining)
    update(resumed)
    assert.equal(ctrl.recovering, false)
    if (starts) {
      assert.equal(list('cinemaPlay').length, 2)
      assert.ok(packets.length > 0)
    } else {
      assert.equal(commands.length, 5)
      assert.equal(commands.at(-1).type, 'cinema.pause')
      assert.equal(commands.at(-1).epoch, resumed.epoch)
      assert.equal(list('cinemaPlay').length, 1)
      assert.equal(packets.length, 0)
    }
  })
}

for (const elapsed of [119_999, 120_000]) {
  test('TV picture recovery cooldown across manual pause after ' + elapsed + ' ms', (t) => {
    const { ctrl, stall, update, paused, resumed, prime, clock, commands } = playingMovie(t)
    stall()
    assert.equal(ctrl.recovering, true)
    update(paused)
    prime()
    update(resumed)
    ctrl.pause()
    update({ ...paused, epoch: 5 })
    prime()
    t.mock.timers.tick(elapsed - MOVIE_PREROLL - 180)
    ctrl.play()
    update({ ...resumed, epoch: 6, anchorMs: clock.now() + MOVIE_PREROLL })
    t.mock.timers.tick(MOVIE_PREROLL + 180)
    stall()
    assert.equal(commands.at(-1).epoch, 6)
    assert.equal(ctrl.recovering, elapsed >= 120_000)
  })
}

test('A stalled NAS stays suspended through repeated failure, background and manual retry', (t) => {
  const { ctrl, active, update, last, list, emit, commands, packets } = preparingMovie(t)
  update(active)
  const original = last('cinemaSeek')
  emit('cinemaStall', { epoch: original.epoch, message: 'NAS 离线' })
  assert.equal(last('cinemaSuspend').epoch, original.epoch)
  assert.equal(commands.at(-1).type, 'cinema.pause')
  const paused = { ...active, positionMs: 1540, epoch: 3, running: false }
  update(paused)
  const sent = packets.length
  ctrl.visible(false)
  ctrl.visible(true)
  t.mock.timers.tick(90000)
  assert.equal(list('cinemaSeek').length, 1)
  assert.ok(ctrl.interrupted && ctrl.owns && !ctrl.staging && !ctrl.inFlight)
  ctrl.play()
  const attempt = last('cinemaSeek')
  assert.equal(attempt.positionMs, 1540)
  assert.ok(ctrl.inFlight)
  emit('cinemaStall', { epoch: attempt.epoch, message: 'NAS 仍未恢复' })
  assert.ok(ctrl.interrupted && !ctrl.inFlight && !ctrl.staging)
  ctrl.play()
  const timeout = last('cinemaSeek')
  t.mock.timers.tick(25000)
  assert.equal(last('cinemaSuspend').epoch, timeout.epoch)
  assert.ok(ctrl.interrupted && ctrl.owns && !ctrl.inFlight)
  ctrl.play()
  const retry = last('cinemaSeek')
  assert.equal(retry.positionMs, paused.positionMs)
  assert.equal(list('cinemaClose').length, 0)
  assert.equal(commands.at(-1).type, 'cinema.pause')
  assert.equal(packets.length, sent)
  emit('cinemaStall', { epoch: attempt.epoch, message: '旧请求' })
  emit('cinemaPrimed', { epoch: retry.epoch })
  for (let i = 0; i < 24; i++)
    emit('cinemaFrame', { epoch: retry.epoch, positionMs: 1540 + 40 * i, pcm: encoded })
  assert.deepEqual(commands.at(-1), {
    type: 'cinema.play',
    id: active.id,
    epoch: 3,
    positionMs: 1540,
    videoMs: 0,
  })
  assert.equal(ctrl.issue, '')
  assert.equal(packets.length, sent)
})

test('A late source error during play confirmation cannot start a suspended decoder', (t) => {
  const { ctrl, active, update, emit, last, list, commands, packets } = preparingMovie(t)
  emit('cinemaStall', { epoch: last('cinemaSeek').epoch, message: '预读失败' })
  update(active)
  assert.equal(commands.at(-1).type, 'cinema.pause')
  update({ ...active, running: false, epoch: 3 })
  assert.equal(list('cinemaPlay').length, 0)
  assert.equal(packets.length, 0)
  assert.ok(ctrl.interrupted && !ctrl.inFlight)
})

test('Natural end does not read a NAS again until an explicit replay', (t) => {
  const { ctrl, active, update, last, list } = preparingMovie(t)
  update(active)
  ctrl.seek(active.durationMs)
  update({ ...active, epoch: 3, positionMs: active.durationMs, running: false })
  assert.equal(ctrl.ended, true)
  assert.equal(ctrl.interrupted, false)
  assert.equal(list('cinemaSuspend').length, 1)
  ctrl.visible(false)
  ctrl.visible(true)
  t.mock.timers.tick(60000)
  assert.equal(list('cinemaSeek').length, 1)
  ctrl.play()
  assert.equal(last('cinemaSeek').positionMs, 0)
  assert.equal(list('cinemaSeek').length, 2)
})

test('A pair reports actual buffer exhaustion and clears it on the next epoch', (t) => {
  const { clock, activate, transport, commands } = bridge(t)
  const ctrl = new CinemaController(transport)
  t.after(() => ctrl.dispose())
  const self = randomUUID()
  const m = movie(clock, 0)
  ctrl.observe({ cinema: m }, self)
  ctrl.listen(true, 'left')
  activate()
  const admitted = { ...m, listeners: [{ id: self, role: 'left', audioMs: 0 }] }
  ctrl.observe({ cinema: admitted }, self)
  for (let n = 0; n < 80; n++) ctrl.receive(frame(m, n))
  t.mock.timers.tick(3500)
  assert.equal(commands.at(-1).hold, undefined)
  t.mock.timers.tick(500)
  assert.equal(commands.at(-1).hold, 'late')
  ctrl.observe({ cinema: { ...admitted, running: false, epoch: m.epoch + 1 } }, self)
  assert.equal(commands.at(-1).hold, undefined)
})

test('TV waits for picture and PCM preroll, keeps the media local and starts each seek on the room clock', (t) => {
  const { clock, transport, commands, packets, emit, last, list, issues } = bridge(t)
  const ctrl = new CinemaController(transport)
  t.after(() => ctrl.dispose())
  const ownerId = randomUUID()
  const preroll = (epoch, positionMs, n = 24) => {
    for (let i = 0; i < n; i++)
      emit('cinemaFrame', { epoch, positionMs: positionMs + i * 40, pcm: encoded })
  }
  const durationMs = 90000
  ctrl.observe({}, ownerId)
  ctrl.choose()
  assert.equal(list('cinemaPick').length, 1)
  emit('cinemaReady', { name: 'private-nas.mp4', durationMs })
  const first = last('cinemaSeek')
  assert.equal(first.positionMs, 0)
  assert.equal(last('cinemaRead').epoch, first.epoch)
  assert.ok(last('cinemaRead').untilMs >= 960 && last('cinemaRead').untilMs < durationMs)
  emit('cinemaPrimed', { epoch: first.epoch })
  preroll(first.epoch, 0, 23)
  assert.deepEqual(commands, [])
  preroll(first.epoch, 920, 1)
  const { id } = commands[0]
  assert.deepEqual(commands, [{ type: 'cinema.offer', id, durationMs }])
  const base = {
    id,
    ownerId,
    durationMs,
    running: false,
    positionMs: 0,
    epoch: 1,
    anchorMs: 0,
    listeners: [],
  }
  ctrl.observe({ cinema: base }, ownerId)
  ctrl.play()
  assert.equal(commands.length, 1)
  assert.equal(list('cinemaPlay').length, 0)
  assert.equal(issues.length, 1)
  const listeners = [
    { id: randomUUID(), role: 'left', audioMs: -500 },
    { id: randomUUID(), role: 'right', audioMs: 200 },
  ]
  ctrl.observe({ cinema: { ...base, listeners } }, ownerId)
  ctrl.setVideo(-100)
  ctrl.play()
  assert.deepEqual(commands.at(-1), { type: 'cinema.play', id, epoch: 1, positionMs: 0, videoMs: -100 })
  assert.equal(list('cinemaPlay').length, 0)
  assert.equal(packets.length, 0)
  const anchorMs = clock.now() + MOVIE_PREROLL + 500
  const active = { ...base, running: true, listeners, anchorMs, epoch: 2 }
  ctrl.observe({ cinema: active }, ownerId)
  assert.equal(last('cinemaPlay').at, anchorMs - offset - 100)
  assert.equal(last('cinemaPlay').epoch, first.epoch)
  assert.equal(list('open').length, 0)
  assert.ok(packets.length > 0)
  assert.deepEqual(readMovie(packets[0], active), { positionMs: 0, at: anchorMs, pcm: stereo })
  ctrl.seek(12345)
  assert.deepEqual(commands.at(-1), { type: 'cinema.pause', id, epoch: 2, positionMs: 12345 })
  packets.length = 0
  t.mock.timers.tick(150)
  assert.equal(packets.length, 0)
  const pause = { ...base, listeners, positionMs: 12345, epoch: 3 }
  ctrl.observe({ cinema: pause }, ownerId)
  const second = last('cinemaSeek')
  assert.notEqual(second.epoch, first.epoch)
  assert.equal(second.positionMs, 12345)
  emit('cinemaPrimed', { epoch: first.epoch })
  preroll(first.epoch, 12345)
  assert.equal(ctrl.source.loadedUntil, 12345)
  preroll(second.epoch, 12345)
  assert.equal(commands.at(-1).type, 'cinema.pause')
  emit('cinemaPrimed', { epoch: second.epoch })
  assert.deepEqual(commands.at(-1), {
    type: 'cinema.play',
    id,
    epoch: 3,
    positionMs: 12345,
    videoMs: -100,
  })
  const next = { ...active, epoch: 4, positionMs: 12345, anchorMs: clock.now() + MOVIE_PREROLL + 500 }
  ctrl.observe({ cinema: next }, ownerId)
  assert.equal(last('cinemaPlay').epoch, second.epoch)
  assert.equal(last('cinemaPlay').at, next.anchorMs - offset - 100)
  assert.ok(packets.length > 0)
  assert.equal(readMovie(packets[0], next).positionMs, 12345)
  assert.ok(packets.every((p) => !readMovie(p, active)))
  emit('cinemaStall', { epoch: first.epoch, message: 'old' })
  assert.equal(commands.at(-1).type, 'cinema.play')
  emit('cinemaStall', { epoch: second.epoch, message: 'NAS 读取中断' })
  assert.equal(commands.at(-1).type, 'cinema.pause')
  assert.equal(issues.at(-1), 'NAS 读取中断')
  ctrl.detach()
  assert.equal(list('cinemaClose').length, 1)
  assert.ok(!JSON.stringify(commands).includes('private-nas'))
})

function mixer(t) {
  const env = bridge(t)
  const volume = new RoomVolume(env.transport.send)
  t.after(() => volume.dispose())
  const gain = () => env.last('roomGain').gain
  const allow = (hostId = randomUUID()) => {
    volume.allow(hostId)
    const { grant } = env.commands.at(-1)
    assert.ok(grant)
    return { hostId, grant, seq: 1, ack: 0, balance: 100, group: 100, muted: false }
  }
  return { ...env, volume, gain, allow }
}

test('Re-authorising a retained level never compounds the same reduction, stale retries stop on revoke', (t) => {
  const { volume, allow, gain, list } = mixer(t)
  setSpeakerVolume(80)
  for (let i = 0; i < 4; i++) {
    volume.observe({ volume: { ...allow(), group: 50 } })
    assert.equal(gain(), 0.4)
    assert.equal(volume.effective, 40)
    const count = list('roomGain').length
    t.mock.timers.tick(1800)
    assert.equal(list('roomGain').length, count + 1)
    volume.revoke()
    const revoked = list('roomGain').length
    t.mock.timers.tick(5100)
    assert.equal(list('roomGain').length, revoked)
    assert.equal(volume.retained, 50)
  }
  volume.observe({ volume: { ...allow(), group: 90 } })
  assert.equal(gain(), 0.4)
})

test('Only the approved pair can attenuate the local volume, only current native acknowledgements count', (t) => {
  const { volume, allow, gain, commands, last, list, emit } = mixer(t)
  setSpeakerVolume(60)
  assert.equal(gain(), 0.6)
  const original = allow()
  volume.observe({ volume: { ...original, grant: randomUUID(), muted: true } })
  volume.observe({ volume: { ...original, hostId: randomUUID(), muted: true } })
  assert.equal(gain(), 0.6)
  volume.observe({ volume: original })
  const old = last('roomGain')
  const lower = { ...original, group: 50, balance: 25, seq: 2 }
  volume.observe({ volume: lower })
  assert.equal(gain(), 0.075)
  const current = last('roomGain')
  volume.observe({ volume: original })
  volume.observe({ volume: { ...lower, group: 100 } })
  assert.equal(last('roomGain'), current)
  emit('roomGainAck', { seq: old.seq })
  assert.equal(commands.length, 1)
  emit('roomGainAck', { seq: current.seq })
  emit('roomGainAck', { seq: current.seq })
  assert.equal(commands.length, 2)
  assert.deepEqual(commands[1], { type: 'volume.ack', grant: original.grant, seq: 2 })
  setSpeakerVolume(0)
  volume.observe({ volume: { ...original, seq: 3 } })
  assert.equal(gain(), 0)
  volume.observe({ volume: { ...original, seq: 4, muted: true } })
  setSpeakerVolume(100)
  assert.equal(gain(), 0)
  const stale = last('roomGain')
  volume.revoke()
  assert.equal(volume.allowed, undefined)
  assert.equal(volume.retained, 0)
  assert.equal(gain(), 0)
  emit('roomGainAck', { seq: stale.seq })
  volume.observe({ volume: { ...original, seq: 5 } })
  assert.equal(commands.at(-1).type, 'volume.revoke')
  assert.equal(gain(), 0)
  const fresh = allow(original.hostId)
  assert.notEqual(fresh.grant, original.grant)
  volume.observe({ volume: fresh })
  volume.restore()
  assert.equal(gain(), 0)
  volume.detach()
  volume.restore()
  assert.equal(gain(), 1)
  assert.ok(list('roomGain').every((m) => m.gain >= 0 && m.gain <= 1 && m.seq > 0))
})

test('Disconnection retains attenuation across restart and output fallback, local restore is explicit', (t) => {
  const { volume, allow, gain, ready, transport, commands } = mixer(t)
  const graph = speakerGraph(
    { createGain: () => ({ gain: {}, disconnect() {} }) },
    { connect() {}, disconnect() {} },
  )
  t.after(() => graph.dispose())
  setSpeakerVolume(40)
  volume.observe({ volume: { ...allow(), group: 51, balance: 25 } })
  assert.equal(graph.output.gain.value, 1)
  assert.ok(Math.abs(gain() - 0.051) < 1e-8)
  assert.equal(storage.get('nearcast.native.room.limit'), '12')
  volume.observe({})
  assert.equal(volume.allowed, undefined)
  assert.equal(volume.retained, 12)
  assert.equal(gain(), 0.048)
  volume.dispose()
  const resumed = new RoomVolume(transport.send)
  t.after(() => resumed.dispose())
  assert.equal(resumed.retained, 12)
  assert.equal(gain(), 0.048)
  resumed.allow(randomUUID())
  ready({ reconfiguring: true, enabled: false })
  assert.ok(resumed.allowed)
  ready({ enabled: false, roomGain: false })
  assert.equal(resumed.allowed, undefined)
  assert.equal(commands.at(-1).type, 'volume.revoke')
  assert.equal(graph.output.gain.value, 0.048)
  resumed.restore()
  assert.equal(graph.output.gain.value, 0.4)
  assert.equal(storage.get('nearcast.native.room.limit'), '100')
})

test('Local changes update the approved output display without another room snapshot', (t) => {
  const { volume, allow, gain, emit, commands } = mixer(t)
  volume.observe({ volume: { ...allow(), group: 50 } })
  const values = []
  const stop = volume.subscribe(() => values.push(volume.effective))
  setSpeakerVolume(60)
  setSpeakerVolume(0)
  setSpeakerVolume(0)
  setSpeakerVolume(60)
  stop()
  assert.deepEqual(values, [30, 0, 30])
  emit('mediaVolume', { current: 0, max: 15, muted: true })
  assert.ok(volume.media.muted)
  emit('mediaVolumeUnavailable')
  assert.equal(volume.media, undefined)
  emit('mediaVolume', { current: 0, max: 0 })
  assert.equal(volume.media, undefined)
  emit('mediaVolume', { current: 7, max: 15 })
  assert.equal(volume.media.current, 7)
  assert.equal(gain(), 0.3)
  assert.deepEqual(
    commands.map((c) => c.type),
    ['volume.allow'],
  )
})

test('System media volume is read-only, an unavailable mixer cannot grant, and deferred edits die on detach', (t) => {
  const { volume, commands, ready, emit, gain, posted } = mixer(t)
  ready({ roomGain: false })
  volume.allow(randomUUID())
  assert.deepEqual(commands, [])
  ready()
  setSpeakerVolume(30)
  emit('mediaVolume', { current: 0, max: 15, muted: true, fixed: false })
  emit('mediaVolume', { current: 20, max: 15, muted: false, fixed: false })
  assert.equal(volume.media.current, 0)
  assert.equal(volume.media.muted, true)
  assert.equal(gain(), 0.3)
  assert.ok(posted.every((m) => ['hello', 'preference', 'roomGain'].includes(m.type)))
  const targets = [{ id: randomUUID(), grant: randomUUID() }]
  const edit = (group, final) => volume.edit({ type: 'volume.group', group, targets }, final)
  edit(10)
  edit(11)
  edit(12)
  assert.deepEqual(
    commands.map((c) => c.group),
    [10],
  )
  t.mock.timers.tick(160)
  edit(13, true)
  edit(14)
  volume.detach()
  t.mock.timers.tick(500)
  assert.deepEqual(
    commands.map((c) => c.group),
    [10, 12, 13],
  )
})
