import { networkInterfaces } from 'node:os'
import { isIPv4, type Server } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { RoomError } from './errors.ts'

// https://fetch.spec.whatwg.org/#port-blocking (unprivileged ports).
// Some Windows dynamic ranges start at 1024, including on phone enrollment.
const blockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
])

export async function listenWeb(server: Server, host: string, port = 0): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (
      address &&
      typeof address !== 'string' &&
      (port || (address.port >= 1024 && !blockedPorts.has(address.port)))
    )
      return address.port
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  throw new Error('无法获得可供浏览器访问的服务端口')
}

export function privateV4(ip: string): boolean {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip)
}

export function lanIPs(): string[] {
  const entries = Object.entries(networkInterfaces()).sort(
    ([a], [b]) => Number(/^(en\d|eth|wlan|Wi-Fi)/i.test(b)) - Number(/^(en\d|eth|wlan|Wi-Fi)/i.test(a)),
  )
  return [
    ...new Set(
      entries.flatMap(
        ([, nics]) =>
          nics
            ?.filter((nic) => nic.family === 'IPv4' && !nic.internal && privateV4(nic.address))
            .map((nic) => nic.address) ?? [],
      ),
    ),
  ]
}

export interface RequestContext {
  ip: string
  local: boolean
  url: URL
}

export function checkRequest(
  req: IncomingMessage,
  lan: boolean,
  tls: boolean,
  socket = false,
): RequestContext {
  const ip = req.socket.remoteAddress ?? ''
  const local = ip === '127.0.0.1'
  const host = req.headers.host?.toLowerCase()
  const port = req.socket.localPort
  const suffix = port === (tls ? 443 : 80) ? '' : ':' + String(port)
  const protocol = tls ? 'https://' : 'http://'
  const localHost = host === 'localhost' + suffix || host === '127.0.0.1' + suffix
  // Match the actual destination address. Do not trust forwarded headers, arbitrary DNS or a LAN Host for admin.
  if (
    (!local && (!lan || !privateV4(ip))) ||
    !(
      (localHost && local) ||
      (lan && privateV4(req.socket.localAddress ?? '') && host === req.socket.localAddress + suffix)
    )
  ) {
    throw new RoomError('network', '仅接受本机或当前局域网地址的连接', 403)
  }
  const expected = protocol + host
  const origin = req.headers.origin
  if ((socket || origin !== undefined) && origin !== expected) {
    throw new RoomError('origin', '来源与房间地址不一致', 403)
  }
  if (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') {
    throw new RoomError('origin', '拒绝跨站请求', 403)
  }
  if (
    (req.method === 'POST' || req.method === 'DELETE') &&
    !origin &&
    req.headers['x-nearcast'] !== '1'
  ) {
    throw new RoomError('origin', '需要同源请求或客户端标识', 403)
  }
  const path = req.url ?? '/'
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new RoomError('path', '无效的请求路径')
  }
  let url: URL
  try {
    url = new URL(path, expected)
  } catch {
    throw new RoomError('path', '无效的请求路径')
  }
  return { ip, local: local && localHost, url }
}

export function securityHeaders(res: ServerResponse, socketOrigin?: string): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  // Same-origin media policy leaves device permission with the browser. We never
  // call getUserMedia. A blanket deny also suppresses legitimate ICE interfaces
  // in some Chromium configurations, even for receive-only screen peers.
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(self), geolocation=(), display-capture=(self), bluetooth=(self), speaker-selection=(self)',
  )
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "script-src 'self'",
      "worker-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'" + (socketOrigin ? ' ' + socketOrigin : ''),
      "media-src 'self' blob:",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join('; '),
  )
}

export function sendJSON(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const length = Number(req.headers['content-length'])
  if (length > limit) throw new RoomError('too_large', '内容超过大小限制', 413)
  // For sized uploads, copy straight into the final file. Chunked bodies still have a hard cap.
  const file = Number.isSafeInteger(length) && length >= 1024 * 1024 ? Buffer.alloc(length) : undefined
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (size + chunk.length > (file?.length ?? limit))
      throw new RoomError('too_large', '内容超过大小限制', 413)
    if (file) file.set(chunk, size)
    else chunks.push(chunk)
    size += chunk.length
  }
  if (Number.isFinite(length) && size !== length)
    throw new RoomError('incomplete', '接收到的内容不完整，请重试')
  return file ?? Buffer.concat(chunks, size)
}

export async function readJSON(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new RoomError('media_type', '需要 JSON 请求', 415)
  }
  const body = await readBytes(req, 2048)
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new RoomError('json', 'JSON 格式不正确')
  }
}
