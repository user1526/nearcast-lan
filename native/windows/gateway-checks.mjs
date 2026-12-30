// Ephemeral TLS identities. No local configuration is read or installed.
// The fixture sends no real user data and listens on 127.0.0.1 only.
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import WebSocket, { WebSocketServer } from 'ws'
import { issueWindowsIdentity } from '../../server/windows-tls.ts'
import { createGateway } from './gateway.mjs'

async function issue(ip = '127.0.0.1') {
  return issueWindowsIdentity([ip], randomBytes(8).toString('hex'))
}
const first = await issue()
const leaf = new X509Certificate(first.cert)
const device = randomBytes(32).toString('base64url')
let origin,
  key,
  visits = 0
const id = randomUUID()
let jpeg
const fixture = https.createServer(first, (req, res) => {
  visits++
  assert.equal(req.headers.host, new URL(origin).host)
  assert.equal(req.headers.origin, origin)
  const auth = req.headers.cookie === key + '=' + device
  if (req.headers.cookie) assert.ok(auth, 'only the encrypted remote cookie may be sent to fixture')
  const send = (body) =>
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  if (req.url === '/api/info')
    return send({
      version: 3,
      roomId: id,
      tls: true,
      local: false,
      lan: true,
      publicOrigin: origin,
      remembered: auth,
      addresses: [],
      locked: false,
      nativeSync: true,
      canRememberPermanently: true,
      speakers: true,
      deviceMemory: 'month',
    })
  if (req.url === '/api/join' && req.method === 'POST') {
    res.setHeader('X-Nearcast-Device', 'month')
    res.setHeader(
      'set-cookie',
      key + '=' + device + '; Secure; Path=/api/; SameSite=Strict; HttpOnly; Max-Age=3600',
    )
    return send({ ok: true })
  }
  if (req.url === '/api/device/remember?permanent=1' && req.method === 'POST') {
    res.setHeader('X-Nearcast-Device', 'permanent')
    res.setHeader(
      'set-cookie',
      key + '=' + device + '; Secure; Path=/api/; SameSite=Strict; HttpOnly; Max-Age=1',
    )
    return send({ ok: true })
  }
  if (req.url === '/api/device' && req.method === 'DELETE') {
    res.setHeader('X-Nearcast-Device', 'clear')
    res.setHeader('set-cookie', key + '=; Secure; Path=/api/; SameSite=Strict; HttpOnly; Max-Age=0')
    return send({ ok: true })
  }
  if (req.url === '/api/device' && req.method === 'POST') return res.writeHead(401).end()
  if (req.url === '/api/redirect') return res.writeHead(302, { location: '/api/info' }).end()
  if (req.url === '/api/screen/sample?after=0') {
    assert.equal(req.headers.cookie, undefined, 'frame requests must not carry a device credential')
    return res
      .writeHead(200, {
        'x-frame-time': '1830000000000',
        'x-frame-seq': '3',
        'content-type': 'image/jpeg',
      })
      .end()
  }
  // Hidden WebView2 exercises the same binary upload, sequence polling and
  // image decoder path as the screen relay, through the packaged gateway.
  if (req.url.startsWith('/api/screen/roundtrip')) {
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.authorization, 'Bearer fixture-frame-token')
    assert.equal(req.headers['x-nearcast'], '1')
    if (req.method === 'POST' && req.url === '/api/screen/roundtrip') {
      assert.equal(req.headers['content-type'], 'image/jpeg')
      assert.ok(Number(req.headers['content-length']) <= 65536)
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const bytes = Buffer.concat(chunks)
        assert.equal(bytes.readUInt16BE(), 0xffd8)
        assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9)
        jpeg = { bytes, stamp: Date.now(), seq: (jpeg?.seq ?? 0) + 1 }
        res.writeHead(204, { 'x-frame-time': jpeg.stamp }).end()
      })
      return
    }
    assert.equal(req.method, 'GET')
    if (jpeg && req.url === '/api/screen/roundtrip?after=0')
      return res
        .writeHead(200, {
          'x-frame-time': jpeg.stamp,
          'x-frame-seq': jpeg.seq,
          'content-type': 'image/jpeg',
          'content-length': jpeg.bytes.length,
        })
        .end(jpeg.bytes)
    assert.equal(req.url, '/api/screen/roundtrip?after=' + jpeg.seq)
    return res.writeHead(204).end()
  }
  if (req.url === '/api/data' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => send({ bytes: Buffer.concat(chunks).length }))
    return
  }
  res.writeHead(404).end()
})
const ws = new WebSocketServer({ noServer: true, perMessageDeflate: false })
fixture.on('upgrade', (req, socket, first) => {
  if (req.headers.origin !== origin || req.url !== '/ws' || req.headers.cookie) return socket.destroy()
  ws.handleUpgrade(req, socket, first, (channel) => {
    channel.on('message', (message, binary) => channel.send(message, { binary }))
    channel.on('error', () => channel.terminate())
  })
})
fixture.listen(0, '127.0.0.1')
await once(fixture, 'listening')
origin = 'https://127.0.0.1:' + fixture.address().port
key = '__Secure-nearcast-device-' + fixture.address().port
const config = { origin, cert: leaf.raw.toString('base64') }
const close = () => {
  for (const client of ws.clients) client.terminate()
  ws.close()
  fixture.close()
  fixture.closeAllConnections()
}

if (process.argv.includes('--fixture')) {
  // The EXE's self-test can access only this one synthetic loopback address.
  console.log(origin + ' ' + leaf.fingerprint256.replaceAll(':', ''))
  process.stdin.resume()
  process.stdin.once('end', close)
  setTimeout(() => process.exit(1), 300000).unref()
} else {
  const events = []
  let gateway
  try {
    await assert.rejects(
      createGateway(config, () => {}),
      /address/,
    )
    await assert.rejects(
      createGateway({ ...config, origin: 'https://8.8.8.8:4777' }, () => {}),
      /address/,
    )
    await assert.rejects(
      createGateway({ ...config, origin: 'https://10.0.0.1:4777' }, () => {}),
      /identity/,
    )
    assert.equal(visits, 0)
    gateway = await createGateway(config, (m) => events.push(m), true)
    const url = new URL(gateway.origin)
    const headers = { host: url.host, origin: url.origin, cookie: 'nc-session=' + gateway.auth }
    const request = async (path, method = 'GET', variants = {}, body = '') => {
      const req = http.request({
        host: '127.0.0.1',
        port: url.port,
        path,
        method,
        headers: { ...headers, ...variants },
        agent: false,
      })
      req.end(body)
      const [res] = await once(req, 'response')
      const chunks = []
      for await (const c of res) chunks.push(c)
      const text = Buffer.concat(chunks).toString()
      return { code: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }
    }
    assert.equal((await request('/api/info', 'GET', { cookie: '' })).code, 403)
    assert.equal((await request('/api/info', 'GET', { origin: 'https://other.invalid' })).code, 403)
    assert.equal((await request('/api/info', 'GET', { host: 'localhost' })).code, 403)
    assert.equal((await request('/api/info', 'POST', { origin: '' })).code, 403)
    assert.equal((await request('/api/../secret')).code, 403)
    assert.equal((await request('/anything')).code, 403)
    assert.equal(visits, 1, 'only the strict remote preflight should reach the server')
    const noAuth = new WebSocket('ws://127.0.0.1:' + url.port + '/ws', {
      headers: { host: url.host, origin: url.origin },
    })
    await once(noAuth, 'error')
    assert.equal(ws.clients.size, 0)
    assert.equal((await request('/api/redirect')).code, 502)
    assert.equal((await request('/api/info')).body.remembered, false)
    await request('/api/join', 'POST')
    assert.ok(events.at(-1)?.until > Date.now() + 3590000 && events.at(-1).until <= Date.now() + 3600000)
    const write = await request('/api/device/remember?permanent=1', 'POST')
    assert.equal(write.code, 200)
    assert.equal(write.headers['set-cookie'], undefined)
    assert.equal(events.at(-1)?.until, 0)
    assert.ok(events.at(-1)?.value === device)
    const frame = await request('/api/screen/sample?after=0')
    assert.equal(frame.headers['x-frame-time'], '1830000000000')
    assert.equal(frame.headers['x-frame-seq'], '3')
    assert.equal((await request('/api/info')).body.remembered, true)
    await request('/api/device', 'DELETE')
    assert.equal(events.at(-1)?.value, '')
    assert.equal((await request('/api/info')).body.remembered, false)
    await request('/api/device/remember?permanent=1', 'POST')
    assert.equal((await request('/api/device', 'POST')).code, 401)
    assert.equal(events.at(-1)?.value, '')
    assert.equal((await request('/api/info')).body.remembered, false)
    assert.equal((await request('/api/data', 'POST', {}, Buffer.alloc(100000))).body.bytes, 100000)
    const socket = new WebSocket('ws://127.0.0.1:' + url.port + '/ws', { headers })
    await once(socket, 'open')
    const data = randomBytes(12345)
    socket.send(data)
    const [echo, binary] = await once(socket, 'message')
    assert.ok(binary && echo.equals(data))
    socket.close()
    await once(socket, 'close')
    const second = await createGateway({ ...config, page: gateway.origin }, (m) => events.push(m), true)
    try {
      assert.notEqual(second.origin, gateway.origin)
      assert.notEqual(second.auth, gateway.auth)
    } finally {
      second.close()
    }
    console.log(
      'PASS · 仅指定目标、会话鉴权、拒绝跨站请求和重定向、HTTPS 上传、永久授权与清除、WSS 二进制回传',
    )
    const replacement = await issue()
    fixture.setSecureContext(replacement)
    fixture.closeIdleConnections()
    const prior = visits
    const rejected = await request('/api/info').catch(() => null)
    assert.ok(!rejected || rejected.code === 502)
    assert.equal(visits, prior)
    assert.equal(events.at(-1)?.type, 'identity')
    await assert.rejects(createGateway(config, () => {}, true))
    console.log('PASS · 换证后拒绝继续连接，未向新证书对应的服务发送任何 HTTP 内容')
  } finally {
    gateway?.close()
    close()
  }
}
