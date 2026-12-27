import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as z from 'zod'
import {
  AUDIO_PART_BYTES,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
  STREAM_ROOM_BYTES,
} from '../shared/media.ts'
import { LIMITS, type FileEntry } from '../shared/protocol.ts'
import { RoomError } from './errors.ts'
import { MediaDelivery, type AudioFile } from './segmented-media.ts'
import { readBytes, readJSON, sendJSON } from './transport.ts'

const UPLOAD_IDLE_MS = 5 * 60_000
const AUDIO_MIME = /^audio\/[a-z0-9.+_-]{1,80}$/
const declaration = z
  .object({
    name: z.string().trim().normalize('NFC'),
    mime: z.string().trim().toLowerCase(),
    size: z.number().int(),
    durationMs: z.number().int(),
  })
  .strict()

type Recording = z.infer<typeof declaration> & { id: string }
type Session = { member: { id: string }; socket?: unknown }
interface Access {
  authenticate: () => Session
  commit: (entry: Recording) => FileEntry
  smallFile: (id: string) => { meta: FileEntry; bytes: Buffer }
}
interface Upload {
  entry: Recording
  ownerId: string
  socket?: unknown
  path: string
  offset: number
  updated: number
  busy: boolean
  cancelBody?: (error: RoomError) => void
}

function metadata(input: unknown): Recording {
  const result = declaration.safeParse(input)
  if (!result.success) throw new RoomError('audio', '请提供音频名称、类型、字节数和毫秒时长')
  const { name, mime, size, durationMs } = result.data
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    Buffer.byteLength(name) > 240 ||
    /[/\\\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name)
  )
    throw new RoomError('filename', '文件名为空、过长或包含不支持的字符')
  if (!AUDIO_MIME.test(mime)) throw new RoomError('media_type', '分段传输仅支持音频', 415)
  if (size < 1 || size > STREAM_AUDIO_BYTES)
    throw new RoomError('size', '单段音频需大于 0 字节且不超过 1 GiB', 413)
  if (durationMs < 1 || durationMs > STREAM_AUDIO_MS)
    throw new RoomError('duration', '音频时长应大于 0 且不超过 2 小时')
  return { id: randomUUID(), ...result.data }
}

function missing() {
  return new RoomError('missing', '上传已取消或文件已被移除', 404)
}

function ensureSession(access: Access, ownerId: string, socket: unknown) {
  const current = access.authenticate()
  if (current.member.id !== ownerId || current.socket !== socket)
    throw new RoomError('session', '上传期间设备已重新连接，请重新选择文件', 401)
}

// Open an existing file only. If the upload is cancelled while touching disk, it can never be recreated.
async function persist(upload: Upload, offset: number, bytes: Buffer) {
  const duplicate = offset < upload.offset
  const file = await open(upload.path, duplicate ? 'r' : 'r+')
  try {
    const buffer = duplicate ? Buffer.alloc(bytes.length) : bytes
    let cursor = 0
    while (cursor < buffer.length) {
      const n = duplicate
        ? (await file.read(buffer, cursor, buffer.length - cursor, offset + cursor)).bytesRead
        : (await file.write(buffer, cursor, buffer.length - cursor, offset + cursor)).bytesWritten
      if (!n) throw new Error('incomplete part')
      cursor += n
    }
    return !duplicate || buffer.equals(bytes)
  } finally {
    await file.close()
  }
}

/** One room, one private lazy temporary directory. Only UUIDs generated here ever reach a path. */
export class SegmentedAudioStore {
  private root?: string
  private readonly uploads = new Map<string, Upload>()
  private readonly files = new Map<string, { meta: FileEntry; path: string }>()
  private readonly media = new MediaDelivery()
  private readonly retry = new Set<string>()
  private inFlight = 0
  private generation = 0
  private closed = false

  get(id: string): FileEntry | undefined {
    return this.files.get(id)?.meta
  }

  private discard(path: string) {
    try {
      rmSync(path, { force: true })
      this.retry.delete(path)
    } catch {
      // A closing stream may temporarily hold a file open on Windows.
      this.retry.add(path)
    }
  }

  private cancel(id: string, reason?: RoomError) {
    const upload = this.uploads.get(id)
    if (!upload) return
    this.uploads.delete(id)
    upload.cancelBody?.(reason ?? missing())
    this.discard(upload.path)
  }

  remove(id: string) {
    this.media.revoke((item) => item.id === id)
    this.cancel(id)
    const item = this.files.get(id)
    this.files.delete(id)
    if (item) this.discard(item.path)
  }

  drop(ownerId: string) {
    this.media.revoke((item) => item.ownerId === ownerId)
    for (const [id, item] of this.uploads)
      if (item.ownerId === ownerId) this.cancel(id, new RoomError('session', '上传设备已离线', 401))
  }

  clear() {
    this.generation++
    this.media.revoke(() => true)
    for (const id of this.uploads.keys()) this.cancel(id)
    for (const id of this.files.keys()) this.remove(id)
  }

  sweep(now: number) {
    this.media.sweep(now)
    for (const [id, item] of this.uploads) if (item.updated + UPLOAD_IDLE_MS <= now) this.cancel(id)
    for (const path of this.retry) this.discard(path)
    // Room owns committed-file expiry, including any extension for an active playlist.
  }

  dispose() {
    this.closed = true
    this.clear()
    if (this.root) {
      const root = this.root
      try {
        rmSync(root, { force: true, recursive: true })
      } catch {
        // Let closing stream handles finish before retrying. Never block shutdown on a locked file.
        void rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
          console.warn('部分音频临时文件仍被占用，请检查主机的系统临时目录。')
        })
      }
      this.retry.clear()
      this.root = undefined
    }
  }

  private create(entry: Recording, ownerId: string, socket: unknown) {
    let reserved = 0
    for (const { meta } of this.files.values()) reserved += meta.size
    for (const { entry } of this.uploads.values()) reserved += entry.size
    if (this.files.size + this.uploads.size >= LIMITS.files || reserved + entry.size > STREAM_ROOM_BYTES)
      throw new RoomError('capacity', '房间的分段音频空间不足，请先移除部分文件', 409)
    let path: string
    try {
      this.root ??= mkdtempSync(join(tmpdir(), 'nearcast-audio-'))
      path = join(this.root, entry.id)
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
    } catch {
      throw new RoomError('storage', '无法创建音频临时文件，请检查主机临时目录', 507)
    }
    const upload = { entry, path, ownerId, socket, offset: 0, updated: Date.now(), busy: false }
    this.uploads.set(entry.id, upload)
    return { id: entry.id, offset: 0 }
  }

  private async receive(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    access: Access,
    upload: Upload,
  ) {
    const raw = url.searchParams.getAll('offset')
    const offset = Number(raw[0])
    if (raw.length !== 1 || !/^\d+$/.test(raw[0] ?? '') || !Number.isSafeInteger(offset))
      throw new RoomError('offset', '请提供有效的上传偏移量')
    if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream')
      throw new RoomError('media_type', '请使用二进制音频分块', 415)
    if (upload.busy || this.inFlight >= 8) throw new RoomError('busy', '分块正在写入，请稍后重试', 429)
    const { id, size } = upload.entry
    const validate = () => {
      ensureSession(access, upload.ownerId, upload.socket)
      if (this.uploads.get(id) !== upload) throw missing()
    }
    const conflict = () =>
      sendJSON(res, 409, { code: 'offset', message: '分块与已接收内容不一致', offset: upload.offset })
    upload.busy = true
    this.inFlight++
    try {
      // Revoke an unfinished HTTP body as soon as its WebSocket goes away. The HTTP handler
      // closes the connection on this error, even if the sender has stopped sending bytes.
      const cancelled = new Promise<never>((_, reject) => {
        upload.cancelBody = reject
      })
      const bytes = await Promise.race([readBytes(req, AUDIO_PART_BYTES), cancelled])
      upload.cancelBody = undefined
      validate()
      if (!bytes.length) throw new RoomError('size', '分块内容不能为空')
      const end = offset + bytes.length
      if (offset > upload.offset || (offset < upload.offset && end > upload.offset)) return conflict()
      if (end > size) throw new RoomError('size', '分块超出声明的音频大小', 413)
      let same: boolean
      try {
        same = await persist(upload, offset, bytes)
      } catch {
        validate()
        this.remove(id)
        throw new RoomError('storage', '音频分块写入失败，请检查主机临时磁盘空间', 507)
      }
      validate()
      if (!same) return conflict()
      upload.offset = Math.max(end, upload.offset)
      upload.updated = Date.now()
      sendJSON(res, 200, { offset: upload.offset })
    } finally {
      upload.cancelBody = undefined
      upload.busy = false
      this.inFlight--
    }
  }

  private audio(id: string, access: Access): AudioFile {
    const file = this.files.get(id) ?? access.smallFile(id)
    if (!AUDIO_MIME.test(file.meta.mime)) throw new RoomError('media_type', '请选择共享音频文件', 415)
    return file
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL, access: Access): Promise<boolean> {
    const path = url.pathname
    const read = req.method === 'GET' || req.method === 'HEAD'
    if (read && path.startsWith('/api/files/')) {
      const file = this.files.get(path.slice('/api/files/'.length))
      if (!file) return false
      this.media.serve(req, res, access.authenticate().member.id, file, true)
      return true
    }
    if (!path.startsWith('/api/audio/')) return false
    if (this.closed) throw missing()
    const play = /^\/api\/audio\/play\/([^/]+)$/.exec(path)
    if (read && play) {
      const { id, ownerId } = this.media.resolve(req, url, play[1]!)
      this.media.serve(
        req,
        res,
        ownerId,
        this.audio(id, access),
        url.searchParams.get('download') === '1',
      )
      return true
    }
    if (req.method !== 'POST' && req.method !== 'DELETE') return false
    const { member, socket } = access.authenticate()
    const ownerId = member.id
    if (req.method === 'POST' && path === '/api/audio/uploads') {
      const generation = this.generation
      const entry = metadata(await readJSON(req))
      ensureSession(access, ownerId, socket)
      if (generation !== this.generation) throw missing()
      sendJSON(res, 201, this.create(entry, ownerId, socket))
      return true
    }
    const lease = /^\/api\/audio\/([^/]+)\/lease$/.exec(path)
    if (req.method === 'POST' && lease) {
      const { meta } = this.audio(lease[1]!, access)
      sendJSON(res, 200, { url: this.media.lease(req, url, ownerId, meta) })
      return true
    }
    const route = /^\/api\/audio\/uploads\/([^/]+)(\/complete)?$/.exec(path)
    if (!route) return false
    const id = route[1]!
    const finish = Boolean(route[2])
    if (finish && req.method !== 'POST') return false
    const existing = this.get(id)
    if (finish && existing?.authorId === ownerId) {
      sendJSON(res, 200, existing)
      return true
    }
    const upload = this.uploads.get(id)
    if (!upload) throw missing()
    if (upload.ownerId !== ownerId) throw new RoomError('forbidden', '只能操作本机的上传', 403)
    if (upload.socket !== socket) throw new RoomError('session', '上传已失效，请重新选择文件', 401)
    if (req.method === 'DELETE') {
      this.remove(id)
      res.writeHead(204).end()
    } else if (finish) {
      if (upload.busy || upload.offset !== upload.entry.size)
        throw new RoomError('incomplete', '音频尚未传输完成', 409)
      const meta = access.commit(upload.entry)
      this.uploads.delete(id)
      this.files.set(id, { meta, path: upload.path })
      sendJSON(res, 201, meta)
    } else await this.receive(req, res, url, access, upload)
    return true
  }
}
