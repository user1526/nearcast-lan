// Exercises the APK transport using an ephemeral host and two identities. Never installs a root certificate.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localIdentity } from '../../../server/local-tls.ts'

// The compile-time preview constant applies to this isolated test process only.
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
const { createNearcast } = await import('../../../server/app.ts')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const app = join(root, 'native/android/app/src/main/java/lan/nearcast')
const jars = process.env.NEARCAST_JARS ?? join(root, '.local/android/jars')
const bin = (tool) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', tool) : tool)
const deps = [
  'okhttp-4.12.0',
  'okio-jvm-3.6.0',
  'kotlin-stdlib-1.9.25',
  'annotations-13.0',
  'json-20250517',
].map((name) => join(jars, name + '.jar'))
assert.equal(
  createHash('sha256')
    .update(await readFile(deps.at(-1)))
    .digest('hex'),
  '3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796',
)

const work = await mkdtemp(join(tmpdir(), 'nearcast-android-gateway-'))
let room
try {
  const sources = [
    'RoomAddress',
    'RoomTls',
    'RoomHttp',
    'DeviceCookie',
    'RoomRequest',
    'RoomGateway',
    'ShareSpec',
    'LiveTrack',
    'PcmMixer',
    'MonitorTimeline',
    'PreviewTimeline',
    'RoomLink',
  ]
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
      ...sources.map((name) => join(app, name + '.java')),
      join(root, 'native/android/tests/GatewayChecks.java'),
    ],
    { stdio: 'inherit', windowsHide: true },
  )
  const [identity, other] = await Promise.all([
    localIdentity(join(work, 'primary')),
    localIdentity(join(work, 'other')),
  ])
  const leaf = new X509Certificate(identity.cert)
  room = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    deviceFile: join(work, 'device-test.json'),
    tls: { key: identity.key, cert: identity.cert },
  })
  const origin = room.addresses[0]
  assert.ok(origin, '本次联调需要本机具有局域网 IPv4 地址')
  const data = await new Promise((resolve, reject) => {
    const options = { ca: new X509Certificate(identity.root).toString(), headers: { 'X-Nearcast': '1' } }
    get(room.url + '/api/info', options, (response) => {
      let result = ''
      response.setEncoding('utf8').on('data', (bytes) => (result += bytes))
      response.on('end', () => resolve(result))
    }).on('error', reject)
  })
  const metadata = JSON.parse(data)
  assert.equal(metadata.canRememberPermanently, true, 'preview server required')
  const child = spawn(
    bin('java'),
    ['-Djava.awt.headless=true', '-cp', [work, ...deps].join(delimiter), 'lan.nearcast.GatewayChecks'],
    { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true, timeout: 35000 },
  )
  const exit = once(child, 'exit')
  child.stdin.end(
    JSON.stringify({
      origin,
      code: metadata.code,
      fingerprint: leaf.fingerprint256.replaceAll(':', ''),
      other: new X509Certificate(other.cert).raw.toString('base64'),
    }) + '\n',
  )
  assert.equal((await exit)[0], 0)
} finally {
  await room?.close()
  await rm(work, { recursive: true, force: true })
}
