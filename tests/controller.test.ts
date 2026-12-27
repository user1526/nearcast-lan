import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Nearcast } from '../client/controller.ts'
import { browserPlatform, type Platform } from '../client/platform.ts'
import { stopped } from '../server/timeline.ts'
import { VERSION, type Command, type ServerEvent, type ServerInfo } from '../shared/protocol.ts'

async function connected(t: TestContext, adapters: Partial<Platform> = {}) {
  const id = '18251064-5206-4668-836e-9e33f84a739c'
  const info: ServerInfo = {
    version: VERSION,
    local: true,
    code: '042713',
    lan: false,
    locked: false,
    addresses: [],
    tls: false,
  }
  const sent: Command[] = []
  const transfer = { ...browserPlatform.files }
  const socket = {
    readyState: WebSocket.OPEN,
    send(raw: string) {
      sent.push(JSON.parse(raw))
    },
    close() {},
  } as unknown as WebSocket
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  for (const [key, value] of [
    ['window', globalThis],
    ['location', { href: 'http://127.0.0.1:4777/' }],
  ] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const client = new Nearcast({
    ...browserPlatform,
    socket: () => socket,
    files: Object.assign(transfer, {
      info: async () => ({ ...info }),
      join: async () => ({ id, token: 'x'.repeat(43) }),
    }),
    audioContext: () =>
      ({
        state: 'running',
        createGain: () => ({ gain: { value: 0 }, connect() {}, disconnect() {} }),
        close: async () => {},
      }) as unknown as AudioContext,
    ...adapters,
  })
  t.after(() => client.dispose())
  await client.start(false)
  const receive = (event: ServerEvent) =>
    socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event) }))
  receive({
    type: 'room.state',
    room: {
      members: [{ id, name: '本机', kind: 'desktop', host: true, listening: false, readyFor: null }],
      items: [],
      audio: stopped(),
      locked: false,
      relayId: null,
      screenOwnerId: null,
    },
  })
  const listening = () =>
    sent.filter((event) => event.type === 'audio.status').map((event) => event.listening)
  assert.equal(client.snapshot().phase, 'online')
  return { client, receive, listening, sent, transfer, socket }
}

test('从后台唤醒只探测一次，匹配的回复会取消重连', async (t) => {
  const { client, sent, receive } = await connected(t)
  const before = sent.length
  client.wake()
  client.wake()
  assert.equal(sent.length, before + 1)
  const ping = sent.at(-1)
  assert.ok(ping?.type === 'clock.ping')
  const now = Date.now()
  receive({ type: 'clock.pong', sentAt: ping.sentAt, receivedAtServer: now, sentAtServer: now })
  t.mock.timers.tick(6000)
  assert.equal(client.snapshot().phase, 'online')
})

test('半开连接唤醒后重新握手，旧对时和过期回调不能覆盖新会话', async (t) => {
  const { client, receive, sent, socket } = await connected(t)
  const close = t.mock.method(socket, 'close')
  client.wake()
  receive({ type: 'clock.pong', sentAt: 10, receivedAtServer: 12, sentAtServer: 14 })
  t.mock.timers.tick(5499)
  assert.equal(client.snapshot().phase, 'online')
  t.mock.timers.tick(1)
  assert.equal(close.mock.callCount(), 1)
  assert.equal(client.snapshot().phase, 'reconnecting')
  socket.onopen?.(new Event('open'))
  assert.equal(sent.at(-1)?.type as string, 'session.hello')
  receive({ type: 'room.state', room: client.snapshot().room! })
  assert.equal(client.snapshot().phase, 'online')
  client.wake()
  client.leave()
  t.mock.timers.tick(30000)
  assert.equal(close.mock.callCount(), 2)
  assert.equal(client.snapshot().phase, 'join')
})

test('换码通知先于旧 HTTP 响应返回时保留最新配对码', async (t) => {
  const { client, receive } = await connected(t)
  const pending = client.refreshInfo()
  receive({ type: 'room.code', code: '526404' })
  await pending
  assert.equal(client.snapshot().info?.code, '526404')
})

test('未等到服务器快照时快速加入和退出同播，仍按最后一次操作通知其他设备', async (t) => {
  const { client, listening } = await connected(t)
  await client.player.enable()
  client.player.disable()
  assert.deepEqual(listening(), [true, false])
})

test('同播状态更新遇到限流时重新报告，断开连接后取消重试', async (t) => {
  const { client, listening, receive } = await connected(t)
  await client.player.enable()
  const error = { type: 'error', request: 'audio.status', code: 'rate', message: '请稍后重试' } as const
  receive(error)
  t.mock.timers.tick(999)
  assert.deepEqual(listening(), [true])
  t.mock.timers.tick(1)
  assert.deepEqual(listening(), [true, true])
  receive(error)
  client.leave()
  t.mock.timers.tick(2000)
  assert.deepEqual(listening(), [true, true])
})

test('通过平台接口替换画面中转、播放器与直连工厂，销毁后不再重连', async (t) => {
  const events: string[] = []
  const relayId = 'bb4a88e6-e635-403c-a4d9-2aceb62b1f9e'
  const { client, receive, sent } = await connected(t, {
    createScreen(options) {
      events.push('screen')
      return browserPlatform.createScreen(options)
    },
    createPlayer(options) {
      events.push('player')
      return browserPlatform.createPlayer(options)
    },
    createRelay(options) {
      events.push('relay')
      return {
        publish() {
          assert.fail('未授权采集')
        },
        watch(id) {
          assert.equal(id, relayId)
          assert.ok(options.token())
          events.push('watch')
          options.onFrame('blob:本机画面')
        },
        stop() {
          events.push('stop')
        },
        dispose() {
          events.push('dispose')
        },
      }
    },
  })
  const owner = {
    id: 'a04e3177-af19-418b-98e1-342d29229dba',
    name: '另一台设备',
    host: false,
    kind: 'desktop',
    listening: false,
    readyFor: null,
  } as const
  const room = client.snapshot().room!
  receive({
    type: 'room.state',
    room: { ...room, screenOwnerId: owner.id, members: [...room.members, owner], relayId },
  })
  client.watchShare()
  assert.equal(client.snapshot().frame, 'blob:本机画面')
  assert.equal(client.snapshot().screen.phase, 'watching')
  receive({ type: 'room.state', room })
  assert.equal(client.snapshot().frame, undefined)
  assert.equal(client.snapshot().screen.phase, 'idle')
  assert.deepEqual(events.slice(0, 3).sort(), ['player', 'relay', 'screen'])
  assert.deepEqual(events.slice(3), ['watch', 'stop'])
  const count = sent.length
  client.dispose()
  client.dispose()
  client.retry()
  await client.start(false)
  t.mock.timers.tick(30000)
  assert.equal(client.send({ type: 'board.clear' }), false)
  assert.equal(sent.length, count)
  assert.equal(events.filter((item) => item === 'dispose').length, 1)
})

test('音频识别替换为原生异步操作时，取消后返回的时长不能再触发上传', async (t) => {
  let probeCount = 0
  const { client, sent } = await connected(t, {
    probeDuration: async () => {
      probeCount++
      return 1000
    },
  })
  const task = client.upload(new File([new Uint8Array(12)], '自定义.raw'), true)
  client.cancelUpload()
  await assert.rejects(task, { name: 'AbortError' })
  assert.equal(probeCount, 1)
  assert.equal(client.snapshot().task, undefined)
  assert.equal(
    sent.some((value) => value.type === 'audio.select' || value.type === 'audio.enqueue'),
    false,
  )
})

test('相同旧消息和别人的同文消息不会清除草稿，主机确认新记录后清空', async (t) => {
  const { client, receive, sent } = await connected(t)
  const room = client.snapshot().room!
  const text = '请保存这段文字'
  const record = {
    kind: 'text',
    id: '2e297394-0b77-4692-b1c9-e89ef337aab5',
    text,
    authorName: '本机',
    authorId: client.snapshot().id!,
    createdAt: 1,
  } as const
  const items = [record]
  const publish = () => receive({ type: 'room.state', room: { ...room, items } })
  publish()
  client.draft.edit(' ' + text + ' ')
  client.postText()
  client.postText()
  assert.equal(sent.filter((event) => event.type === 'board.post').length, 1)
  publish()
  assert.equal(client.draft.snapshot().sending, true)
  const other = {
    ...record,
    id: 'ef369a3c-36b9-4b21-bc24-39fc62d82ada',
    authorId: 'dc1f18c5-121c-49d0-9ac7-661420d52973',
  }
  receive({ type: 'room.state', room: { ...room, items: [...items, other] } })
  assert.equal(client.draft.snapshot().sending, true)
  receive({
    type: 'room.state',
    room: {
      ...room,
      items: [...items, other, { ...record, id: '7eb4589c-f964-48b3-b9f4-06223050862e' }],
    },
  })
  assert.deepEqual(client.draft.snapshot(), { text: '', sending: false })
  t.mock.timers.tick(9000)
  assert.equal(client.snapshot().toast, undefined)
})

test('服务器拒绝和确认超时均保留未发文字，退出房间后清空', async (t) => {
  const { client, receive } = await connected(t)
  const text = '保留但不要自动重试'
  client.draft.edit(text)
  client.postText()
  receive({ type: 'error', request: 'board.post', code: 'rate', message: '拒绝' })
  assert.deepEqual(client.draft.snapshot(), { text, sending: false })
  client.postText()
  t.mock.timers.tick(8001)
  assert.deepEqual(client.draft.snapshot(), { text, sending: false })
  assert.match(client.snapshot().toast?.message ?? '', /发送尚未确认/)
  client.leave()
  assert.equal(client.draft.snapshot().text, '')
})

test('早期仅提供文件、WebSocket 与蓝牙接口的实现仍能构造客户端', async (t) => {
  await connected(t)
  const { files, socket, bluetooth } = browserPlatform
  const legacy: Platform = { files, socket, bluetooth }
  const minimal = new Nearcast(legacy)
  assert.equal(typeof minimal.screen.canWatch(), 'boolean')
  assert.equal(typeof minimal.player.supportsOutputSelection(), 'boolean')
  minimal.dispose()
})

const fileNames = ['房间甲.wav', '房间乙.wav', '房间丙.wav']
const shares = fileNames.map((name, i) => ({
  kind: 'file' as const,
  id: '760168f5-2e7a-49b2-97ef-901046242f0' + i,
  authorId: '18251064-5206-4668-836e-9e33f84a739c',
  authorName: '本机',
  name,
  mime: 'audio/wav',
  size: 32,
  createdAt: 100,
}))
const localFiles = fileNames.map((name) => new File([new Uint8Array(32)], name, { type: 'audio/wav' }))
const tickIO = () => new Promise<void>((resolve) => setImmediate(resolve))

test('手机文件选择器缺少类型时，按常见扩展名识别大音频，分段读取前仍须验证内容', async (t) => {
  const { client, transfer } = await connected(t, {
    probeStreamDuration: async (file) => {
      assert.ok(file instanceof File)
      assert.equal(file.type, 'audio/mp4')
      return 660000
    },
    probeDuration: async () => assert.fail('不得解码整曲'),
  })
  const upload = t.mock.fn(async (_token: string, file: File, durationMs: number) => {
    assert.equal(file.name, '录音.M4A')
    assert.equal(file.type, 'audio/mp4')
    assert.equal(durationMs, 660000)
    assert.equal(file.size, 32 * 1024 * 1024 + 1)
    return { ...shares[0]!, segmented: true, durationMs }
  })
  transfer.uploadSegmented = upload
  const file = new File([new Uint8Array(32 * 1024 * 1024 + 1)], '录音.M4A')
  await client.upload(file)
  assert.equal(upload.mock.callCount(), 1)
  assert.equal(file.type, '')
  const normal = t.mock.method(transfer, 'upload', async (_token: string, other: File) => {
    assert.equal(other.type, 'text/plain')
    return shares[1]!
  })
  await client.upload(new File(['x'], '普通文本.wav', { type: 'text/plain' }))
  assert.equal(normal.mock.callCount(), 1)
})

test('整批预检先于上传，第二首无效时不公开任何文件', async (t) => {
  let checked = 0
  const { client, sent, transfer } = await connected(t, {
    probeDuration: async () => {
      if (++checked === 2) throw new Error('格式无效')
      return 1200
    },
  })
  const upload = t.mock.method(transfer, 'upload', async () => shares[0]!)
  const task = client.enqueueFiles(localFiles)
  await assert.rejects(task, /房间乙.wav.*格式无效/)
  assert.equal(checked, 2)
  assert.equal(upload.mock.callCount(), 0)
  assert.equal(client.snapshot().task, undefined)
  assert.ok(!sent.some((c) => c.type === 'audio.enqueue'))
})

test('单次批量入队保留用户选择顺序，等主机确认并用上传后的新版本', async (t) => {
  const uploaded: string[] = []
  let order = 0
  const { client, sent, receive, transfer } = await connected(t, {
    probeDuration: async () => 1000 * ++order,
  })
  const original = client.snapshot().room!
  const upload = t.mock.method(transfer, 'upload', async (_token: string, file: File) => {
    assert.equal(order, 3)
    const metadata = shares[uploaded.length]!
    uploaded.push(file.name)
    if (uploaded.length === 1) receive({ type: 'room.state', room: { ...original, audio: stopped(2) } })
    return metadata
  })
  let finished = false
  const task = client.enqueueFiles(localFiles).then(() => {
    finished = true
  })
  await tickIO()
  assert.deepEqual(uploaded, fileNames)
  assert.equal(upload.mock.callCount(), 3)
  const tracks = shares.map((f, i) => ({ trackId: f.id, durationMs: 1000 * (i + 1) }))
  assert.deepEqual(
    sent.filter((c) => c.type === 'audio.enqueue'),
    [{ type: 'audio.enqueue', requestId: 1, revision: 2, tracks }],
  )
  assert.equal(finished, false)
  receive({
    type: 'room.state',
    room: { ...original, items: shares, audio: { ...stopped(3), ...tracks[0]!, playlist: tracks } },
  })
  await task
  assert.equal(finished, true)
})

test('连续点选会等待主机回执，拒绝、超时都不会锁死后续请求', async (t) => {
  const { client, sent, receive, transfer } = await connected(t, { probeDuration: async () => 1500 })
  const original = client.snapshot().room!
  const download = t.mock.method(transfer, 'download', async () => new ArrayBuffer(32))
  const first = client.chooseTrack(shares[0]!)
  const second = client.chooseTrack(shares[1]!)
  const third = client.chooseTrack(shares[2]!)
  await tickIO()
  assert.equal(download.mock.callCount(), 1)
  const firstError = assert.rejects(first, /版本冲突/)
  receive({ type: 'error', request: 'audio.enqueue', code: 'revision', message: '版本冲突' })
  await firstError
  await tickIO()
  assert.equal(download.mock.callCount(), 2)
  const secondError = assert.rejects(second, /未收到主机确认/)
  t.mock.timers.tick(10_000)
  await secondError
  await tickIO()
  assert.equal(download.mock.callCount(), 3)
  const current = { trackId: shares[2]!.id, durationMs: 1500 }
  receive({
    type: 'room.state',
    room: { ...original, items: shares, audio: { ...stopped(1), ...current, playlist: [current] } },
  })
  await third
  await client.chooseTrack(shares[2]!)
  assert.equal(download.mock.callCount(), 3)
  assert.equal(sent.filter((c) => c.type === 'audio.enqueue').length, 3)
})

test('离开房间会立即取消等待确认的添加和后续点选', async (t) => {
  const { client, transfer } = await connected(t, { probeDuration: async () => 1300 })
  const download = t.mock.method(transfer, 'download', async () => new ArrayBuffer(32))
  const first = assert.rejects(client.chooseTrack(shares[0]!), { name: 'AbortError' })
  const queued = assert.rejects(client.chooseTrack(shares[1]!), { name: 'AbortError' })
  await tickIO()
  client.leave()
  await Promise.all([first, queued])
  assert.equal(download.mock.callCount(), 1)
})

test('读取已有音频即使适配器不响应取消也有期限，下一次点选可以继续', async (t) => {
  const { client, transfer, sent, receive } = await connected(t, { probeDuration: async () => 1000 })
  let first: AbortSignal | undefined
  t.mock.method(transfer, 'download', async (_token: string, id: string, signal: AbortSignal) => {
    if (id === shares[0]!.id) {
      first = signal
      return new Promise<ArrayBuffer>(() => {})
    }
    return new ArrayBuffer(12)
  })
  const expired = assert.rejects(client.chooseTrack(shares[0]!), /读取房间音频超时/)
  const next = client.chooseTrack(shares[1]!)
  t.mock.timers.tick(45_000)
  await expired
  assert.ok(first?.aborted)
  await tickIO()
  const current = { trackId: shares[1]!.id, durationMs: 1000 }
  assert.equal(sent.filter((c) => c.type === 'audio.enqueue').length, 1)
  receive({
    type: 'room.state',
    room: {
      ...client.snapshot().room!,
      items: shares,
      audio: { ...stopped(1), ...current, playlist: [current] },
    },
  })
  await next
})
