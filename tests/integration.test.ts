import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { test, type TestContext } from 'node:test'
import { LIMITS, VERSION, fileEntry, type RoomState } from '../shared/protocol.ts'
import { STREAM_AUDIO_MS, MAX_FRAME_BYTES, type ScreenSignal } from '../shared/media.ts'
import { closeCode, silence, startRoom } from './integration-fixtures.ts'

test('配对码、请求来源和握手版本共同限制准入', async (t) => {
  const room = await startRoom(t)
  const identity = { name: '来访设备', kind: 'tablet', code: room.code }
  const info = await room.request('/api/info')
  if (info.ok) assert.equal(((await info.json()) as { code?: string }).code, undefined)
  else assert.equal(info.status, 403)

  const foreign = 'https://different-origin.invalid'
  const crossOrigin = await room.request('/api/info', {
    headers: { Origin: foreign, 'X-Nearcast': '1' },
  })
  assert.equal(crossOrigin.headers.get('access-control-allow-origin'), null)
  if (crossOrigin.ok) assert.equal(((await crossOrigin.json()) as { code?: string }).code, undefined)
  assert.equal((await room.joinRequest(identity, foreign)).status, 403)
  const wrong = room.code === '000000' ? '000001' : '000000'
  const denied = await room.joinRequest({ ...identity, code: wrong })
  assert.ok([401, 403].includes(denied.status))
  assert.equal((await room.joinRequest({ ...identity, name: '  ' })).status, 400)

  const remoteSocket = room.socket(foreign)
  await assert.rejects(
    once(remoteSocket, 'open', { signal: AbortSignal.timeout(4_000) }),
    /Unexpected server response: 4\d\d|socket hang up/,
  )
  const { token } = await room.join('终端')
  const bytes = new Uint8Array([1, 2, 3])
  assert.equal((await room.upload(token, 'before.txt', bytes)).status, 401)

  for (const hello of [
    { type: 'session.hello', version: VERSION, token: 'x'.repeat(43) },
    { type: 'session.hello', version: VERSION - 1, token },
    { type: 'session.hello', version: VERSION + 1, token },
    { type: 'board.post', text: '未经验证' },
  ]) {
    const ws = room.socket()
    await once(ws, 'open', { signal: AbortSignal.timeout(4_000) })
    const code = closeCode(ws)
    ws.send(JSON.stringify(hello))
    assert.equal(await code, 4001)
  }
  const valid = await room.connect(token)
  assert.equal(valid.initial.items.length, 0)
})

test('两端共享文字，作者和管理员有删除权限，失败请求不破坏会话', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const guest = await room.member('手机')
  const roster = await host.state((s) => s.members.length === 2)
  assert.deepEqual(roster, guest.initial)
  const text = '局域网消息 🚲\n<em>仅文字</em>'
  guest.send({ type: 'board.post', text: '  ' + text + '  ' })
  const first = await host.state((s) => s.items.length === 1)
  const note = first.items[0]
  assert.ok(note && note.kind === 'text')
  assert.equal(note.text, text)
  assert.equal(note.authorId, guest.id)
  assert.equal(note.authorName, '手机')
  guest.send({ type: 'member.rename', name: '随身终端' })
  await host.state((s) =>
    s.members.some((person) => person.id === guest.id && person.name === '随身终端'),
  )
  host.send({ type: 'board.post', text: '收到' })
  const next = await guest.state((s) => s.items.length === 2)
  const reply = next.items.find((item) => item.authorId === host.id)
  assert.ok(reply)
  await guest.refused({ type: 'board.delete', id: reply.id })
  await guest.refused({ type: 'board.clear' })
  guest.send({ type: 'board.delete', id: note.id })
  const remaining = await host.state((s) => s.items.length === 1 && s.items[0]?.id === reply.id)
  assert.equal(remaining.items[0]?.authorId, host.id)
  host.send({ type: 'board.clear' })
  await guest.state((s) => !s.items.length)
  await Promise.all([host.flush(), guest.flush()])
})

test('无效 JSON、伪造字段、非法命令、过长正文都不广播', async (t) => {
  const room = await startRoom(t)
  const guest = await room.member('来访者')
  for (const frame of [
    'not json',
    JSON.stringify({ type: 'unknown.command' }),
    JSON.stringify({ type: 'board.post', text: '假消息', authorId: guest.id }),
    JSON.stringify({ type: 'board.post', text: 'x'.repeat(LIMITS.textChars + 1) }),
  ]) {
    guest.ws.send(frame)
    assert.ok((await guest.waitFor('error')).code)
  }
  const other = await room.member('观察者')
  assert.equal(other.initial.items.length, 0)
  await guest.flush()
})

test('同源文件传输保留字节和中文名，下载受认证，删除后不可再读', async (t) => {
  const room = await startRoom(t)
  const owner = await room.member('上传端')
  const guest = await room.member('下载端')
  const bytes = new Uint8Array([0, 1, 2, 3, 255, 127, 128])
  const name = '试验说明 #1 + 2.html'
  const upload = await room.upload(owner.token, name, bytes, 'text/html')
  assert.equal(upload.status, 201)
  const entry = fileEntry.parse(await upload.json())
  assert.equal(entry.name, name)
  assert.equal(entry.size, bytes.length)
  assert.equal(entry.authorId, owner.id)
  assert.deepEqual((await guest.state((s) => s.items.length === 1)).items[0], entry)
  const path = '/api/files/' + entry.id
  assert.equal((await room.request(path)).status, 401)
  assert.equal((await room.request(path, { headers: room.auth('invalid') })).status, 401)

  const getFile = () => room.request(path, { headers: room.auth(guest.token) })
  const download = await getFile()
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment/i)
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes)

  await guest.refused({ type: 'board.delete', id: entry.id })
  owner.send({ type: 'board.delete', id: entry.id })
  await guest.state((s) => !s.items.length)
  assert.equal((await getFile()).status, 404)
})

test('普通设备不能管理房间，锁定、轮换和移出设备在各端生效', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('管理端', true)
  const guest = await room.member('观众')
  await guest.refused({ type: 'room.rotate' })
  await guest.refused({ type: 'room.lock', locked: true })
  await guest.refused({ type: 'room.kick', id: host.id })
  host.send({ type: 'room.lock', locked: true })
  await guest.state((s) => s.locked)
  const identity = { name: '测试端', kind: 'tablet', code: room.code }
  const locked = await room.joinRequest(identity)
  assert.ok([403, 423].includes(locked.status))
  host.send({ type: 'room.lock', locked: false })
  await guest.state((s) => !s.locked)

  host.send({ type: 'room.rotate' })
  const { code } = await host.waitFor('room.code')
  assert.notEqual(code, room.code)
  assert.equal(await room.readCode(), code)
  assert.ok([401, 403].includes((await room.joinRequest(identity)).status))
  await room.join('新设备', false, code)
  await guest.flush() // No 'room.code' event should ever arrive here.

  const kicked = closeCode(guest.ws)
  host.send({ type: 'room.kick', id: guest.id })
  assert.equal(await kicked, 4003)
  await host.state((s) => s.members.every((person) => person.id !== guest.id))
  assert.equal((await room.upload(guest.token, 'revoked.txt', new Uint8Array([42]))).status, 401)
  const reused = room.socket()
  await once(reused, 'open')
  const rejected = closeCode(reused)
  reused.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: guest.token }))
  assert.equal(await rejected, 4001)
})

test('断线恢复原有身份和最新快照，重复连接不抢占，有意退出使令牌失效', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const guest = await room.member('原设备')
  await host.state((s) => s.members.length === 2)

  const duplicate = room.socket()
  await once(duplicate, 'open')
  const duplicateCode = closeCode(duplicate)
  duplicate.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: guest.token }))
  assert.equal(await duplicateCode, 4009)
  await guest.flush()

  guest.ws.terminate()
  await host.state((s) => s.members.length === 1)
  host.send({ type: 'board.post', text: '断线期间发出' })
  await host.state((s) => s.items.length === 1)
  const resumed = await room.connect(guest.token)
  assert.ok(resumed.initial.members.some((person) => person.id === guest.id))
  assert.equal(resumed.initial.items.length, 1)
  const left = closeCode(resumed.ws)
  resumed.send({ type: 'session.leave' })
  assert.equal(await left, 1000)
  const reuse = room.socket()
  await once(reuse, 'open')
  const reuseCode = closeCode(reuse)
  reuse.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: guest.token }))
  assert.equal(await reuseCode, 4001)
})

test('只有一个共享者，每位观众独立协商，信令不可串线，断线释放占用', async (t) => {
  const room = await startRoom(t)
  const source = await room.member('发送方')
  const first = await room.member('观众一')
  const second = await room.member('观众二')
  source.send({ type: 'screen.start' })
  await first.state((s) => s.screenOwnerId === source.id)
  await second.state((s) => s.screenOwnerId === source.id)
  await first.refused({ type: 'screen.start' })
  await second.refused({ type: 'screen.stop' })

  const a = 'a'.repeat(24)
  const b = 'b'.repeat(24)
  type Peer = typeof source
  function route(from: Peer, to: Peer, signal: ScreenSignal) {
    from.send({ type: 'screen.signal', to: to.id, signal })
    return to.waitFor('screen.signal').then((event) => {
      assert.equal(event.from, from.id)
      assert.deepEqual(event.signal, signal)
    })
  }
  const offer = { kind: 'offer', sessionId: a, sdp: 'v=0\r\n' } as const
  await source.refused({ type: 'screen.signal', to: first.id, signal: offer })
  await route(first, source, { kind: 'watch', sessionId: a })
  await route(second, source, { kind: 'watch', sessionId: b })
  await source.refused({ type: 'screen.signal', to: second.id, signal: offer })
  await first.refused({ type: 'screen.signal', to: source.id, signal: offer })
  await route(source, first, offer)
  await route(first, source, { kind: 'answer', sessionId: a, sdp: 'v=0\r\n' })
  const ice = {
    kind: 'ice',
    sessionId: a,
    candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 },
  } as const
  await route(first, source, ice)
  await route(source, first, ice)
  await second.flush()
  await route(first, source, { kind: 'leave', sessionId: a })
  await source.refused({ type: 'screen.signal', to: first.id, signal: offer })
  await route(source, second, { ...offer, sessionId: b })
  source.ws.terminate()
  await first.state(
    (s) => s.screenOwnerId === null && !s.members.some((person) => person.id === source.id),
  )
  first.send({ type: 'screen.start' })
  await second.state((s) => s.screenOwnerId === first.id)
  first.send({ type: 'screen.stop' })
  await second.state((s) => s.screenOwnerId === null)
})

test('音频按同一时钟调度，迟到端获得相同锚点，暂停和跳转不会越界', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const phone = await room.member('播放端')
  const { revision } = phone.initial.audio
  await phone.refused({ type: 'audio.play', revision })
  const text = fileEntry.parse(
    await (await room.upload(phone.token, 'a.txt', new Uint8Array([1]))).json(),
  )
  await phone.refused({ type: 'audio.select', trackId: text.id, durationMs: 1, revision })
  const upload = await room.upload(phone.token, '静音.wav', silence(5), 'audio/wav')
  assert.equal(upload.status, 201)
  const { id: trackId } = fileEntry.parse(await upload.json())
  await phone.refused({ type: 'audio.select', trackId, durationMs: STREAM_AUDIO_MS + 1, revision })
  phone.send({ type: 'audio.select', trackId, durationMs: 5_000, revision })
  const selection = await host.state((s) => s.audio.trackId === trackId)
  assert.equal(selection.audio.revision, revision + 1)
  assert.equal(selection.audio.running, false)
  phone.send({ type: 'audio.status', listening: true, readyFor: trackId })
  await host.state((s) =>
    s.members.some(
      (person) => person.id === phone.id && person.listening && person.readyFor === trackId,
    ),
  )

  const beforePlay = Date.now()
  host.send({ type: 'audio.play', revision: selection.audio.revision })
  const playing = await phone.state((s) => s.audio.running)
  assert.ok(playing.audio.anchorMs >= beforePlay + LIMITS.leadMs)
  assert.equal(playing.audio.positionMs, 0)
  assert.equal(playing.audio.revision, selection.audio.revision + 1)
  const late = await room.member('后来者')
  assert.deepEqual(late.initial.audio, playing.audio)
  late.send({ type: 'audio.pause', revision: playing.audio.revision })
  const paused = await host.state((s) => s.audio.revision === playing.audio.revision + 1)
  assert.equal(paused.audio.running, false)
  assert.ok(paused.audio.positionMs >= 0 && paused.audio.positionMs <= paused.audio.durationMs)
  phone.send({ type: 'audio.seek', positionMs: 9_000, revision: paused.audio.revision })
  const end = await host.state((s) => s.audio.positionMs === 5_000)
  host.send({ type: 'audio.play', revision: end.audio.revision })
  const replay = await late.state((s) => s.audio.revision === end.audio.revision + 1)
  assert.ok(replay.audio.running)
  assert.equal(replay.audio.positionMs, 0)

  host.send({ type: 'board.clear' })
  const cleared = await phone.state((s) => !s.items.length && s.audio.revision > replay.audio.revision)
  assert.equal(cleared.audio.trackId, null)
  assert.equal(cleared.audio.running, false)
  assert.ok(cleared.members.every((person) => person.readyFor === null))
})

test('两个终端并发控制同一音频版本，只有一条操作成功', async (t) => {
  const room = await startRoom(t)
  const left = await room.member('左声道')
  const right = await room.member('右声道')
  const upload = await room.upload(left.token, '对齐.wav', silence(5), 'audio/wav')
  const { id: trackId } = fileEntry.parse(await upload.json())
  left.send({ type: 'audio.select', trackId, durationMs: 5_000, revision: left.initial.audio.revision })
  const { audio } = await right.state((s) => s.audio.trackId === trackId)
  await left.state((s) => s.audio.trackId === trackId)
  left.send({ type: 'audio.seek', positionMs: 1_000, revision: audio.revision })
  right.send({ type: 'audio.seek', positionMs: 2_000, revision: audio.revision })
  const advanced = (s: RoomState) => s.audio.revision > audio.revision
  const [one, two] = await Promise.all([left.state(advanced), right.state(advanced)])
  assert.deepEqual(one.audio, two.audio)
  assert.equal(one.audio.revision, audio.revision + 1)
  assert.ok([1_000, 2_000].includes(one.audio.positionMs))
  const loser = one.audio.positionMs === 1_000 ? right : left
  assert.equal((await loser.waitFor('error')).code, 'revision')
  await Promise.all([left.flush(), right.flush()])
  loser.send({ type: 'audio.clear', revision: one.audio.revision })
  const cleared = await left.state((s) => s.audio.trackId === null)
  assert.equal(cleared.audio.revision, one.audio.revision + 1)
  assert.equal(cleared.items[0]?.id, trackId)
})

test('同一来源连续输错后暂缓后续配对，已连接设备仍能工作', async (t) => {
  const room = await startRoom(t)
  const connected = await room.member('已配对')
  const code = room.code === '000000' ? '000001' : '000000'
  const identity = { name: '待配对', kind: 'phone', code }
  for (let n = 0; n < 8; n++) assert.equal((await room.joinRequest(identity)).status, 403)
  assert.equal((await room.joinRequest({ ...identity, code: room.code })).status, 429)
  await connected.flush()
})

test('满员时保留管理员席位，不同主机实例隔离状态和凭据', async (t) => {
  const room = await startRoom(t)
  const guest = await room.member('已连接')
  for (let i = 1; i < LIMITS.members - 1; i++) await room.join('待连接' + i)
  const identity = { name: '普通设备', kind: 'tablet', code: room.code }
  assert.equal((await room.joinRequest(identity)).status, 409)
  const host = await room.member('最后席位', true)
  assert.equal(host.initial.members.length, 2)
  assert.equal((await room.joinRequest({ ...identity, host: true })).status, 409)
  guest.send({ type: 'board.post', text: '仅本房间可见' })
  await host.state((s) => s.items.length === 1)
  const other = await startRoom(t)
  const viewer = await other.member('新房间')
  assert.equal(viewer.initial.items.length, 0)
  assert.equal(viewer.initial.members.length, 1)
  assert.equal((await other.upload(guest.token, 'a', new Uint8Array([7]))).status, 401)
})

test('文件名、空内容和请求正文上限在写入房间前校验', async (t) => {
  const room = await startRoom(t)
  const member = await room.member('上传设备')
  const bytes = new Uint8Array([1])
  for (const name of [' ', '目录/文件', '目录\\文件', '第一行\n第二行', '中'.repeat(81)]) {
    assert.equal((await room.upload(member.token, name, bytes)).status, 400)
  }
  assert.equal((await room.upload(member.token, '空文件', new Uint8Array())).status, 413)
  const tooLong = await room.joinRequest({ code: room.code, name: 'x'.repeat(2048), kind: 'desktop' })
  assert.equal(tooLong.status, 413)
  assert.equal((await room.member('后来者')).initial.items.length, 0)
})

test('到达终点、断线宽限期和文件保留期后，服务端自动回收关联状态', async (t) => {
  // Change wall time only. Real HTTP, WebSocket and heartbeat timers continue normally.
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const room = await startRoom(t)
  const source = await room.member('主机', true)
  const viewer = await room.member('临时设备')
  const upload = await room.upload(source.token, '短音频.wav', silence(1), 'audio/wav')
  const { id: trackId } = fileEntry.parse(await upload.json())
  source.send({
    type: 'audio.select',
    trackId,
    durationMs: 1_000,
    revision: source.initial.audio.revision,
  })
  const selected = await source.state((s) => s.audio.trackId === trackId)
  source.send({ type: 'audio.play', revision: selected.audio.revision })
  const playing = await source.state((s) => s.audio.running)
  now = playing.audio.anchorMs + 1_001
  await room.join('终点观察者')
  const ended = await source.state((s) => !s.audio.running && s.audio.revision > playing.audio.revision)
  assert.equal(ended.audio.positionMs, ended.audio.durationMs)
  assert.equal(ended.audio.trackId, trackId)

  viewer.ws.terminate()
  await source.state((s) => s.members.every((person) => person.id !== viewer.id))
  now += LIMITS.resumeMs + 1
  await room.join('宽限期观察者')
  const ws = room.socket()
  await once(ws, 'open')
  const rejected = closeCode(ws)
  ws.send(JSON.stringify({ type: 'session.hello', version: VERSION, token: viewer.token }))
  assert.equal(await rejected, 4001)

  now += LIMITS.keepMs + 1
  const joined = await room.member('过期观察者')
  assert.equal(joined.initial.items.length, 0)
  assert.equal(joined.initial.audio.trackId, null)
  assert.ok(joined.initial.audio.revision > ended.audio.revision)
  const expired = await room.request('/api/files/' + trackId, { headers: room.auth(source.token) })
  assert.equal(expired.status, 404)
})

test('文件个数上限由房间共享，删除后释放一个可用名额', async (t) => {
  const room = await startRoom(t)
  const a = await room.member('上传端甲')
  const b = await room.member('上传端乙')
  const bytes = new Uint8Array([42])
  const file = (token: string, number: number) => room.upload(token, String(number) + '.bin', bytes)
  let first = ''
  for (let i = 0; i < LIMITS.files; i++) {
    const response = await file(i % 2 === 0 ? a.token : b.token, i)
    assert.equal(response.status, 201)
    const { id } = fileEntry.parse(await response.json())
    if (i === 0) first = id
  }
  assert.equal((await file(b.token, LIMITS.files)).status, 409)
  a.send({ type: 'board.delete', id: first })
  await b.state((s) => s.items.length === LIMITS.files - 1 && !s.items.some((item) => item.id === first))
  assert.equal((await file(b.token, LIMITS.files)).status, 201)
})

/** One gray pixel, baseline JPEG. A one-byte comment identifies each transport fixture. */
function jpeg(tag = 0) {
  const codes = '01' + '00'.repeat(15) + '00' // one Huffman code of length 1 for symbol 0
  return Buffer.from(
    'ffd8fffe0003' +
      tag.toString(16).padStart(2, '0') +
      'ffdb004300' +
      '01'.repeat(64) +
      'ffc0000b080001000101011100' +
      'ffc4002600' +
      codes +
      '10' +
      codes +
      'ffda0008010100003f003fffd9',
    'hex',
  )
}

async function startRelay(t: TestContext) {
  const room = await startRoom(t)
  const owner = await room.member('分享端')
  const host = await room.member('主机', true)
  const viewer = await room.member('观看端')
  owner.send({ type: 'screen.start', mode: 'relay' })
  const active = (s: RoomState) => s.screenOwnerId === owner.id && !!s.relayId
  const { relayId } = await owner.state(active)
  assert.ok(relayId)
  assert.equal((await host.state(active)).relayId, relayId)
  assert.equal((await viewer.state(active)).relayId, relayId)

  const path = '/api/screen/' + relayId
  const get = (after: number, token = viewer.token, id = relayId) =>
    room.request('/api/screen/' + id + '?after=' + after, { headers: room.auth(token) })
  const post = (body: Uint8Array<ArrayBuffer>, token = owner.token, mime = 'image/jpeg', id = relayId) =>
    room.request('/api/screen/' + id, {
      method: 'POST',
      headers: { ...room.auth(token), 'Content-Type': mime },
      body,
    })
  return { room, owner, host, viewer, relayId, path, get, post }
}

async function expectJpeg(response: Response, seq: number, bytes: Buffer) {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('content-type'), 'image/jpeg')
  assert.equal(response.headers.get('content-length'), String(bytes.length))
  assert.equal(response.headers.get('x-frame-seq'), String(seq))
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
}

test('屏幕中转保留最新 JPEG，多个观看端按各自序号独立取帧', async (t) => {
  const { room, owner, host, viewer, relayId, get, post } = await startRelay(t)
  assert.equal((await get(0)).status, 204)
  await viewer.refused({ type: 'screen.start', mode: 'direct' })
  await viewer.refused({
    type: 'screen.signal',
    to: owner.id,
    signal: { kind: 'watch', sessionId: '0'.repeat(24) },
  })
  assert.equal((await post(jpeg(1))).status, 204)
  await expectJpeg(await get(0, host.token), 1, jpeg(1))
  assert.equal((await get(1, host.token)).status, 204)
  assert.equal((await post(jpeg(2))).status, 204)
  assert.equal((await post(jpeg(3))).status, 204)
  await expectJpeg(await get(0), 3, jpeg(3))
  await expectJpeg(await get(1, host.token), 3, jpeg(3))
  assert.equal((await get(3)).status, 204)
  const late = await room.member('迟到端')
  assert.equal(late.initial.relayId, relayId)
  assert.deepEqual(late.initial.items, [])
  await expectJpeg(await get(0, late.token), 3, jpeg(3))
})

test('中转帧需要在线授权，非分享者不可写入，错误格式和超限帧不替换有效画面', async (t) => {
  const { room, viewer, host, owner, path, get, post } = await startRelay(t)
  assert.equal((await room.request(path)).status, 401)
  const noHeaders = { method: 'POST', body: jpeg() }
  assert.equal((await room.request(path, noHeaders)).status, 403)
  assert.equal((await room.request(path, { ...noHeaders, headers: { 'X-Nearcast': '1' } })).status, 401)
  const pending = await room.join('尚未连接')
  assert.equal((await get(0, pending.token)).status, 401)
  assert.equal((await post(jpeg(), host.token)).status, 403)
  assert.equal((await post(jpeg(), viewer.token)).status, 403)
  assert.equal((await get(-1)).status, 400)
  assert.equal((await get(1.5)).status, 400)
  assert.equal((await post(jpeg(1))).status, 204)
  assert.equal((await post(jpeg(), owner.token, 'image/png')).status, 415)
  assert.equal((await post(jpeg().subarray(0, -2))).status, 415)
  // A declared oversize is rejected before the body. With fetch on Windows,
  // racing that response by writing 512 KiB can turn a valid 413 into ECONNRESET.
  // Check the early response and the independent, streaming size limit.
  const headers = room.auth(owner.token)
  for (const declared of [true, false]) {
    const req = httpRequest(headers.Origin + path, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        ...headers,
        'Content-Type': 'image/jpeg',
        ...(declared
          ? { 'Content-Length': String(MAX_FRAME_BYTES + 1) }
          : { 'Transfer-Encoding': 'chunked' }),
      },
    })
    const pending = once(req, 'response')
    if (declared) req.flushHeaders()
    else req.end(new Uint8Array(MAX_FRAME_BYTES + 1))
    const [response] = (await pending) as [IncomingMessage]
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk)
    assert.equal(response.statusCode, 413)
    assert.equal(JSON.parse(Buffer.concat(chunks).toString()).code, 'too_large')
    req.destroy()
  }
  await expectJpeg(await get(0), 1, jpeg(1))
  const kicked = closeCode(viewer.ws)
  host.send({ type: 'room.kick', id: viewer.id })
  assert.equal(await kicked, 4003)
  assert.equal((await get(0, viewer.token)).status, 401)
})

test('主机停止、同一人重开和分享者离线都会使旧中转地址失效', async (t) => {
  const { owner, host, viewer, relayId, get, post } = await startRelay(t)
  assert.equal((await post(jpeg(1))).status, 204)
  await viewer.refused({ type: 'screen.stop' })
  host.send({ type: 'screen.stop' })
  const ended = (s: RoomState) => !s.screenOwnerId && !s.relayId
  await viewer.state(ended)
  assert.equal((await get(0)).status, 404)
  assert.equal((await post(jpeg(2))).status, 403)

  owner.send({ type: 'screen.start', mode: 'relay' })
  const nextId = (await viewer.state((s) => !!s.relayId)).relayId
  assert.ok(nextId && nextId !== relayId)
  assert.equal((await get(0)).status, 404)
  assert.equal((await post(jpeg(3))).status, 403)
  assert.equal((await get(0, viewer.token, nextId)).status, 204)
  assert.equal((await post(jpeg(4), owner.token, 'image/jpeg', nextId)).status, 204)
  await expectJpeg(await get(0, viewer.token, nextId), 1, jpeg(4))
  owner.ws.terminate()
  await viewer.state(ended)
  assert.equal((await get(0, viewer.token, nextId)).status, 404)
})

test('中转限速和过期清帧不会中断会话，恢复上传后继续递增帧号', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { room, get, post } = await startRelay(t)
  for (let i = 1; i <= 4; i++) assert.equal((await post(jpeg(i))).status, 204)
  assert.equal((await post(jpeg(5))).status, 429)
  await expectJpeg(await get(0), 4, jpeg(4))
  now += 5_001
  await room.join('触发清理')
  assert.equal((await get(0)).status, 204)
  assert.equal((await post(jpeg(6))).status, 204)
  await expectJpeg(await get(4), 5, jpeg(6))
})

test('普通操作触发限流时，分享者仍可立即结束共享并释放房间占用', async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { owner, viewer, get } = await startRelay(t)
  for (let i = 0; i < 17; i++) owner.send({ type: 'board.post', text: '消息 ' + i })
  owner.send({ type: 'board.post', text: '超出本轮额度' })
  assert.equal((await owner.waitFor('error')).code, 'rate')
  owner.send({ type: 'screen.stop' })
  await owner.state((s) => !s.screenOwnerId && !s.relayId)
  assert.equal((await get(0)).status, 404)
  viewer.send({ type: 'screen.start', mode: 'direct' })
  await owner.state((s) => s.screenOwnerId === viewer.id && !s.relayId)
})

test('上传所属连接失效后，同令牌重连不能使旧请求在新连接中提交', async (t) => {
  const room = await startRoom(t)
  const sender = await room.member('上传端')
  const observer = await room.member('旁观端')
  const headers = room.auth(sender.token)
  const signal = AbortSignal.timeout(5000)
  const upload = httpRequest(headers.Origin + '/api/files?name=old.txt', {
    method: 'POST',
    signal,
    headers: { ...headers, 'Content-Type': 'text/plain', 'Content-Length': '3', Expect: '100-continue' },
  })
  const response = once(upload, 'response', { signal })
  upload.flushHeaders()
  await once(upload, 'continue', { signal })
  upload.write('a')
  const fresh = () => room.upload(sender.token, 'new.txt', Uint8Array.of(10))
  assert.equal((await fresh()).status, 429)

  sender.ws.terminate()
  await observer.state((s) => s.members.length === 1)
  const resumed = await room.connect(sender.token)
  upload.end('bc')
  const [old] = (await response) as [IncomingMessage]
  old.resume()
  assert.equal(old.statusCode, 401)
  assert.equal((await fresh()).status, 201)
  const current = await resumed.state((s) => s.items.length > 0)
  assert.deepEqual(
    current.items.map((item) => item.kind === 'file' && item.name),
    ['new.txt'],
  )
})
