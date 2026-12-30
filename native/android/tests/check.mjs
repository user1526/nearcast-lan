import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { createNearcast } from '../../../server/app.ts'
import { stopped as emptyTimeline } from '../../../server/timeline.ts'
import { randomUUID } from 'node:crypto'
import { VERSION, LIMITS, command, serverEvent } from '../../../shared/protocol.ts'
import { decodeLiveFrame } from '../../../shared/live.ts'
import { isScreenJpeg } from '../../../shared/jpeg.ts'

const project = fileURLToPath(new URL('../../../', import.meta.url))
const native = join(project, 'native/android')
const deps = process.env.NEARCAST_JARS ?? join(project, '.local/android/jars')
const path = (file) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', file) : file)
await mkdir(deps, { recursive: true })
const json = join(deps, 'json-20250517.jar')
try {
  await readFile(json)
} catch {
  execFileSync('curl', [
    '-fsSL',
    '--retry',
    '2',
    'https://repo.maven.apache.org/maven2/org/json/json/20250517/json-20250517.jar',
    '-o',
    json,
  ])
}
assert.equal(
  createHash('sha256')
    .update(await readFile(json))
    .digest('hex'),
  '3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796',
)
const jars = [
  'okhttp-4.12.0',
  'okio-jvm-3.6.0',
  'kotlin-stdlib-1.9.25',
  'annotations-13.0',
  'json-20250517',
].map((name) => join(deps, name + '.jar'))
const work = await mkdtemp(join(tmpdir(), 'nearcast-java-'))
let app, java, ws
try {
  execFileSync(
    path('javac'),
    [
      '-encoding',
      'UTF-8',
      '--release',
      '8',
      '-d',
      work,
      '-cp',
      jars.join(delimiter),
      ...[
        'RoomAddress',
        'RoomTls',
        'DeviceCookie',
        'LiveTrack',
        'ShareSpec',
        'RoomLink',
        'PcmMixer',
        'MonitorTimeline',
        'PreviewTimeline',
      ].map((name) => join(native, 'app/src/main/java/lan/nearcast', name + '.java')),
      join(native, 'tests/MonitorChecks.java'),
      join(native, 'tests/TransportChecks.java'),
    ],
    { stdio: 'inherit' },
  )
  app = await createNearcast({ host: '0.0.0.0', port: 0 })
  assert.ok(app.addresses.length, '请在拥有局域网 IPv4 地址的主机执行测试')
  const headers = { 'X-Nearcast': '1', 'Content-Type': 'application/json' }
  const { code } = await (await fetch(app.url + '/api/info', { headers })).json()
  const { token } = await (
    await fetch(app.url + '/api/join', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Receiver', code, host: true, kind: 'desktop' }),
    })
  ).json()
  ws = new WebSocket(app.url.replace('http:', 'ws:') + '/ws', { origin: app.url })
  const send = (command) => ws.send(JSON.stringify(command))
  const received = new Map()
  let relay,
    image,
    removed = false,
    stopped = false
  const checked = new Promise((resolve, reject) => {
    ws.on('message', (raw, binary) => {
      try {
        if (binary) {
          const frame = decodeLiveFrame(raw)
          assert.ok(frame && frame.playAt > 0)
          const track = received.get(frame.id)
          assert.ok(track)
          assert.equal(frame.pcm[0], track.label === 'Left' ? 1 : 2)
          assert.ok(frame.sequence > track.last)
          track.last = frame.sequence
          track.count++
          return
        }
        const message = serverEvent.parse(JSON.parse(raw.toString()))
        if (message.type === 'error') throw new Error(message.code)
        if (message.type !== 'room.state') return
        const { live, relayId } = message.room
        if (relayId) relay = relayId
        for (const track of live) {
          if (received.has(track.id)) continue
          received.set(track.id, { label: track.label, count: 0, last: -1 })
          send({ type: 'live.listen', id: track.id, enabled: true })
        }
        if (stopped && relay && !relayId && live.length === 0) resolve()
      } catch (error) {
        reject(error)
      }
    })
    ws.on('error', reject)
  })
  await once(ws, 'open')
  send({ type: 'session.hello', version: VERSION, token })
  java = spawn(
    path('java'),
    ['-Djava.awt.headless=true', '-cp', [work, ...jars].join(delimiter), 'lan.nearcast.TransportChecks'],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  let stdout = ''
  java.stdout.on('data', (data) => {
    stdout += data
  })
  const exited = once(java, 'exit')
  const text = command.parse({ type: 'board.post', text: '\u0001'.repeat(LIMITS.textChars) }).text
  const authorId = randomUUID()
  const full = serverEvent.parse({
    type: 'room.state',
    room: {
      members: [
        { id: authorId, name: '作者', kind: 'phone', host: false, listening: false, readyFor: null },
      ],
      items: Array.from({ length: LIMITS.texts }, () => ({
        id: randomUUID(),
        authorId,
        authorName: '作者',
        kind: 'text',
        text,
        createdAt: Date.now(),
      })),
      audio: emptyTimeline(),
      live: [],
      screenOwnerId: null,
      relayId: null,
      locked: false,
    },
  })
  java.stdin.end(app.addresses[0] + '\n' + code + '\n' + JSON.stringify(full) + '\n')
  const timer = setInterval(async () => {
    if (!relay || stopped) return
    try {
      if (!image) {
        const res = await fetch(app.url + '/api/screen/' + relay, {
          headers: { Authorization: 'Bearer ' + token },
        })
        if (res.status !== 200) return
        const jpeg = new Uint8Array(await res.arrayBuffer())
        if (!isScreenJpeg(jpeg) || !Number(res.headers.get('X-Frame-Time')))
          throw new Error('invalid image')
        image = jpeg
      }
      const entries = [...received]
      if (entries.length !== 2 || entries.some(([, item]) => item.count < 10)) return
      if (!removed && stdout.includes('MONITOR_READY')) {
        removed = true
        send({ type: 'live.stop', id: entries[0][0] })
      } else if (
        stdout.includes('MONITOR_SINGLE') &&
        stdout.includes('TRACK_STOPPED') &&
        entries[1][1].count >= 18
      ) {
        stopped = true
        send({ type: 'screen.stop' })
      }
    } catch (error) {
      console.error(error.message)
    }
  }, 70)
  let fail
  try {
    await Promise.race([
      checked,
      new Promise((_, reject) => {
        fail = setTimeout(() => reject(new Error('Android 传输联调超时')), 16_000)
      }),
    ])
    assert.equal((await exited)[0], 0)
    assert.ok(stdout.includes('ANDROID_MONITOR_TIMELINE_OK'))
    assert.ok(stdout.includes('ANDROID_LINK_OK'))
    assert.ok(image && removed && stopped)
    console.log(
      'PASS · Android JVM 真实 HTTP / WebSocket、JPEG、独立 PCM、本机回听与校时、停一路及停投回收',
    )
  } finally {
    clearInterval(timer)
    clearTimeout(fail)
  }
} finally {
  if (java && java.exitCode === null) java.kill()
  ws?.terminate()
  await app?.close()
  await rm(work, { recursive: true, force: true })
}
