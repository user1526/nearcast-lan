import assert from 'node:assert/strict'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { httpTransfer } from '../client/api.ts'
import {
  AUDIO_PART_BYTES,
  MAX_AUDIO_BYTES,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
} from '../shared/media.ts'
import { fileEntry, LIMITS } from '../shared/protocol.ts'
import { closeCode, silence, startRoom } from './integration-fixtures.ts'

const uploads = '/api/audio/uploads'
const declaration = { name: "共享 #1'()*.wav", mime: 'audio/wav', size: 8, durationMs: 4_000 }
type Room = Awaited<ReturnType<typeof startRoom>>

function api(room: Room, token: string) {
  const headers = room.auth(token)
  const request = (path: string, method = 'POST') => room.request(path, { headers, method })
  const create = (override: object = {}) =>
    room.request(uploads, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...declaration, ...override }),
    })
  async function open(override: object = {}) {
    const response = await create(override)
    assert.equal(response.status, 201)
    const { id, offset } = (await response.json()) as { id: string; offset: number }
    assert.match(id, /^[\da-f-]{36}$/)
    assert.equal(offset, 0)
    return { id, path: uploads + '/' + id }
  }
  const part = (
    path: string,
    offset: number | string,
    data: Uint8Array<ArrayBuffer>,
    mime = 'application/octet-stream',
  ) =>
    room.request(path + '?offset=' + offset, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': mime },
      body: data,
    })
  const leaseRequest = (id: string) => request('/api/audio/' + id + '/lease')
  async function lease(id: string) {
    const response = await leaseRequest(id)
    assert.equal(response.status, 200)
    const { url } = (await response.json()) as { url: string }
    assert.match(url, /^\/api\/audio\/play\/[a-zA-Z0-9_-]{43}$/)
    assert.ok(!url.includes(token) && !url.includes(id))
    return url
  }
  async function publish(data: Uint8Array<ArrayBuffer>, durationMs: number) {
    const { path } = await open({ size: data.byteLength, durationMs })
    for (let offset = 0; offset < data.byteLength; offset += AUDIO_PART_BYTES) {
      const chunk = data.subarray(offset, offset + AUDIO_PART_BYTES)
      const response = await part(path, offset, chunk)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { offset: offset + chunk.length })
    }
    const result = await request(path + '/complete')
    assert.equal(result.status, 201)
    return fileEntry.parse(await result.json())
  }
  return { create, open, part, request, leaseRequest, lease, publish }
}

test('分段初始化限制来源、身份、文件名、音频类型、大小、时长和房间预留空间', async (t) => {
  const room = await startRoom(t)
  const owner = await room.member('上传者')
  const client = api(room, owner.token)
  assert.equal((await api(room, 'invalid').create()).status, 401)
  assert.equal(
    (
      await room.request(uploads, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + owner.token },
      })
    ).status,
    403,
  )
  assert.equal((await client.request(uploads)).status, 415)
  const rejected: [object, number][] = [
    [{ name: '../test.wav' }, 400],
    [{ name: '音频\\a.wav' }, 400],
    [{ name: 'a\u202e.wav' }, 400],
    [{ name: 'a\ud800.wav' }, 400],
    [{ name: '音'.repeat(81) }, 400],
    [{ name: '  ' }, 400],
    [{ mime: 'text/html' }, 415],
    [{ mime: 'audio/a\r\ninjected: true' }, 415],
    [{ size: 0 }, 413],
    [{ size: STREAM_AUDIO_BYTES + 1 }, 413],
    [{ durationMs: 0 }, 400],
    [{ durationMs: STREAM_AUDIO_MS + 1 }, 400],
    [{ durationMs: 1.5 }, 400],
    [{ authorId: owner.id }, 400],
  ]
  for (const [input, status] of rejected)
    assert.equal((await client.create(input)).status, status, JSON.stringify(input))
  const a = await client.open({ size: STREAM_AUDIO_BYTES, durationMs: STREAM_AUDIO_MS })
  const b = await client.open({ size: STREAM_AUDIO_BYTES })
  assert.equal((await client.create()).status, 409)
  assert.equal(
    (
      await room.request(a.path, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + owner.token },
      })
    ).status,
    403,
  )
  assert.equal((await client.request(a.path, 'DELETE')).status, 204)
  const c = await client.open()
  assert.equal((await client.request(b.path, 'DELETE')).status, 204)
  assert.equal((await client.request(c.path, 'DELETE')).status, 204)
  assert.equal((await client.request(c.path + '/complete')).status, 404)
  assert.equal((await room.member('观察端')).initial.items.length, 0)
})

test('同一分块可重试，冲突或缺漏返回真实偏移量，发布仅发生一次', async (t) => {
  const room = await startRoom(t)
  const owner = await room.member('发送端')
  const guest = await room.member('接收端')
  const client = api(room, owner.token)
  const other = api(room, guest.token)
  const { id, path } = await client.open()
  const first = new Uint8Array([1, 2, 3, 4])
  const last = new Uint8Array([5, 6, 7, 8])
  assert.equal((await other.part(path, 0, first)).status, 403)
  assert.equal((await other.request(path, 'DELETE')).status, 403)
  assert.equal((await other.request(path + '/complete')).status, 403)
  assert.equal((await other.leaseRequest(id)).status, 404)
  assert.equal((await other.request('/api/files/' + id, 'GET')).status, 404)
  assert.equal((await client.request(path + '/complete')).status, 409)
  for (const offset of ['', '-1', '1.2', '0x10', '1&offset=0', '9007199254740992']) {
    assert.equal((await client.part(path, offset, first)).status, 400)
  }
  assert.equal((await client.part(path, 0, first, 'text/plain')).status, 415)
  assert.equal((await client.part(path, 0, new Uint8Array())).status, 400)
  // Check the declared limit before a body can start. Sending the rejected body with fetch
  // races the server closing the connection and may surface ECONNRESET instead of HTTP 413.
  const headers = room.auth(owner.token)
  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(
      headers.Origin + path + '?offset=0',
      {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(AUDIO_PART_BYTES + 1),
        },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    req.on('error', reject)
    req.flushHeaders()
  })
  assert.equal(oversized, 413)
  for (let retry = 0; retry < 2; retry++) {
    const response = await client.part(path, 0, first)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { offset: 4 })
  }
  for (const offset of [0, 2, 5]) {
    const conflict = await client.part(path, offset, last)
    assert.equal(conflict.status, 409)
    assert.equal(((await conflict.json()) as { offset: number }).offset, 4)
  }
  assert.equal((await client.part(path, 4, new Uint8Array(5))).status, 413)
  assert.deepEqual(await (await client.part(path, 4, last)).json(), { offset: 8 })
  assert.deepEqual(await (await client.part(path, 0, first)).json(), { offset: 8 })
  const finish = await client.request(path + '/complete')
  assert.equal(finish.status, 201)
  const meta = fileEntry.parse(await finish.json())
  assert.equal(meta.id, id)
  assert.equal(meta.authorId, owner.id)
  assert.equal(meta.segmented, true)
  assert.equal(meta.name, declaration.name)
  assert.equal(meta.durationMs, declaration.durationMs)
  assert.deepEqual((await guest.state((s) => s.items.length === 1)).items, [meta])
  const repeat = await client.request(path + '/complete')
  assert.equal(repeat.status, 200)
  assert.deepEqual(await repeat.json(), meta)
  assert.equal((await client.request(path, 'DELETE')).status, 404)
  assert.equal((await client.part(path, 0, first)).status, 404)
  assert.deepEqual((await room.member('新设备')).initial.items, [meta])
  const actual = await other.request('/api/files/' + id, 'GET')
  assert.deepEqual(new Uint8Array(await actual.arrayBuffer()), new Uint8Array([...first, ...last]))
})

test('超过 32 MiB 的音频跨端进入时间线，可按区间播放或流式原样下载', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const guest = await room.member('播放端')
  const from = api(room, host.token)
  const to = api(room, guest.token)
  const seconds = Math.ceil(MAX_AUDIO_BYTES / 8_000)
  const wave = silence(seconds)
  assert.ok(wave.length > MAX_AUDIO_BYTES)
  wave.set([125, 126, 127, 128], AUDIO_PART_BYTES - 2)
  const file = await from.publish(wave, seconds * 1000)
  const state = await guest.state((s) => s.items.some((v) => v.id === file.id))
  assert.deepEqual(state.items, [file])
  const track = { trackId: file.id, durationMs: seconds * 1000 }
  await guest.refused({
    type: 'audio.select',
    ...track,
    durationMs: track.durationMs - 1,
    revision: state.audio.revision,
  })
  guest.send({
    type: 'audio.enqueue',
    tracks: [{ ...track, segmented: false }],
    revision: state.audio.revision,
  })
  const selected = await host.state((s) => s.audio.trackId === file.id)
  assert.equal(selected.audio.segmented, true)
  assert.deepEqual(selected.audio.playlist, [{ ...track, segmented: true }])
  host.send({ type: 'audio.seek', positionMs: seconds * 1000 - 30, revision: selected.audio.revision })
  await guest.state((s) => s.audio.positionMs === seconds * 1000 - 30)
  const url = await to.lease(file.id)
  assert.equal(await to.lease(file.id), url)
  const direct = '/api/files/' + file.id
  assert.equal((await room.request(direct)).status, 401)
  assert.equal((await room.request(url + 'x')).status, 404)
  assert.equal((await room.request(url, { headers: { Origin: 'https://other.invalid' } })).status, 403)
  const head = await room.request(url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(head.headers.get('cache-control'), 'no-store')
  assert.equal(head.headers.get('content-type'), 'audio/wav')
  assert.equal(head.headers.get('content-length'), String(wave.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  const probes: [string, number, number][] = [
    ['bytes=0-1', 0, 1],
    ['bytes=0-', 0, AUDIO_PART_BYTES - 1],
    ['bytes=0-' + (wave.length - 1), 0, AUDIO_PART_BYTES - 1],
    ['bytes=100-' + (wave.length - 1), 100, AUDIO_PART_BYTES + 99],
    ['bytes=-' + wave.length, wave.length - AUDIO_PART_BYTES, wave.length - 1],
    [
      'bytes=' + (AUDIO_PART_BYTES - 2) + '-' + (AUDIO_PART_BYTES + 1),
      AUDIO_PART_BYTES - 2,
      AUDIO_PART_BYTES + 1,
    ],
    ['bytes=-7', wave.length - 7, wave.length - 1],
    ['bytes=' + (wave.length - 3) + '-' + (wave.length + 90), wave.length - 3, wave.length - 1],
  ]
  for (const [Range, start, end] of probes) {
    const response = await room.request(url, { headers: { Range } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + wave.length)
    assert.equal(response.headers.get('content-length'), String(end - start + 1))
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), wave.subarray(start, end + 1))
  }
  for (const Range of [
    'bytes=0-1,4-8',
    'bytes=-',
    'bytes=-0',
    'bytes=4-3',
    'items=0-1',
    'bytes=1-xyz',
    'bytes=' + wave.length + '-',
  ]) {
    const response = await room.request(url, { headers: { Range } })
    assert.equal(response.status, 416)
    assert.equal(response.headers.get('content-range'), 'bytes */' + wave.length)
    assert.equal((await response.arrayBuffer()).byteLength, 0)
  }
  const attachment = await room.request(url + '?download=1', {
    method: 'HEAD',
    headers: { Range: 'bytes=0-' },
  })
  assert.equal(attachment.status, 206)
  assert.equal(attachment.headers.get('content-length'), String(wave.length))
  assert.match(
    attachment.headers.get('content-disposition') ?? '',
    /^attachment; filename\*=UTF-8''.+%23.+%27%28%29%2a\.wav$/i,
  )
  const download = await to.request(direct, 'GET')
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment/)
  const reader = download.body!.getReader()
  let cursor = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    assert.equal(Buffer.compare(value, wave.subarray(cursor, cursor + value.length)), 0)
    cursor += value.length
  }
  assert.equal(cursor, wave.length)
  await guest.refused({ type: 'board.delete', id: file.id })
  host.send({ type: 'board.delete', id: file.id })
  await guest.state((s) => !s.items.length && !s.audio.trackId)
  assert.equal((await room.request(url)).status, 404)
  assert.equal((await to.request(direct, 'GET')).status, 404)
})

test('租约按签发会话撤销，离开不删已分享内容，清空同步撤销普通音频和分段下载', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const guest = await room.member('共享设备')
  const owner = api(room, guest.token)
  const listener = api(room, host.token)
  const source = silence(1)
  const small = fileEntry.parse(
    await (await room.upload(guest.token, '短音频.wav', source, 'audio/wav')).json(),
  )
  const text = fileEntry.parse(
    await (await room.upload(host.token, '清单.txt', new Uint8Array([1]), 'text/plain')).json(),
  )
  assert.equal((await owner.leaseRequest(text.id)).status, 415)
  const segmented = await owner.publish(source, 1000)
  const pending = await owner.open()
  const guestURL = await owner.lease(segmented.id)
  const guestSmallURL = await owner.lease(small.id)
  const guestPlayback = await room.request(guestSmallURL, { headers: { Range: 'bytes=0-1' } })
  assert.equal(guestPlayback.status, 206)
  assert.deepEqual(Buffer.from(await guestPlayback.arrayBuffer()), source.subarray(0, 2))
  const hostURL = await listener.lease(segmented.id)
  const hostSmallURL = await listener.lease(small.id)
  assert.notEqual(hostURL, guestURL)
  const closed = closeCode(guest.ws)
  guest.ws.terminate()
  await closed
  await host.state((s) => s.items.length === 3 && s.members.length === 1)
  for (const u of [guestURL, guestSmallURL]) assert.equal((await room.request(u)).status, 404)
  for (const u of [hostURL, hostSmallURL])
    assert.deepEqual(Buffer.from(await (await room.request(u)).arrayBuffer()), source)
  const restored = await room.connect(guest.token)
  assert.equal((await owner.request(pending.path + '/complete')).status, 404)
  assert.notEqual(await owner.lease(segmented.id), guestURL)
  const inProgress = await owner.open()
  host.send({ type: 'board.clear' })
  await restored.state((s) => !s.items.length)
  assert.equal((await owner.request(inProgress.path + '/complete')).status, 404)
  for (const u of [hostURL, hostSmallURL]) assert.equal((await room.request(u)).status, 404)
})

test('客户端丢失分块和完成确认后重试，主机与其他设备只看到一份文件', async (t) => {
  const room = await startRoom(t)
  const owner = await room.member('上传端')
  const listener = await room.member('收听端')
  const original = globalThis.fetch.bind(globalThis)
  const origin = room.auth(owner.token).Origin
  const offsets: number[] = []
  const statuses: number[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input !== 'string' || !input.startsWith('/')) return original(input, init)
    const url = new URL(input, origin)
    assert.equal(url.origin, origin)
    const headers = new Headers(init?.headers)
    assert.ok(headers.get('Authorization') === 'Bearer ' + owner.token)
    const res = await original(url, init)
    if (url.searchParams.has('offset')) offsets.push(Number(url.searchParams.get('offset')))
    if (url.pathname.endsWith('/complete')) statuses.push(res.status)
    if (
      (url.searchParams.get('offset') === '0' && offsets.length === 1) ||
      (url.pathname.endsWith('/complete') && statuses.length === 1)
    ) {
      assert.ok(res.ok)
      await res.arrayBuffer()
      throw new TypeError('模拟已提交但响应丢失')
    }
    return res
  })
  const bytes = silence(264)
  const file = new File([bytes], '静音.wav', { type: 'audio/wav;codecs=pcm' })
  const progress: number[] = []
  const signal = AbortSignal.timeout(6000)
  const result = await httpTransfer.uploadSegmented!(
    owner.token,
    file,
    264000,
    (value) => progress.push(value),
    signal,
  )
  assert.deepEqual(offsets, [0, 0, AUDIO_PART_BYTES])
  assert.deepEqual(statuses, [201, 200])
  assert.equal(progress.at(-1), 100)
  assert.ok(progress.slice(0, -1).every((n) => n < 100))
  assert.deepEqual((await listener.state((s) => s.items.length === 1)).items, [result])
  assert.deepEqual((await room.member('核对端')).initial.items, [result])
  const url = await httpTransfer.sourceURL!(owner.token, result.id, signal)
  const received = await room.request(url + '?download=1')
  assert.deepEqual(Buffer.from(await received.arrayBuffer()), bytes)
})

test('传输一半时设备离线，旧 HTTP 请求无需等正文结束就会撤销', async (t) => {
  const room = await startRoom(t)
  const owner = await room.member('分块发送端')
  const observer = await room.member('观察端')
  const client = api(room, owner.token)
  const { path } = await client.open()
  const headers = room.auth(owner.token)
  const req = httpRequest(headers.Origin + path + '?offset=0', {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: {
      ...headers,
      'Content-Type': 'application/octet-stream',
      'Content-Length': '8',
      Expect: '100-continue',
    },
  })
  t.after(() => {
    req.destroy()
  })
  const response = once(req, 'response')
  const ready = once(req, 'continue')
  req.flushHeaders()
  await ready
  req.write('part')
  assert.equal((await client.part(path, 0, new Uint8Array([1]))).status, 429)
  owner.ws.terminate()
  await observer.state((s) => s.members.length === 1)
  const [res] = (await response) as [IncomingMessage]
  res.resume()
  assert.equal(res.statusCode, 401)
  const fresh = await room.connect(owner.token)
  assert.deepEqual(fresh.initial.items, [])
  assert.equal((await client.request(path + '/complete')).status, 404)
})

test('正在播放的分段曲目跨过房间保留期仍可取段，暂停后恢复房间回收', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const room = await startRoom(t)
  const host = await room.member('主持端', true)
  const client = api(room, host.token)
  // Test room timing, not the decoder. Use a short byte fixture and the longest legal timeline.
  const file = await client.publish(silence(1), STREAM_AUDIO_MS)
  const url = await client.lease(file.id)
  host.send({
    type: 'audio.select',
    trackId: file.id,
    durationMs: STREAM_AUDIO_MS,
    revision: host.initial.audio.revision,
  })
  const chosen = await host.state((s) => s.audio.trackId === file.id)
  host.send({ type: 'audio.play', revision: chosen.audio.revision })
  const playing = await host.state((s) => s.audio.running)
  now = playing.audio.anchorMs + LIMITS.keepMs + 10
  const late = await room.member('迟到端')
  assert.equal(late.initial.audio.trackId, file.id)
  assert.ok(late.initial.audio.running)
  assert.equal((await room.request(url, { headers: { Range: 'bytes=0-1' } })).status, 206)
  host.send({ type: 'audio.pause', revision: playing.audio.revision })
  await late.state((s) => !s.audio.running)
  await room.join('触发房间清理')
  await host.state((s) => !s.items.length && !s.audio.trackId)
  assert.equal((await room.request(url)).status, 404)
})
