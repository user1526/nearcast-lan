import http from 'node:http'
import tls from 'node:tls'
import { randomBytes, X509Certificate } from 'node:crypto'
import { createGateway } from '../windows/gateway.mjs'
import { WebAssets } from '../../server/assets.ts'
import { MacMusic } from '../../server/mac-music.ts'
import { guestDevices } from './guest-devices.mjs'
import { guestRooms } from './guest-rooms.mjs'
import { checkRequest, listenWeb, privateV4, securityHeaders } from '../../server/transport.ts'

// Only plain room origins, never URLs with credentials, hostnames, paths,
// fragments or pairing codes. No canonicalization of unusual IP spellings.
export function roomOrigin(text, test = false) {
  const match = /^https:\/\/([0-9.]+)(?::([1-9][0-9]{0,4}))?\/?$/.exec(text.trim())
  if (!match || (!privateV4(match[1]) && !(test && match[1] === '127.0.0.1'))) throw Error('address')
  const port = Number(match[2] || 443)
  if (port > 65535 || (port !== 443 && port < 1024)) throw Error('address')
  return new URL(text.trim()).origin
}

export function probeCertificate(input, signal, test = false) {
  const origin = roomOrigin(input, test)
  const { hostname, port } = new URL(origin)
  return new Promise((resolve, reject) => {
    // This isolated TLS handshake reads a public certificate only. No HTTP,
    // no client identity, no session resumption, no trust-store changes.
    const socket = tls.connect({
      host: hostname,
      port: Number(port || 443),
      signal,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: false,
    })
    const timeout = setTimeout(() => socket.destroy(Error('timeout')), 8500)
    socket.once('error', reject)
    socket.once('close', () => {
      clearTimeout(timeout)
      reject(Error('closed'))
    })
    socket.once('secureConnect', () => {
      try {
        const leaf = new X509Certificate(socket.getPeerCertificate().raw)
        const now = Date.now()
        if (
          leaf.ca ||
          !leaf.checkIP(hostname) ||
          !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.1') ||
          !(leaf.validFromDate.getTime() <= now && now < leaf.validToDate.getTime())
        )
          throw Error('certificate')
        const groups = leaf.fingerprint256.replaceAll(':', '').match(/.{4}/g)
        resolve({ origin, cert: leaf.raw.toString('base64'), fingerprint: groups.join(' ') })
      } catch (error) {
        reject(error)
      } finally {
        socket.destroy()
      }
    })
  })
}

const welcome = Buffer.from(
  '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>邻享 · 连接房间</title>' +
    '<meta name="referrer" content="no-referrer"><body><p id="status">正在安全连接邻享…</p>' +
    '<script src="/prepare.js"></script></body></html>',
)
const prepare = Buffer.from(
  [
    'const once = location.hash.slice(1)',
    'history.replaceState(null, "", "/prepare")',
    'fetch("/enter", { method: "POST", headers: {"X-Launch":once} })',
    '.then(res => { if(!res.ok) throw Error(); location.replace("/") })',
    '.catch(() => document.getElementById("status").textContent = "入口已过期，请在邻享窗口重新打开。")',
  ].join('\n'),
)
const token = () => randomBytes(32).toString('hex')

function deny(response, code = 403) {
  if (response.headersSent) return response.destroy()
  response
    .writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' })
    .end('请从邻享的房间管理窗口重新打开。')
}

// The Windows gateway serves a WebView that can inject an HttpOnly cookie.
// A normal Mac browser cannot do that. This second (loopback-only) listener
// issues a separate one-use ticket without putting the gateway key, device
// credential or remote pairing code in a browser URL or request header.
export async function browserGuest(leaf, root, failed, test = false, memory = {}) {
  const assets = new WebAssets(root)
  const music = new MacMusic(process.env.NEARCAST_MAC_TAP, leaf.origin)
  let rooms, devices
  const connections = new Set()
  let gateway,
    origin,
    cookie,
    once,
    expires,
    closing = false
  const front = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
    serve(req, res).catch(() => deny(res))
  })
  front.maxConnections = 48
  front.headersTimeout = 10000
  function guard(socket) {
    if (closing) return socket.destroy()
    connections.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => connections.delete(socket))
  }
  front.on('connection', guard)
  function close() {
    if (closing) return
    closing = true
    music.close()
    rooms?.close()
    const cleanup = devices?.close()
    once = cookie = undefined
    for (const socket of connections) socket.destroy()
    front.close()
    gateway?.close()
    return cleanup
  }
  function context(req, ws = false) {
    const { url } = checkRequest(req, false, false, ws)
    if (closing || url.origin !== origin || (!ws && url.pathname + url.search !== req.url))
      throw Error('origin')
    return url
  }
  function authorized(req) {
    return (
      cookie &&
      (req.headers.cookie ?? '').split(/;\s*/).includes(cookie) &&
      (!req.headers['sec-fetch-site'] ||
        req.headers['sec-fetch-site'] === 'same-origin' ||
        (req.method === 'GET' && req.url === '/' && req.headers['sec-fetch-site'] === 'none'))
    )
  }
  function relay(req, ws = false, service = gateway) {
    // All upstream host, origin and cookie headers are generated here.
    const target = new URL(service.origin)
    const headers = {
      host: target.host,
      origin: service.origin,
      cookie: 'nc-session=' + service.auth,
      'sec-fetch-site': 'same-origin',
    }
    const fields = ws
      ? ['sec-websocket-key', 'sec-websocket-version']
      : ['accept', 'authorization', 'content-length', 'content-type', 'range', 'x-nearcast']
    for (const key of fields) if (req.headers[key] !== undefined) headers[key] = req.headers[key]
    if (ws) Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' })
    const outgoing = http.request({
      hostname: '127.0.0.1',
      port: target.port,
      method: req.method,
      path: req.url,
      headers,
    })
    outgoing.setTimeout(35000, () => outgoing.destroy())
    return outgoing
  }
  async function serve(req, res) {
    const url = context(req)
    securityHeaders(res, 'ws://' + url.host)
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (req.method === 'GET' && ['/prepare', '/prepare.js'].includes(req.url)) {
      const js = req.url.endsWith('.js')
      res.writeHead(200, { 'Content-Type': js ? 'text/javascript' : 'text/html; charset=utf-8' })
      res.end(js ? prepare : welcome)
      return
    }
    if (
      req.url === '/enter' &&
      req.method === 'POST' &&
      req.headers.origin === origin &&
      once &&
      once === req.headers['x-launch'] &&
      Date.now() < expires
    ) {
      once = undefined
      res.setHeader('Set-Cookie', cookie + '; Path=/; SameSite=Strict; HttpOnly')
      return res.writeHead(204).end()
    }
    if (!authorized(req)) return deny(res)
    if (await assets.respond(req, res, url.pathname)) return
    if (!url.pathname.startsWith('/api/') || (req.method !== 'GET' && req.headers.origin !== origin))
      return deny(res)
    if (['/api/info', '/api/join', '/api/device', '/api/device/remember'].includes(url.pathname)) {
      return devices.serve(req, res, url).catch(() => deny(res, 502))
    }
    const upstream = relay(req)
    upstream.once('error', () => deny(res, 502))
    req.once('aborted', () => upstream.destroy())
    res.once('close', () => {
      if (!res.writableEnded) upstream.destroy()
    })
    upstream.once('response', (incoming) => {
      incoming.once('error', () => deny(res, 502))
      const { connection, 'keep-alive': keepAlive, ...safe } = incoming.headers
      res.writeHead(incoming.statusCode, safe)
      incoming.pipe(res)
    })
    req.pipe(upstream)
  }
  front.on('upgrade', (req, socket, first) => {
    try {
      context(req, true)
      if (
        !['/ws', '/mac-audio'].includes(req.url) ||
        req.method !== 'GET' ||
        req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        !authorized(req)
      )
        return socket.destroy()
      // This authenticated, local-only upgrade can never reach the remote host.
      if (rooms) return rooms.upgrade(req, socket, first)
      if (req.url === '/mac-audio') return socket.destroy()
      const upstream = relay(req, true)
      upstream.once('error', () => socket.destroy())
      upstream.once('response', (reply) => {
        reply.destroy()
        socket.destroy()
      })
      socket.once('close', () => upstream.destroy())
      upstream.once('upgrade', (res, remote, head) => {
        guard(remote)
        const accept = res.headers['sec-websocket-accept']
        if (socket.destroyed || !/^[A-Za-z0-9+/]{27}=$/.test(accept || '')) {
          remote.destroy()
          return socket.destroy()
        }
        socket.setTimeout(0)
        remote.setTimeout(0)
        socket.once('close', () => remote.destroy())
        remote.once('close', () => socket.destroy())
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' +
            accept +
            '\r\n\r\n',
        )
        if (first.length) remote.write(first)
        if (head.length) socket.write(head)
        socket.pipe(remote).pipe(socket)
      })
      upstream.end()
    } catch {
      socket.destroy()
    }
  })
  function connect(saved, changed) {
    return createGateway(
      { origin: leaf.origin, cert: leaf.cert, value: saved?.value, until: saved?.until },
      (event) => {
        if (event.type === 'cookie' && !closing) changed?.(event)
        if (event.type === 'identity' && !closing) {
          close()
          failed()
        }
      },
      test,
    )
  }
  try {
    gateway = await connect()
    if (music.enabled) rooms = guestRooms(gateway, music)
    devices = await guestDevices(leaf, memory, gateway, connect, relay, (info) => {
      for (const key of ['certificate', 'code', 'leafFingerprint', 'macMusic']) delete info[key]
      if (rooms) info.macMusic = true
      info.addresses = []
      info.publicOrigin = leaf.origin
    })
    const port = await listenWeb(front, '127.0.0.1')
    origin = 'http://127.0.0.1:' + port
    cookie = 'nc-guest-' + port + '=' + token()
    return {
      close,
      page() {
        if (closing) throw Error('closed')
        once = token()
        expires = Date.now() + 30000
        return origin + '/prepare#' + once
      },
    }
  } catch (error) {
    close()
    throw error
  }
}
