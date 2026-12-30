import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { RoomError } from './errors.ts'

const assetList = new Map<string, [string, string]>([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/live-processor.js', ['live-processor.js', 'text/javascript; charset=utf-8']],
  ['/receiver-processor.js', ['receiver-processor.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/nearcast-android.apk', ['nearcast-android.apk', 'application/vnd.android.package-archive']],
  ['/nearcast-tv.apk', ['nearcast-tv.apk', 'application/vnd.android.package-archive']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
])

function acceptsGzip(header: string | undefined) {
  return (
    header
      ?.split(',')
      .some((part) => /^\s*gzip(?:\s*;\s*q\s*=\s*(?:1(?:\.0+)?|0?\.\d*[1-9]\d*))?\s*$/i.test(part)) ??
    false
  )
}

interface Asset {
  modified: number
  content: Buffer
  gzip?: Buffer
}

/** Only these static files can be served. API replies, secrets and uploads never enter this cache. */
export class WebAssets {
  private readonly root: string
  private cache = new Map<string, Asset>()
  constructor(root: string) {
    this.root = root
  }

  hasAndroid() {
    return existsSync(join(this.root, 'nearcast-android.apk'))
  }
  hasTV() {
    return existsSync(join(this.root, 'nearcast-tv.apk'))
  }
  async respond(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const entry = assetList.get(path)
    if (!entry || !['GET', 'HEAD'].includes(req.method ?? '')) return false
    const [file, type] = entry
    const local = join(this.root, file)
    let asset = this.cache.get(file)
    try {
      const details = await stat(local)
      if (!asset || asset.modified !== details.mtimeMs || asset.content.length !== details.size) {
        asset = { modified: details.mtimeMs, content: await readFile(local) }
        this.cache.set(file, asset)
      }
    } catch (error) {
      if (file.endsWith('.apk') && (error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new RoomError('build', '请先执行 npm run build', 503)
    }
    const compress =
      !file.endsWith('.apk') &&
      asset.content.length >= 2048 &&
      acceptsGzip(req.headers['accept-encoding'])
    const bytes = compress ? (asset.gzip ??= gzipSync(asset.content)) : asset.content
    res.writeHead(200, {
      Vary: 'Accept-Encoding',
      'Content-Type': type,
      ...(file.endsWith('.apk') && {
        'Content-Disposition': 'attachment; filename="' + file + '"',
      }),
      'Content-Length': bytes.length,
      ...(compress && { 'Content-Encoding': 'gzip' }),
    })
    res.end(req.method === 'HEAD' ? undefined : bytes)
    return true
  }
}
