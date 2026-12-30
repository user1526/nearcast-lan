import { WebSocket, WebSocketServer } from 'ws'
import { hello, roomState } from '../../shared/protocol.ts'

// The two legs share one lifetime. Keep the server's control frame behavior
// (in particular its ping deadline), close codes and binary media semantics.
const options = { autoPong: false, perMessageDeflate: false, closeTimeout: 750 }
const backlog = 2 * 1024 * 1024

function json(data) {
  try {
    return JSON.parse(data.toString())
  } catch {
    return undefined
  }
}

function end(ws, code, reason) {
  if (!ws || ws.readyState >= WebSocket.CLOSING) return
  if (ws.readyState !== WebSocket.OPEN || code === 1006 || code === 1015) return ws.terminate()
  if (code === 1005) ws.close()
  else ws.close(code, reason)
}

// This path exists only on Macs with the native picker. The older path can
// keep streaming raw bytes. Here ws performs masking and frame reassembly;
// only the command and initial room-state messages need JSON inspection.
export function guestRooms(gateway, music) {
  const front = new WebSocketServer({ ...options, noServer: true, maxPayload: 64 * 1024 })
  const peers = new Set()
  const joined = new Map()
  const target = new URL(gateway.origin)
  let closing = false

  function upgrade(req, socket, first) {
    if (closing || req.headers['sec-websocket-protocol']) return socket.destroy()
    if (req.url === '/mac-audio') {
      if (!joined.size) return socket.destroy()
      return music.upgrade(req, socket, first, (token) => {
        const session = joined.get(token)
        if (
          !session ||
          session.capture ||
          session.local.readyState !== WebSocket.OPEN ||
          session.remote.readyState !== WebSocket.OPEN
        )
          return
        session.capture = socket
        socket.once('close', () => {
          if (session.capture === socket) session.capture = undefined
        })
        // MacMusic links its native process to this exact room WebSocket.
        return session.local
      })
    }
    if (
      req.url !== '/ws' ||
      req.headers['sec-websocket-version'] !== '13' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')
    )
      return socket.destroy()

    // Connect to the already pinned, authenticated local gateway. Never use
    // browser cookies, destination or credentials for this handshake.
    const remote = new WebSocket('ws://127.0.0.1:' + target.port + '/ws', {
      ...options,
      handshakeTimeout: 9000,
      maxPayload: 4 * 1024 * 1024,
      origin: gateway.origin,
      headers: {
        host: target.host,
        cookie: 'nc-session=' + gateway.auth,
        'sec-fetch-site': 'same-origin',
      },
    })
    peers.add(remote)
    const session = { remote }
    let key,
      ended = false,
      approved = false

    function revoke() {
      ended = true
      if (key && joined.get(key) === session) joined.delete(key)
      key = undefined
      // Leave and upstream loss can happen while a browser still has a live
      // socket. Do not wait for its TCP close or another tab to log out.
      if (session.local?.readyState !== WebSocket.CLOSED) session.capture?.destroy()
    }
    function stop(code = 1006, reason) {
      revoke()
      end(remote, code, reason)
      if (session.local) end(session.local, code, reason)
      else socket.destroy()
    }
    function forward(destination, method, data, binary) {
      if (destination.readyState !== WebSocket.OPEN) return
      if (destination.bufferedAmount > backlog) return stop(4010, 'Slow client')
      if (method === 'send') destination.send(data, { binary, compress: false })
      else destination[method](data)
    }
    function watch(peer, other) {
      peer.on('ping', (bytes) => forward(other, 'ping', bytes))
      peer.on('pong', (bytes) => forward(other, 'pong', bytes))
    }
    socket.once('close', () => {
      // After upgrade ws owns the close handshake and supplies its status.
      if (!session.local) stop()
    })
    remote.on('error', () => stop())
    remote.once('close', (code, reason) => {
      peers.delete(remote)
      stop(code, reason)
    })
    remote.once('open', () => {
      if (closing || socket.destroyed) return stop()
      try {
        front.handleUpgrade(req, socket, first, (local) => {
          session.local = local
          local.on('error', () => stop())
          local.once('close', stop)
          watch(remote, local)
          watch(local, remote)
          local.on('message', (data, binary) => {
            if (ended) return
            if (!binary) {
              const message = json(data)
              if (!key) {
                const request = hello.safeParse(message)
                if (!request.success) return stop(4001, 'Invalid session or protocol')
                key = request.data.token
              } else if (message?.type === 'session.hello') {
                return stop(4001, 'Unexpected session change')
              } else if (message?.type === 'session.leave') revoke()
            } else if (!key) return stop(4001, 'Invalid session or protocol')
            forward(remote, 'send', data, binary)
          })
          remote.on('message', (data, binary) => {
            if (!binary && key && !approved && !ended) {
              const event = json(data)
              if (event?.type === 'room.state') {
                const state = roomState.safeParse(event.room)
                if (!state.success || !state.data.members.some((member) => !member.host))
                  return stop(4001, 'Invalid room state')
                if (joined.has(key)) return stop(4009, 'Already connected')
                if (local.readyState !== WebSocket.OPEN) return stop()
                joined.set(key, session)
                approved = true
              }
            }
            forward(local, 'send', data, binary)
          })
        })
      } catch {
        stop()
      }
    })
  }
  return {
    upgrade,
    close() {
      if (closing) return
      closing = true
      joined.clear()
      for (const ws of peers) ws.terminate()
      for (const ws of front.clients) ws.terminate()
      front.close()
    },
  }
}
