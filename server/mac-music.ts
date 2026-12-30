import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { isAbsolute } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { LIVE_BYTES } from '../shared/live.ts'

const silentBlock = Buffer.alloc(LIVE_BYTES).toString('base64')
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type Authenticate = (token: string) => WebSocket | undefined
type Launch = () => ChildProcessWithoutNullStreams

/**
 * One private loopback connection and one foreground application picker.
 * No process identifiers, filenames or native command lines come from the
 * web page. In guest mode the gateway additionally checks its launch cookie.
 */
export class MacMusic {
  private readonly clients = new WebSocketServer({
    noServer: true,
    maxPayload: 512,
    perMessageDeflate: false,
  })
  private launch?: Launch
  private readonly origin: string
  private closed = false
  private next = 0
  constructor(executable = process.env.NEARCAST_MAC_TAP, origin = '本机房间') {
    this.origin = origin
    if (
      process.platform === 'darwin' &&
      executable &&
      isAbsolute(executable) &&
      executable.endsWith('/Contents/MacOS/Nearcast') &&
      existsSync(executable)
    ) {
      this.launch = () =>
        spawn(executable, ['--mac-tap'], {
          stdio: 'pipe',
          env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
        })
    }
  }
  get enabled() {
    return !!this.launch && !this.closed
  }
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, authenticate?: Authenticate) {
    const launch = this.launch
    const local = '127.0.0.1:' + req.socket.localPort
    if (
      !launch ||
      this.closed ||
      req.url !== '/mac-audio' ||
      req.method !== 'GET' ||
      req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== local ||
      req.headers.origin !== 'http://' + local ||
      req.headers['sec-websocket-protocol'] ||
      this.clients.clients.size ||
      performance.now() < this.next
    )
      return socket.destroy()
    this.clients.handleUpgrade(req, socket, head, (ws) => {
      this.next = performance.now() + 750
      attachMacCapture(ws, launch, this.origin, authenticate)
    })
  }
  close() {
    if (this.closed) return
    this.closed = true
    for (const ws of this.clients.clients) ws.terminate()
    this.clients.close()
  }
}

/** Kept independently testable without an SDK, personal audio, or TCC access. */
export function attachMacCapture(
  ws: WebSocket,
  launch: Launch,
  origin: string,
  authenticate?: Authenticate,
) {
  let id = '',
    text = '',
    sync = false,
    opened = false,
    monitoring = false,
    verified = false
  let seq = 0,
    ack = 0,
    done = false
  let child: ChildProcessWithoutNullStreams | undefined
  let session: WebSocket | undefined
  let deadline = setTimeout(() => stop('连接本机应用选择器超时。'), 5000)
  const lost = () => stop()
  function stop(message = '') {
    if (done) return
    done = true
    clearTimeout(deadline)
    session?.off('close', lost)
    if (child && child.exitCode === null && child.signalCode === null) {
      const previous = child
      previous.stdin.end()
      const force = setTimeout(() => {
        if (previous.exitCode === null && previous.signalCode === null) previous.kill('SIGKILL')
      }, 1000)
      force.unref()
      previous.once('exit', () => clearTimeout(force))
    }
    if (ws.readyState === WebSocket.OPEN) {
      if (id) ws.send(JSON.stringify({ v: 1, type: 'appEnded', id, message }))
      ws.close()
    }
  }
  function refresh() {
    clearTimeout(deadline)
    deadline = setTimeout(() => stop('Mac 应用声音没有响应，已停止分享。'), opened ? 3000 : 120000)
  }
  function native(type: string, args: Record<string, unknown>) {
    if (!child?.stdin.writable || !child.stdin.write(JSON.stringify({ v: 1, type, id, ...args }) + '\n'))
      stop('未能连接本机播放器。')
  }
  function fromApp(chunk: string) {
    if (done) return
    text += chunk
    try {
      let end
      while ((end = text.indexOf('\n')) >= 0) {
        if (end > 12000 || ws.bufferedAmount > 65536 || ws.readyState !== WebSocket.OPEN)
          throw new Error()
        const packet = JSON.parse(text.slice(0, end))
        text = text.slice(end + 1)
        if (packet?.v !== 1 || packet.id !== id) throw new Error()
        const { type } = packet
        const event = { v: 1, type, id }
        if (type === 'appEnded')
          return stop(typeof packet.message === 'string' ? packet.message.slice(0, 180) : '')
        if (type === 'appOpened' && !opened && packet.sync === sync) {
          opened = true
          refresh()
          ws.send(JSON.stringify({ ...event, sync }))
        } else if (
          type === 'appPcm' &&
          opened &&
          packet.seq === seq + 1 &&
          seq - ack < 8 &&
          typeof packet.pcm === 'string' &&
          packet.pcm.length === silentBlock.length &&
          /^[a-zA-Z0-9+/]+$/.test(packet.pcm)
        ) {
          const pcm = sync && !verified ? silentBlock : packet.pcm
          ws.send(JSON.stringify({ ...event, seq: ++seq, pcm }))
        } else if (type === 'appSynced' && sync && monitoring && !verified && ack > 0) {
          verified = true
          ws.send(JSON.stringify(event))
        } else throw new Error()
      }
      if (text.length > 12000) throw new Error()
    } catch {
      stop('Mac 音频传输中断，已释放来源。')
    }
  }
  ws.on('error', lost)
  ws.once('close', lost)
  ws.on('message', (raw, binary) => {
    if (done) return
    try {
      if (binary) throw new Error()
      const packet = JSON.parse(raw.toString())
      if (packet?.v !== 1 || typeof packet.id !== 'string' || !idPattern.test(packet.id))
        throw new Error()
      const { type } = packet
      if (!id) {
        if (
          type !== 'appOpen' ||
          typeof packet.sync !== 'boolean' ||
          typeof packet.token !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(packet.token) ||
          Object.keys(packet).length !== 5
        )
          throw new Error()
        if (authenticate) {
          session = authenticate(packet.token)
          if (!session || session.readyState !== WebSocket.OPEN) throw new Error()
          session.once('close', lost)
        }
        id = packet.id
        sync = packet.sync
        child = launch()
        child.once('error', () => stop('无法打开本机应用选择器。'))
        child.once('close', () => stop('本机共享已结束。'))
        child.stdin.on('error', lost)
        child.stderr.resume()
        child.stdout.setEncoding('utf8').on('data', fromApp).on('error', lost)
        refresh()
        native(type, { sync, origin })
        return
      }
      if (packet.id !== id) throw new Error()
      if (type === 'appClose') return stop()
      if (type === 'appAck' && opened && packet.seq === ack + 1 && packet.seq <= seq) {
        refresh()
        native(type, { seq: ++ack })
      } else if (
        type === 'appMonitor' &&
        sync &&
        !monitoring &&
        opened &&
        ack &&
        packet.active === true
      ) {
        monitoring = true
        native(type, { active: true })
      } else throw new Error()
    } catch {
      stop('无法验证本机应用声音请求。')
    }
  })
}
