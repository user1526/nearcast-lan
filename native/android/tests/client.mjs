import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { createNearcast } from '../../../server/app.ts'
import { VERSION } from '../../../shared/protocol.ts'
import { AUDIO_PART_BYTES } from '../../../shared/media.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const tests = join(root, 'native/android/tests')
const app = join(root, 'native/android/app/src/main/java/lan/nearcast')
const jars = process.env.NEARCAST_JARS ?? join(root, '.local/android/jars')
const bin = (tool) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', tool) : tool)
const digest = (bytes, format) => createHash('sha256').update(bytes).digest(format)
const json = join(jars, 'json-20250517.jar')
assert.equal(
  digest(await readFile(json), 'hex'),
  '3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796',
)
const deps = [
  'okhttp-4.12.0',
  'okio-jvm-3.6.0',
  'kotlin-stdlib-1.9.25',
  'annotations-13.0',
  'json-20250517',
].map((file) => join(jars, file + '.jar'))

const work = await mkdtemp(join(tmpdir(), 'nearcast-android-client-'))
let room, socket, moved
try {
  execFileSync(
    bin('javac'),
    [
      '-encoding',
      'UTF-8',
      '--release',
      '8',
      '-Xlint:-options',
      '-d',
      work,
      '-cp',
      deps.join(delimiter),
      ...[
        'PcmMixer',
        'PcmClock',
        'RoomAddress',
        'RoomTls',
        'RoomHttp',
        'DeviceCookie',
        'RoomRequest',
        'RoomGateway',
        'RoomPreferences',
      ].map((file) => join(app, file + '.java')),
      join(root, 'native/android/app/src/tv/java/lan/nearcast/TvAddressEntry.java'),
      join(tests, 'TvAddressChecks.java'),
      join(tests, 'ClientChecks.java'),
      join(tests, 'PcmClockChecks.java'),
    ],
    { stdio: 'inherit', windowsHide: true },
  )
  const run = ['-cp', [work, ...deps].join(delimiter), 'lan.nearcast.ClientChecks']
  execFileSync(bin('java'), [run[0], run[1], 'lan.nearcast.TvAddressChecks'], {
    stdio: 'inherit',
    windowsHide: true,
  })
  if (process.argv.includes('--offline')) {
    execFileSync(bin('java'), run, { stdio: 'inherit', windowsHide: true })
  } else {
    room = await createNearcast({ host: '0.0.0.0', port: 0 })
    const origin = room.addresses[0]
    assert.ok(origin, '本次联调需要本机具有局域网 IPv4 地址')
    const defaults = { 'X-Nearcast': '1', 'Content-Type': 'application/json' }
    const { code } = await (await fetch(room.url + '/api/info', { headers: defaults })).json()
    const { token } = await (
      await fetch(origin + '/api/join', {
        method: 'POST',
        headers: defaults,
        body: JSON.stringify({ name: 'Android test', code, kind: 'phone' }),
      })
    ).json()
    assert.ok(token)
    socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { origin })
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'session.hello', token, version: VERSION }))
    const [state] = await once(socket, 'message')
    assert.equal(JSON.parse(state.toString()).type, 'room.state')

    async function upload(path, body, type = 'application/octet-stream') {
      const response = await fetch(origin + path, {
        method: 'POST',
        body,
        headers: { ...defaults, Authorization: 'Bearer ' + token, 'Content-Type': type },
      })
      assert.ok(response.ok, path + ' ' + response.status)
      return response.json()
    }
    const plain = randomBytes(143001)
    const media = Buffer.alloc(AUDIO_PART_BYTES + 1277, 0)
    const file = await upload('/api/files?name=' + encodeURIComponent('本机验证.bin'), plain)
    const uploads = '/api/audio/uploads'
    const { id } = await upload(
      uploads,
      JSON.stringify({ name: '静音片段.wav', mime: 'audio/wav', size: media.length, durationMs: 11000 }),
      'application/json',
    )
    const path = uploads + '/' + id
    for (let offset = 0; offset < media.length; offset += AUDIO_PART_BYTES) {
      await upload(path + '?offset=' + offset, media.subarray(offset, offset + AUDIO_PART_BYTES))
    }
    const segment = await upload(path + '/complete', new Uint8Array())
    const files = [file, segment].map(({ id, name, size, segmented }, i) => ({
      id,
      name,
      size,
      segmented: !!segmented,
      token,
      sha256: digest(i ? media : plain, 'base64'),
    }))
    moved = createServer((request, response) => {
      response.writeHead(302, { Location: origin + '/api/info' }).end()
    })
    moved.listen(0, new URL(origin).hostname)
    await once(moved, 'listening')
    const redirect = new URL(origin)
    redirect.port = String(moved.address().port)

    const child = spawn(bin('java'), [...run, '--http'], {
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
      timeout: 25000,
    })
    const exit = once(child, 'exit')
    child.stdin.end(JSON.stringify({ origin, files, redirect: redirect.origin }) + '\n')
    assert.equal((await exit)[0], 0)
  }
} finally {
  socket?.terminate()
  moved?.close()
  await room?.close()
  await rm(work, { recursive: true, force: true })
}
