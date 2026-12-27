import type { FileEntry } from '../shared/protocol.ts'
import { LIMITS } from '../shared/protocol.ts'
import { RoomError } from './errors.ts'

/** One transient, synchronous index per room. Never use an uploaded name as a path. */
export interface FileStore {
  readonly count: number
  readonly usedBytes: number
  put(meta: FileEntry, content: Buffer): void
  get(id: string): { meta: FileEntry; bytes: Buffer } | undefined
  remove(id: string): void
  clear(): void
}

export class MemoryFileStore implements FileStore {
  private readonly files = new Map<string, { meta: FileEntry; bytes: Buffer }>()
  private used = 0

  get count() {
    return this.files.size
  }
  get usedBytes() {
    return this.used
  }

  put(meta: FileEntry, bytes: Buffer) {
    if (this.files.has(meta.id) || meta.size !== bytes.length)
      throw new RoomError('file', '文件标识或大小无效', 409)
    this.files.set(meta.id, { meta, bytes })
    this.used += bytes.length
  }
  get(id: string) {
    return this.files.get(id)
  }
  remove(id: string) {
    const item = this.files.get(id)
    if (!item) return
    this.files.delete(id)
    this.used -= item.bytes.length
  }
  clear() {
    this.files.clear()
    this.used = 0
  }
}

export function ensureSpace(files: FileStore, size: number) {
  if (!Number.isSafeInteger(size) || size < 1 || size > LIMITS.fileBytes)
    throw new RoomError('size', '单文件需大于 0 字节且不超过 64 MiB', 413)
  if (files.count >= LIMITS.files || files.usedBytes + size > LIMITS.storageBytes) {
    throw new RoomError('capacity', '房间空间不足，请先移除不需要的文件', 409)
  }
}
