// Two independent WebSocket connections with one shared browser cookie.
// Both endpoints are synthetic and loopback-only. The fake child is a set
// of in-memory streams; there is no picker, device or real room in this test.
import assert from 'node:assert/strict'
import test from 'node:test'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { issueWindowsIdentity } from '../../server/windows-tls.ts'
import { localIdentity } from '../../server/local-tls.ts'
import { MacMusic, attachMacCapture } from '../../server/mac-music.ts'
import { browserGuest, probeCertificate } from './guest.mjs'

const stage = join(import.meta.dirname, '../../artifacts/native-0.7')
const token = () => randomBytes(32).toString('base64url')
const state = JSON.stringify({
  type: 'room.state',
  room: {
    members: [
      {
        id: randomUUID(),
        name: 'Guest',
        kind: 'desktop',
        host: false,
        listening: false,
        readyFor: null,
      },
    ],
    items: [],
    screenOwnerId: null,
    locked: false,
    audio: { revision: 0, trackId: null, durationMs: 0, positionMs: 0, anchorMs: 0, running: false },
  },
})
const wait = (target, name) => once(target, name, { signal: AbortSignal.timeout(3500) })

test(
  'Mac capture follows only its accepted guest session across tabs, leave and reconnect',
  { timeout: 30000 },
  async (t) => {
    const data = await mkdtemp(join(stage, 'mac-rooms-'))
    const children = []
    const pages = new Set()
    const audio = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 512 })
    let server, remote, guest, origin
    function launch() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
      })
      children.push(child)
      child.stdin.once('data', (raw) => {
        const request = JSON.parse(raw)
        assert.deepEqual(request, { v: 1, type: 'appOpen', id: request.id, sync: true, origin })
        child.stdout.write(
          JSON.stringify({ v: 1, type: 'appOpened', id: request.id, sync: true }) + '\n',
        )
      })
      child.stdin.once('finish', () => {
        child.exitCode = 0
        child.emit('exit', 0)
        child.emit('close', 0)
      })
      return child
    }
    t.mock.getter(MacMusic.prototype, 'enabled', () => true)
    const upgrades = t.mock.method(MacMusic.prototype, 'upgrade', (req, socket, first, authenticate) => {
      assert.equal(typeof authenticate, 'function')
      audio.handleUpgrade(req, socket, first, (ws) => attachMacCapture(ws, launch, origin, authenticate))
    })
    try {
      const identity =
        process.platform === 'win32'
          ? await issueWindowsIdentity(['127.0.0.1'], randomBytes(8).toString('hex'))
          : await localIdentity(data, [])
      const roomId = randomUUID()
      server = https.createServer(identity, (req, res) => {
        assert.equal(req.url, '/api/info')
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            version: 3,
            roomId,
            local: false,
            lan: true,
            tls: true,
            musicSync: true,
            publicOrigin: origin,
          }),
        )
      })
      remote = new WebSocketServer({ server, path: '/ws' })
      server.on('upgrade', (req) => {
        assert.equal(req.url, '/ws')
        assert.equal(req.headers.cookie, undefined)
        assert.equal(req.headers.origin, origin)
      })
      server.listen(0, '127.0.0.1')
      await wait(server, 'listening')
      origin = 'https://127.0.0.1:' + server.address().port
      const leaf = await probeCertificate(origin, new AbortController().signal, true)
      guest = await browserGuest(leaf, join(stage, 'dist'), assert.fail, true)
      const entry = new URL(guest.page())
      const local = entry.origin
      const login = await fetch(local + '/enter', {
        method: 'POST',
        headers: {
          origin: local,
          'x-launch': entry.hash.slice(1),
        },
      })
      const cookie = login.headers.get('set-cookie').split(';')[0]
      const info = await (await fetch(local + '/api/info', { headers: { cookie } })).json()
      assert.equal(info.macMusic, true)
      assert.equal(info.musicSync, true)
      function connect(path, from = local, auth = cookie) {
        const socket = new WebSocket(local.replace('http:', 'ws:') + path, {
          origin: from,
          headers: { cookie: auth },
          perMessageDeflate: false,
        })
        pages.add(socket)
        socket.once('close', () => pages.delete(socket))
        return socket
      }
      async function room(key) {
        const incoming = wait(remote, 'connection')
        const ws = connect('/ws')
        await wait(ws, 'open')
        const [peer] = await incoming
        const hello = JSON.stringify({ type: 'session.hello', version: 3, token: key })
        const received = wait(peer, 'message')
        ws.send(hello)
        const [bytes, binary] = await received
        assert.equal(binary, false)
        assert.equal(bytes.toString(), hello)
        return { ws, peer }
      }
      async function admit({ ws, peer }) {
        const stateReceived = wait(ws, 'message')
        peer.send(state)
        const [bytes, binary] = await stateReceived
        assert.ok(!binary && bytes.toString() === state)
      }
      async function capture(key, allowed = true) {
        const count = children.length
        const ws = connect('/mac-audio')
        await wait(ws, 'open')
        const reply = wait(ws, allowed ? 'message' : 'close')
        const id = randomUUID()
        ws.send(JSON.stringify({ v: 1, type: 'appOpen', token: key, id, sync: true }))
        const [raw] = await reply
        assert.equal(children.length, count + Number(allowed))
        if (allowed) {
          assert.deepEqual(JSON.parse(raw), { v: 1, type: 'appOpened', id, sync: true })
          const child = children.at(-1)
          return { ws, child }
        }
      }
      const a = token(),
        b = token()
      const first = await room(a)
      await assert.rejects(wait(connect('/mac-audio'), 'open'))
      assert.equal(upgrades.mock.callCount(), 0)
      const second = await room(b)
      await admit(second)
      await assert.rejects(wait(connect('/mac-audio', local, 'wrong-cookie'), 'open'))
      await assert.rejects(wait(connect('/mac-audio', 'https://example.invalid'), 'open'))
      assert.equal(upgrades.mock.callCount(), 0)
      await capture(a, false)
      await capture(token(), false)
      await admit(first)
      const active = await capture(a)
      await capture(a, false)
      const duplicate = await room(a)
      const duplicateClose = wait(duplicate.ws, 'close')
      duplicate.peer.send(state)
      assert.equal((await duplicateClose)[0], 4009)
      assert.equal(active.child.exitCode, null)
      const invalid = await room(token())
      const invalidClose = wait(invalid.ws, 'close')
      invalid.peer.send(JSON.stringify({ type: 'room.state', room: {} }))
      assert.equal((await invalidClose)[0], 4001)
      assert.equal(active.child.exitCode, null)

      // Ping/pong, fragmented binary frames and large room updates stay intact.
      const pong = wait(first.peer, 'pong')
      first.peer.ping('probe')
      assert.equal((await pong)[0].toString(), 'probe')
      const packet = randomBytes(7732)
      const packetIn = wait(first.peer, 'message')
      first.ws.send(packet.subarray(0, 100), { fin: false })
      first.ws.send(packet.subarray(100), { fin: true })
      const [payload, binary] = await packetIn
      assert.ok(binary && packet.equals(payload))
      const packetOut = wait(first.ws, 'message')
      first.peer.send(packet)
      const [back, isBinary] = await packetOut
      assert.ok(isBinary && packet.equals(back))
      const large = state + ' '.repeat(140000)
      const largeIn = wait(first.ws, 'message')
      first.peer.send(large)
      assert.equal((await largeIn)[0].toString(), large)

      // The room server deliberately does not close after session.leave.
      // The proxy must revoke immediately, even with the other tab open.
      const released = wait(active.child, 'exit')
      const leaveIn = wait(first.peer, 'message')
      first.ws.send(JSON.stringify({ type: 'session.leave' }))
      assert.equal(JSON.parse((await leaveIn)[0]).type, 'session.leave')
      await released
      await admit(first)
      await capture(a, false)
      const kept = await capture(b)
      const gone = wait(first.ws, 'close')
      first.ws.close()
      await gone
      assert.equal(kept.child.exitCode, null)

      // A real server kick must preserve the close reason and release only b.
      const detached = wait(kept.child, 'exit')
      const kicked = wait(second.ws, 'close')
      second.peer.close(4003, 'Removed')
      const [code, reason] = await kicked
      assert.equal(code, 4003)
      assert.equal(reason.toString(), 'Removed')
      await detached
      await assert.rejects(wait(connect('/mac-audio'), 'open'))

      const reconnect = await room(b)
      await assert.rejects(wait(connect('/mac-audio'), 'open'))
      await admit(reconnect)
      const restarted = await capture(b)
      const stillThere = await room(a)
      await admit(stillThere)
      const stopped = wait(restarted.child, 'exit')
      reconnect.ws.close()
      await stopped
      await capture(b, false)
      const replacement = await capture(a)
      const changed = wait(replacement.child, 'exit')
      const violation = wait(stillThere.ws, 'close')
      stillThere.ws.send(JSON.stringify({ type: 'session.hello', version: 3, token: b }))
      assert.equal((await violation)[0], 4001)
      await changed
      const lastKey = token()
      const last = await room(lastKey)
      await admit(last)
      const finalSource = await capture(lastKey)
      const disconnected = wait(finalSource.child, 'exit')
      const failure = wait(last.ws, 'close')
      last.peer.terminate()
      assert.equal((await failure)[0], 1006)
      await disconnected
      assert.equal(children.length, 5)
      assert.ok(children.every((child) => child.exitCode === 0))
    } finally {
      guest?.close()
      for (const client of pages) client.terminate()
      for (const server of [audio, remote]) {
        for (const peer of server?.clients ?? []) peer.terminate()
        server?.close()
      }
      server?.close()
      await rm(data, { recursive: true, force: true })
    }
  },
)
