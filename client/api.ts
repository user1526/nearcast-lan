import { ensureActive, requestDeadline } from './cancel.ts'
import { AUDIO_PART_BYTES } from '../shared/media.ts'
import {
  credentials,
  fileEntry,
  serverInfo,
  type Credentials,
  type FileEntry,
  type JoinRequest,
  type ServerInfo,
} from '../shared/protocol.ts'

export interface TransferPort {
  info(): Promise<ServerInfo>
  join(identity: JoinRequest): Promise<Credentials>
  restoreDevice?(identity: Pick<JoinRequest, 'name' | 'kind'>): Promise<Credentials>
  rememberDevice?(token: string, permanent?: boolean): Promise<void>
  forgetDevice?(): Promise<void>
  upload(
    token: string,
    file: File,
    progress: (percent: number) => void,
    signal: AbortSignal,
  ): Promise<FileEntry>
  uploadSegmented?(
    token: string,
    file: File,
    durationMs: number,
    progress: (percent: number) => void,
    signal: AbortSignal,
  ): Promise<FileEntry>
  sourceURL?(token: string, id: string, signal: AbortSignal): Promise<string>
  download(token: string, id: string, signal: AbortSignal): Promise<ArrayBuffer>
}

async function requireOK(response: Response) {
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    throw new Error(
      body && typeof body === 'object' && 'message' in body
        ? String(body.message)
        : '主机暂时无法完成请求',
    )
  }
  return response
}

function requestHeaders(token?: string) {
  return { 'X-Nearcast': '1', ...(token ? { Authorization: 'Bearer ' + token } : {}) }
}

async function transferJSON(path: string, init: RequestInit, signal: AbortSignal, retry = false) {
  for (let attempt = 0; ; attempt++) {
    ensureActive(signal)
    const cancel = new AbortController()
    const stop = () => cancel.abort(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => cancel.abort(new DOMException('上传超时', 'TimeoutError')), 60_000)
    let transient = true
    try {
      const response = await fetch(path, {
        method: 'POST',
        ...init,
        signal: cancel.signal,
        redirect: 'error',
      })
      transient = response.ok || response.status === 429 || response.status >= 500
      await requireOK(response)
      return await response.json()
    } catch (error) {
      ensureActive(signal)
      if (!retry || !transient || attempt >= 3) throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
    // Only byte-addressed parts and the idempotent finalization can be retried.
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', stop)
          resolve()
        },
        250 * 2 ** attempt,
      )
      signal.addEventListener('abort', stop, { once: true })
    })
  }
}

export const httpTransfer: TransferPort = {
  async uploadSegmented(token, file, durationMs, progress, signal) {
    const headers = requestHeaders(token)
    const created = await transferJSON(
      '/api/audio/uploads',
      {
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: file.name,
          mime: file.type.split(';')[0],
          size: file.size,
          durationMs,
        }),
      },
      signal,
    )
    if (typeof created?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(created.id) || created.offset !== 0)
      throw new Error('主机未返回有效的上传标识')
    const path = '/api/audio/uploads/' + created.id
    try {
      for (let offset = 0; offset < file.size;) {
        const end = Math.min(file.size, offset + AUDIO_PART_BYTES)
        const next = await transferJSON(
          path + '?offset=' + offset,
          {
            headers: { ...headers, 'Content-Type': 'application/octet-stream' },
            body: file.slice(offset, end),
          },
          signal,
          true,
        )
        if (next?.offset !== end) throw new Error('主机返回的音频位置与本机不一致，请重新上传')
        offset = end
        progress(Math.min(99, Math.floor((100 * offset) / file.size)))
      }
      const entry = fileEntry.parse(await transferJSON(path + '/complete', { headers }, signal, true))
      if (
        entry.id !== created.id ||
        !entry.segmented ||
        entry.size !== file.size ||
        entry.durationMs !== durationMs
      )
        throw new Error('分段音频确认失败')
      progress(100)
      return entry
    } catch (error) {
      void fetch(path, {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: requestDeadline(5000),
      }).catch(() => {})
      throw error
    }
  },
  async sourceURL(token, id, signal) {
    const result = await transferJSON(
      '/api/audio/' + encodeURIComponent(id) + '/lease',
      { headers: requestHeaders(token) },
      signal,
      true,
    )
    if (
      typeof result?.url !== 'string' ||
      !/^\/api\/audio\/play\/[a-zA-Z0-9_-]{20,128}$/.test(result.url)
    )
      throw new Error('主机返回的播放地址无效')
    return result.url
  },
  async info() {
    const response = await requireOK(
      await fetch('/api/info', { headers: requestHeaders(), signal: requestDeadline(8000) }),
    )
    const parsed = serverInfo.safeParse(await response.json())
    if (!parsed.success) throw new Error('协议版本不同，请刷新页面或更新主机')
    return parsed.data
  },
  async join(identity) {
    const response = await requireOK(
      await fetch('/api/join', {
        method: 'POST',
        headers: { ...requestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(identity),
        signal: requestDeadline(8000),
      }),
    )
    return credentials.parse(await response.json())
  },
  async restoreDevice(identity) {
    const response = await requireOK(
      await fetch('/api/device', {
        method: 'POST',
        redirect: 'error',
        headers: { ...requestHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(identity),
        signal: requestDeadline(8000),
      }),
    )
    return credentials.parse(await response.json())
  },
  async rememberDevice(token, permanent = false) {
    await requireOK(
      await fetch('/api/device/remember' + (permanent ? '?permanent=1' : ''), {
        method: 'POST',
        redirect: 'error',
        headers: requestHeaders(token),
        signal: requestDeadline(8000),
      }),
    )
  },
  async forgetDevice() {
    await requireOK(
      await fetch('/api/device', {
        method: 'DELETE',
        redirect: 'error',
        keepalive: true,
        headers: requestHeaders(),
        signal: requestDeadline(8000),
      }),
    )
  },
  upload(token, file, progress, signal) {
    return new Promise((resolve, reject) => {
      ensureActive(signal)
      const xhr = new XMLHttpRequest()
      const cancel = () => xhr.abort()
      xhr.open('POST', '/api/files?name=' + encodeURIComponent(file.name))
      for (const [key, value] of Object.entries(requestHeaders(token))) xhr.setRequestHeader(key, value)
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
      xhr.responseType = 'json'
      xhr.timeout = 120_000
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) progress(Math.min(99, Math.round((e.loaded / e.total) * 100)))
      }
      xhr.onload = () => {
        if (xhr.status !== 201) return reject(new Error(xhr.response?.message || '上传未完成，请重试'))
        const result = fileEntry.safeParse(xhr.response)
        if (result.success) resolve(result.data)
        else reject(new Error('主机返回的文件格式不正确'))
      }
      xhr.onerror = () => reject(new Error('上传失败，请检查网络'))
      xhr.ontimeout = () => reject(new Error('上传超时，请重试'))
      xhr.onabort = () => reject(new DOMException('已取消上传', 'AbortError'))
      xhr.onloadend = () => signal.removeEventListener('abort', cancel)
      signal.addEventListener('abort', cancel, { once: true })
      xhr.send(file)
    })
  },
  async download(token, id, signal) {
    const response = await requireOK(
      await fetch('/api/files/' + encodeURIComponent(id), { headers: requestHeaders(token), signal }),
    )
    return response.arrayBuffer()
  },
}
