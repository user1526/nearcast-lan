// One ephemeral HTTPS WebDAV server, reachable only on IPv4 loopback.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const app = join(root, 'native/android/app/src/main/java/lan/nearcast')
const tools = join(root, 'artifacts/native-tools/jars')
const jars = process.env.NEARCAST_JARS || (existsSync(tools) ? tools : join(root, '.local/android/jars'))
const deps = ['okhttp-4.12.0', 'okio-jvm-3.6.0', 'kotlin-stdlib-1.9.25', 'annotations-13.0'].map((jar) =>
  join(jars, jar + '.jar'),
)
const bin = (name) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', name) : name)
const host = '192.168.77.31'
const user = randomBytes(12).toString('hex')
const password = randomBytes(24).toString('hex')
const authorization = 'Basic ' + Buffer.from(user + ':' + password).toString('base64')
const path = '/dav/' + encodeURIComponent('影片 demo.mp4')
const block = 256 * 1024
const movie = Buffer.alloc(2 * block + 73)
movie.write('head')
movie.write('tail', movie.length - 4)
const etag = '"movie-v1"'
const seen = []

function serve(req, res) {
  req.resume()
  const { headers, method, url } = req
  if (
    headers.host !== host + ':' + req.socket.localPort ||
    headers.cookie ||
    headers['proxy-authorization']
  )
    return res.writeHead(400).end()
  if (headers.authorization !== authorization) {
    if (headers.authorization === undefined && method === 'PROPFIND' && url === '/dav/')
      seen.push('anonymous')
    return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="cinema"' }).end()
  }
  if (method === 'PROPFIND' && url === '/dav/' && headers.depth === '1') {
    seen.push('directory')
    return res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' }).end(
      `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href><d:propstat>
       <d:prop><d:getcontenttype>video/mp4</d:getcontenttype></d:prop>
       <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
    )
  }
  if (method !== 'GET' || url !== path || headers['accept-encoding'] !== 'identity')
    return res.writeHead(400).end()
  const first = headers.range === `bytes=0-${block - 1}`
  const start = first ? 0 : 2 * block
  const end = first ? block - 1 : movie.length - 1
  if (headers.range !== `bytes=${start}-${end}` || headers['if-range'] !== (first ? undefined : etag))
    return res.writeHead(416).end()
  seen.push(first ? 'head' : 'tail')
  res
    .writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${start}-${end}/${movie.length}`,
      'Content-Length': end - start + 1,
      ETag: etag,
    })
    .end(movie.subarray(start, end + 1))
}

const work = await mkdtemp(join(tmpdir(), 'nearcast-cinema-https-'))
let server
try {
  const sources = ['RoomAddress', 'CinemaReads', 'CinemaRange', 'CinemaDirectory', 'CinemaNetwork']
  execFileSync(
    bin('javac'),
    [
      '-encoding',
      'UTF-8',
      '--release',
      '8',
      '-Xlint:-options',
      '-cp',
      deps.join(delimiter),
      '-d',
      work,
      ...sources.map((name) => join(app, name + '.java')),
      join(root, 'native/android/tests/CinemaHttpsChecks.java'),
    ],
    { stdio: 'inherit', windowsHide: true },
  )
  const store = join(work, 'server.p12')
  const cert = join(work, 'server.cer')
  const passphrase = randomBytes(24).toString('hex')
  const keytool = (...args) =>
    execFileSync(
      bin('keytool'),
      [
        ...args,
        '-alias',
        'cinema',
        '-keystore',
        store,
        '-storetype',
        'PKCS12',
        '-storepass:env',
        'TEST_P12',
      ],
      { env: { ...process.env, TEST_P12: passphrase }, stdio: 'pipe', windowsHide: true },
    )
  keytool(
    '-genkeypair',
    '-keyalg',
    'EC',
    '-dname',
    'CN=cinema',
    '-ext',
    'SAN=IP:' + host,
    '-validity',
    '1',
  )
  keytool('-exportcert', '-file', cert)
  server = createServer({ pfx: await readFile(store), passphrase }, serve)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `https://${host}:${server.address().port}/dav/`
  const child = spawn(
    bin('java'),
    ['-cp', [work, ...deps].join(delimiter), 'lan.nearcast.CinemaHttpsChecks', url, cert],
    { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true, timeout: 35000 },
  )
  const done = once(child, 'close')
  child.stdin.end(user + '\n' + password + '\n')
  assert.equal((await done)[0], 0)
  assert.deepEqual(seen, ['anonymous', 'directory', 'head', 'tail'])
  console.log('Cinema HTTPS WebDAV OK (401, 207, 206 head + tail)')
} finally {
  if (server?.listening) {
    server.close()
    server.closeAllConnections()
  }
  await rm(work, { recursive: true, force: true })
}
