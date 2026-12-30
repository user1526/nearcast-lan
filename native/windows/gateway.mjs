// The packaged room page is always local. Only this fixed-origin service can
// forward the guest API and WebSocket. No HTTP proxy, redirects or CA imports.
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { X509Certificate, randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { once } from 'node:events'

const sessionCookie = 'nc-session'
const requestFields = [
  'accept',
  'authorization',
  'content-length',
  'content-type',
  'range',
  'x-nearcast',
]
const responseFields = [
  'accept-ranges',
  'content-disposition',
  'content-length',
  'content-range',
  'content-type',
  'x-frame-time',
  'x-frame-seq',
  'x-nearcast-device',
]
const safeHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
}
const deviceKey = /^[a-zA-Z0-9_-]{43}$/
function select(headers, fields) {
  const result = {}
  for (const key of fields) if (headers[key] !== undefined) result[key] = headers[key]
  return result
}

function endpoint(origin, test) {
  const remote = new URL(origin)
  const ip = remote.hostname
  if (
    remote.origin !== origin ||
    remote.protocol !== 'https:' ||
    !isIPv4(ip) ||
    (!/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(ip) &&
      !(test && ip === '127.0.0.1'))
  )
    throw Error('address')
  const port = Number(remote.port || '443')
  if (port !== 443 && (port < 1024 || port > 65535)) throw Error('port')
  return { remote, ip, port }
}
function identity(raw, ip) {
  const cert = new X509Certificate(Buffer.from(raw, 'base64'))
  const now = Date.now()
  if (
    cert.ca ||
    !cert.checkIP(ip) ||
    !cert.keyUsage?.includes('1.3.6.1.5.5.7.3.1') ||
    !(cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime())
  )
    throw Error('identity')
  return cert
}
function remoteCookie(name, headers) {
  const records = headers['set-cookie']?.filter((line) => line.startsWith(name + '=')) ?? []
  if (!records.length) return
  if (records.length !== 1) throw Error('cookie')
  const [pair, ...parts] = records[0].split(/;\s*/)
  const fields = parts.map((s) => s.toLowerCase())
  if (
    !fields.includes('secure') ||
    !fields.includes('httponly') ||
    !fields.includes('path=/api/') ||
    fields.some((s) => s.startsWith('domain='))
  )
    throw Error('cookie')
  const value = pair.slice(name.length + 1)
  const mode = headers['x-nearcast-device']
  const age = Number(fields.find((s) => /^max-age=\d+$/.test(s))?.slice(8))
  if (!value || mode === 'clear' || age === 0) return { value: '', until: 0 }
  if (!deviceKey.test(value)) throw Error('cookie')
  if (mode === 'permanent') return { value, until: 0 }
  if (!Number.isSafeInteger(age) || age < 1) throw Error('cookie')
  return { value, until: Date.now() + Math.min(age, 30 * 86400) * 1000 }
}

export async function createGateway(config, report, test = false) {
  const { remote, ip, port } = endpoint(config.origin, test)
  const leaf = identity(config.cert, ip)
  const name = '__Secure-nearcast-device-' + port
  let saved = { value: config.value || '', until: config.until || 0 }
  if ((saved.value && !deviceKey.test(saved.value)) || !Number.isSafeInteger(saved.until))
    throw Error('cookie')
  const auth = randomBytes(32).toString('hex')
  // Re-use only this pinned origin's private browser storage namespace.
  // A new unguessable HttpOnly capability is mandatory on every launch.
  const preferred = /^http:\/\/(nc-[a-f0-9]{48}\.localhost):([0-9]{4,5})$/.exec(config.page || '')
  let domain = preferred?.[1] || 'nc-' + randomBytes(24).toString('hex') + '.localhost'
  let origin, host
  const sockets = new Set()
  let stopped = false
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: 24,
    maxFreeSockets: 3,
    maxCachedSessions: 0,
    minVersion: 'TLSv1.2',
    ca: leaf.toString(),
    allowPartialTrustChain: true,
    rejectUnauthorized: true,
    checkServerIdentity(peer, cert) {
      const err = tls.checkServerIdentity(ip, cert)
      if (err || peer !== ip || !leaf.raw.equals(cert.raw)) return err || Error('identity')
    },
  })
  function close() {
    if (stopped) return
    stopped = true
    for (const socket of sockets) socket.destroy()
    agent.destroy()
    server.close()
    clearTimeout(expiry)
  }
  function guard(connection) {
    if (stopped) return connection.destroy()
    if (sockets.has(connection)) return
    sockets.add(connection)
    connection.on('error', () => connection.destroy())
    connection.once('close', () => sockets.delete(connection))
  }
  function authenticated(req, ws) {
    if (
      !host ||
      req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== host ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
      !(req.headers.cookie || '').split(/;\s*/).includes(sessionCookie + '=' + auth)
    )
      return false
    const from = req.headers.origin
    if (from !== undefined || ws || !['HEAD', 'GET'].includes(req.method)) return from === origin
    return true
  }
  function request(method, path, headers) {
    // Pin the verified leaf itself. Node 24 supports non-root trust anchors.
    // New HTTPS connections and WS upgrades use the same certificate policy.
    const req = https.request({
      host: ip,
      port,
      method,
      path,
      agent,
      headers: { ...headers, host: remote.host, origin: remote.origin },
    })
    req.setTimeout(30000, () => req.destroy())
    req.on('socket', (socket) => {
      guard(socket)
      if (socket.connecting) {
        const deadline = setTimeout(() => socket.destroy(), 8500)
        socket.once('secureConnect', () => clearTimeout(deadline))
        socket.once('close', () => clearTimeout(deadline))
      }
    })
    return req
  }
  function fail(error) {
    if (
      /CERT|ISSUER|UNABLE_TO_VERIFY|SELF_SIGNED|ALTNAME|SIGNATURE/.test(error?.code || '') ||
      error?.message === 'identity'
    ) {
      report({ type: 'identity' })
      close()
    }
  }
  const server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
    if (
      !authenticated(req, false) ||
      !['GET', 'HEAD', 'POST', 'DELETE', 'PUT'].includes(req.method) ||
      !/^\/(?:api\/[^\\#]*|nearcast-(?:android|tv)\.apk)$/.test(req.url) ||
      new URL(req.url, origin).pathname !== req.url.split('?')[0]
    ) {
      res.writeHead(403, safeHeaders).end()
      return
    }
    const headers = select(req.headers, requestFields)
    if (saved.value && saved.until && Date.now() >= saved.until) {
      saved = { value: '', until: 0 }
      report({ type: 'cookie', ...saved })
    }
    if (saved.value && ['/api/info','/api/join','/api/device','/api/device/remember'].includes(req.url.split('?')[0]))
      headers.cookie = name + '=' + saved.value
    const upstream = request(req.method, req.url, headers)
    const bad = (error) => {
      fail(error)
      if (!res.headersSent) res.writeHead(502, safeHeaders).end()
      else res.destroy()
    }
    upstream.once('error', bad)
    req.once('aborted', () => upstream.destroy())
    res.once('close', () => {
      if (!res.writableEnded) upstream.destroy()
    })
    upstream.on('response', (incoming) => {
      incoming.once('error', bad)
      const code = incoming.statusCode
      if (code < 200 || (code >= 300 && code < 400)) {
        incoming.resume()
        bad()
        return
      }
      const path = req.url.split('?')[0]
      if (['/api/device', '/api/device/remember', '/api/join'].includes(path)) {
        let record
        try {
          record = remoteCookie(name, incoming.headers)
        } catch {
          incoming.resume()
          bad()
          return
        }
        // Only a rejected restore invalidates the exact credential used by
        // that request. A locked room (403), an occupied seat (409), or a
        // late response for a superseded credential must not revoke access.
        if (
          !record &&
          code === 401 &&
          path === '/api/device' &&
          req.method === 'POST' &&
          saved.value &&
          headers.cookie === name + '=' + saved.value
        ) {
          record = { value: '', until: 0 }
        }
        if (record) {
          saved = record
          report({ type: 'cookie', ...record })
        }
      }
      res.writeHead(code, { ...select(incoming.headers, responseFields), ...safeHeaders })
      incoming.pipe(res)
    })
    req.pipe(upstream)
  })
  server.maxConnections = 48
  server.headersTimeout = 10000
  server.on('connection', guard)
  server.on('upgrade', (req, downstream, first) => {
    if (
      !authenticated(req, true) ||
      req.method !== 'GET' ||
      req.url !== '/ws' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] || '')
    ) {
      downstream.destroy()
      return
    }
    const upstream = request('GET', '/ws', {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-key': req.headers['sec-websocket-key'],
      'sec-websocket-version': '13',
    })
    upstream.once('error', (error) => {
      fail(error)
      downstream.destroy()
    })
    upstream.once('response', (incoming) => {
      incoming.destroy()
      downstream.destroy()
    })
    downstream.once('close', () => upstream.destroy())
    upstream.once('upgrade', (reply, socket, head) => {
      const accept = reply.headers['sec-websocket-accept']
      if (
        downstream.destroyed ||
        reply.statusCode !== 101 ||
        !/^[a-zA-Z0-9+/]{27}=$/.test(accept || '')
      ) {
        downstream.destroy()
        socket.destroy()
        return
      }
      socket.setTimeout(0)
      downstream.setTimeout(0)
      socket.once('close', () => downstream.destroy())
      downstream.once('close', () => socket.destroy())
      downstream.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      )
      if (head.length) downstream.write(head)
      if (first.length) socket.write(first)
      socket.pipe(downstream).pipe(socket)
    })
    upstream.end()
  })
  // No data is sent before the native application confirms trust. A preflight
  // must identify a remote TLS room, never a local administrative endpoint.
  let expiry
  try {
    await new Promise((resolve, reject) => {
      const check = request('GET', '/api/info', { 'x-nearcast': '1' })
      const timeout = setTimeout(() => check.destroy(Error('timeout')), 9000)
      check.once('close', () => clearTimeout(timeout))
      check.once('error', reject)
      check.once('response', (res) => {
        if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('application/json')) {
          res.destroy()
          reject(Error('room'))
          return
        }
        let size = 0
        const data = []
        res.on('error', reject)
        res.on('data', (chunk) => {
          if ((size += chunk.length) > 32768) {
            res.destroy(Error('room'))
            return
          }
          data.push(chunk)
        })
        res.once('end', () => {
          let info
          try {
            info = JSON.parse(Buffer.concat(data).toString())
          } catch {
            reject(Error('room'))
            return
          }
          if (
            info?.version !== 3 ||
            info.local !== false ||
            info.tls !== true ||
            info.lan !== true ||
            !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(info.roomId) ||
            (info.publicOrigin && info.publicOrigin !== remote.origin)
          )
            reject(Error('room'))
          else resolve()
        })
      })
      check.end()
    })
    async function bind(port) {
      server.listen({ host: '127.0.0.1', port, exclusive: true })
      await once(server, 'listening')
    }
    try {
      await bind(preferred ? Number(preferred[2]) : 0)
    } catch (error) {
      if (!preferred || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
      // A port may have been taken by an unrelated process while closed.
      // Never connect to it or use the old page capability.
      domain = 'nc-' + randomBytes(24).toString('hex') + '.localhost'
      await bind(0)
    }
    host = domain + ':' + server.address().port
    origin = 'http://' + host
    const expire = () => {
      const left = leaf.validToDate.getTime() - Date.now()
      if (left <= 0) fail(Error('identity'))
      else expiry = setTimeout(expire, Math.min(left, 60000))
    }
    expire()
    return { origin, auth, close }
  } catch (e) {
    close()
    throw e
  }
}

export function run(input, test = false) {
  const report = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
  input.once('close', () => process.exit(0))
  input.once('line', async (line) => {
    try {
      const { origin, auth } = await createGateway(JSON.parse(line), report, test)
      report({ type: 'ready', origin, auth })
    } catch {
      report({ type: 'failed' })
      process.exitCode = 1
      input.close()
    }
  })
  report({ type: 'loaded' })
}
