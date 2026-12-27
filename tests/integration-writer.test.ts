import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Nearcast } from '../client/controller.ts'
import { browserPlatform } from '../client/platform.ts'
import { fileEntry, type Command } from '../shared/protocol.ts'
import { silence, startRoom } from './integration-fixtures.ts'

/** Real room and controller. Substitute only browser facilities and the duration probe. */
async function writingClient(t: TestContext) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const room = await startRoom(t)
  const host = await room.member('文件分享者', true)
  async function track(seconds: number) {
    const result = await room.upload(host.token, seconds + '.wav', silence(seconds), 'audio/wav')
    assert.equal(result.status, 201)
    return fileEntry.parse(await result.json())
  }
  const a = await track(2)
  const b = await track(3)
  const c = await track(4)
  const saved = ['window', 'location'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  const timers = {
    setTimeout(callback: () => void, ms: number) {
      return setTimeout(callback, ms).unref()
    },
    setInterval(callback: () => void, ms: number) {
      return setInterval(callback, ms).unref()
    },
  }
  Object.defineProperties(globalThis, {
    location: { configurable: true, value: { href: room.auth(host.token).Origin + '/?join' } },
    window: { configurable: true, value: timers },
  })
  const probes: number[] = []
  let decoding = 0
  const client = new Nearcast({
    ...browserPlatform,
    socket: () => room.socket() as unknown as WebSocket,
    files: {
      ...browserPlatform.files,
      join: ({ name, code }) => room.join(name, false, code),
      download: async (token, id, signal) => {
        const file = await room.request('/api/files/' + id, { headers: room.auth(token), signal })
        assert.equal(file.status, 200)
        return file.arrayBuffer()
      },
      upload: async (token, file) => {
        const response = await room.upload(
          token,
          file.name,
          new Uint8Array(await file.arrayBuffer()),
          file.type,
        )
        assert.equal(response.status, 201)
        return fileEntry.parse(await response.json())
      },
    },
    async probeDuration(file) {
      assert.equal(++decoding, 1, '本机应串行检查待入队文件')
      const duration = new DataView(await file.arrayBuffer()).getUint32(40, true) / 8
      probes.push(duration)
      decoding--
      return duration
    },
  })
  t.after(() => {
    client.dispose()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  function waitForRevision(atLeast: number) {
    return new Promise<void>((resolve, reject) => {
      const check = () => {
        if ((client.snapshot().room?.audio.revision ?? -1) < atLeast) return
        clearTimeout(timeout)
        unsubscribe()
        resolve()
      }
      const unsubscribe = client.subscribe(check)
      const timeout = setTimeout(() => {
        unsubscribe()
        reject(new Error('未收到房间状态'))
      }, 4000)
      check()
    })
  }
  await client.join('列表编辑端', room.code)
  await waitForRevision(0)
  const send = client.send.bind(client)
  const commands: Extract<Command, { type: 'audio.enqueue' }>[] = []
  t.mock.method(client, 'send', (command: Command) => {
    if (command.type === 'audio.enqueue') commands.push(command)
    return send(command)
  })
  const setTime = (ms: number) => {
    now = ms
  }
  return { room, host, a, b, c, client, probes, commands, waitForRevision, setTime, timers }
}

test('同一终端快速点选、重复点选和批量上传串行入队，两端看到相同的曲目顺序', async (t) => {
  const { client, host, a, b, c, probes, commands } = await writingClient(t)
  const batch = [5, 6].map(
    (seconds) => new File([silence(seconds)], seconds + '.wav', { type: 'audio/wav' }),
  )
  await Promise.all([
    client.chooseTrack(a),
    client.chooseTrack(b),
    client.chooseTrack(b),
    client.enqueueFiles(batch),
    client.chooseTrack(c),
    ...Array.from({ length: 12 }, () => client.chooseTrack(a)),
  ])
  const remote = await host.state((s) => s.audio.playlist?.length === 5)
  assert.deepEqual(client.snapshot().room?.audio, remote.audio)
  assert.deepEqual(probes, [2_000, 3_000, 5_000, 6_000, 4_000])
  assert.deepEqual(
    commands.map((cmd) => cmd.revision),
    [0, 1, 2, 3],
  )
  assert.deepEqual(
    commands.map((cmd) => cmd.requestId),
    [1, 2, 3, 4],
  )
  assert.deepEqual(
    commands.map((cmd) => cmd.tracks.length),
    [1, 1, 2, 1],
  )
  assert.deepEqual(
    remote.audio.playlist?.map((track) => track.durationMs),
    probes,
  )
  assert.equal(remote.audio.running, false)
  assert.equal(client.snapshot().task, undefined)
})

test('入队命令跨过自然切歌边界，冲突后下一次操作采用主机最新版本', async (t) => {
  const { client, host, a, b, c, setTime, commands, waitForRevision } = await writingClient(t)
  host.send({
    type: 'audio.enqueue',
    tracks: [
      { trackId: a.id, durationMs: 2000 },
      { trackId: b.id, durationMs: 3000 },
    ],
    revision: 0,
  })
  await waitForRevision(1)
  host.send({ type: 'audio.play', revision: 1 })
  await waitForRevision(2)
  const boundary = client.snapshot().room!.audio.anchorMs + 2_000
  const send = client.send.bind(client)
  t.mock.method(client, 'send', (command: Command) => {
    if (command.type === 'audio.enqueue') setTime(boundary + 1)
    return send(command)
  })
  const [first, repeated] = await Promise.allSettled([client.chooseTrack(c), client.chooseTrack(c)])
  if (first.status === 'rejected') assert.match(first.reason.message, /其他设备|最新/)
  assert.equal(repeated.status, 'fulfilled')
  assert.deepEqual(
    commands.map((command) => command.revision),
    [2, 3],
  )
  const current = await host.state((s) => s.audio.playlist?.length === 3)
  assert.equal(current.audio.anchorMs, boundary)
  assert.equal(current.audio.trackId, b.id)
  assert.deepEqual(
    current.audio.playlist?.map((track) => track.trackId),
    [a.id, b.id, c.id],
  )
  assert.deepEqual(client.snapshot().room?.audio, current.audio)
})

async function delayedRejection(t: TestContext, sameFile: boolean) {
  const { client, host, a, b, c, timers, waitForRevision } = await writingClient(t)
  const schedule = timers.setTimeout.bind(timers)
  const deadline = new Promise<() => void>((resolve) => {
    t.mock.method(timers, 'setTimeout', (callback: () => void, ms: number) => {
      if (ms === 10_000) resolve(callback)
      return schedule(callback, ms)
    })
  })
  const send = client.send.bind(client)
  let delayed: Extract<Command, { type: 'audio.enqueue' }> | undefined
  let released = false
  t.mock.method(client, 'send', (command: Command) => {
    if (command.type === 'audio.enqueue' && !released) {
      if (!delayed) {
        delayed = command
        return true
      }
      // The first frame finally arrives immediately before the second one on the same connection.
      released = true
      assert.ok(command.requestId && delayed.requestId && command.requestId > delayed.requestId)
      send(delayed)
    }
    return send(command)
  })
  const edits = Promise.allSettled([client.chooseTrack(a), client.chooseTrack(b)])
  const expire = await deadline
  const other = sameFile ? a : c
  host.send({
    type: 'audio.enqueue',
    revision: 0,
    tracks: [{ trackId: other.id, durationMs: sameFile ? 2000 : 4000 }],
  })
  await waitForRevision(1)
  if (!sameFile) expire()
  const [expired, appended] = await edits
  await waitForRevision(2)
  if (sameFile) assert.equal(expired.status, 'fulfilled')
  else {
    assert.equal(expired.status, 'rejected')
    assert.match(expired.reason.message, /确认/)
  }
  assert.deepEqual(
    client.snapshot().room?.audio.playlist?.map((track) => track.trackId),
    [other.id, b.id],
  )
  assert.equal(appended.status, 'fulfilled')
  assert.equal(client.snapshot().toast, undefined)
}

test('上一笔入队超时后迟到的拒绝不能被当作下一笔已成功入队的错误', { timeout: 5000 }, (t) =>
  delayedRejection(t, false),
)

test('另一个成员先加入同一文件，原请求的冲突不能打断后续添加', { timeout: 5000 }, (t) =>
  delayedRejection(t, true),
)

test('退出取消已发送和排队中的添加，重新加入后不提交旧请求', { timeout: 5000 }, async (t) => {
  const { client, host, room, a, b, c, probes, waitForRevision } = await writingClient(t)
  const send = client.send.bind(client)
  const waiting = new Promise<void>((resolve) => {
    t.mock.method(client, 'send', (command: Command) => {
      if (command.type === 'audio.enqueue' && command.tracks[0]?.trackId === a.id) {
        resolve()
        return true
      }
      return send(command)
    })
  })
  const edits = Promise.allSettled([client.chooseTrack(a), client.chooseTrack(b)])
  await waiting
  client.leave()
  for (const result of await edits) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.name, 'AbortError')
  }
  await client.join('重连后的设备', room.code)
  await waitForRevision(0)
  await client.chooseTrack(c)
  const current = await host.state((s) => s.audio.revision > 0)
  assert.deepEqual(
    current.audio.playlist?.map((track) => track.trackId),
    [c.id],
  )
  assert.deepEqual(probes, [2000, 4000])
})
