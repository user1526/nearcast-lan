// Run after scripts/native-build.mjs --embed-apks. Only uses an isolated
// loopback room, a short-lived test identity, and the packaged host bytes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, basename, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import WebSocket from 'ws'
import { localIdentity } from '../server/local-tls.ts'
import { credentials, serverEvent, VERSION } from '../shared/protocol.ts'
import { moviePacket, readMovie, MOVIE_PACKET } from '../shared/cinema.ts'
import { LIVE_BYTES } from '../shared/live.ts'

const work = await mkdtemp(join(tmpdir(), 'nearcast-movie-loop-'))
const sockets = []
let child, failure
async function until(test, label) {
  const end = Date.now() + 12000
  do {
    if (failure) throw failure
    if (child?.exitCode != null) throw Error('Host process exited with code ' + child.exitCode)
    const ready = test()
    if (ready) return ready
    await wait(12)
  } while (Date.now() < end)
  throw Error('Timed out: ' + label)
}
async function run() {
  const stage = resolve('artifacts/native-0.7')
  const zip = unzipSync(await readFile(join(stage, 'Nearcast-native-0.7.0.zip')))
  for (const path of [
    'app/host.mjs',
    'dist/index.html',
    'dist/app.js',
    'dist/app.css',
    'dist/mark.svg',
    'dist/live-processor.js',
    'dist/receiver-processor.js',
    'dist/nearcast-android.apk',
    'dist/nearcast-tv.apk',
  ]) {
    const data = zip['Nearcast/' + path]
    assert.ok(data?.length > 0, path)
    assert.ok((await readFile(join(stage, path))).equals(data), path)
    await mkdir(dirname(join(work, path)), { recursive: true })
    await writeFile(join(work, path), data, { flag: 'wx' })
  }
  const tls = await localIdentity(join(work, 'mock'), [])
  const ca = new X509Certificate(tls.root).toString()
  const key = join(work, 'mock', 'room.key'),
    cert = join(work, 'mock', 'room.crt')
  await writeFile(key, tls.key, { mode: 0o600 })
  await writeFile(cert, tls.cert, { mode: 0o600 })
  const free = createServer()
  free.listen(0, '127.0.0.1')
  await once(free, 'listening')
  const port = free.address().port
  const url = 'https://127.0.0.1:' + port
  await new Promise((r) => free.close(r))
  const runtime =
    process.platform === 'win32' ? resolve('release/windows-0.7.0/Nearcast/node.exe') : process.execPath
  child = spawn(runtime, ['app/host.mjs', '--port=' + port], {
    cwd: work,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: work,
      TMP: work,
      TMPDIR: work,
      NEARCAST_TLS_KEY: key,
      NEARCAST_TLS_CERT: cert,
      NEARCAST_NO_OPEN: '1',
    },
  })
  child.on('error', (e) => (failure = e))
  let output = ''
  child.stdout.on('data', (data) => (output += data.toString()))
  child.stderr.resume()
  await until(() => output.includes(url), 'own TLS host')
  function fetchBytes(path, body) {
    assert.ok(/^\/[a-z0-9./-]+$/.test(path))
    return new Promise((ok, bad) => {
      const req = request(
        url + path,
        {
          ca,
          method: body ? 'POST' : 'GET',
          agent: false,
          signal: AbortSignal.timeout(7000),
          headers: {
            Origin: url,
            'X-Nearcast': '1',
            ...(body && { 'Content-Type': 'application/json' }),
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('error', bad)
          res.on('end', () =>
            res.statusCode === 200
              ? ok(Buffer.concat(chunks))
              : bad(Error(path + ' returned ' + res.statusCode)),
          )
        },
      )
      req.on('error', bad)
      req.end(body && JSON.stringify(body))
    })
  }
  const json = async (path, data) => JSON.parse(await fetchBytes(path, data))
  const caps = await json('/api/v1/capabilities')
  assert.equal(caps.version, 1)
  assert.equal(caps.protocol, VERSION)
  assert.deepEqual(caps.native.buses, ['playlist', 'live', 'screen', 'cinema'])
  assert.deepEqual(caps.cinema.roles, ['stereo', 'left', 'right'])
  assert.deepEqual(caps.cinema.commands, [
    'cinema.offer',
    'cinema.listen',
    'cinema.play',
    'cinema.pause',
    'cinema.close',
  ])
  assert.deepEqual(caps.roomVolume.commands, [
    'volume.allow',
    'volume.revoke',
    'volume.group',
    'volume.trim',
    'volume.ack',
  ])
  assert.ok(
    caps.roomVolume.requiresConsent && caps.roomVolume.requiresAck && caps.cinema.requiresSubscription,
  )
  assert.equal(caps.cinema.packet, 'NCC1')
  assert.equal(caps.cinema.headerBytes, 48)
  assert.equal(caps.cinema.packetBytes, MOVIE_PACKET)
  assert.equal(caps.cinema.frameMs, 40)
  assert.equal(caps.cinema.sampleRate, 48000)
  assert.equal(caps.cinema.channels, 2)
  assert.equal(caps.cinema.encoding, 'pcm_s16le')
  assert.doesNotMatch(
    JSON.stringify(caps),
    /"(?:code|addresses|token|roomId|membersList|credential|fingerprint|devices|ownerId|listeners|grant)"\s*:/,
  )
  for (const [type, file] of [
    ['android', 'Android'],
    ['tv', 'TV'],
  ]) {
    assert.equal(caps.downloads[type], '/nearcast-' + type + '.apk')
    const bytes = await fetchBytes(caps.downloads[type])
    assert.ok(bytes.equals(await readFile('release/Nearcast-' + file + '-0.7.0.apk')))
  }
  console.log(
    'PASS packaged HTTPS host, public cinema and volume capabilities, both complete APK downloads',
  )
  const info = await json('/api/info')
  assert.ok(info.tls && info.cinema && info.nativeSync)
  async function connect(name, host = false) {
    const { id, token } = credentials.parse(
      await json('/api/join', { kind: host ? 'desktop' : 'phone', name, host, code: info.code }),
    )
    const ws = new WebSocket('wss://127.0.0.1:' + port + '/ws', {
      origin: url,
      ca,
      followRedirects: false,
      handshakeTimeout: 5000,
    })
    sockets.push(ws)
    const peer = {
      id,
      room: undefined,
      pcm: [],
      send: (value) => ws.send(JSON.stringify(value)),
      audio: (packet) => ws.send(packet),
    }
    ws.on('error', (e) => (failure = e))
    ws.on('message', (raw, binary) => {
      try {
        if (binary) {
          const frame = readMovie(raw, peer.room?.cinema)
          assert.ok(frame)
          peer.pcm.push(frame)
        } else {
          const event = serverEvent.parse(JSON.parse(raw))
          if (event.type === 'room.state') peer.room = event.room
          if (event.type === 'error') throw Error('room: ' + event.code)
        }
      } catch (e) {
        failure = e
      }
    })
    await once(ws, 'open', { signal: AbortSignal.timeout(6500) })
    peer.send({ type: 'session.hello', token, version: VERSION })
    await until(() => peer.room, name)
    return peer
  }
  const host = await connect('QA host', true),
    tv = await connect('QA TV'),
    l = await connect('QA L'),
    r = await connect('QA R')
  const id = randomUUID()
  tv.send({ type: 'cinema.offer', id, durationMs: 70000 })
  await until(() => [l, r].every((p) => p.room.cinema?.id === id), 'selection')
  for (const p of [l, r])
    p.send({ type: 'cinema.listen', id, role: p === l ? 'left' : 'right', audioMs: 0, preload: true })
  const offer = await until(() => tv.room.cinema?.listeners.length === 2 && tv.room.cinema, 'pair')
  tv.send({ type: 'cinema.play', id, epoch: offer.epoch, positionMs: 0, videoMs: 0 })
  const started = await until(() => tv.room.cinema?.running && tv.room.cinema, 'play')
  assert.ok(started.anchorMs > Date.now())
  const pattern = Buffer.alloc(LIVE_BYTES)
  pattern.writeInt16LE(1200)
  pattern.writeInt16LE(-300, 2)
  for (let i = 0; i < 4; i++) tv.audio(moviePacket(id, started.epoch, i * 40, pattern))
  await until(() => r.pcm.length === 4 && l.pcm.length === 4, 'stereo packets')
  for (const p of [l, r])
    for (const [i, f] of p.pcm.entries()) {
      assert.equal(f.at, started.anchorMs + i * 40)
      assert.ok(pattern.equals(f.pcm))
    }
  assert.equal(tv.pcm.length + host.pcm.length, 0)
  const grant = randomUUID()
  const volume = (peer) => peer.room.members.find((m) => m.id === l.id)?.volume
  l.send({ type: 'volume.allow', hostId: host.id, grant })
  await until(() => volume(host)?.grant === grant, 'volume consent')
  host.send({ type: 'volume.group', targets: [{ id: l.id, grant }], group: 63 })
  const seq = await until(() => volume(l)?.group === 63 && volume(l).seq, 'volume change')
  l.send({ type: 'volume.ack', seq, grant })
  await until(() => volume(host)?.ack === seq, 'volume ACK')
  l.send({ type: 'volume.revoke' })
  await until(() => !volume(host), 'revoke')
  tv.send({ type: 'cinema.pause', id, epoch: started.epoch, positionMs: 40 })
  await until(() => r.room.cinema?.epoch !== started.epoch && !r.room.cinema?.running, 'pause')
  tv.audio(moviePacket(id, started.epoch, 160, pattern))
  tv.send({ type: 'cinema.close', id })
  await until(() => [host, tv, l, r].every((p) => !p.room.cinema), 'close')
  assert.deepEqual(
    [host, tv, l, r].map((p) => p.pcm.length),
    [0, 0, 4, 4],
  )
  assert.deepEqual(await json('/api/v1/capabilities'), caps)
  console.log(
    'PASS packed WSS room, 4 isolated sessions, two subscribers, matching PCM, volume grant/ACK/revoke, stale epoch and close',
  )
}
try {
  await run()
} finally {
  for (const ws of sockets) ws.terminate()
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(8000) })
    child.kill()
    await exit
  }
  assert.equal(dirname(work), resolve(tmpdir()))
  assert.match(basename(work), /^nearcast-movie-loop-[a-zA-Z0-9]{6}$/)
  await rm(work, { recursive: true, force: true, maxRetries: 4 })
}
