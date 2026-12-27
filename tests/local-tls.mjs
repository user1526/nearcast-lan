// Explicit LAN integration test. Contact only this host's own interfaces. Trust the
// generated CA on the test client sockets only, never in a browser or system store.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import WebSocket from 'ws'
import { createNearcast } from '../server/app.ts'
import { localIdentity } from '../server/local-tls.ts'
import { lanIPs } from '../server/transport.ts'
import { VERSION, credentials, serverEvent, serverInfo } from '../shared/protocol.ts'

const ips = lanIPs()
assert.ok(ips.length, '请在有私有 IPv4 地址时运行本机局域网证书测试')
const root = await mkdtemp(join(tmpdir(), 'nearcast-tls-test-'))
const identityDir = join(root, '.local', 'https')
const entry = join(root, 'app', 'host.mjs')
const env = { ...process.env, NEARCAST_NO_OPEN: '1' }
for (const key of ['NEARCAST_TLS_KEY', 'NEARCAST_TLS_CERT', 'NEARCAST_PORT']) delete env[key]
const clients = new Set()
let hostProcess

async function certificates() {
  const original = await localIdentity(identityDir, [])
  // A host that went online just after signing has a valid loopback leaf
  // but no valid invitation. Never send a phone to an uncovered address.
  const changed = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    tls: { key: original.key, cert: original.cert },
    enrollment: { root: original.root, fingerprint: original.fingerprint },
  })
  try {
    assert.deepEqual(changed.addresses, [])
    const response = await fetch(changed.url + '/api/info', { headers: { 'X-Nearcast': '1' } })
    const state = serverInfo.parse(await response.json())
    assert.ok(state.local && state.uncoveredAddress && state.certificate)
    assert.deepEqual(state.addresses, [])
    const other = await fetch(changed.url + '/api/info')
    assert.equal(serverInfo.parse(await other.json()).uncoveredAddress, undefined)
  } finally {
    await changed.close()
  }
  const current = await localIdentity(identityDir, [...ips, '203.0.113.15'])
  assert.notEqual(original.fingerprint, current.fingerprint, '新增私网地址时应更新证书')
  const restored = await localIdentity(identityDir, ips)
  assert.equal(restored.fingerprint, current.fingerprint, '地址未变化时应复用证书')
  assert.ok(restored.cert.equals(current.cert))
  const ca = new X509Certificate(current.root)
  const leaf = new X509Certificate(current.cert)
  assert.equal(ca.fingerprint256, current.fingerprint)
  assert.ok(ca.ca && ca.checkIssued(ca) && ca.verify(ca.publicKey))
  assert.ok(!leaf.ca && leaf.checkIssued(ca) && leaf.verify(ca.publicKey))
  assert.ok(leaf.keyUsage.includes('1.3.6.1.5.5.7.3.1'))
  const key = createPrivateKey(current.key)
  assert.ok(leaf.checkPrivateKey(key) && !ca.checkPrivateKey(key))
  for (const cert of [ca, leaf]) {
    assert.ok(Date.parse(cert.validFrom) <= Date.now())
    assert.ok(Date.parse(cert.validTo) > Date.now() + 86_400_000)
  }
  assert.equal(leaf.checkHost('localhost'), 'localhost')
  for (const ip of ['127.0.0.1', ...ips]) assert.equal(leaf.checkIP(ip), ip)
  assert.equal(leaf.checkIP('203.0.113.15'), undefined)
  assert.deepEqual(await readdir(identityDir), ['identity.json'])
  const file = join(identityDir, 'identity.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(Object.keys(saved).sort(), ['ca', 'cert', 'key'])
  assert.ok(!saved.ca.includes('PRIVATE KEY') && !saved.cert.includes('PRIVATE KEY'))
  assert.ok(leaf.checkPrivateKey(createPrivateKey(saved.key)))
  if (process.platform !== 'win32') {
    assert.equal((await stat(identityDir)).mode & 0o077, 0)
    assert.equal((await stat(file)).mode & 0o077, 0)
  }
  return { ca, old: new X509Certificate(original.root) }
}

async function launch() {
  // Mirror the shipped host entry in a disposable workspace. No project identity file is touched.
  await build({
    entryPoints: ['server/main.ts'],
    outfile: entry,
    platform: 'node',
    target: 'node24',
    bundle: true,
    format: 'esm',
    banner: {
      js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);",
    },
    define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
  })
  await assert.rejects(
    promisify(execFile)(process.execPath, [entry, '--local-https'], { cwd: root, env, timeout: 5000 }),
    (error) => error.code === 1 && error.stderr.includes('--lan'),
  )
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  const child = spawn(process.execPath, [entry, '--lan', '--local-https', '--port=' + port], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  hostProcess = child
  return new Promise((resolve, reject) => {
    let log = ''
    const timer = setTimeout(() => reject(new Error('本机 HTTPS 主机启动超时')), 15_000)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('exit', () => {
      clearTimeout(timer)
      reject(new Error('本机 HTTPS 主机提前退出'))
    })
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      log += chunk
      const control = log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
      if (control && log.includes('Ctrl+C')) {
        clearTimeout(timer)
        resolve({ control, port, log })
      }
    })
  })
}

function request(base, path, { ca, method = 'GET', headers = {}, body } = {}) {
  const secure = base.startsWith('https://')
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http)(
      base + path,
      {
        method,
        agent: false,
        signal: AbortSignal.timeout(5000),
        ca: ca?.toString(),
        rejectUnauthorized: true,
        headers: { Origin: base, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      },
      (res) => {
        const chunks = []
        res.on('error', reject)
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) }),
        )
      },
    )
    req.once('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}

const headers = { 'X-Nearcast': '1' }
function json(response) {
  assert.equal(response.status, 200)
  return JSON.parse(response.data.toString())
}
async function socket(base, ca, origin = base) {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws', {
    origin,
    ca: ca?.toString(),
    rejectUnauthorized: true,
    handshakeTimeout: 5000,
  })
  clients.add(ws)
  ws.once('close', () => clients.delete(ws))
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  return ws
}
async function message(ws) {
  const [frame] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) })
  return serverEvent.parse(JSON.parse(frame.toString()))
}
async function connected(base, ca, auth) {
  const ws = await socket(base, ca)
  const first = message(ws)
  ws.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: auth.token }))
  const state = await first
  assert.equal(state.type, 'room.state')
  assert.ok(state.room.members.some((m) => m.id === auth.id))
  return ws
}

try {
  const { ca, old } = await certificates()
  const { control, port, log } = await launch()
  assert.ok(log.includes(ca.fingerprint256))
  const admin = serverInfo.parse(json(await request(control, '/api/info', { headers })))
  assert.ok(admin.lan && admin.tls && admin.local && admin.code && admin.certificate)
  const { fingerprint, path, port: publicPort } = admin.certificate
  assert.equal(fingerprint, ca.fingerprint256)
  assert.equal(new URL(control).port, String(publicPort))
  assert.notEqual(port, publicPort)
  assert.ok(!log.includes('PRIVATE KEY'))
  const hidden = json(await request(control, '/api/info'))
  assert.ok(!hidden.code && !hidden.certificate && !hidden.local)
  const lan = admin.addresses[0]
  const address = new URL(lan)
  assert.equal(address.protocol, 'https:')
  assert.ok(ips.includes(address.hostname))
  assert.equal(address.port, String(port))
  const plain = 'http://' + address.hostname + ':' + publicPort
  const publicCert = await request(plain, path)
  assert.equal(publicCert.status, 200)
  assert.ok(publicCert.data.equals(ca.raw))
  assert.equal(publicCert.headers['content-type'], 'application/x-x509-ca-cert')
  assert.equal(publicCert.headers['cache-control'], 'no-store')
  assert.match(publicCert.headers['content-disposition'], /^attachment;.*\.cer/i)
  const head = await request(plain, path, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.data.length, 0)
  assert.equal(head.headers['content-length'], String(ca.raw.length))
  for (const [method, target] of [
    ['GET', '/'],
    ['GET', '/api/info'],
    ['POST', '/api/join'],
    ['GET', '/app.js'],
    ['POST', path],
    ['GET', path + '?a=1'],
    ['GET', '/identity.json'],
    ['GET', '/api/audio/play/random'],
  ]) {
    assert.equal((await request(plain, target, { method, headers })).status, 403)
  }
  await assert.rejects(socket(plain), /403/)
  await assert.rejects(request(lan, '/api/info', { ca: old }), /certificate|issuer|verify/i)
  const reply = await request(lan, '/api/info', { headers, ca })
  const remote = json(reply)
  assert.equal(remote.version, VERSION)
  assert.ok(remote.tls && remote.lan && !remote.local)
  assert.ok(!('code' in remote) && !('certificate' in remote))
  assert.deepEqual(remote.addresses, [])
  assert.ok(reply.headers['content-security-policy'].includes('wss://' + address.host))
  assert.equal((await request(lan, '/api/info', { ca, headers: { Origin: control } })).status, 403)
  await assert.rejects(socket(lan, ca, plain), /403/)
  const body = { name: '局域网终端', kind: 'phone', code: admin.code }
  assert.equal(
    (await request(lan, '/api/join', { method: 'POST', ca, body: { ...body, host: true } })).status,
    403,
  )
  const hostAuth = credentials.parse(
    json(
      await request(control, '/api/join', {
        method: 'POST',
        body: { ...body, kind: 'desktop', name: '控制台', host: true },
      }),
    ),
  )
  const host = await connected(control, undefined, hostAuth)
  const invalid = await socket(lan, ca)
  const stopped = once(invalid, 'close', { signal: AbortSignal.timeout(5000) })
  invalid.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: hostAuth.token }))
  assert.equal((await stopped)[0], 4001)
  const auth = credentials.parse(json(await request(lan, '/api/join', { method: 'POST', ca, body })))
  const guest = await connected(lan, ca, auth)
  const sent = '局域网 TLS 连接验证'
  // A roster broadcast from the new guest may still be in flight on the control socket.
  const incoming = on(host, 'message', { signal: AbortSignal.timeout(5000) })
  guest.send(JSON.stringify({ type: 'board.post', text: sent }))
  for await (const [frame] of incoming) {
    const state = serverEvent.parse(JSON.parse(frame.toString()))
    if (
      state.type !== 'room.state' ||
      !state.room.items.some((item) => item.authorId === auth.id && item.text === sent)
    )
      continue
    assert.equal(state.room.members.find((member) => member.id === auth.id)?.host, false)
    break
  }
  console.log(
    'PASS · 临时身份复用与更新、真实证书链、明文证书下载隔离、局域网 HTTPS/WSS 和本机控制台消息互通',
  )
} finally {
  for (const ws of clients) ws.terminate()
  try {
    if (hostProcess && hostProcess.exitCode === null && hostProcess.signalCode === null) {
      const exited = once(hostProcess, 'exit')
      const timeout = setTimeout(() => hostProcess.kill('SIGKILL'), 5000)
      hostProcess.kill('SIGTERM')
      try {
        await exited
      } finally {
        clearTimeout(timeout)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
