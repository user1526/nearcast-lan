// This test trusts exactly one ephemeral certificate on the two client sockets.
// The private key is generated in memory and is never written to the filesystem.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:https'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { createNearcast } from '../server/app.ts'
import { credentials, serverInfo, serverEvent, VERSION } from '../shared/protocol.ts'

const pem = execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-sha256',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    '/dev/stdout',
  ],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
)
const cert = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0]
const key = pem.match(
  /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/,
)?.[0]
if (!cert || !key) throw new Error('当前 OpenSSL 未提供完整测试证书')
const app = await createNearcast({ port: 0, tls: { key, cert } })
function call(path, body = undefined) {
  return new Promise((resolve, reject) => {
    const req = request(
      app.url + path,
      {
        method: body ? 'POST' : 'GET',
        ca: cert,
        rejectUnauthorized: true,
        agent: false,
        signal: AbortSignal.timeout(5000),
        headers: { Origin: app.url, 'X-Nearcast': '1', 'Content-Type': 'application/json' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(String(res.statusCode)))
          return
        }
        let result = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          result += chunk
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(result))
          } catch (err) {
            reject(err)
          }
        })
      },
    )
    req.once('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}
try {
  const info = serverInfo.parse(await call('/api/info'))
  assert.ok(info.tls && info.local && info.code)
  const { id, token } = credentials.parse(
    await call('/api/join', { name: '验证端', kind: 'phone', code: info.code }),
  )
  const socket = new WebSocket(app.url.replace('https://', 'wss://') + '/ws', {
    origin: app.url,
    ca: cert,
    rejectUnauthorized: true,
  })
  const signal = AbortSignal.timeout(5000)
  await once(socket, 'open', { signal })
  socket.send(JSON.stringify({ type: 'session.hello', version: VERSION, token }))
  const [message] = await once(socket, 'message', { signal })
  const value = serverEvent.parse(JSON.parse(message.toString()))
  assert.equal(value.type, 'room.state')
  assert.equal(value.room.members[0].id, id)
  socket.close()
  await once(socket, 'close', { signal })
  console.log('PASS · 临时证书下 HTTPS、WSS、证书与主机名校验及会话建立')
} finally {
  await app.close()
}
