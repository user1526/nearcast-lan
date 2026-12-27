import { ensureActive } from './cancel.ts'
import type { AudioTimeline, AudioTrack } from '../shared/media.ts'

interface PendingAppend {
  requestId: number
  tracks: AudioTrack[]
  revision: number
  complete(error?: Error): void
}

/**
 * One writer per session. Keep user-selected order even when a later file would
 * decode faster. A send is only complete once the room confirms the file IDs.
 */
export class PlaylistWriter {
  private sequence = 0
  private line?: Promise<void>
  private pending?: PendingAppend

  run(signal: AbortSignal, action: () => Promise<void>): Promise<void> {
    const perform = async () => {
      ensureActive(signal)
      await action()
    }
    const result = this.line ? this.line.then(perform, perform) : perform()
    this.line = result
    const done = () => {
      if (this.line === result) this.line = undefined
    }
    void result.then(done, done)
    return result
  }

  append(
    tracks: AudioTrack[],
    audio: AudioTimeline,
    signal: AbortSignal,
    send: (requestId: number) => boolean,
  ): Promise<void> {
    ensureActive(signal)
    if (this.pending) throw new Error('请等待上一次添加完成')
    return new Promise<void>((resolve, reject) => {
      const complete = (error?: Error) => {
        if (this.pending?.complete !== complete) return
        this.pending = undefined
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        if (error) reject(error)
        else resolve()
      }
      const cancel = () => complete(new DOMException('连接已断开', 'AbortError'))
      const timer = window.setTimeout(
        () => complete(new Error('未收到主机确认，请查看播放列表后再试')),
        10_000,
      )
      const requestId = ++this.sequence
      this.pending = { tracks, requestId, revision: audio.revision, complete }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        if (!send(requestId)) complete(new Error('未能加入播放列表，请重新连接后再试'))
      } catch (error) {
        complete(error instanceof Error ? error : new Error('未能加入播放列表'))
      }
    })
  }

  observe(audio: AudioTimeline) {
    const current = this.pending
    if (!current || audio.revision <= current.revision) return
    const listed = new Set(audio.playlist?.map((item) => item.trackId))
    if (current.tracks.every((track) => listed.has(track.trackId))) current.complete()
  }

  reject(message: string, requestId?: number) {
    // The server may still process a command after its local timeout. A delayed
    // rejection belongs only to that serial number, even if the next edit is pending.
    if (requestId !== undefined && requestId !== this.pending?.requestId) return true
    if (!this.pending) return false
    this.pending.complete(new Error(message))
    return true
  }
}
