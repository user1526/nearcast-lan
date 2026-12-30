import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { listenWeb } from '../server/transport.ts'
import type { ChildProcess } from 'node:child_process'
import { MemoryFileStore, ensureSpace } from '../server/files.ts'
import { createNearcast } from '../server/app.ts'
import { type Announcement, MacBonjour } from '../server/discovery.ts'
import { LIMITS, VERSION, type FileEntry } from '../shared/protocol.ts'

test('房间与手机配对服务自动重选浏览器禁用的随机端口', async (t) => {
  const server = createServer((_, res) => res.end('ok'))
  t.after(() => {
    server.close()
  })
  const address = server.address.bind(server)
  let first = true
  t.mock.method(server, 'address', () => {
    if (!first) return address()
    first = false
    return { address: '127.0.0.1', family: 'IPv4', port: 6000 }
  })
  const port = await listenWeb(server, '127.0.0.1')
  assert.ok(!first && port !== 6000)
  assert.equal(await (await fetch('http://127.0.0.1:' + port)).text(), 'ok')
})

test('内存适配器维护配额，重复键、长度错误及清除后容量可预测', () => {
  const store = new MemoryFileStore()
  const meta: FileEntry = {
    id: 'key',
    authorId: 'p',
    authorName: 'A',
    createdAt: 1,
    size: 3,
    name: 'file',
    kind: 'file',
    mime: 'text/plain',
  }
  assert.throws(() => ensureSpace(store, LIMITS.fileBytes + 1), { code: 'size' })
  assert.throws(() => store.put(meta, Buffer.from('AB')), { code: 'file' })
  store.put(meta, Buffer.from('ABC'))
  assert.equal(store.get('key')?.bytes.toString(), 'ABC')
  assert.equal(store.usedBytes, 3)
  assert.throws(() => store.put(meta, Buffer.from('ABC')), { code: 'file' })
  assert.equal(store.count, 1)
  store.remove('missing')
  assert.equal(store.usedBytes, 3)
  store.remove('key')
  assert.equal(store.usedBytes, 0)
  for (let i = 0; i < LIMITS.files; i++) store.put({ ...meta, id: String(i) }, Buffer.from('ABC'))
  assert.throws(() => ensureSpace(store, 1), { code: 'capacity' })
  store.clear()
  assert.equal(store.count, 0)
  assert.equal(store.usedBytes, 0)
})

test('本机服务忽略发现发布器，关闭幂等，不向发现层发送配对信息', async () => {
  let publishes = 0
  const local = await createNearcast({
    port: 0,
    discovery: {
      publish() {
        publishes++
        return () => {}
      },
    },
  })
  await Promise.all([local.close(), local.close()])
  assert.equal(publishes, 0)
})

test('Bonjour 适配器只传公开元数据，停止和错误处理均为幂等', () => {
  let args: string[] = []
  let stopped = 0
  const warnings: string[] = []
  const child = Object.assign(new EventEmitter(), {
    kill: (signal: string) => {
      assert.equal(signal, 'SIGTERM')
      stopped++
      return true
    },
  })
  const adapter = new MacBonjour(
    (input) => {
      args = input
      return child as unknown as ChildProcess
    },
    (line) => warnings.push(line),
  )
  const message: Announcement = { port: 4321, version: VERSION, tls: true }
  const close = adapter.publish(message)
  assert.deepEqual(args, [
    '-R',
    'Nearcast 4321',
    '_nearcast._tcp',
    'local.',
    '4321',
    'v=' + VERSION,
    'tls=1',
    'path=/',
  ])
  close()
  close()
  child.emit('exit')
  assert.equal(stopped, 1)
  assert.equal(warnings.length, 0)
  const second = adapter.publish(message)
  child.emit('error', new Error('registration failed'))
  child.emit('exit')
  second()
  assert.equal(warnings.length, 1)
  assert.equal(stopped, 1)
})

test('静态文件白名单、CSP、gzip、HEAD 及未授权请求均独立处理', async (t) => {
  const app = await createNearcast({ port: 0 })
  t.after(() => app.close())
  const index = await fetch(app.url)
  if (index.status === 503) {
    // Bare node --test runs before npm run build are still useful for the transport.
    assert.match(((await index.json()) as { message: string }).message, /build/)
    return
  }
  assert.equal(index.status, 200)
  assert.match(index.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
  assert.doesNotMatch(index.headers.get('content-security-policy') ?? '', /unsafe-eval/)
  assert.match(await index.text(), /app\.js/)
  for (const path of [
    '/server/main.ts',
    '/.env',
    '/../package.json',
    '/node_modules/ws/index.js',
    '/dist/app.js',
  ]) {
    assert.equal((await fetch(app.url + path)).status, 404)
  }
  const raw = await fetch(app.url + '/app.js', { headers: { 'Accept-Encoding': 'gzip;q=0, identity' } })
  const zip = await fetch(app.url + '/app.js', { headers: { 'Accept-Encoding': 'gzip' } })
  assert.equal(raw.headers.get('content-encoding'), null)
  assert.equal(zip.headers.get('content-encoding'), 'gzip')
  assert.ok(Number(zip.headers.get('content-length')) < Number(raw.headers.get('content-length')))
  assert.equal(await raw.text(), await zip.text())
  const head = await fetch(app.url + '/app.css', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  const noOrigin = await fetch(app.url + '/api/join', { method: 'POST', body: '{}' })
  assert.equal(noOrigin.status, 403)
})
