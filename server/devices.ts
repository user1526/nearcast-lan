import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { nativeEdition } from '../shared/edition.ts'
import { RoomError } from './errors.ts'

export const DEVICE_SECONDS = 30 * 24 * 60 * 60
const MAX_DEVICES = 128

// An explicit sentinel cannot be confused with an expired timestamp.
const PERMANENT = -1
/** Keep only random capability digests and absolute expirations. No PINs, names or session tokens. */
export class RememberedDevices {
  private readonly entries = new Map<string, number>()
  private readonly file?: string
  private writeFailed = false
  private loadFailed = false

  get persistent() {
    return !!this.file && !this.writeFailed
  }

  get storageFailed() {
    return nativeEdition && this.writeFailed
  }

  confirmRevocation() {
    if (this.storageFailed)
      throw new RoomError(
        'device_storage',
        '当前房间已停用授权，但主机无法写入磁盘。请修复主机存储权限并在重启前再次撤销，避免旧授权恢复。',
        503,
      )
  }

  constructor(file?: string) {
    this.file = file
    if (!file) return
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 32_768) {
        if (!nativeEdition) return
        throw new Error('设备记忆文件类型或大小异常')
      }
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(data)) {
        if (!nativeEdition) return
        throw new Error('设备记忆文件格式异常')
      }
      const now = Date.now()
      for (const item of data.slice(-MAX_DEVICES)) {
        if (
          Array.isArray(item) &&
          typeof item[0] === 'string' &&
          /^[a-f0-9]{64}$/.test(item[0]) &&
          Number.isSafeInteger(item[1]) &&
          ((nativeEdition && item[1] === PERMANENT) ||
            (item[1] > now && item[1] <= now + DEVICE_SECONDS * 1000))
        )
          this.entries.set(item[0], item[1])
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (nativeEdition) {
          this.writeFailed = this.loadFailed = true
          this.entries.clear()
        }
        console.warn('设备记忆文件不可用，需要重新配对。')
      }
    }
  }

  private save() {
    if (!this.file) return
    // A small, bounded file on infrequent pairing/revocation events. Replace atomically
    // so concurrent requests never commit stale permissions over a newer revocation.
    const temp = this.file + '.' + randomUUID()
    let created = false
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      const fd = openSync(temp, 'wx', 0o600)
      created = true
      try {
        writeFileSync(fd, JSON.stringify([...this.entries]))
      } finally {
        closeSync(fd)
      }
      renameSync(temp, this.file)
      this.writeFailed = false
    } catch {
      this.writeFailed = true
      if (created) {
        try {
          unlinkSync(temp)
        } catch {
          // Never delete a file that was not created by this save attempt.
        }
      }
      console.warn('无法更新设备记忆文件，请检查 .local 目录权限。重启前请核对已撤销的授权。')
    }
  }

  lookup(secret: string | undefined): string | undefined {
    if (!secret || !/^[\w-]{43}$/.test(secret)) return
    const digest = createHash('sha256').update(secret).digest('hex')
    const expiry = this.entries.get(digest)
    if (expiry === PERMANENT || (expiry !== undefined && expiry > Date.now())) return digest
  }

  permanent(digest?: string) {
    return !!digest && this.entries.get(digest) === PERMANENT
  }

  issue(previous?: string, permanent = false, replacing?: string) {
    if (this.loadFailed || (permanent && (!nativeEdition || !this.persistent)))
      throw new Error('无法持久化设备授权')
    const secret = randomBytes(32).toString('base64url')
    const digest = createHash('sha256').update(secret).digest('hex')
    const before = permanent || (nativeEdition && this.file) ? new Map(this.entries) : undefined
    const now = Date.now()
    for (const [id, expires] of this.entries)
      if ((expires !== PERMANENT && expires <= now) || id === previous || id === replacing)
        this.entries.delete(id)
    if (this.entries.size >= MAX_DEVICES) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(digest, permanent ? PERMANENT : now + DEVICE_SECONDS * 1000)
    this.save()
    if (before && this.writeFailed) {
      this.entries.clear()
      for (const [id, expires] of before) this.entries.set(id, expires)
      throw new Error('无法持久化设备授权')
    }
    return { digest, secret }
  }

  revoke(digest?: string) {
    // Never replace an unreadable grant list with a partial one. Only the
    // administrator's explicit clear-all is allowed to reset this file.
    if (this.loadFailed) return
    if ((digest && this.entries.delete(digest)) || this.storageFailed) this.save()
  }

  clear() {
    if (!this.entries.size && !this.storageFailed) return
    this.entries.clear()
    this.save()
    if (!this.writeFailed) this.loadFailed = false
  }
}
