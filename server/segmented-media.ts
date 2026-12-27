import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'
import { AUDIO_PART_BYTES, STREAM_AUDIO_MS } from '../shared/media.ts'
import type { FileEntry } from '../shared/protocol.ts'
import { RoomError } from './errors.ts'

export type AudioFile = { meta: FileEntry; path: string } | { meta: FileEntry; bytes: Buffer }

interface Lease {
  id: string
  ownerId: string
  address?: string
  origin: string
  ttl: number
  expires: number
}

// Both HTTP Range and fs.createReadStream use inclusive ends. No unbounded file buffers.
function range(header: string, size: number, download: boolean) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || !suffix) return
    const count = download ? suffix : Math.min(AUDIO_PART_BYTES, suffix)
    return { start: Math.max(0, size - count), end: size - 1 }
  }
  const start = Number(match[1])
  const requested = match[2] ? Number(match[2]) : size - 1
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requested) ||
    start >= size ||
    requested < start
  )
    return
  // Some media clients explicitly ask for 0-(size-1) instead of 0-. Keep probes such
  // as 0-1 exact, but bound either form for playback. Attachments retain their full range.
  const last = download ? size - 1 : Math.min(size - 1, start + AUDIO_PART_BYTES - 1)
  return { start, end: Math.min(last, requested) }
}

function attachment(name: string) {
  const value = encodeURIComponent(Buffer.from(name).toString()).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16),
  )
  return "attachment; filename*=UTF-8''" + value
}

/** Media elements cannot send the room's Authorization header. Never expose the room token in a URL. */
export class MediaDelivery {
  private readonly leases = new Map<string, Lease>()
  private readonly active = new Map<ServerResponse, { ownerId: string; id: string }>()

  lease(req: IncomingMessage, url: URL, ownerId: string, meta: FileEntry) {
    const address = req.socket.remoteAddress
    const now = Date.now()
    // Reuse one URL per live device and track. Issuing a download must not break a pending seek.
    for (const [key, lease] of this.leases) {
      if (lease.expires <= now) this.leases.delete(key)
      else if (
        lease.id === meta.id &&
        lease.ownerId === ownerId &&
        lease.address === address &&
        lease.origin === url.origin
      ) {
        lease.expires = now + lease.ttl
        return '/api/audio/play/' + key
      }
    }
    const key = randomBytes(32).toString('base64url')
    // The same media element may be retained across a long pause or another
    // full-length track. Idle expiry must cover the longest permitted neighbour.
    const ttl = STREAM_AUDIO_MS + 15 * 60_000
    this.leases.set(key, { ownerId, id: meta.id, address, origin: url.origin, ttl, expires: now + ttl })
    return '/api/audio/play/' + key
  }

  resolve(req: IncomingMessage, url: URL, key: string) {
    const lease = this.leases.get(key)
    const now = Date.now()
    if (
      !lease ||
      lease.expires <= now ||
      lease.address !== req.socket.remoteAddress ||
      lease.origin !== url.origin
    ) {
      throw new RoomError('lease', '播放地址无效或已过期，请重新获取', 404)
    }
    lease.expires = now + lease.ttl
    return lease
  }

  sweep(now: number) {
    for (const [key, lease] of this.leases) if (lease.expires <= now) this.leases.delete(key)
  }

  revoke(matches: (item: { ownerId: string; id: string }) => boolean) {
    for (const [key, lease] of this.leases) if (matches(lease)) this.leases.delete(key)
    for (const [response, reading] of this.active) {
      if (matches(reading)) {
        this.active.delete(response)
        response.destroy()
      }
    }
  }

  serve(req: IncomingMessage, res: ServerResponse, ownerId: string, file: AudioFile, download: boolean) {
    const { meta } = file
    const header = req.headers.range
    const bytes =
      header === undefined ? { start: 0, end: meta.size - 1 } : range(header, meta.size, download)
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    if (!bytes) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + meta.size, 'Content-Length': 0 }).end()
      return
    }
    const { start, end } = bytes
    if (header !== undefined)
      res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + meta.size)
    if (download) res.setHeader('Content-Disposition', attachment(meta.name))
    res.writeHead(header === undefined ? 200 : 206, {
      'Content-Type': download ? 'application/octet-stream' : meta.mime,
      'Content-Length': end - start + 1,
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    this.active.set(res, { ownerId, id: meta.id })
    res.once('close', () => this.active.delete(res))
    if ('bytes' in file) {
      res.end(file.bytes.subarray(start, end + 1))
      return
    }
    // A seek may cancel the previous response at any time. pipeline closes the file in both directions.
    pipeline(createReadStream(file.path, { start, end }), res, () => this.active.delete(res))
  }
}
