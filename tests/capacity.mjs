// Optional local capacity check. Use generated blocks so the submitting client never buffers the whole file.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import WebSocket from 'ws'
import { createNearcast } from '../server/app.ts'
import { MemoryFileStore } from '../server/files.ts'
import { LIMITS, VERSION, credentials, serverInfo, serverEvent, fileEntry } from '../shared/protocol.ts'

const files = new MemoryFileStore()
const app = await createNearcast({ port: 0, files })
const peers = []
const origin = { Origin: app.url, 'X-Nearcast': '1' }
const signal = AbortSignal.timeout(60_000)
const address = app.url.replace('http://', 'ws://') + '/ws'
const auth = (peer) => ({ ...origin, Authorization: 'Bearer ' + peer.token })

async function connect(index, code) {
  const response = await fetch(app.url + '/api/join', {
    method: 'POST',
    signal,
    headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      host: index === 0,
      code,
      name: '局域网设备 ' + (index + 1),
      kind: 'desktop',
    }),
  })
  if (index === LIMITS.members) {
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'full')
    return
  }
  assert.equal(response.status, 200)
  const identity = credentials.parse(await response.json())
  const socket = new WebSocket(address, { origin: app.url })
  const peer = { ...identity, socket }
  peers.push(peer)
  socket.on('message', (raw) => {
    const event = serverEvent.parse(JSON.parse(raw.toString()))
    if (event.type === 'room.state') peer.room = event.room
    assert.notEqual(event.type, 'error')
  })
  await once(socket, 'open', { signal })
  socket.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: identity.token }))
  await once(socket, 'message', { signal })
  assert.equal(peer.room.members.length, index + 1)
}
async function waitAll(predicate) {
  await Promise.all(
    peers.map(async (peer) => {
      while (!predicate(peer.room)) await once(peer.socket, 'message', { signal })
    }),
  )
}

async function transfer(index) {
  const bytes = LIMITS.fileBytes
  const block = Buffer.alloc(256 * 1024, index + 11)
  const req = request(app.url + '/api/files?name=test-' + index + '.bin', {
    method: 'POST',
    signal,
    headers: { ...auth(peers[index]), 'Content-Length': bytes },
  })
  const accepted = once(req, 'response', { signal })
  for (let written = 0; written < bytes; written += block.length) {
    if (!req.write(block.subarray(0, Math.min(bytes - written, block.length))))
      await once(req, 'drain', { signal })
  }
  req.end()
  const [res] = await accepted
  assert.equal(res.statusCode, 201)
  let json = ''
  for await (const part of res) json += part.toString()
  const file = fileEntry.parse(JSON.parse(json))
  assert.equal(file.size, bytes)
  await waitAll((room) => room.items.some((item) => item.id === file.id))
  assert.equal(files.usedBytes, (index + 1) * bytes)

  const download = await fetch(app.url + '/api/files/' + file.id, {
    signal,
    headers: auth(peers.at(-1)),
  })
  assert.equal(download.status, 200)
  let received = 0
  for await (const chunk of download.body) {
    assert.ok(chunk.every((byte) => byte === index + 11))
    received += chunk.length
  }
  assert.equal(received, bytes)
  return file
}

try {
  const { code } = serverInfo.parse(
    await (await fetch(app.url + '/api/info', { signal, headers: origin })).json(),
  )
  for (let i = 0; i <= LIMITS.members; i++) await connect(i, code)
  await waitAll((room) => room.members.length === LIMITS.members)
  console.log('• ' + LIMITS.members + ' 个连接均已在线，额外连接被拒绝')
  const entries = []
  for (let i = 0; i < LIMITS.storageBytes / LIMITS.fileBytes; i++) entries.push(await transfer(i))
  assert.equal(files.usedBytes, LIMITS.storageBytes)
  const extra = () =>
    fetch(app.url + '/api/files?name=extra.bin', {
      signal,
      method: 'POST',
      headers: auth(peers[1]),
      body: Buffer.of(23),
    })
  const refused = await extra()
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).code, 'capacity')
  peers[0].socket.send(JSON.stringify({ type: 'board.delete', id: entries[0].id }))
  await waitAll((room) => room.items.length === entries.length - 1)
  const allowed = await extra()
  assert.equal(allowed.status, 201)
  const replacement = fileEntry.parse(await allowed.json())
  await waitAll((room) => room.items.some((item) => item.id === replacement.id))
  assert.equal(files.usedBytes, LIMITS.storageBytes - LIMITS.fileBytes + 1)
  peers[0].socket.send(JSON.stringify({ type: 'board.clear' }))
  await waitAll((room) => room.items.length === 0)
  assert.equal(files.usedBytes, 0)
  assert.equal(files.count, 0)
  console.log('PASS · 4 个 64 MiB 文件逐字节比对、16 端元数据同步、256 MiB 满额拒绝、删除后重传与清空')
} finally {
  for (const peer of peers) peer.socket.terminate()
  await app.close()
}
