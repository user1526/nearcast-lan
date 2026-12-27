import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { IncomingMessage, type ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { RoomError } from '../server/errors.ts'
import { SegmentedAudioStore } from '../server/segmented.ts'
import { AUDIO_PART_BYTES, STREAM_AUDIO_MS } from '../shared/media.ts'
import { LIMITS } from '../shared/protocol.ts'

const uploads = '/api/audio/uploads'
const input = { name: '测试.wav', mime: 'audio/wav', size: 4, durationMs: STREAM_AUDIO_MS }
const status = (code: number) => (error: unknown) => error instanceof RoomError && error.status === code

// Real IncomingMessage streams with manually controlled EOF allow deterministic mid-body transitions.
function fixture(t: TestContext) {
  const store = new SegmentedAudioStore()
  t.after(() => store.dispose())
  const session = { member: { id: randomUUID() }, socket: {} }
  let commits = 0
  const access: Parameters<SegmentedAudioStore['handle']>[3] = {
    authenticate: () => session,
    commit: (entry) => {
      commits++
      return {
        ...entry,
        kind: 'file',
        segmented: true,
        authorId: session.member.id,
        authorName: '作者',
        createdAt: Date.now(),
      }
    },
    smallFile: () => {
      throw new RoomError('missing', '找不到文件', 404)
    },
  }
  function begin(path: string, method = 'POST') {
    const req = new IncomingMessage(new Socket())
    req.method = method
    req.headers = { 'content-type': path === uploads ? 'application/json' : 'application/octet-stream' }
    let data: unknown
    const response = {
      writeHead() {
        return this
      },
      end(body?: string) {
        if (body) data = JSON.parse(body)
      },
      setHeader() {
        return this
      },
    } as unknown as ServerResponse
    const handled = store.handle(req, response, new URL(path, 'http://127.0.0.1:5222'), access)
    return async (bytes = '') => {
      if (bytes) req.push(Buffer.from(bytes))
      req.push(null)
      assert.ok(await handled)
      return data
    }
  }
  async function open(durationMs = input.durationMs) {
    const { id } = (await begin(uploads)(JSON.stringify({ ...input, durationMs }))) as { id: string }
    return { id, path: uploads + '/' + id }
  }
  return { store, session, begin, open, commits: () => commits }
}

test('短曲预载后暂停 28 分钟或等待两小时长曲时播放地址仍有效，离线立即撤销', async (t) => {
  const { store, begin, open, session } = fixture(t)
  const { id, path } = await open(12 * 60_000)
  await begin(path + '?offset=0')('abcd')
  await begin(path + '/complete')()
  const { url } = (await begin('/api/audio/' + id + '/lease')()) as { url: string }
  store.sweep(Date.now() + 28 * 60_000)
  await begin(url, 'HEAD')()
  store.sweep(Date.now() + STREAM_AUDIO_MS + 1000)
  await begin(url, 'HEAD')()
  store.drop(session.member.id)
  await assert.rejects(begin(url, 'HEAD')(), status(404))
})

test('分段暂存只写独立临时目录，确认后按房间生命周期回收', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'nearcast-storage-test-'))
  const key = process.platform === 'win32' ? 'TEMP' : 'TMPDIR'
  const previous = process.env[key]
  process.env[key] = folder
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    rmSync(folder, { recursive: true, force: true })
  })
  const { store, begin, open, commits, session } = fixture(t)
  assert.deepEqual(readdirSync(folder), [])
  const { id, path } = await open()
  const dirs = readdirSync(folder)
  assert.equal(dirs.length, 1)
  const root = join(folder, dirs[0]!)
  assert.deepEqual(readdirSync(root), [id])
  if (process.platform !== 'win32') {
    assert.equal(statSync(root).mode & 0o077, 0)
    assert.equal(statSync(join(root, id)).mode & 0o077, 0)
  }
  assert.equal(store.get(id), undefined)
  await begin(path + '?offset=0')('ab')
  await begin(path + '?offset=2')('cd')
  assert.equal(readFileSync(join(root, id), 'utf8'), 'abcd')
  const meta = await begin(path + '/complete')()
  assert.deepEqual(await begin(path + '/complete')(), meta)
  assert.equal(commits(), 1)
  assert.deepEqual(store.get(id), meta)
  const { url } = (await begin('/api/audio/' + id + '/lease')()) as { url: string }
  store.sweep(Date.now() + LIMITS.keepMs + 1)
  await begin(url, 'HEAD')()
  store.sweep(Date.now() + STREAM_AUDIO_MS + 16 * 60_000)
  await assert.rejects(begin(url, 'HEAD')(), status(404))
  store.drop(session.member.id)
  assert.deepEqual(store.get(id), meta)
  store.remove(id)
  assert.deepEqual(readdirSync(root), [])
  const unfinished = await open()
  store.sweep(Date.now() + 5 * 60_000 + 1)
  await assert.rejects(begin(unfinished.path + '?offset=0')('ab'), status(404))
  assert.deepEqual(readdirSync(root), [])
  await open()
  store.dispose()
  store.dispose()
  assert.deepEqual(readdirSync(folder), [])
})

test('清空、撤销和重连都会挡住旧请求，互斥写入不会污染新上传', async (t) => {
  const { store, begin, open, session, commits } = fixture(t)
  const oldCreate = begin(uploads)
  store.clear()
  await assert.rejects(oldCreate(JSON.stringify(input)), status(404))
  const first = await open()
  await assert.rejects(begin(first.path + '?offset=0')('x'.repeat(AUDIO_PART_BYTES + 1)), status(413))
  const writing = begin(first.path + '?offset=0')
  await assert.rejects(begin(first.path + '?offset=0')('abcd'), status(429))
  await assert.rejects(begin(first.path + '/complete')(), status(409))
  await begin(first.path, 'DELETE')()
  await assert.rejects(writing('abcd'), status(404))
  const second = await open()
  const stale = begin(second.path + '?offset=0')
  store.drop(session.member.id)
  session.socket = {}
  await assert.rejects(stale('abcd'), status(401))
  await assert.rejects(begin(second.path + '/complete')(), status(404))
  const third = await open()
  const clearing = begin(third.path + '?offset=0')
  store.clear()
  await assert.rejects(clearing('abcd'), status(404))
  assert.equal(commits(), 0)
  const fresh = await open()
  assert.deepEqual(await begin(fresh.path + '?offset=0')('abcd'), { offset: 4 })
  await begin(fresh.path + '/complete')()
  assert.equal(commits(), 1)
})
