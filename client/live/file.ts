import { LIVE_BURST_MS, LIVE_BYTES, LIVE_FRAME_MS } from '../../shared/live.ts'
import { MUSIC_TARGET_MS, musicRange } from '../../shared/timing.ts'
import { openPcmTap } from '../audio/native-sink.ts'
import { renderContext } from '../audio/render-context.ts'
import { nativeNotice } from '../native.ts'
import { closeContext, waitFor } from './runtime.ts'

// A peer can have a +5000 ms route and 15 ms rear offset even when the
// publisher uses browser audio. Include a full legal burst and packet padding.
export const ROOM_DRAIN_MS = MUSIC_TARGET_MS + musicRange.max + 5015 + LIVE_BURST_MS + 3 * LIVE_FRAME_MS
const STALL_MS = 5000

export type FileEvents = {
  frame(pcm: Uint8Array, skipped?: number): void
  ended(message?: string): void
  change(): void
}

/** No upload, microphone, projection or second speaker path. The selected
 * file is decoded incrementally by a detached local media element. Only
 * the room return is connected to an audible output. */
export class FileMusic {
  readonly name: string
  private readonly media: HTMLAudioElement
  private readonly events: FileEvents
  private readonly cancel = new AbortController()
  private readonly url: string
  private context?: AudioContext
  private input?: MediaElementAudioSourceNode
  private tap?: Awaited<ReturnType<typeof openPcmTap>>
  private release?: ReturnType<typeof setTimeout>
  private drain?: ReturnType<typeof setTimeout>
  private pilot?: ReturnType<typeof setInterval>
  private lastSent?: number
  private lastSampleMs?: number
  private lastPcmAt = 0
  private progressAt = 0
  private progressMs = 0
  private seeking = false
  private parked = false
  private updateSecond = -1
  private started = false
  private control = 0
  private idle = true
  private ending = false
  private silent = new Uint8Array(LIVE_BYTES)

  constructor(file: File, events: FileEvents) {
    if (
      !file.size ||
      (file.type &&
        !/^audio\//i.test(file.type) &&
        !/\.(?:aac|flac|mp3|wav|m4a|ogg|opus|oga|webm)$/i.test(file.name))
    )
      throw new Error('请选择可读取的音乐文件。')
    this.media = new Audio()
    this.media.preload = 'metadata'
    this.name = file.name
    this.events = events
    this.url = URL.createObjectURL(file)
  }
  get playing() {
    return !this.idle && !this.ending
  }
  get finishing() {
    return this.ending
  }
  get position() {
    return Math.round(this.media.currentTime * 1000) || 0
  }
  get duration() {
    return Math.round(this.media.duration * 1000) || 0
  }

  async start() {
    const media = this.media
    const { signal } = this.cancel
    const context = (this.context = renderContext())
    const input = (this.input = context.createMediaElementSource(media))
    const tap = openPcmTap(
      context,
      ({ bytes, frame }) => {
        if (signal.aborted || this.idle || this.seeking || media.seeking) return
        const at = frame / context.sampleRate
        if (context.currentTime - at > 0.4) return
        this.emit(new Uint8Array(bytes), at * 1000)
      },
      () => this.events.ended('这台设备的音乐解码已中断。'),
    )
    const load = new Promise<void>((resolve, reject) => {
      media.onloadedmetadata = () => {
        if (Number.isFinite(media.duration) && media.duration > 0) resolve()
        else reject(new Error('无法读取这首歌的时长。请换用本地 MP3、M4A 或 WAV。'))
      }
      media.onerror = () => {
        const message = '无法解码这首歌。请换用可读取、无保护的音频文件。'
        if (!this.started) reject(new Error(message))
        else this.events.ended(message)
      }
      media.src = this.url
      media.load()
    })
    await waitFor(
      Promise.all([
        load,
        tap.then((out) => {
          if (signal.aborted) return out.release()
          this.tap = out
          input.connect(out.node)
          // The tap writes silence to this output, including the script fallback.
          out.node.connect(context.destination)
        }),
      ]),
      signal,
      18000,
    )
    if (signal.aborted) return
    this.started = true
    media.ontimeupdate = () => {
      const second = Math.floor(media.currentTime)
      if (this.updateSecond === second) return
      this.updateSecond = second
      this.events.change()
    }
    media.onpause = () => {
      // An earlier pause event can arrive after a very quick resume. Natural
      // completion also queues a pause before the final decoder callbacks.
      if (media.paused && !media.ended && !media.seeking && this.playing) this.interrupt()
    }
    media.onseeked = () => {
      if (!this.seeking || media.seeking || signal.aborted || this.ending) return
      this.seeking = false
      if (this.playing) {
        try {
          this.wakeInput()
        } catch {
          this.interrupt()
        }
      }
      this.events.change()
    }
    media.onended = () => this.finish()
    this.pilot = setInterval(() => this.checkPlayback(), 1000)
    this.standby()
  }

  private finish() {
    const context = this.context
    if (!context || this.cancel.signal.aborted || this.ending) return
    this.ending = true
    ++this.control
    clearTimeout(this.release)
    this.events.change()
    // Drain the decoder before switching to quiet pilots. Closing the
    // room stream too early would also purge a slow speaker's native queue.
    const node = this.tap?.node
    const blockMs = node && 'bufferSize' in node ? (node.bufferSize * 1000) / context.sampleRate : 0
    this.drain = setTimeout(
      () => {
        if (!this.cancel.signal.aborted) this.standby(ROOM_DRAIN_MS)
      },
      Math.max(300, 2 * blockMs + LIVE_FRAME_MS),
    )
  }

  private emit(bytes: Uint8Array, sampleMs?: number) {
    const now = performance.now()
    // Only cross a pause, seek or pilot boundary on the wall clock. Within
    // a render run, delayed callbacks can deliver many contiguous packets.
    const elapsed =
      sampleMs !== undefined && this.lastSampleMs !== undefined
        ? sampleMs - this.lastSampleMs
        : now - (this.lastSent ?? now)
    const skipped = Math.max(0, Math.round(elapsed / LIVE_FRAME_MS) - 1)
    if (sampleMs !== undefined) this.lastPcmAt = now
    this.lastSampleMs = sampleMs
    this.lastSent = now
    this.events.frame(bytes, skipped)
  }

  private parkInput() {
    if (this.parked) return
    this.parked = true
    this.lastSampleMs = undefined
    this.tap?.pause(true)
  }

  private wakeInput() {
    const { tap, input, context } = this
    if (!tap || !input || !context) return
    this.progressAt = this.lastPcmAt = performance.now()
    this.progressMs = this.position
    if (this.seeking) return
    // Worklet pause/wake markers fence off queued messages. ScriptProcessor
    // can retain old samples inside its input buffer even after encoder reset.
    if (this.parked && tap.script) tap.flush(input, context.destination)
    this.parked = false
    tap.pause(false)
  }

  private interrupt() {
    this.standby()
    nativeNotice(
      this.seeking
        ? '单曲跳转未完成，已暂停。请重新选择播放位置。'
        : '单曲播放中断，已暂停。请点播放按钮继续。',
    )
  }

  private checkPlayback() {
    const now = performance.now()
    if (this.playing) {
      if (this.media.ended) return this.finish()
      // A stalled fetch can still have playable buffered data, and a stalled
      // decoder can emit zeroes. Check actual progress independently of PCM.
      const position = this.position
      if (!this.seeking && position > this.progressMs) {
        this.progressMs = position
        this.progressAt = now
      }
      if (now - Math.min(this.progressAt, this.lastPcmAt) >= STALL_MS) this.interrupt()
    }
    // Keep the room return active during standby, a slow play() or a seek.
    const minGap = this.idle || this.seeking ? LIVE_FRAME_MS : 900
    if (this.lastSent === undefined || now - this.lastSent >= minGap) this.emit(this.silent)
  }

  private standby(timeout = 60000) {
    if (!this.idle) {
      ++this.control
      this.idle = true
      this.parkInput()
      this.media.pause()
    }
    if (this.context?.state === 'running') void this.context.suspend().catch(() => {})
    clearTimeout(this.release)
    this.release = setTimeout(
      () => this.events.ended(this.ending ? undefined : '单曲等待已满一分钟，已释放音频。'),
      timeout,
    )
    this.events.change()
  }
  async toggle() {
    const context = this.context
    if (!context || this.ending || this.cancel.signal.aborted || !this.started) return
    if (this.playing) {
      this.standby()
      return
    }
    const control = ++this.control
    clearTimeout(this.release)
    this.idle = false
    this.events.change()
    try {
      this.wakeInput()
      await waitFor(Promise.all([context.resume(), this.media.play()]), this.cancel.signal, 8000)
    } catch {
      if (this.control !== control || this.cancel.signal.aborted) return
      this.standby()
      throw new Error('未能播放音乐。请检查文件格式和本机播放权限。')
    }
  }
  seek(ms: number) {
    if (this.ending || this.cancel.signal.aborted || !this.started || !Number.isFinite(ms)) return
    const seconds = Math.min(this.media.duration, Math.max(0, ms / 1000))
    if (seconds === this.media.currentTime && !this.seeking) return
    try {
      this.media.currentTime = seconds
    } catch {
      nativeNotice('无法跳转到这个位置，请重新选择播放位置。')
      return
    }
    this.seeking = true
    this.parkInput()
    this.progressAt = this.lastPcmAt = performance.now()
    this.events.change()
  }
  stop() {
    if (this.cancel.signal.aborted) return
    this.cancel.abort()
    this.idle = true
    clearTimeout(this.drain)
    clearInterval(this.pilot)
    clearTimeout(this.release)
    this.media.onpause = this.media.onseeked = null
    this.media.onloadedmetadata =
      this.media.onended =
      this.media.onerror =
      this.media.ontimeupdate =
        null
    this.media.pause()
    this.input?.disconnect()
    this.tap?.release()
    this.media.removeAttribute('src')
    this.media.load()
    URL.revokeObjectURL(this.url)
    closeContext(this.context)
  }
}
