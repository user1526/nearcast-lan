import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Nearcast } from '../client/controller.ts'
import { store } from '../client/helpers.ts'
import { browserPlatform } from '../client/platform.ts'
import { stopped } from '../server/timeline.ts'
import { VERSION, type Credentials, type JoinRequest, type ServerInfo } from '../shared/protocol.ts'

const ticket = { id: '18251064-5206-4668-836e-9e33f84a739c', token: 'x'.repeat(43) }
const saved = { id: 'bb4a88e6-e635-403c-a4d9-2aceb62b1f9e', token: 'y'.repeat(43) }

function channel() {
  const sent: unknown[] = []
  const socket = {
    readyState: 0,
    closed: false,
    close() {
      this.closed = true
    },
    send(raw: string) {
      sent.push(JSON.parse(raw))
    },
    onopen: () => {},
    onclose: (_event: { code: number }) => {},
    onmessage: (_event: { data: string }) => {},
  }
  return {
    socket,
    sent,
    open() {
      socket.readyState = WebSocket.OPEN
      socket.onopen()
    },
    end(code: number) {
      socket.onclose({ code })
    },
    receive(event: unknown) {
      socket.onmessage({ data: JSON.stringify(event) })
    },
    confirm(id = ticket.id) {
      this.receive({
        type: 'room.state',
        room: {
          members: [
            { id, name: '测试端', kind: 'phone', host: false, listening: false, readyFor: null },
          ],
          items: [],
          locked: false,
          screenOwnerId: null,
          relayId: null,
          audio: stopped(),
        },
      })
    },
  }
}

function fixture(t: TestContext, { local = false, guest = false, cached = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  const origin = local ? 'http://127.0.0.1:4777' : 'https://192.168.1.8:4777'
  for (const [key, value] of [
    ['window', globalThis],
    ['location', new URL(guest ? '/?join=1' : '/', origin)],
  ] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const storage = new Map<string, string>()
  const sessionKey = guest ? 'guest' : 'session'
  if (cached) storage.set(sessionKey, JSON.stringify(saved))
  t.mock.method(store, 'get', (key: string) => storage.get(key) ?? null)
  t.mock.method(store, 'put', (key: string, value: string | null) => {
    if (value === null) storage.delete(key)
    else storage.set(key, value)
  })
  const info: ServerInfo = {
    version: VERSION,
    local,
    lan: true,
    locked: false,
    tls: true,
    addresses: [],
    ...(local && { code: '123456' }),
  }
  const sockets: ReturnType<typeof channel>[] = []
  const joins: JoinRequest[] = []
  const platform = {
    ...browserPlatform,
    files: {
      ...browserPlatform.files,
      async info() {
        return info
      },
      async join(input: JoinRequest): Promise<Credentials> {
        joins.push(input)
        return ticket
      },
    },
    socket() {
      const next = channel()
      sockets.push(next)
      return next.socket as unknown as WebSocket
    },
  }
  const client = new Nearcast(platform)
  t.after(() => client.dispose())
  return {
    client,
    platform,
    info,
    sockets,
    joins,
    storage,
    sessionKey,
    tick: (ms: number) => t.mock.timers.tick(ms),
  }
}

for (const scenario of ['同一房间', '主机重启', '授权撤销', '恢复失败']) {
  test('长时间休眠后续期，仅对原房间保留本机收听权限 · ' + scenario, async (t) => {
    const { client, info, platform, sockets, joins } = fixture(t, { guest: true })
    info.roomId = ticket.id
    await client.start()
    await client.join('手机', '123456', false, true)
    sockets[0]!.open()
    sockets[0]!.confirm()
    const reset = t.mock.method(client.player, 'reset')
    const resetLive = t.mock.method(client.live, 'reset')
    info.remembered = scenario !== '授权撤销'
    if (scenario === '主机重启') info.roomId = saved.id
    platform.files.restoreDevice = async () => {
      if (scenario === '恢复失败') throw new Error('房间已锁定')
      return saved
    }
    sockets[0]!.end(4001)
    await setImmediate()
    assert.equal(reset.mock.callCount(), scenario === '同一房间' ? 0 : 1)
    assert.equal(resetLive.mock.callCount(), reset.mock.callCount())
    if (scenario === '同一房间' || scenario === '主机重启') {
      sockets[1]!.open()
      sockets[1]!.confirm(saved.id)
      assert.equal(client.snapshot().phase, 'online')
      assert.equal(client.snapshot().id, saved.id)
    } else {
      assert.equal(sockets.length, 1)
      assert.equal(client.snapshot().phase, 'join')
    }
    assert.equal(joins.length, 1)
  })
}

test('首次建立实时连接超时会停下，重试复用配对结果，旧连接的迟到回调均无效', async (t) => {
  const { client, sockets, joins, tick } = fixture(t)
  await client.start()
  await Promise.all([client.join('手机', '123456'), client.join('手机', '123456'), client.start()])
  assert.equal(joins.length, 1)
  const original = sockets[0]!
  client.wake()
  tick(7999)
  assert.equal(client.snapshot().phase, 'joining')
  tick(1)
  assert.equal(original.socket.closed, true)
  assert.equal(client.snapshot().phase, 'failed')
  assert.match(client.snapshot().problem, /超时/)
  client.wake()
  tick(30000)
  assert.equal(sockets.length, 1)
  client.retry()
  client.retry()
  client.wake()
  assert.equal(sockets.length, 2)
  assert.equal(joins.length, 1)
  const next = sockets[1]!
  original.open()
  original.confirm()
  original.end(4003)
  assert.equal(client.snapshot().phase, 'reconnecting')
  assert.deepEqual(original.sent, [])
  next.open()
  assert.deepEqual(next.sent, [{ type: 'session.hello', token: ticket.token, version: VERSION }])
  next.confirm()
  tick(30000)
  assert.equal(client.snapshot().phase, 'online')
  assert.equal(next.socket.closed, false)
})

test('仅收到非房间消息不算已连接，返回配对清除凭据后可以换码', async (t) => {
  const { client, sockets, joins, tick, sessionKey, storage } = fixture(t)
  await client.start()
  await client.join('手机', '123456')
  const first = sockets[0]!
  first.open()
  first.receive({ type: 'clock.pong', sentAt: 1, receivedAtServer: 2, sentAtServer: 3 })
  tick(8000)
  assert.equal(client.snapshot().phase, 'failed')
  assert.ok(storage.has(sessionKey))
  client.leave()
  assert.equal(client.snapshot().phase, 'join')
  assert.equal(client.snapshot().id, undefined)
  assert.ok(!storage.has(sessionKey))
  await client.join('手机', '654321')
  assert.deepEqual(
    joins.map((j) => j.code),
    ['123456', '654321'],
  )
  sockets[1]!.confirm()
  first.end(4001)
  assert.equal(client.snapshot().phase, 'online')
})

test('首次连接反复异常关闭最多重试两次，用户重试遇到会话失效则返回配对', async (t) => {
  const { client, sockets, joins, tick } = fixture(t)
  await client.start()
  await client.join('手机', '123456')
  for (const delay of [500, 1000, 30000]) {
    sockets.at(-1)!.end(1006)
    tick(delay)
  }
  assert.equal(sockets.length, 3)
  assert.equal(client.snapshot().phase, 'failed')
  assert.match(client.snapshot().problem, /实时连接/)
  client.retry()
  sockets.at(-1)!.end(4001)
  await setImmediate()
  tick(30000)
  assert.equal(joins.length, 1)
  assert.equal(sockets.length, 4)
  assert.equal(client.snapshot().phase, 'join')
  assert.match(client.snapshot().problem, /会话已失效/)
})

test('主机更换协议版本后只复查公开信息，兼容前不会反复提交配对码或旧凭据', async (t) => {
  const { client, platform, sockets, joins, info, storage, sessionKey, tick } = fixture(t, {
    cached: true,
  })
  let version: number = VERSION
  const requests = t.mock.method(globalThis, 'fetch', async () => Response.json({ ...info, version }))
  platform.files.info = browserPlatform.files.info
  await client.start()
  sockets[0]!.confirm(saved.id)
  version = VERSION - 1
  sockets[0]!.end(1006)
  client.retry()
  sockets[1]!.open()
  sockets[1]!.end(4001)
  assert.equal(client.snapshot().phase, 'loading')
  assert.equal(client.snapshot().id, undefined)
  assert.equal(client.snapshot().room, undefined)
  assert.equal(storage.has(sessionKey), false)
  await setImmediate()
  assert.equal(client.snapshot().phase, 'failed')
  assert.match(client.snapshot().problem, /版本.*刷新/)
  assert.ok(!JSON.stringify(client.snapshot()).includes(saved.id))
  await client.join('手机', '123456')
  client.wake()
  tick(30000)
  assert.equal(requests.mock.callCount(), 2)
  version = VERSION + 1
  client.retry()
  client.retry()
  await setImmediate()
  assert.equal(client.snapshot().phase, 'failed')
  assert.match(client.snapshot().problem, /版本/)
  version = VERSION
  client.retry()
  await setImmediate()
  assert.equal(requests.mock.callCount(), 4)
  for (const {
    arguments: [path, init],
  } of requests.mock.calls) {
    assert.equal(path, '/api/info')
    assert.equal(init?.method ?? 'GET', 'GET')
    assert.equal(init?.body, undefined)
    assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), { 'x-nearcast': '1' })
  }
  assert.equal(client.snapshot().phase, 'join')
  assert.equal(sockets.length, 2)
  assert.equal(joins.length, 0)
  await client.join('手机', '654321')
  assert.equal(joins[0]?.host, false)
  assert.equal(joins[0]?.code, '654321')
  sockets[2]!.confirm()
  assert.equal(client.snapshot().phase, 'online')
})

test('本机访客看不到控制台的配对信息，过期复查失败后只会重试信息获取', async (t) => {
  const { client, platform, info, sockets, joins, storage, sessionKey } = fixture(t, {
    local: true,
    guest: true,
    cached: true,
  })
  info.addresses = ['https://192.168.1.8:4777']
  info.uncoveredAddress = true
  info.certificate = {
    port: 4778,
    path: '/nearcast-abc.cer',
    fingerprint: Array(32).fill('AA').join(':'),
  }
  storage.set('session', JSON.stringify(ticket))
  const guestInfo = () => {
    const current = client.snapshot().info
    assert.equal(current?.local, false)
    assert.equal(current?.code, undefined)
    assert.equal(current?.certificate, undefined)
    assert.equal(current?.uncoveredAddress, undefined)
    assert.deepEqual(current?.addresses, [])
  }
  await client.start()
  sockets[0]!.confirm(saved.id)
  guestInfo()
  sockets[0]!.receive({ type: 'room.code', code: '987654' })
  guestInfo()
  await client.refreshInfo()
  guestInfo()
  t.mock.method(
    platform.files,
    'info',
    async () => {
      throw new Error('暂时无法访问主机')
    },
    { times: 1 },
  )
  sockets[0]!.end(4001)
  await setImmediate()
  assert.equal(client.snapshot().phase, 'failed')
  assert.match(client.snapshot().problem, /暂时无法访问主机/)
  assert.equal(storage.has(sessionKey), false)
  assert.equal(storage.get('session'), JSON.stringify(ticket))
  client.retry()
  await setImmediate()
  assert.equal(client.snapshot().phase, 'join')
  guestInfo()
  await client.join('访客', '123456', true)
  assert.equal(sockets.length, 1)
  assert.equal(joins.length, 0)
})

test('控制台主动退出后按码加入的普通成员不会在过期重试时自动获得管理员身份', async (t) => {
  const { client, platform, sockets, joins, info } = fixture(t, { local: true })
  await client.start()
  assert.equal(joins[0]?.host, true)
  client.leave()
  await client.join('访客', '654321')
  assert.equal(client.snapshot().info?.code, undefined)
  sockets[1]!.confirm()
  t.mock.method(
    platform.files,
    'info',
    async () => {
      throw new Error('暂时离线')
    },
    { times: 1 },
  )
  sockets[1]!.end(4001)
  await setImmediate()
  assert.equal(client.snapshot().phase, 'failed')
  client.retry()
  await setImmediate()
  assert.equal(client.snapshot().phase, 'join')
  assert.equal(client.snapshot().info?.code, undefined)
  assert.equal(client.snapshot().info?.local, false)
  assert.deepEqual(
    joins.map((input) => input.host),
    [true, false],
  )
  assert.equal(sockets.length, 2)
  await client.join('访客', '654321')
  sockets[2]!.confirm()
  client.leave()
  assert.equal(client.snapshot().info?.local, true)
  assert.equal(client.snapshot().info?.code, undefined)
  assert.equal(joins.length, 3)
  info.code = '456789'
  await client.start(false)
  assert.equal(joins[3]?.host, true)
  assert.equal(joins[3]?.code, '456789')
})

test('本机手动访客刷新页面遇到主机重启，恢复时不携带角色提示，也不申请管理员席位', async (t) => {
  const { client, platform, sockets, joins, storage, sessionKey } = fixture(t, { local: true })
  await client.start()
  client.leave()
  await client.join('访客', '654321')
  sockets[1]!.confirm()
  client.dispose()
  const restarted = new Nearcast(platform)
  t.after(() => restarted.dispose())
  await restarted.start()
  sockets[2]!.open()
  assert.deepEqual(sockets[2]!.sent, [{ type: 'session.hello', token: ticket.token, version: VERSION }])
  sockets[2]!.end(4001)
  await setImmediate()
  assert.equal(restarted.snapshot().phase, 'join')
  assert.equal(restarted.snapshot().info?.code, undefined)
  assert.equal(storage.has(sessionKey), false)
  assert.deepEqual(
    joins.map((j) => j.host),
    [true, false],
  )
  assert.equal(sockets.length, 3)
})

test('取消或销毁后，过期会话的复查结果不会覆盖新连接或触发自动配对', async (t) => {
  const { client, platform, info, sockets, joins, storage, sessionKey, tick } = fixture(t, {
    cached: true,
  })
  await client.start()
  let resolve!: (result: ServerInfo) => void
  let reject!: (error: Error) => void
  const first = new Promise<ServerInfo>((finish) => {
    resolve = finish
  })
  const last = new Promise<ServerInfo>((_, fail) => {
    reject = fail
  })
  const check = t.mock.method(platform.files, 'info', () => first)
  check.mock.mockImplementationOnce(() => last, 1)
  sockets[0]!.end(4001)
  assert.equal(client.snapshot().phase, 'loading')
  client.wake()
  client.retry()
  await client.join('旧设备', '111111')
  assert.equal(check.mock.callCount(), 1)
  assert.equal(joins.length, 0)
  client.leave()
  await client.join('新设备', '222222')
  sockets[1]!.confirm()
  resolve({ ...info, local: true, code: '987654', locked: true })
  await setImmediate()
  assert.equal(client.snapshot().phase, 'online')
  assert.equal(client.snapshot().id, ticket.id)
  assert.equal(client.snapshot().info?.locked, false)
  assert.equal(client.snapshot().info?.code, undefined)
  assert.equal(storage.get(sessionKey), JSON.stringify({ ...ticket, guest: true }))
  sockets[1]!.end(4001)
  assert.equal(check.mock.callCount(), 2)
  const before = client.snapshot()
  client.dispose()
  reject(new Error('迟到的错误'))
  await setImmediate()
  tick(30000)
  assert.equal(client.snapshot(), before)
  assert.equal(storage.has(sessionKey), false)
  assert.equal(joins.length, 1)
  assert.equal(sockets.length, 2)
})

test('浏览器拒绝创建连接或发送握手时有重试入口，手动重连不会重复申请席位', async (t) => {
  const { client, platform, sockets, joins, tick } = fixture(t)
  t.mock.method(
    platform,
    'socket',
    () => {
      throw new DOMException('不可用', 'SecurityError')
    },
    { times: 2 },
  )
  await client.start()
  await client.join('手机', '123456')
  tick(500)
  tick(1000)
  t.mock.method(sockets[0]!.socket, 'send', () => {
    throw new Error('已关闭')
  })
  sockets[0]!.open()
  assert.ok(sockets[0]!.socket.closed)
  assert.equal(client.snapshot().phase, 'failed')
  client.retry()
  sockets[1]!.open()
  sockets[1]!.confirm()
  assert.equal(client.snapshot().phase, 'online')
  assert.equal(joins.length, 1)
})

test('首帧身份已发出时允许主动退出，其他房间操作仍要等确认', async (t) => {
  const { client, sockets, tick, sessionKey, storage } = fixture(t)
  await client.start()
  await client.join('手机', '123456')
  const link = sockets[0]!
  link.open()
  assert.equal(client.send({ type: 'board.post', text: '仍在等待' }), false)
  client.leave()
  assert.deepEqual(link.sent, [
    { type: 'session.hello', token: ticket.token, version: VERSION },
    { type: 'session.leave' },
  ])
  assert.equal(storage.has(sessionKey), false)
  assert.equal(link.socket.closed, true)
  link.confirm()
  link.end(1000)
  tick(30000)
  assert.equal(client.snapshot().phase, 'join')
  assert.equal(sockets.length, 1)
})

test('取消或销毁后，已排定的重连和首包超时都不会再触发连接', async (t) => {
  const { client, sockets, tick } = fixture(t)
  await client.start()
  await client.join('手机', '123456')
  sockets[0]!.end(1006)
  client.leave()
  tick(30000)
  assert.equal(sockets.length, 1)
  await client.join('手机', '123456')
  client.dispose()
  sockets[1]!.end(1006)
  tick(30000)
  client.retry()
  client.wake()
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1]!.socket.closed, true)
})

test('取消等待中的配对和连接后不再发送身份，也不会被旧响应或定时器重新接入', async (t) => {
  const { client, platform, sockets, tick, sessionKey, storage } = fixture(t)
  await client.start()
  let resolve!: (result: Credentials) => void
  const delayed = new Promise<Credentials>((finish) => {
    resolve = finish
  })
  t.mock.method(platform.files, 'join', () => delayed, { times: 1 })
  const pending = client.join('旧手机', '111111')
  client.leave()
  await client.join('新手机', '222222')
  resolve(saved)
  await pending
  assert.equal(sockets.length, 1)
  assert.equal(client.snapshot().id, ticket.id)
  client.leave()
  sockets[0]!.open()
  sockets[0]!.confirm()
  tick(30000)
  assert.deepEqual(sockets[0]!.sent, [])
  assert.equal(storage.has(sessionKey), false)
  assert.equal(client.snapshot().phase, 'join')
  assert.equal(client.snapshot().problem, '')
  assert.equal(sockets.length, 1)
})

test('旧控制台会话过期后重新登录一次，不会在主机拒绝新身份时反复配对', async (t) => {
  const { client, joins, sockets, tick } = fixture(t, { local: true, cached: true })
  await client.start()
  sockets[0]!.open()
  assert.deepEqual(sockets[0]!.sent, [{ type: 'session.hello', version: VERSION, token: saved.token }])
  sockets[0]!.end(4001)
  await setImmediate()
  assert.equal(joins[0]?.host, true)
  sockets[1]!.end(4001)
  await setImmediate()
  tick(30000)
  assert.equal(joins.length, 1)
  assert.equal(sockets.length, 2)
  assert.equal(client.snapshot().phase, 'join')
})

test('首次恢复遇到重复连接会回到配对，手机唤醒则给旧连接留出心跳回收时间', async (t) => {
  const { client, sockets, tick, joins } = fixture(t, { cached: true })
  await client.start()
  for (let n = 0; n < 3; n++) {
    sockets.at(-1)!.end(4009)
    tick(500)
  }
  assert.equal(client.snapshot().phase, 'join')
  assert.match(client.snapshot().problem, /其他页面/)
  assert.equal(joins.length, 0)
  await client.join('手机', '123456')
  const previous = sockets.at(-1)!
  previous.open()
  previous.confirm()
  client.wake()
  tick(5500)
  assert.ok(previous.socket.closed)
  for (let n = 0; n < 4; n++) {
    sockets.at(-1)!.end(4009)
    tick(2000)
  }
  assert.equal(client.snapshot().phase, 'reconnecting')
  sockets.at(-1)!.open()
  sockets.at(-1)!.confirm()
  previous.end(4003)
  tick(30000)
  assert.equal(client.snapshot().phase, 'online')
  assert.equal(joins.length, 1)
})

test('访客重新获取主机信息后能恢复原身份，房间掉线时继续自动恢复，不升级为管理员', async (t) => {
  const { client, platform, sockets, joins, tick } = fixture(t, {
    local: true,
    guest: true,
    cached: true,
  })
  t.mock.method(
    platform.files,
    'info',
    async () => {
      throw new Error('临时离线')
    },
    { times: 1 },
  )
  await client.start()
  assert.equal(client.snapshot().phase, 'failed')
  client.retry()
  client.retry()
  await setImmediate()
  assert.equal(sockets.length, 1)
  sockets[0]!.confirm(saved.id)
  sockets[0]!.end(1006)
  tick(500)
  for (const wait of [1000, 2000, 4000]) {
    tick(8000)
    assert.equal(client.snapshot().phase, 'reconnecting')
    tick(wait)
  }
  assert.equal(sockets.length, 5)
  sockets.at(-1)!.confirm(saved.id)
  assert.equal(client.snapshot().phase, 'online')
  sockets.at(-1)!.end(4001)
  await setImmediate()
  assert.equal(client.snapshot().phase, 'join')
  assert.equal(joins.length, 0)
})
