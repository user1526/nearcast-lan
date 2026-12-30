import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { isBuiltin } from 'node:module'
import { build } from 'esbuild'
import * as serverRoom from '../server/room.ts'
import * as transport from '../server/transport.ts'
import { test, type TestContext } from 'node:test'
import ts from 'typescript'
import * as media from '../shared/media.ts'
import * as live from '../shared/live.ts'
import * as controller from '../client/controller.ts'
import * as platform from '../client/platform.ts'
import * as api from '../client/api.ts'
import { store } from '../client/helpers.ts'
import * as protocol from '../shared/protocol.ts'

function applicationFiles() {
  const files = ['shared', 'client', 'server'].flatMap((root) =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile() && /(?<!\.d)\.tsx?$/.test(file.name))
      .map((file) => relative(process.cwd(), file.parentPath + '/' + file.name)),
  )
  return files.map((file) => file.replaceAll('\\', '/'))
}

test('各业务源文件使用独立模块作用域，且未向 window 或 globalThis 直接写入变量', () => {
  const files = applicationFiles()
  assert.ok(files.length)
  assert.equal(
    new Set(files.map((file) => file.toLowerCase())).size,
    files.length,
    '文件路径只有大小写差异',
  )
  for (const path of files) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest)
    assert.ok(ts.isExternalModule(source), path + ' 缺少独立模块作用域')
    function inspect(node: ts.Node) {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = node.left
        if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
          const target = left.expression.getText(source)
          assert.ok(
            !['window', 'globalThis'].includes(target),
            path + ' 直接写入 ' + left.getText(source),
          )
        }
      }
      ts.forEachChild(node, inspect)
    }
    inspect(source)
  }
})

test('每个方向的协议标签唯一，唯一双向标签 screen.signal 明确区分发件与收件', () => {
  const outgoing = protocol.command.options.map((option) => option.shape.type.value)
  const incoming = protocol.serverEvent.options.map((option) => option.shape.type.value)
  assert.equal(outgoing.length, new Set(outgoing).size)
  assert.equal(incoming.length, new Set(incoming).size)
  const tags = new Set<string>(incoming)
  assert.deepEqual(
    outgoing.filter((type) => tags.has(type)),
    ['screen.signal'],
  )
  const peerId = '18251064-5206-4668-836e-9e33f84a739c'
  const sessionId = '0123456789abcdef12345678'
  const signals: Record<media.ScreenSignal['kind'], media.ScreenSignal> = {
    watch: { kind: 'watch', sessionId },
    leave: { kind: 'leave', sessionId },
    offer: { kind: 'offer', sessionId, sdp: 'v=0\r\n' },
    answer: { kind: 'answer', sessionId, sdp: 'v=0\r\n' },
    ice: {
      kind: 'ice',
      sessionId,
      candidate: { candidate: 'candidate:1', sdpMid: null, sdpMLineIndex: 0, usernameFragment: null },
    },
  }
  for (const signal of Object.values(signals)) {
    const sent = { type: 'screen.signal', to: peerId, signal }
    const received = { type: 'screen.signal', from: peerId, signal }
    assert.deepEqual(protocol.command.parse(sent), sent)
    assert.deepEqual(protocol.serverEvent.parse(received), received)
    assert.equal(protocol.command.safeParse(received).success, false)
    assert.equal(protocol.serverEvent.safeParse(sent).success, false)
  }
})

test('媒体与协议入口可共同加载，重复导出的符号必须来自同一实现', async () => {
  const audio = await import('../client/audio/index.ts')
  const links = await import('../client/links/index.ts')
  const exports = new Map<string, { source: string; value: unknown }>()
  // All library modules must load together. The CLI starts a server on import, and JSX
  // requires the browser build, so those entries are checked separately by esbuild.
  for (const source of applicationFiles()) {
    if (!source.endsWith('.ts') || source === 'server/main.ts') continue
    const module: Record<string, unknown> = await import('../' + source)
    for (const [name, value] of Object.entries(module)) {
      const prior = exports.get(name)
      if (prior) assert.equal(value, prior.value, prior.source + ' 和 ' + source + ' 重复定义 ' + name)
      exports.set(name, { source, value })
    }
  }
  assert.equal(platform.browserPlatform.files, api.httpTransfer)
  assert.equal(typeof api.httpTransfer.uploadSegmented, 'function')
  assert.equal(typeof api.httpTransfer.sourceURL, 'function')
  assert.equal(platform.browserPlatform.probeStreamDuration, audio.probeStreamDuration)
  assert.equal(audio.STREAM_AUDIO_BYTES, media.STREAM_AUDIO_BYTES)
  assert.equal(audio.STREAM_AUDIO_MS, media.STREAM_AUDIO_MS)
  assert.equal(audio.positionAt, media.positionAt)
  assert.equal(audio.trackEndAt, media.trackEndAt)
  assert.equal(audio.getNextTrack, media.getNextTrack)
  assert.equal(audio.PRELOAD_MS, media.PRELOAD_MS)
  const capture: media.CaptureSource = new links.BrowserCapture()
  const bluetooth: media.BluetoothAdapter = new links.WebBluetoothAdapter(() => {})
  assert.equal(typeof capture.capture, 'function')
  assert.equal(typeof bluetooth.supported(), 'boolean')
  bluetooth.dispose()

  const clock = new audio.RoomClock()
  const timeline: media.AudioTimeline = {
    revision: 7,
    trackId: null,
    durationMs: 0,
    positionMs: 0,
    running: false,
    anchorMs: 0,
  }
  const room = protocol.roomState.parse({
    members: [],
    items: [],
    audio: timeline,
    screenOwnerId: null,
    locked: false,
  })
  assert.equal(room.relayId, null) // direct-share snapshots predating the optional relay field
  const player = new audio.SyncPlayer({
    clock,
    load: async () => {
      throw new Error('未启用播放器时不应读取文件')
    },
    onChange: () => {},
  })
  player.sync(room.audio)
  player.dispose()
})

test('同播 v3 保留单曲适配器输入，新增队列、循环与预载状态在协议往返时完整保留', () => {
  assert.equal(protocol.VERSION, 3)
  const a = { trackId: '18251064-5206-4668-836e-9e33f84a739c', durationMs: 6_000 }
  const b = { trackId: '2ad22371-26dc-4fc6-a540-5b58eba0b5c8', durationMs: 9_000 }
  const single: media.AudioTimeline = {
    ...a,
    revision: 5,
    running: true,
    anchorMs: 3_000,
    positionMs: 1_000,
  }
  const legacy = {
    members: [
      {
        id: '76350a87-c481-49a2-ab70-30196e35edcb',
        kind: 'phone',
        name: '终端',
        host: false,
        listening: true,
        readyFor: a.trackId,
      },
    ],
    items: [],
    screenOwnerId: null,
    relayId: null,
    locked: false,
    audio: single,
  }
  assert.deepEqual(protocol.roomState.parse(legacy), legacy)
  assert.equal(media.trackEndAt(single), 8_000)
  assert.equal(media.getNextTrack(single), null)
  const audio: media.AudioTimeline = { ...single, playlist: [a, b], loop: 'off' }
  const room = { ...legacy, members: [{ ...legacy.members[0], nextReadyFor: b.trackId }], audio }
  assert.deepEqual(protocol.roomState.parse(room), room)
  assert.deepEqual(media.getNextTrack(audio), b)
  const last = { ...audio, ...b }
  assert.equal(media.getNextTrack(last), null)
  assert.deepEqual(media.getNextTrack({ ...last, loop: 'all' }), a)
  assert.deepEqual(media.getNextTrack({ ...last, loop: 'one' }), b)

  const revision = 5
  const status = { type: 'audio.status', listening: true, readyFor: a.trackId } as const
  const commands: protocol.Command[] = [
    status,
    { ...status, nextReadyFor: b.trackId },
    { type: 'audio.enqueue', tracks: [a, b], revision },
    { type: 'audio.enqueue', requestId: 42, tracks: [a, b], revision },
    { type: 'audio.reorder', trackIds: [b.trackId, a.trackId], revision },
    { type: 'audio.remove', trackId: a.trackId, revision },
    { type: 'audio.jump', trackId: b.trackId, revision },
    { type: 'audio.loop', mode: 'all', revision },
  ]
  for (const command of commands) {
    assert.deepEqual(protocol.command.parse(command), command)
    if ('revision' in command) {
      assert.equal(protocol.command.safeParse({ ...command, revision: undefined }).success, false)
    }
  }
  const enqueue = (tracks: unknown[]) => ({ type: 'audio.enqueue', tracks, revision })
  const error = { type: 'error', request: 'audio.enqueue', code: 'revision', message: '版本冲突' }
  assert.deepEqual(protocol.serverEvent.parse(error), error)
  assert.deepEqual(protocol.serverEvent.parse({ ...error, requestId: 42 }), { ...error, requestId: 42 })
  for (const requestId of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(protocol.command.safeParse({ ...enqueue([a]), requestId }).success, false)
    assert.equal(protocol.serverEvent.safeParse({ ...error, requestId }).success, false)
  }
  for (const invalid of [
    enqueue([]),
    enqueue(Array(protocol.LIMITS.files + 1).fill(a)),
    enqueue([{ ...a, durationMs: 0 }]),
    enqueue([{ ...b, durationMs: 2.5 }]),
    enqueue([{ ...a, durationMs: media.STREAM_AUDIO_MS + 1 }]),
    enqueue([{ ...a, url: 'file:///fixture' }]),
    { type: 'audio.loop', mode: 'unknown', revision },
    { type: 'audio.reorder', trackIds: [], revision },
    { ...status, nextReadyFor: 'invalid' },
    { ...status, memberId: b.trackId },
    { type: 'screen.start', mode: 'direct', bufferMs: 100 },
  ])
    assert.equal(protocol.command.safeParse(invalid).success, false)
})

test('v3 实时音频、分段播放、证书入口可共存，协议不会混入本地凭据', () => {
  const id = '18251064-5206-4668-836e-9e33f84a739c'
  const ownerId = '2ad22371-26dc-4fc6-a540-5b58eba0b5c8'
  const listenerId = '76350a87-c481-49a2-ab70-30196e35edcb'
  const track = { trackId: id, durationMs: media.STREAM_AUDIO_MS, segmented: true }
  const state: protocol.RoomState = {
    members: [ownerId, listenerId].map((id) => ({
      id,
      name: '终端',
      kind: 'phone',
      host: false,
      listening: false,
      readyFor: null,
    })),
    screenOwnerId: ownerId,
    relayId: null,
    locked: false,
    audio: {
      ...track,
      revision: 1,
      positionMs: 0,
      anchorMs: 0,
      running: false,
      loop: 'one',
      playlist: [track],
    },
    live: [{ id, ownerId, label: '浏览器', source: 'tab', listeners: [listenerId] }],
    items: [
      {
        kind: 'file',
        id,
        authorId: ownerId,
        authorName: '终端',
        createdAt: 1,
        name: '长音频.wav',
        mime: 'audio/wav',
        size: media.STREAM_AUDIO_BYTES,
        durationMs: track.durationMs,
        segmented: true,
      },
    ],
  }
  const event = { type: 'room.state', room: state }
  assert.deepEqual(protocol.serverEvent.parse(event), event)
  assert.deepEqual(media.getNextTrack(state.audio), track)
  const source = { type: 'live.publish', id, source: 'tab', label: '浏览器' } as const
  const listen = { type: 'live.listen', id, enabled: true } as const
  for (const command of [source, { ...source, music: true }, listen, { type: 'live.stop', id }])
    assert.deepEqual(protocol.command.parse(command), command)
  const music = { ...event, room: { ...state, live: [{ ...state.live![0], music: true }] } }
  assert.deepEqual(protocol.serverEvent.parse(music), music)
  for (const invalid of [
    { ...source, id: id.toUpperCase() },
    { ...source, ownerId },
    { ...source, source: 'unknown' },
    { ...source, music: false },
    { ...source, music: 'true' },
    { ...listen, music: true },
    { ...listen, listenerId },
    { ...listen, enabled: 1 },
  ])
    assert.equal(protocol.command.safeParse(invalid).success, false)
  for (const key of ['token', 'url', 'path']) {
    const item = { ...state.items[0], [key]: '仅限本地' }
    assert.deepEqual(protocol.fileEntry.parse(item), state.items[0])
  }
  const certificate = {
    port: 8000,
    path: '/nearcast-' + '1'.repeat(32) + '.cer',
    fingerprint: Array(32).fill('AB').join(':'),
  }
  const info = {
    version: protocol.VERSION,
    local: true,
    lan: true,
    tls: true,
    locked: false,
    addresses: [],
    certificate,
  }
  assert.deepEqual(protocol.serverInfo.parse(info), info)
  for (const invalid of [
    { port: 0 },
    { port: 65536 },
    { path: 'https://different.invalid/a.cer' },
    { path: '/api/join' },
    { fingerprint: 'short' },
  ]) {
    assert.equal(
      protocol.serverInfo.safeParse({ ...info, certificate: { ...certificate, ...invalid } }).success,
      false,
    )
  }
})

test('实时音频头独立于文本协议，固定声道、字节序与帧时长支持带偏移的缓冲区', () => {
  const id = '18251064-5206-4668-836e-9e33f84a739c'
  const samples = (live.LIVE_RATE * live.LIVE_FRAME_MS) / 1000
  assert.equal(live.LIVE_CHANNELS, 2)
  assert.equal(live.LIVE_BYTES, samples * live.LIVE_CHANNELS * 2)
  const pcm = new Uint8Array(live.LIVE_BYTES)
  pcm.set([1, 2, 3, 4])
  const frame = { id, pcm, sequence: 0x01020304, playAt: 1_887_771_234_567 }
  const encoded = live.encodeLiveFrame(frame)
  assert.equal(encoded.length, live.LIVE_PACKET)
  assert.ok(encoded.length <= 64 * 1024)
  assert.equal(Buffer.from(encoded.subarray(0, 40)).toString(), 'NCL1' + id)
  assert.deepEqual([...encoded.subarray(40, 44)], [1, 2, 3, 4])
  assert.equal(new DataView(encoded.buffer, encoded.byteOffset).getFloat64(44), frame.playAt)
  const backing = new Uint8Array(encoded.length + 9)
  backing.set(encoded, 5)
  assert.deepEqual(live.decodeLiveFrame(backing.subarray(5, -4)), frame)
  assert.equal(live.decodeLiveFrame(encoded.subarray(1)), null)
  encoded[0] = 0
  assert.equal(live.decodeLiveFrame(encoded), null)
})

test('模拟局域网地址与请求来源，确认主机权限只能来自本机回环连接', () => {
  const room = new serverRoom.Room()
  const { checkRequest } = transport
  const clientIP = '192.168.10.5'
  const serverIP = '192.168.10.2'
  const host = serverIP + ':4777'
  const socket = new Socket()
  try {
    Object.defineProperties(socket, {
      localPort: { value: 4777 },
      localAddress: { value: serverIP },
      remoteAddress: { value: clientIP },
    })
    const request = new IncomingMessage(socket)
    request.method = 'POST'
    request.url = '/api/join'
    request.headers = { host, origin: 'http://' + host, 'x-nearcast': '1' }
    assert.throws(() => checkRequest(request, false, false), { code: 'network' })
    const context = checkRequest(request, true, false)
    assert.equal(context.local, false)
    const identity = { name: '来访终端', kind: 'tablet', code: room.code } as const
    assert.throws(() => room.join({ ...identity, host: true }, context.ip, context.local), {
      code: 'role',
    })
    assert.ok(room.join(identity, context.ip, context.local).id)

    request.headers = { host: 'localhost:4777', origin: 'http://localhost:4777' }
    assert.throws(() => checkRequest(request, true, false), { code: 'network' })
  } finally {
    socket.destroy()
    room.dispose()
  }
})

function withLocalAddress(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: 'http://127.0.0.1:4777/' },
  })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'location', original)
    else Reflect.deleteProperty(globalThis, 'location')
  })
}

test('浏览器读到不兼容的主机版本时提示更新，不进入配对或反复重连', async (t) => {
  withLocalAddress(t)
  const versions = [protocol.VERSION - 1, protocol.VERSION + 1]
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const version = versions[requests.length]
    requests.push(url)
    return Response.json({
      version,
      local: true,
      code: '123456',
      lan: false,
      tls: false,
      addresses: [],
      locked: false,
    })
  })
  for (const version of versions) {
    const client = new controller.Nearcast()
    t.after(() => client.dispose())
    await client.start(false)
    assert.equal(client.snapshot().phase, 'failed')
    assert.match(client.snapshot().problem, /版本/, '收到主机版本 ' + version)
  }
  assert.deepEqual(requests, ['/api/info', '/api/info'])
})

test('非法缓存名回退到有效名称，重命名未经服务端确认不会写入本地缓存', (t) => {
  withLocalAddress(t)
  t.mock.method(store, 'get', (key: string) => (key === 'name' ? '旧名\u202e' : null))
  const writes = t.mock.method(store, 'put', () => {})
  const client = new controller.Nearcast()
  t.after(() => client.dispose())
  assert.ok(protocol.deviceName.safeParse(client.name).success)
  assert.deepEqual(
    writes.mock.calls.map((call) => call.arguments),
    [['native.room.limit', '100']],
  )
  writes.mock.resetCalls()
  t.mock.method(client, 'send', () => true)
  client.rename('等待服务端确认')
  assert.equal(writes.mock.callCount(), 0)
})

test('浏览器分别保存曲目和实时声音的档位与偏移，不覆盖旧版设置', (t) => {
  withLocalAddress(t)
  const legacy = { delay: '450', liveDelay: '900', playlistDelay: '-700' }
  const prefs = new Map(Object.entries(legacy))
  t.mock.method(store, 'get', (key: string) => prefs.get(key) ?? null)
  t.mock.method(store, 'put', (key: string, value: string | null) => {
    if (value === null) prefs.delete(key)
    else prefs.set(key, value)
  })
  const client = new controller.Nearcast()
  t.after(() => client.dispose())
  const timing = (c: controller.Nearcast) => {
    const { playlistCenter, playlistDelay, liveCenter, liveDelay, followLive } = c.snapshot()
    return [playlistCenter, playlistDelay, liveCenter, liveDelay, followLive]
  }
  assert.deepEqual(timing(client), [3000, 0, 3000, 0, true])
  client.setPlaylistCenter(5000)
  client.setPlaylistDelay(-5230)
  client.setLiveCenter(1000)
  client.setLiveDelay(934)
  assert.deepEqual(timing(client), [5000, -5000, 1000, 950, false])
  const restored = new controller.Nearcast()
  t.after(() => restored.dispose())
  assert.deepEqual(timing(restored), timing(client))
  restored.setPlaylistCenter(1000)
  restored.setLiveCenter(5000)
  restored.setLiveDelay(5100)
  assert.deepEqual(timing(restored), [1000, -1000, 5000, 5000, false])
  for (const [key, value] of Object.entries(legacy)) assert.equal(prefs.get(key), value)
})

test('等待房间信息或配对返回期间关闭页面，迟到响应不得创建连接', async (t) => {
  withLocalAddress(t)
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((accept) => {
      resolve = accept
    })
    return { promise, resolve }
  }
  const info = deferred<protocol.ServerInfo>()
  const auth = deferred<protocol.Credentials>()
  let sockets = 0
  let joins = 0
  const adapter: platform.Platform = {
    ...platform.browserPlatform,
    files: {
      ...api.httpTransfer,
      info: () => info.promise,
      join: () => {
        joins++
        return auth.promise
      },
    },
    socket: () => {
      sockets++
      throw new Error('unexpected socket')
    },
  }
  const waiting = new controller.Nearcast(adapter)
  const loading = waiting.start(false)
  waiting.dispose()
  info.resolve({
    version: protocol.VERSION,
    local: true,
    lan: false,
    tls: false,
    locked: false,
    addresses: [],
    code: '123456',
  })
  await loading
  assert.equal(joins, 0)
  const paired = new controller.Nearcast(adapter)
  const pairing = paired.join('测试设备', '123456')
  assert.equal(joins, 1)
  paired.dispose()
  auth.resolve({ id: '18251064-5206-4668-836e-9e33f84a739c', token: 'x'.repeat(43) })
  await pairing
  assert.equal(sockets, 0)
})

test('浏览器和主机入口可独立打包，平台边界清晰，运行时依赖均可离线解析', async () => {
  for (const browser of [true, false]) {
    const { metafile, warnings } = await build({
      entryPoints: [browser ? 'client/main.tsx' : 'server/main.ts'],
      platform: browser ? 'browser' : 'node',
      jsx: 'automatic',
      format: 'esm',
      bundle: true,
      write: false,
      outdir: 'dist',
      minify: true,
      metafile: true,
      define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
    })
    assert.deepEqual(warnings, [])
    const inputs = new Set(Object.keys(metafile.inputs))
    const forbidden = browser ? 'server/' : 'client/'
    const required = browser ? 'client/' : 'server/'
    for (const file of applicationFiles()) {
      if (file.startsWith(required)) assert.ok(inputs.has(file), file + ' 未接入入口')
      if (file.startsWith(forbidden)) assert.ok(!inputs.has(file), file + ' 跨越运行环境')
    }
    for (const file of ['shared/protocol.ts', 'shared/media.ts', 'shared/jpeg.ts', 'shared/live.ts'])
      assert.ok(inputs.has(file))
    for (const output of Object.values(metafile.outputs)) {
      for (const dependency of output.imports) {
        if (dependency.external)
          assert.ok(!browser && isBuiltin(dependency.path), '外部运行时依赖 ' + dependency.path)
      }
    }
  }
})
