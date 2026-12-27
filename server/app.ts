import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { randomBytes, X509Certificate } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import { joinRequest, LIMITS, VERSION, type ServerInfo } from '../shared/protocol.ts'
import { MAX_FRAME_BYTES } from '../shared/media.ts'
import { RoomError } from './errors.ts'
import { WebAssets } from './assets.ts'
import type { DiscoveryPublisher } from './discovery.ts'
import { Room } from './room.ts'
import type { FileStore } from './files.ts'
import { checkRequest, lanIPs, readBytes, readJSON, securityHeaders, sendJSON } from './transport.ts'

export interface NearcastOptions {
  host?: '127.0.0.1' | '0.0.0.0'
  port?: number
  tls?: { key: string | Buffer; cert: string | Buffer }
  /** Opt-in public certificate download. Plain room traffic is loopback-only on this port. */
  enrollment?: { root: Buffer; fingerprint: string }
  staticRoot?: string
  files?: FileStore
  discovery?: DiscoveryPublisher
}

function fileName(input: string | null): string {
  const value = input?.trim().normalize('NFC')
  if (
    !value ||
    value === '.' ||
    value === '..' ||
    Buffer.byteLength(value) > 240 ||
    /[/\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)
  ) {
    throw new RoomError('filename', '文件名为空、过长或包含不支持的字符')
  }
  return value
}
function mimeType(header: string | undefined): string {
  const value = header?.split(';')[0]?.trim().toLowerCase()
  return value && /^[a-z0-9.-]{1,30}\/[a-z0-9.+_-]{1,80}$/.test(value)
    ? value
    : 'application/octet-stream'
}

/** A host has no dependency on process globals, so integration tests can run several hosts at once. */
export async function createNearcast(options: NearcastOptions = {}) {
  const host = options.host ?? '127.0.0.1'
  const lan = host === '0.0.0.0'
  const tls = Boolean(options.tls)
  const protocol = tls ? 'https' : 'http'
  const root = options.staticRoot ?? fileURLToPath(new URL('../dist/', import.meta.url))
  const room = new Room(options.files)
  const assets = new WebAssets(root)
  const activeUploads = new Set<string>()
  let reserved = 0
  let port = options.port ?? 4777
  if (options.enrollment && (!tls || !lan)) throw new Error('本机证书引导需要局域网 HTTPS')
  const enrollmentPath = '/nearcast-' + randomBytes(16).toString('hex') + '.cer'
  let enrollmentPort = 0
  // The interface list can change while OpenSSL is running or after launch.
  // Only advertise an HTTPS endpoint for which this actual leaf is valid.
  const leaf = options.tls && lan ? new X509Certificate(options.tls.cert) : undefined
  function invitations() {
    const current = lan ? lanIPs() : []
    const addresses = current
      .filter((ip) => !leaf || leaf.checkIP(ip))
      .map((ip) => new URL(`${protocol}://${ip}:${port}`).origin)
    return {
      addresses,
      ...(current.length > addresses.length && { uncoveredAddress: true }),
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const enrolling = enrollmentPort !== 0 && req.socket.localPort === enrollmentPort
    const encrypted = tls && !enrolling
    const { url, local, ip } = checkRequest(req, lan, encrypted)
    const { pathname } = url
    if ((enrolling || local) && options.enrollment) {
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        pathname === enrollmentPath &&
        !url.search
      ) {
        const { root } = options.enrollment
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="Nearcast-LAN.cer"',
          'Content-Length': root.length,
        })
        res.end(req.method === 'HEAD' ? undefined : root)
        return
      }
      if (!local) throw new RoomError('network', '请使用主机上的 HTTPS 房间二维码', 403)
    }
    // WebKit may treat ws: and wss: as different origins from http: and https:.
    securityHeaders(res, (encrypted ? 'wss://' : 'ws://') + url.host)
    if (req.method === 'GET' && pathname === '/api/info') {
      const admin = local && req.headers['x-nearcast'] === '1'
      sendJSON(res, 200, {
        version: VERSION,
        local: admin,
        lan,
        tls,
        locked: room.locked,
        ...(assets.hasAndroid() && { android: true }),
        ...(admin ? invitations() : { addresses: [] }),
        ...(admin && { code: room.code }),
        ...(admin &&
          options.enrollment &&
          enrollmentPort && {
            certificate: {
              port: enrollmentPort,
              path: enrollmentPath,
              fingerprint: options.enrollment.fingerprint,
            },
          }),
      } satisfies ServerInfo)
      return
    }
    if (req.method === 'POST' && pathname === '/api/join') {
      const parsed = joinRequest.safeParse(await readJSON(req))
      if (!parsed.success) throw new RoomError('join', '请填写 1–24 字的设备名和 6 位数字配对码')
      sendJSON(res, 200, room.join(parsed.data, ip, local))
      return
    }
    if (pathname.startsWith('/api/screen/')) {
      const session = room.authenticate(req.headers.authorization, local)
      const relayId = pathname.slice('/api/screen/'.length)
      if (req.method === 'POST') {
        room.screen.verifyPublisher(session.member.id, relayId)
        if (mimeType(req.headers['content-type']) !== 'image/jpeg')
          throw new RoomError('media_type', '中转画面必须是 JPEG', 415)
        const bytes = await readBytes(req, MAX_FRAME_BYTES)
        room.authenticate(req.headers.authorization, local)
        room.screen.publish(session.member.id, relayId, bytes)
        res.writeHead(204).end()
        return
      }
      if (req.method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? 0)
        if (!Number.isSafeInteger(after) || after < 0) throw new RoomError('sequence', '无效的帧序号')
        const frame = room.screen.read(relayId, after)
        if (!frame) {
          res.writeHead(204).end()
          return
        }
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': frame.bytes.length,
          'X-Frame-Seq': frame.seq,
          'X-Frame-Time': room.screen.updatedAt,
        })
        res.end(frame.bytes)
        return
      }
    }
    if (pathname.startsWith('/api/audio/') || pathname.startsWith('/api/files/')) {
      const authenticate = () => room.authenticate(req.headers.authorization, local)
      if (
        await room.segmented.handle(req, res, url, {
          authenticate,
          commit: (entry) => room.addSegmented(authenticate(), entry),
          smallFile: (id) => room.file(id),
        })
      )
        return
    }
    if (req.method === 'POST' && pathname === '/api/files') {
      const session = room.authenticate(req.headers.authorization, local)
      const originalSocket = session.socket
      const name = fileName(url.searchParams.get('name'))
      const mime = mimeType(req.headers['content-type'])
      const limit = LIMITS.fileBytes
      const expected = Number(req.headers['content-length'] ?? limit)
      if (!Number.isSafeInteger(expected) || expected < 1 || expected > limit)
        throw new RoomError('size', '单文件需大于 0 字节且不超过 64 MiB', 413)
      if (
        activeUploads.has(session.member.id) ||
        activeUploads.size >= 4 ||
        reserved + expected > 2 * limit
      ) {
        throw new RoomError('busy', '其他上传正在进行，请稍后再试', 429)
      }
      activeUploads.add(session.member.id)
      reserved += expected
      try {
        const bytes = await readBytes(req, expected)
        // A reconnect may reuse the token, but must never adopt the old connection's unfinished transfer.
        if (room.authenticate(req.headers.authorization, local).socket !== originalSocket) {
          throw new RoomError('session', '上传期间设备已重新连接，请重新选择文件', 401)
        }
        sendJSON(res, 201, room.addFile(session, name, mime, bytes))
      } finally {
        activeUploads.delete(session.member.id)
        reserved -= expected
      }
      return
    }
    if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
      room.authenticate(req.headers.authorization, local)
      const { bytes, meta } = room.file(pathname.slice('/api/files/'.length))
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
        'Content-Disposition':
          "attachment; filename*=UTF-8''" +
          encodeURIComponent(meta.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16)),
        'Content-Security-Policy': "default-src 'none'; sandbox",
      })
      res.end(bytes)
      return
    }
    if (await assets.respond(req, res, pathname)) return
    throw new RoomError('missing', '接口不存在', 404)
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    securityHeaders(res)
    serve(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) return
      if (!req.complete) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      if (error instanceof RoomError)
        sendJSON(res, error.status, { code: error.code, message: error.message })
      else {
        if (!req.destroyed) console.error('Nearcast HTTP error', error)
        sendJSON(res, 500, { code: 'internal', message: '请求未完成，请重试' })
      }
    })
  }
  const server = options.tls ? httpsServer(options.tls, handler) : httpServer(handler)
  const bootstrap = options.enrollment ? httpServer(handler) : undefined
  for (const endpoint of bootstrap ? [server, bootstrap] : [server]) {
    endpoint.requestTimeout = 120_000
    endpoint.headersTimeout = 10_000
    endpoint.maxConnections = 180
  }
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 64 * 1024,
  })
  const waiting = new WeakSet<WebSocket>()
  for (const endpoint of bootstrap ? [server, bootstrap] : [server])
    endpoint.on('upgrade', (request, socket, head) => {
      try {
        const context = checkRequest(request, lan, endpoint === server && tls, true)
        if (endpoint === bootstrap && !context.local) throw new RoomError('network', '仅本机可用', 403)
        if (
          context.url.pathname !== '/ws' ||
          context.url.search ||
          sockets.clients.size >= LIMITS.members * 3
        ) {
          throw new RoomError('upgrade', '无法建立连接', 403)
        }
        sockets.handleUpgrade(request, socket, head, (client) => {
          client.on('pong', () => waiting.delete(client))
          room.attach(client, context.local)
        })
      } catch {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      }
    })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法获得服务端口')
  port = address.port
  if (bootstrap) {
    try {
      await new Promise<void>((resolve, reject) => {
        bootstrap.once('error', reject)
        bootstrap.listen(0, host, () => {
          bootstrap.off('error', reject)
          resolve()
        })
      })
      const control = bootstrap.address()
      if (!control || typeof control === 'string') throw new Error('无法开启证书引导')
      enrollmentPort = control.port
    } catch (error) {
      server.close()
      room.dispose()
      throw error
    }
  }
  let withdraw: (() => void) | undefined
  try {
    if (lan) withdraw = options.discovery?.publish({ port, tls, version: VERSION })
  } catch {
    console.warn('设备发现适配器未启动，请使用地址或二维码加入。')
  }
  const timer = setInterval(() => room.sweep(), 500)
  const ping = setInterval(() => {
    for (const client of sockets.clients) {
      if (waiting.has(client)) client.terminate()
      else {
        waiting.add(client)
        client.ping()
      }
    }
  }, 12_000)
  let closed: Promise<void> | undefined
  return {
    url: bootstrap ? `http://127.0.0.1:${enrollmentPort}` : `${protocol}://127.0.0.1:${port}`,
    addresses: invitations().addresses,
    port,
    close(): Promise<void> {
      if (closed) return closed
      try {
        withdraw?.()
      } catch {
        console.warn('设备发现适配器未正常退出。')
      }
      clearInterval(timer)
      clearInterval(ping)
      room.dispose()
      for (const client of sockets.clients) client.terminate()
      sockets.close()
      closed = Promise.all(
        (bootstrap ? [server, bootstrap] : [server]).map(
          (endpoint) =>
            new Promise<void>((resolve) => {
              endpoint.close(() => resolve())
              endpoint.closeAllConnections()
            }),
        ),
      ).then(() => undefined)
      return closed
    },
  }
}
