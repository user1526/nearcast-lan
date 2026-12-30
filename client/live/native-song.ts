import { LIVE_BYTES, LIVE_FRAME_MS } from '../../shared/live.ts'
import { localId } from '../cinema/id.ts'
import { observeNative, postNative } from '../native.ts'
import { ROOM_DRAIN_MS, type FileEvents } from './file.ts'

// The only reference to the document is a short-lived handle issued for this
// picker. No path, URL or filename goes to the room. Until the user explicitly
// prepares the return, leaving this view revokes even that handle.
export type SongChoice = {
  song: string
  name: string
  duration: number
  claim(): void
}
export function chooseNativeSong(signal: AbortSignal) {
  return new Promise<SongChoice | undefined>((resolve, reject) => {
    if (signal.aborted) return resolve(undefined)
    const id = localId().replaceAll('-', '')
    let live = true
    const close = () => {
      if (!live) return
      detach()
      postNative({ type: 'songClose', id })
      resolve(undefined)
    }
    const detach = () => {
      live = false
      unobserve()
      clearTimeout(expiry)
      signal.removeEventListener('abort', close)
    }
    const expiry = setTimeout(() => {
      reject(new Error('选曲等待超时，请重新选择。'))
      close()
    }, 180000)
    const unobserve = observeNative((event) => {
      if (!('id' in event) || event.id !== id) return
      if (event.type === 'songError') {
        reject(new Error(event.message))
        close()
      } else if (event.type === 'songCancel') close()
      else if (event.type === 'songReady') {
        unobserve()
        clearTimeout(expiry)
        const deadline = Date.now() + 60000
        resolve({
          song: id,
          name: event.name,
          duration: event.durationMs,
          claim() {
            if (!live || Date.now() > deadline) {
              close()
              throw new Error('这首歌已关闭，请重新选择。')
            }
            detach()
          },
        })
      }
    })
    signal.addEventListener('abort', close, { once: true })
    if (!postNative({ type: 'songPick', id })) {
      reject(new Error('无法打开系统选曲窗口。'))
      close()
    }
  })
}

// MediaCodec decodes into PCM only. In particular, never call HTMLMediaElement.play()
// in this mode. Chromium would acquire focus from our own playback service.
export class NativeSong {
  readonly name: string
  readonly duration: number
  private readonly id: string
  private readonly events: FileEvents
  private epoch = 0
  private closed = false
  private off?: () => void
  private timer?: ReturnType<typeof setInterval>
  private release?: ReturnType<typeof setTimeout>
  private sentAt?: number
  private progressAt = 0
  private continuous = false
  private readonly zero = new Uint8Array(LIVE_BYTES)
  position = 0
  playing = false
  finishing = false
  constructor(choice: SongChoice, events: FileEvents) {
    choice.claim()
    this.name = choice.name
    this.id = choice.song
    this.duration = choice.duration
    this.events = events
  }
  start() {
    if (this.closed || this.off) return
    if (!postNative({ type: 'songPrepare', id: this.id })) throw new Error('本机音乐解码连接已断开。')
    this.off = observeNative((event) => {
      if (!('id' in event) || event.id !== this.id) return
      if (event.type === 'songError' && (event.epoch === undefined || event.epoch === this.epoch))
        return this.fail(event.message)
      if (
        !this.playing ||
        (event.type !== 'songFrame' && event.type !== 'songEnd') ||
        event.epoch !== this.epoch
      )
        return
      if (event.type === 'songEnd') {
        this.position = this.duration
        this.finishing = true
        this.standby()
        return
      }
      if (event.positionMs !== this.position || event.positionMs >= this.duration)
        return this.fail('音乐解码中断，请重新选择歌曲。')
      let pcm: Uint8Array
      try {
        const binary = atob(event.pcm)
        if (binary.length !== LIVE_BYTES) throw new Error()
        pcm = new Uint8Array(LIVE_BYTES)
        for (let i = 0; i < pcm.length; i++) pcm[i] = binary.charCodeAt(i)
      } catch {
        return this.fail('音乐数据有误，请重新选择歌曲。')
      }
      const next = Math.min(this.duration, event.positionMs + LIVE_FRAME_MS)
      const update = Math.floor(this.position / 1000) !== Math.floor(next / 1000)
      this.position = next
      this.progressAt = performance.now()
      this.send(pcm)
      if (!this.closed && !postNative({ type: 'songAck', id: this.id, epoch: event.epoch })) this.fail()
      if (!this.closed && update) this.events.change()
    })
    this.timer = setInterval(() => {
      const now = performance.now()
      if (this.playing && now - this.progressAt >= 6000)
        return this.fail('读取歌曲超时，请检查文件或存储设备。')
      if (this.sentAt === undefined || now - this.sentAt >= 900) this.send()
    }, 1000)
    this.standby()
  }
  private send(pcm?: Uint8Array) {
    const now = performance.now()
    const skipped =
      this.continuous && pcm
        ? 0
        : Math.max(0, Math.round((now - (this.sentAt ?? now)) / LIVE_FRAME_MS) - 1)
    this.continuous = !!pcm
    this.sentAt = now
    this.events.frame(pcm ?? this.zero, skipped)
  }
  private standby() {
    this.playing = this.continuous = false
    clearTimeout(this.release)
    this.release = setTimeout(
      () => {
        this.stop()
        this.events.ended(this.finishing ? undefined : '单曲等待已满一分钟，已释放音频。')
      },
      this.finishing ? ROOM_DRAIN_MS : 60000,
    )
    this.events.change()
  }
  private play() {
    this.playing = true
    this.continuous = false
    this.progressAt = performance.now()
    clearTimeout(this.release)
    if (!postNative({ type: 'songPlay', id: this.id, epoch: ++this.epoch, positionMs: this.position }))
      return this.fail()
    this.events.change()
  }
  async toggle() {
    if (this.closed || !this.off || this.finishing) return
    if (this.playing) {
      if (!postNative({ type: 'songPause', id: this.id, epoch: ++this.epoch })) return this.fail()
      this.standby()
    } else {
      if (this.position >= this.duration) this.position = 0
      this.play()
    }
  }
  seek(ms: number) {
    if (this.closed || !this.off || this.finishing || !Number.isFinite(ms)) return
    const next = Math.min(this.duration - 1, Math.max(0, Math.round(ms)))
    if (next === this.position) return
    this.position = next
    if (this.playing) this.play()
    else this.events.change()
  }
  private fail(message = '本机音乐解码连接已断开。') {
    this.stop()
    this.events.ended(message)
  }
  stop() {
    if (this.closed) return
    this.closed = true
    this.playing = false
    this.off?.()
    clearInterval(this.timer)
    clearTimeout(this.release)
    postNative({ type: 'songClose', id: this.id })
  }
}
