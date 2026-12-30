import test from 'node:test'
import assert from 'node:assert/strict'
import { chooseNativeSong, NativeSong } from '../client/live/native-song.ts'
import { ROOM_DRAIN_MS } from '../client/live/file.ts'
import { setupNative, songEvent } from '../client/native.ts'
import { LIVE_BYTES } from '../shared/live.ts'

const messages: Array<Record<string, unknown>> = []
const port = {
  postMessage(value: string) {
    messages.push(JSON.parse(value))
  },
  onmessage: undefined as undefined | ((event: { data: string }) => void),
}
function send(type: string, fields: Record<string, unknown> = {}) {
  port.onmessage!({ data: JSON.stringify({ v: 1, type, ...fields }) })
}
let connect: ((event: unknown) => void) | undefined
const fake = {
  top: {} as unknown,
  addEventListener(_: string, cb: (event: unknown) => void) {
    connect = cb
  },
}
fake.top = fake
Object.defineProperty(globalThis, 'window', { value: fake, configurable: true })
setupNative()
connect!({ source: null, data: 'nearcast.android', ports: [port], isTrusted: true })
send('ready', { platform: 'android', enabled: true, songPcm: true })
const pcm = Buffer.alloc(LIVE_BYTES, 42).toString('base64')

test('只在所选文档授权内启动，取消、超时和过期选择都归还句柄', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const abort = new AbortController()
  const wait = chooseNativeSong(abort.signal)
  const id = messages.at(-1)!.id
  assert.equal(messages.at(-1)?.type, 'songPick')
  assert.match(String(id), /^[0-9a-f]{32}$/)
  send('songReady', { id: 'invalid', name: 'other', durationMs: 4400 })
  abort.abort()
  assert.equal(await wait, undefined)
  assert.equal(messages.at(-1)?.type, 'songClose')
  const another = new AbortController()
  const next = chooseNativeSong(another.signal)
  send('songReady', { id: messages.at(-1)!.id, name: 'sample', durationMs: 9000 })
  const chosen = await next
  another.abort()
  assert.throws(() => chosen!.claim(), /关闭/)
  const timeout = chooseNativeSong(new AbortController().signal)
  t.mock.timers.tick(180000)
  await assert.rejects(timeout, /超时/)
  assert.equal(messages.at(-1)?.type, 'songClose')
})

test('Android 只发送 PCM，跳转、暂停及结束均隔离迟到帧，结束保留房间末尾', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const abort = new AbortController()
  const wait = chooseNativeSong(abort.signal)
  const id = messages.at(-1)!.id
  send('songReady', { id, name: 'sample', durationMs: 9000 })
  const frames: Array<[number, number]> = []
  const ended: Array<string | undefined> = []
  const song = new NativeSong((await wait)!, {
    frame(bytes, skipped = 0) {
      frames.push([bytes[0]!, skipped])
    },
    ended(message) {
      ended.push(message)
    },
    change() {},
  })
  song.start()
  abort.abort()
  assert.equal(messages.at(-1)?.type, 'songPrepare')
  now = 1000
  t.mock.timers.tick(1000)
  assert.deepEqual(frames, [[0, 0]])
  await song.toggle()
  assert.deepEqual(messages.at(-1), { v: 1, type: 'songPlay', id, epoch: 1, positionMs: 0 })
  now += 400
  send('songFrame', { id, pcm, epoch: 1, positionMs: 0 })
  assert.equal(messages.at(-1)?.type, 'songAck')
  assert.equal(song.position, 40)
  await song.toggle()
  assert.equal(messages.at(-1)?.type, 'songPause')
  send('songFrame', { id, pcm, epoch: 1, positionMs: 40 })
  song.seek(5010)
  await song.toggle()
  assert.deepEqual(messages.at(-1), { v: 1, type: 'songPlay', id, epoch: 3, positionMs: 5010 })
  song.seek(8920)
  send('songError', { id, epoch: 3, message: 'old' })
  send('songEnd', { id, epoch: 3 })
  send('songFrame', { id, pcm, epoch: 3, positionMs: 5010 })
  now += 80
  send('songFrame', { id, pcm, epoch: 4, positionMs: 8920 })
  send('songFrame', { id, pcm, epoch: 4, positionMs: 8960 })
  send('songEnd', { id, epoch: 4 })
  assert.deepEqual(frames, [
    [0, 0],
    [42, 9],
    [42, 1],
    [42, 0],
  ])
  assert.equal(song.finishing, true)
  t.mock.timers.tick(ROOM_DRAIN_MS - 1)
  assert.deepEqual(ended, [])
  t.mock.timers.tick(1)
  assert.deepEqual(ended, [undefined])
  assert.equal(messages.at(-1)?.type, 'songClose')
  assert.ok(!JSON.stringify(messages).includes('sample'))
})

test('原生解码事件拒收错误时长、越界帧和不完整 PCM', () => {
  const packet = { v: 1, type: 'songFrame', id: '3'.repeat(32), epoch: 1, positionMs: 200, pcm }
  assert.ok(songEvent(packet))
  for (const patch of [
    { epoch: 0 },
    { epoch: 1.4 },
    { positionMs: -1 },
    { positionMs: 86400000 },
    { pcm: pcm.slice(1) },
    { type: 'songReady', durationMs: 0, name: 't' },
  ])
    assert.equal(songEvent({ ...packet, ...patch }), undefined)
})
