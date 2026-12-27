import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { LIMITS, fileEntry, type Command, type RoomState } from '../shared/protocol.ts'
import type { AudioTrack } from '../shared/media.ts'
import { closeCode, silence, startRoom } from './integration-fixtures.ts'

/** Keep real HTTP and sockets. Stagger upload timestamps so individual file expiry is testable. */
async function playlistRoom(t: TestContext) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const guest = await room.member('随身播放端')
  async function add(seconds: number): Promise<AudioTrack> {
    now += 100
    const response = await room.upload(host.token, seconds + '.wav', silence(seconds), 'audio/wav')
    assert.equal(response.status, 201)
    const file = fileEntry.parse(await response.json())
    return { trackId: file.id, durationMs: seconds * 1_000 }
  }
  const a = await add(2)
  const b = await add(3)
  const c = await add(5)
  const tracks = [a, b, c]
  const revision = guest.initial.audio.revision
  async function change(command: Extract<Command, { revision: number }>, sender = guest) {
    sender.send(command)
    const advanced = (s: RoomState) => s.audio.revision > command.revision
    const [one, two] = await Promise.all([host.state(advanced), guest.state(advanced)])
    assert.deepEqual(one, two)
    assert.equal(one.audio.revision, command.revision + 1)
    return one
  }
  const enqueue = () => change({ type: 'audio.enqueue', tracks, revision })
  function setTime(ms: number) {
    assert.ok(ms >= now)
    now = ms
  }
  // Joining runs the room's ordinary cleanup path. The resulting snapshot also checks late joiners.
  async function snapshotAt(ms: number) {
    setTime(ms)
    return (await room.member('迟到端')).initial
  }
  return { room, host, guest, a, b, c, tracks, revision, change, enqueue, setTime, snapshotAt }
}

test('队列重排不重置进度，手动切换和移除保留播放状态，清空队列不删除文件', async (t) => {
  const { a, b, c, tracks, host, change, enqueue } = await playlistRoom(t)
  const selected = await enqueue()
  assert.deepEqual(selected.audio.playlist, tracks)
  assert.equal(selected.audio.trackId, a.trackId)
  assert.equal(selected.audio.running, false)
  assert.equal(selected.audio.loop, 'off')
  const seek = await change(
    { type: 'audio.seek', positionMs: 900, revision: selected.audio.revision },
    host,
  )
  const order = [b, a, c]
  const reordered = await change({
    type: 'audio.reorder',
    trackIds: order.map((track) => track.trackId),
    revision: seek.audio.revision,
  })
  assert.deepEqual(reordered.audio.playlist, order)
  assert.equal(reordered.audio.trackId, a.trackId)
  assert.equal(reordered.audio.positionMs, 900)
  const paused = await change({
    type: 'audio.jump',
    trackId: b.trackId,
    revision: reordered.audio.revision,
  })
  assert.equal(paused.audio.trackId, b.trackId)
  assert.equal(paused.audio.positionMs, 0)
  assert.equal(paused.audio.running, false)
  const play = await change({ type: 'audio.play', revision: paused.audio.revision })
  const jump = await change(
    { type: 'audio.jump', trackId: a.trackId, revision: play.audio.revision },
    host,
  )
  assert.equal(jump.audio.running, true)
  assert.equal(jump.audio.trackId, a.trackId)
  assert.equal(jump.audio.durationMs, a.durationMs)
  assert.equal(jump.audio.positionMs, 0)
  const after = await change({ type: 'audio.remove', trackId: a.trackId, revision: jump.audio.revision })
  assert.deepEqual(after.audio.playlist, [b, c])
  assert.equal(after.audio.trackId, c.trackId)
  assert.equal(after.audio.running, true)
  const last = await change({ type: 'audio.remove', trackId: c.trackId, revision: after.audio.revision })
  assert.deepEqual(last.audio.playlist, [b])
  assert.equal(last.audio.trackId, b.trackId)
  assert.equal(last.audio.running, true)
  const empty = await change({ type: 'audio.remove', trackId: b.trackId, revision: last.audio.revision })
  assert.deepEqual(empty.audio.playlist, [])
  assert.equal(empty.audio.trackId, null)
  assert.equal(empty.audio.running, false)
  const readded = await change({ type: 'audio.enqueue', tracks, revision: empty.audio.revision })
  const single = await change({ type: 'audio.select', ...c, revision: readded.audio.revision })
  assert.deepEqual(single.audio.playlist, [c])
  assert.equal(single.audio.trackId, c.trackId)
  assert.equal(single.audio.running, false)
  const clear = await change({ type: 'audio.clear', revision: single.audio.revision })
  assert.deepEqual(clear.audio.playlist, [])
  assert.equal(clear.audio.trackId, null)
  assert.deepEqual(clear.items, selected.items)
})

test('多人同时编辑队列，旧版本只返回冲突且不丢失胜出端的完整排列', async (t) => {
  const { a, b, c, host, guest, room, enqueue } = await playlistRoom(t)
  const {
    audio: { revision },
  } = await enqueue()
  host.send({ type: 'audio.reorder', trackIds: [c.trackId, a.trackId, b.trackId], revision })
  guest.send({ type: 'audio.remove', trackId: b.trackId, revision })
  const advanced = (s: RoomState) => s.audio.revision > revision
  const [one, two] = await Promise.all([host.state(advanced), guest.state(advanced)])
  assert.deepEqual(one.audio, two.audio)
  assert.equal(one.audio.revision, revision + 1)
  const reordered = one.audio.playlist?.length === 3
  assert.deepEqual(one.audio.playlist, reordered ? [c, a, b] : [a, c])
  const loser = reordered ? guest : host
  const conflict = await loser.waitFor('error')
  assert.equal(conflict.code, 'revision')
  assert.equal(conflict.request, reordered ? 'audio.remove' : 'audio.reorder')
  await Promise.all([host.flush(), guest.flush()])
  assert.deepEqual((await room.member('结果核对端')).initial.audio, one.audio)
})

test('无效文件、重复曲目或不完整的排列不会部分写入队列，普通成员不能越权删除音频', async (t) => {
  const { room, host, guest, a, b, c, revision, change } = await playlistRoom(t)
  const text = await room.upload(host.token, '附件.txt', Uint8Array.of(1), 'text/plain')
  const bad = { ...b, trackId: fileEntry.parse(await text.json()).id }
  await guest.refused({ type: 'audio.enqueue', tracks: [a, bad], revision })
  await guest.refused({ type: 'audio.enqueue', tracks: [a, { ...b, trackId: guest.id }], revision })
  await guest.refused({ type: 'audio.enqueue', tracks: [a, a], revision })
  const selected = await change({ type: 'audio.enqueue', tracks: [a, b], revision })
  const next = selected.audio.revision
  await guest.refused({ type: 'audio.enqueue', tracks: [c, a], revision: next })
  await guest.refused({ type: 'audio.jump', trackId: c.trackId, revision: next })
  await guest.refused({ type: 'audio.remove', trackId: c.trackId, revision: next })
  for (const trackIds of [[a.trackId], [b.trackId, b.trackId], [a.trackId, c.trackId]]) {
    await guest.refused({ type: 'audio.reorder', trackIds, revision: next })
  }
  await guest.refused({ type: 'board.delete', id: b.trackId })
  await guest.refused({ type: 'board.clear' })
  const fresh = (await room.member('核对端')).initial
  assert.deepEqual(fresh.audio, selected.audio)
  assert.deepEqual(fresh.items, selected.items)
})

test('同一设备可连续上传满额曲目，批量入队与就绪上报不耗尽播放控制额度', async (t) => {
  const { room, host, guest, revision, tracks, change } = await playlistRoom(t)
  const clips = [...tracks]
  const bytes = silence(1)
  while (clips.length < LIMITS.files) {
    const file = await room.upload(host.token, clips.length + '-clip.wav', bytes, 'audio/wav')
    assert.equal(file.status, 201)
    clips.push({ trackId: fileEntry.parse(await file.json()).id, durationMs: 1_000 })
  }
  const all = await change({ type: 'audio.enqueue', tracks: clips, revision }, host)
  assert.deepEqual(all.audio.playlist, clips)
  const reverse = clips.toReversed()
  const reordered = await change(
    {
      type: 'audio.reorder',
      trackIds: reverse.map((track) => track.trackId),
      revision: all.audio.revision,
    },
    host,
  )
  assert.deepEqual(reordered.audio.playlist, reverse)
  assert.equal(reordered.audio.trackId, all.audio.trackId)
  for (let i = 0; i < 12; i++) {
    host.send({ type: 'audio.status', listening: i % 2 === 0, readyFor: all.audio.trackId })
  }
  host.send({ type: 'audio.status', listening: true, readyFor: all.audio.trackId })
  assert.equal((await host.waitFor('error')).code, 'rate')
  await host.flush()
  const play = await change({ type: 'audio.play', revision: reordered.audio.revision }, host)
  assert.ok(play.audio.running)
  await guest.flush()
})

test('空列表拒绝无目标的控制，清空后延迟到达的就绪上报不得恢复旧曲目', async (t) => {
  const { host, guest, a, b, revision, enqueue, change } = await playlistRoom(t)
  guest.ws.send(JSON.stringify({ type: 'audio.enqueue', tracks: [], revision }))
  assert.equal((await guest.waitFor('error')).code, 'invalid')
  await guest.refused({ type: 'audio.play', revision })
  await guest.refused({ type: 'audio.pause', revision })
  await guest.refused({ type: 'audio.seek', positionMs: 1, revision })
  await guest.refused({ type: 'audio.loop', mode: 'all', revision })
  await guest.refused({ type: 'audio.jump', trackId: a.trackId, revision })
  await guest.refused({ type: 'audio.remove', trackId: a.trackId, revision })
  await guest.refused({ type: 'audio.reorder', trackIds: [a.trackId], revision })
  const list = await enqueue()
  const empty = await change({ type: 'audio.clear', revision: list.audio.revision })
  guest.send({ type: 'audio.status', listening: true, readyFor: a.trackId, nextReadyFor: b.trackId })
  const observed = await host.state((s) =>
    s.members.some((member) => member.id === guest.id && member.listening),
  )
  assert.deepEqual(observed.audio, empty.audio)
  assert.deepEqual(observed.audio.playlist, [])
  assert.ok(observed.members.every((member) => member.readyFor === null && member.nextReadyFor === null))
})

test('毫秒级短曲跳过五十万轮后仍在准确边界切换，取消循环后停在末曲', async (t) => {
  const { room, host, revision, change, snapshotAt } = await playlistRoom(t)
  async function short(ms: number) {
    const response = await room.upload(host.token, ms + 'ms.wav', silence(ms / 1000), 'audio/wav')
    assert.equal(response.status, 201)
    return { trackId: fileEntry.parse(await response.json()).id, durationMs: ms }
  }
  const first = await short(1)
  const second = await short(2)
  const list = await change({ type: 'audio.enqueue', tracks: [first, second], revision })
  const repeat = await change({ type: 'audio.loop', mode: 'all', revision: list.audio.revision })
  const play = await change({ type: 'audio.play', revision: repeat.audio.revision })
  const boundary = play.audio.anchorMs + 500_000 * 3 + 1
  const jumped = await snapshotAt(boundary)
  assert.equal(jumped.audio.trackId, second.trackId)
  assert.equal(jumped.audio.anchorMs, boundary)
  assert.equal(jumped.audio.revision, play.audio.revision + 1)
  const wrapped = await snapshotAt(boundary + 2)
  assert.equal(wrapped.audio.trackId, first.trackId)
  assert.equal(wrapped.audio.anchorMs, boundary + 2)
  await change({ type: 'audio.loop', mode: 'off', revision: wrapped.audio.revision })
  const stopped = await snapshotAt(boundary + 200)
  assert.equal(stopped.audio.running, false)
  assert.equal(stopped.audio.trackId, second.trackId)
  assert.equal(stopped.audio.positionMs, second.durationMs)
  assert.deepEqual((await snapshotAt(boundary + 400)).audio, stopped.audio)
})

test('屏幕观看协商跨越同播切歌后仍有效，停止观看和共享不改变播放锚点', async (t) => {
  const { host, guest, a, b, enqueue, change, snapshotAt } = await playlistRoom(t)
  const list = await enqueue()
  host.send({ type: 'screen.start', mode: 'direct' })
  const active = await guest.state((s) => s.screenOwnerId === host.id)
  assert.deepEqual(active.audio, list.audio)
  const sessionId = 'd'.repeat(24)
  guest.send({ type: 'screen.signal', to: host.id, signal: { kind: 'watch', sessionId } })
  const watch = await host.waitFor('screen.signal')
  assert.equal(watch.from, guest.id)
  const play = await change({ type: 'audio.play', revision: list.audio.revision })
  const late = await snapshotAt(play.audio.anchorMs + a.durationMs + 100)
  assert.equal(late.screenOwnerId, host.id)
  assert.equal(late.audio.trackId, b.trackId)
  const offer = { kind: 'offer', sessionId, sdp: 'v=0\r\n' } as const
  host.send({ type: 'screen.signal', to: guest.id, signal: offer })
  assert.deepEqual((await guest.waitFor('screen.signal')).signal, offer)
  guest.send({ type: 'screen.signal', to: host.id, signal: { kind: 'leave', sessionId } })
  assert.equal((await host.waitFor('screen.signal')).signal.kind, 'leave')
  host.send({ type: 'screen.stop' })
  const stopped = await guest.state((s) => s.screenOwnerId === null)
  assert.deepEqual(stopped.audio, late.audio)
})

test('播放中追加和排序保留原锚点，主机定时器晚触发仍按剩余时长切换，两端与迟到端一致', async (t) => {
  const { room, host, guest, a, b, c, revision, change, setTime, snapshotAt } = await playlistRoom(t)
  const list = await change({ type: 'audio.enqueue', tracks: [a, b], revision })
  const seek = await change({ type: 'audio.seek', positionMs: 750, revision: list.audio.revision })
  const play = await change({ type: 'audio.play', revision: seek.audio.revision }, host)
  const start = play.audio.anchorMs
  const boundary = start + a.durationMs - 750
  setTime(start + 200)
  const append = await change({ type: 'audio.enqueue', tracks: [c], revision: play.audio.revision })
  assert.deepEqual(append.audio.playlist, [a, b, c])
  const order = await change({
    type: 'audio.reorder',
    trackIds: [c.trackId, a.trackId, b.trackId],
    revision: append.audio.revision,
  })
  for (const { audio } of [append, order]) {
    assert.equal(audio.trackId, a.trackId)
    assert.equal(audio.running, true)
    assert.equal(audio.anchorMs, start)
    assert.equal(audio.positionMs, 750)
  }
  assert.deepEqual((await snapshotAt(boundary - 1)).audio, order.audio)
  // No HTTP request or WebSocket command here. Both peers must receive the scheduled broadcast.
  setTime(boundary + 375)
  const moved = (s: RoomState) => s.audio.trackId === b.trackId
  const [one, two] = await Promise.all([host.state(moved), guest.state(moved)])
  assert.deepEqual(one.audio, two.audio)
  assert.equal(one.audio.anchorMs, boundary)
  assert.equal(one.audio.positionMs, 0)
  assert.equal(one.audio.running, true)
  assert.equal(one.audio.durationMs, b.durationMs)
  assert.equal(one.audio.revision, order.audio.revision + 1)
  assert.deepEqual((await room.member('中途播放端')).initial.audio, one.audio)
  const end = await snapshotAt(boundary + b.durationMs)
  assert.equal(end.audio.trackId, b.trackId)
  assert.equal(end.audio.positionMs, b.durationMs)
  assert.equal(end.audio.running, false)
  assert.deepEqual((await snapshotAt(boundary + b.durationMs + 100)).audio, end.audio)
})

test('主机迟到多个循环时跳过已结束歌曲，列表循环和单曲循环都沿用原时间基准', async (t) => {
  const { host, guest, c, change, enqueue, snapshotAt } = await playlistRoom(t)
  const list = await enqueue()
  const repeat = await change({ type: 'audio.loop', mode: 'all', revision: list.audio.revision })
  const play = await change({ type: 'audio.play', revision: repeat.audio.revision })
  // 2s + 3s + 5s, starting the third track in cycle 101.
  const expected = play.audio.anchorMs + 100 * 10_000 + 5_000
  const late = await snapshotAt(expected + 280)
  assert.equal(late.audio.anchorMs, expected)
  assert.equal(late.audio.trackId, c.trackId)
  assert.equal(late.audio.positionMs, 0)
  assert.equal(late.audio.running, true)
  assert.equal(late.audio.loop, 'all')
  for (const peer of [host, guest]) {
    const room = await peer.state((s) => s.audio.revision > play.audio.revision)
    assert.deepEqual(room.audio, late.audio)
  }
  const one = await change({ type: 'audio.loop', mode: 'one', revision: late.audio.revision }, host)
  assert.equal(one.audio.anchorMs, expected)
  const next = expected + 7 * c.durationMs
  const repeated = await snapshotAt(next + 421)
  assert.equal(repeated.audio.anchorMs, next)
  assert.equal(repeated.audio.trackId, c.trackId)
  assert.equal(repeated.audio.running, true)
  assert.equal(repeated.audio.loop, 'one')
  const once = await change({ type: 'audio.loop', mode: 'off', revision: repeated.audio.revision })
  assert.equal(once.audio.anchorMs, next)
  const end = await snapshotAt(next + c.durationMs)
  assert.equal(end.audio.running, false)
  assert.equal(end.audio.positionMs, c.durationMs)
})

test('播放越过切歌点后才完成握手的设备，首个快照即包含正在播放的曲目', async (t) => {
  const { room, a, b, enqueue, change, setTime } = await playlistRoom(t)
  const list = await enqueue()
  const play = await change({ type: 'audio.play', revision: list.audio.revision })
  const pending = await room.join('握手较慢的播放端')
  const boundary = play.audio.anchorMs + a.durationMs
  setTime(boundary + 110)
  const { initial } = await room.connect(pending.token)
  assert.equal(initial.audio.trackId, b.trackId)
  assert.equal(initial.audio.anchorMs, boundary)
  assert.equal(initial.audio.running, true)
})

test('播放跨过两首后删除上一首文件，保留当前曲目和原计划锚点', async (t) => {
  const { host, guest, a, b, c, enqueue, change, setTime } = await playlistRoom(t)
  const list = await enqueue()
  const play = await change({ type: 'audio.play', revision: list.audio.revision })
  const boundary = play.audio.anchorMs + a.durationMs + b.durationMs
  setTime(boundary + 200)
  host.send({ type: 'board.delete', id: a.trackId })
  const after = await guest.state(
    (s) => s.audio.revision > play.audio.revision && !s.items.some((item) => item.id === a.trackId),
  )
  assert.deepEqual(after.audio.playlist, [b, c])
  assert.equal(after.audio.trackId, c.trackId)
  assert.equal(after.audio.anchorMs, boundary)
  assert.equal(after.audio.running, true)
})

test('迟到的旧版暂停命令不能暂停新曲，列表循环删除末曲时回到首曲', async (t) => {
  const { host, guest, a, b, c, enqueue, change, setTime } = await playlistRoom(t)
  const list = await enqueue()
  const repeat = await change({ type: 'audio.loop', mode: 'all', revision: list.audio.revision })
  const play = await change({ type: 'audio.play', revision: repeat.audio.revision })
  const boundary = play.audio.anchorMs + a.durationMs + b.durationMs
  setTime(boundary + 1)
  guest.send({ type: 'audio.pause', revision: play.audio.revision })
  const error = await guest.waitFor('error')
  assert.equal(error.code, 'revision')
  const natural = await host.state((s) => s.audio.trackId === c.trackId)
  assert.equal(natural.audio.anchorMs, boundary)
  assert.equal(natural.audio.running, true)
  const wrap = await change({
    type: 'audio.remove',
    trackId: c.trackId,
    revision: natural.audio.revision,
  })
  assert.deepEqual(wrap.audio.playlist, [a, b])
  assert.equal(wrap.audio.trackId, a.trackId)
  assert.equal(wrap.audio.running, true)
})

test('仅接受当前和下一首的就绪状态，重排撤销旧预载，切歌只提升已就绪设备', async (t) => {
  const { host, guest, a, b, c, enqueue, change, snapshotAt } = await playlistRoom(t)
  const { audio } = await enqueue()
  const listener = (s: RoomState) => s.members.find((member) => member.id === guest.id)!
  const status = { type: 'audio.status', listening: true, readyFor: a.trackId } as const
  guest.send({ ...status, nextReadyFor: c.trackId })
  const wrong = await host.state((s) => listener(s).readyFor === a.trackId)
  assert.equal(listener(wrong).nextReadyFor, null)
  guest.send({ ...status, nextReadyFor: b.trackId })
  const ready = await host.state((s) => listener(s).nextReadyFor === b.trackId)
  assert.equal(ready.audio.revision, audio.revision)
  host.send(status)
  await guest.state((s) =>
    s.members.some((member) => member.id === host.id && member.readyFor === a.trackId),
  )
  const order = await change({
    type: 'audio.reorder',
    trackIds: [a.trackId, c.trackId, b.trackId],
    revision: audio.revision,
  })
  assert.equal(listener(order).readyFor, a.trackId)
  assert.equal(listener(order).nextReadyFor, null)
  guest.send({ ...status, readyFor: b.trackId, nextReadyFor: c.trackId })
  const stale = await host.state((s) => listener(s).readyFor === null)
  assert.equal(listener(stale).nextReadyFor, null)
  guest.send({ ...status, nextReadyFor: c.trackId })
  await host.state((s) => listener(s).nextReadyFor === c.trackId)
  const play = await change({ type: 'audio.play', revision: order.audio.revision })
  const switched = await snapshotAt(play.audio.anchorMs + a.durationMs)
  assert.equal(switched.audio.trackId, c.trackId)
  assert.equal(listener(switched).readyFor, c.trackId)
  assert.equal(listener(switched).nextReadyFor, null)
  assert.equal(switched.members.find((member) => member.id === host.id)?.readyFor, null)
  guest.send({ type: 'audio.status', listening: false, readyFor: c.trackId, nextReadyFor: b.trackId })
  const silent = await host.state((s) => s.audio.trackId === c.trackId && !listener(s).listening)
  assert.equal(listener(silent).readyFor, null)
  assert.equal(listener(silent).nextReadyFor, null)
})

test('切歌前发送的预载确认跨过边界才送达，不能撤销已提升到当前曲目的就绪状态', async (t) => {
  const { room, host, guest, a, b, enqueue, change, setTime } = await playlistRoom(t)
  const selected = await enqueue()
  const status = {
    type: 'audio.status',
    listening: true,
    readyFor: a.trackId,
    nextReadyFor: b.trackId,
  } as const
  guest.send(status)
  await host.state((s) => s.members.some((member) => member.nextReadyFor === b.trackId))
  const play = await change({ type: 'audio.play', revision: selected.audio.revision })
  setTime(play.audio.anchorMs + a.durationMs + 1)
  // A retry based on the previous snapshot arrives just as the room advances.
  guest.send(status)
  await guest.flush()
  const { initial } = await room.member('状态核对端')
  const listener = initial.members.find((member) => member.id === guest.id)
  assert.equal(initial.audio.trackId, b.trackId)
  assert.equal(listener?.readyFor, b.trackId)
  assert.equal(listener?.nextReadyFor, null)
  guest.send({ ...status, listening: false })
  const disabled = await host.state(
    (s) => s.audio.trackId === b.trackId && s.members.some((m) => m.id === guest.id && !m.listening),
  )
  assert.equal(disabled.members.find((m) => m.id === guest.id)?.readyFor, null)
})

test('离线重连和主动退出清除设备就绪状态，房间保留正在播放的队列与锚点', async (t) => {
  const { room, host, guest, a, b, enqueue, change } = await playlistRoom(t)
  const list = await enqueue()
  const play = await change({ type: 'audio.play', revision: list.audio.revision })
  const status = {
    type: 'audio.status',
    listening: true,
    readyFor: a.trackId,
    nextReadyFor: b.trackId,
  } as const
  const prepared = (s: RoomState) =>
    s.members.some((member) => member.id === guest.id && member.nextReadyFor === b.trackId)
  guest.send(status)
  await host.state(prepared)
  guest.ws.terminate()
  const alone = await host.state((s) => s.members.length === 1)
  assert.deepEqual(alone.audio, play.audio)
  const fresh = await room.connect(guest.token)
  const rejoined = fresh.initial.members.find((member) => member.id === guest.id)
  assert.ok(rejoined)
  assert.equal(rejoined.listening, false)
  assert.equal(rejoined.readyFor, null)
  assert.equal(rejoined.nextReadyFor, null)
  assert.deepEqual(fresh.initial.audio, play.audio)
  fresh.send(status)
  await host.state(prepared)
  const closed = closeCode(fresh.ws)
  fresh.send({ type: 'session.leave' })
  assert.equal(await closed, 1000)
  const after = await host.state((s) => s.members.length === 1)
  assert.deepEqual(after.audio, play.audio)
  assert.equal(
    (await room.request('/api/files/' + b.trackId, { headers: room.auth(guest.token) })).status,
    401,
  )
})

test('移除预载文件、当前曲目和全部内容后不留悬空引用，失效文件无法重新入队', async (t) => {
  const { room, host, guest, a, b, c, enqueue, change } = await playlistRoom(t)
  const list = await enqueue()
  const status = {
    type: 'audio.status',
    listening: true,
    readyFor: a.trackId,
    nextReadyFor: b.trackId,
  } as const
  guest.send(status)
  await host.state((s) => s.members.some((member) => member.nextReadyFor === b.trackId))
  const play = await change({ type: 'audio.play', revision: list.audio.revision }, host)
  host.send({ type: 'board.delete', id: b.trackId })
  const trimmed = await guest.state((s) => s.audio.revision > play.audio.revision)
  assert.deepEqual(trimmed.audio.playlist, [a, c])
  assert.equal(trimmed.audio.trackId, a.trackId)
  assert.equal(trimmed.audio.anchorMs, play.audio.anchorMs)
  assert.equal(trimmed.members.find((member) => member.id === guest.id)?.readyFor, a.trackId)
  assert.ok(trimmed.members.every((member) => member.nextReadyFor === null))
  const missing = await room.request('/api/files/' + b.trackId, { headers: room.auth(guest.token) })
  assert.equal(missing.status, 404)
  await guest.refused({ type: 'audio.enqueue', tracks: [b], revision: trimmed.audio.revision })
  host.send({ type: 'board.delete', id: a.trackId })
  const replacement = await guest.state((s) => s.audio.trackId === c.trackId)
  assert.deepEqual(replacement.audio.playlist, [c])
  assert.equal(replacement.audio.running, true)
  assert.equal(replacement.audio.positionMs, 0)
  assert.ok(replacement.members.every((member) => !member.readyFor && !member.nextReadyFor))
  host.send({ type: 'board.clear' })
  const reset = await guest.state((s) => s.items.length === 0)
  assert.equal(reset.audio.trackId, null)
  assert.equal(reset.audio.running, false)
  assert.deepEqual(reset.audio.playlist, [])
})

test('曲目按各自上传时间到期，清除预载时保留仍有效的当前曲目，末曲过期时重置', async (t) => {
  const { host, guest, a, b, c, tracks, revision, change, snapshotAt } = await playlistRoom(t)
  const list = await change({ type: 'audio.enqueue', tracks: [b, a, c], revision })
  const expiry = (track: AudioTrack) =>
    list.items.find((item) => item.id === track.trackId)!.createdAt + LIMITS.keepMs
  guest.send({ type: 'audio.status', listening: true, readyFor: b.trackId, nextReadyFor: a.trackId })
  await host.state((s) => s.members.some((member) => member.nextReadyFor === a.trackId))
  const first = await snapshotAt(expiry(a))
  assert.equal(first.audio.trackId, b.trackId)
  assert.deepEqual(first.audio.playlist, [b, c])
  assert.ok(first.members.every((member) => member.nextReadyFor === null))
  assert.equal(first.members.find((member) => member.id === guest.id)?.readyFor, b.trackId)
  const second = await snapshotAt(expiry(b))
  assert.equal(second.audio.trackId, c.trackId)
  assert.deepEqual(second.audio.playlist, [c])
  assert.equal(second.audio.running, false)
  const final = await snapshotAt(expiry(c))
  assert.equal(final.items.length, 0)
  assert.equal(final.audio.trackId, null)
  assert.deepEqual(final.audio.playlist, [])
  assert.ok(final.members.every((member) => member.readyFor === null && member.nextReadyFor === null))
  assert.ok(final.audio.revision >= list.audio.revision + tracks.length)
})
