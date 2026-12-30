import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { TestContext } from 'node:test'
import WebSocket from 'ws'
import { createNearcast } from '../server/app.ts'
import {
  VERSION,
  credentials,
  serverEvent,
  serverInfo,
  type Command,
  type RoomState,
  type ServerEvent,
} from '../shared/protocol.ts'

/** Queue messages from the first frame, including broadcasts that arrive before the test starts waiting. */
async function openPeer(ws: WebSocket, token: string) {
  const received: string[] = []
  const closed = new AbortController()
  ws.on('message', (raw) => received.push(raw.toString()))
  ws.once('close', () => closed.abort())
  await once(ws, 'open', { signal: AbortSignal.timeout(4_000) })
  ws.send(JSON.stringify({ type: 'session.hello', version: VERSION, token }))

  function send(message: Command) {
    ws.send(JSON.stringify(message))
  }

  async function receive(): Promise<ServerEvent> {
    if (!received.length) {
      await once(ws, 'message', {
        signal: AbortSignal.any([closed.signal, AbortSignal.timeout(4_000)]),
      })
    }
    const frame = received.shift()
    assert.ok(frame)
    const raw: unknown = JSON.parse(frame)
    const parsed = serverEvent.parse(raw)
    // A schema normally strips unknown keys, so compare before discarding any data.
    assert.deepEqual(raw, parsed, '发现未声明的出站字段')
    return parsed
  }

  async function waitFor<K extends ServerEvent['type']>(type: K) {
    for (;;) {
      const event = await receive()
      if (event.type === type) return event as Extract<ServerEvent, { type: K }>
      assert.equal(event.type, 'room.state', 'unexpected event ' + JSON.stringify(event))
    }
  }

  async function state(matches: (room: RoomState) => boolean) {
    for (;;) {
      const { room } = await waitFor('room.state')
      if (matches(room)) return room
    }
  }

  async function refused(command: Command) {
    send(command)
    const error = await waitFor('error')
    assert.ok(error.code && error.message)
    if (error.request) assert.equal(error.request, command.type)
  }

  // A pong is a FIFO barrier. No sleeps or timing guesses when asserting non-delivery.
  async function flush() {
    const sentAt = Date.now() + 0.125
    send({ type: 'clock.ping', sentAt })
    const pong = await waitFor('clock.pong')
    assert.equal(pong.sentAt, sentAt)
    assert.ok(pong.receivedAtServer <= pong.sentAtServer)
    assert.ok(pong.sentAtServer <= Date.now() + 1)
  }

  const initial = (await waitFor('room.state')).room
  return { ws, initial, send, waitFor, state, refused, flush }
}

export function closeCode(ws: WebSocket) {
  return once(ws, 'close', { signal: AbortSignal.timeout(4_000) }).then(([code]) => code as number)
}

/** Isolate rooms and credentials, and never expose the test server on the LAN. */
export async function startRoom(t: TestContext) {
  const app = await createNearcast({ host: '127.0.0.1', port: 0 })
  const sockets = new Set<WebSocket>()
  t.after(async () => {
    for (const connection of sockets) connection.terminate()
    await app.close()
  })

  const headers = { 'X-Nearcast': '1', Origin: app.url }
  const request = (path: string, init: RequestInit = {}) =>
    fetch(app.url + path, { signal: AbortSignal.timeout(5_000), ...init })

  async function readCode() {
    const response = await request('/api/info', { headers })
    assert.equal(response.status, 200)
    const { code, local, lan, tls } = serverInfo.parse(await response.json())
    assert.ok(local && !lan && !tls && code)
    assert.match(code, /^\d{6}$/)
    return code
  }

  const code = await readCode()
  const joinRequest = (identity: object, origin = app.url) =>
    request('/api/join', {
      method: 'POST',
      headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(identity),
    })

  async function join(name: string, host = false, pin = code) {
    const response = await joinRequest({ name, code: pin, kind: host ? 'desktop' : 'phone', host })
    assert.equal(response.status, 200)
    return credentials.parse(await response.json())
  }

  function socket(origin: string | undefined = app.url) {
    const ws = new WebSocket(app.url.replace(/^http/, 'ws') + '/ws', { origin })
    sockets.add(ws)
    ws.once('close', () => sockets.delete(ws))
    return ws
  }

  const auth = (token: string) => ({ ...headers, Authorization: 'Bearer ' + token })
  const upload = (
    token: string,
    name: string,
    bytes: Uint8Array<ArrayBuffer>,
    type = 'application/octet-stream',
  ) =>
    request('/api/files?name=' + encodeURIComponent(name), {
      method: 'POST',
      headers: { ...auth(token), 'Content-Type': type },
      body: bytes,
    })

  const connect = (token: string) => openPeer(socket(), token)
  async function member(name: string, host = false) {
    const { id, token } = await join(name, host)
    const peer = await connect(token)
    assert.equal(peer.initial.members.find((person) => person.id === id)?.host, host)
    if (host) assert.equal((await peer.waitFor('room.code')).code, await readCode())
    return { id, token, ...peer }
  }
  return {
    url: app.url,
    request,
    code,
    readCode,
    joinRequest,
    join,
    socket,
    auth,
    upload,
    member,
    connect,
  }
}

/** Small real PCM container, for transport only. No system audio device is used. */
export function silence(seconds: number) {
  const length = 8_000 * seconds
  const wave = Buffer.alloc(44 + length)
  wave.write('RIFF', 0)
  wave.writeUInt32LE(36 + length, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(8_000, 24)
  wave.writeUInt32LE(8_000, 28)
  wave.writeUInt16LE(1, 32)
  wave.writeUInt16LE(8, 34)
  wave.write('data', 36)
  wave.writeUInt32LE(length, 40)
  wave.fill(128, 44)
  return wave
}
