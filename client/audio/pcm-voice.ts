import { AUDIO_TRANSFER_TIMEOUT_MS } from './cache.ts'
import { PcmAsset, PCM_BLOCK_COUNT, PCM_BLOCK_MS } from './pcm.ts'
import { StreamTransferError } from './stream.ts'
import { SOFT_DRIFT_MS, startPoint, type Placement, type ScheduledVoice } from './voice.ts'

interface Schedule {
  context: AudioContext
  output: GainNode
  asset: PcmAsset
  track: Placement
  nowMs: number
  previous?: ScheduledVoice
  ended: (voice: ScheduledVoice) => void
  failed: (voice: ScheduledVoice, message: string) => void
}

interface Block {
  node: AudioBufferSourceNode
  when: number
  endMs: number
}

/** Reserve several adjacent source windows on the audio hardware's clock.
 * The JS callbacks only replenish the reserve. They don't start each block. */
export class PcmVoice implements ScheduledVoice {
  readonly startTime: number
  private readonly options: Schedule
  private readonly blocks: Block[] = []
  private referenceTime: number
  private positionMs: number
  private cursorMs: number
  private rate = 1
  private stopped = false
  private finished = false
  private request?: AbortController
  private deadline?: ReturnType<typeof setTimeout>
  private retry?: ReturnType<typeof setTimeout>
  private failure?: string

  private constructor(options: Schedule, when: number, offsetMs: number) {
    this.options = options
    this.startTime = this.referenceTime = when
    this.cursorMs = this.positionMs = offsetMs
  }

  static start(options: Schedule): PcmVoice | undefined {
    const { context, track, nowMs, previous, asset } = options
    const { when, offsetMs } = startPoint(context.currentTime, track, nowMs, previous)
    if (offsetMs >= asset.durationMs) return
    const voice = new PcmVoice(options, when, offsetMs)
    try {
      voice.fill()
      return voice
    } catch (error) {
      voice.stop()
      throw error
    }
  }

  get buffering(): boolean {
    return !this.blocks.length && !this.finished
  }

  position(time: number): number {
    return this.positionMs + (time - this.referenceTime) * 1000 * this.rate
  }

  private at(ms: number): number {
    return this.referenceTime + (ms - this.positionMs) / (1000 * this.rate)
  }

  get endTime(): number {
    return this.at(this.options.asset.durationMs)
  }

  setRate(value: number, time: number): void {
    const rate = Math.min(1.005, Math.max(0.995, value))
    const active = this.blocks[0]
    if (
      this.stopped ||
      this.finished ||
      !active ||
      active.when > time ||
      rate === this.rate ||
      (rate !== 1 && Math.abs(rate - this.rate) < 0.0001) ||
      this.at(active.endMs) - time < 0.075
    )
      return
    // Keep the sounding node. Only future nodes are re-armed, from buffers
    // already in the window. Don't race an imminent hardware boundary.
    this.positionMs = this.position(time)
    this.referenceTime = time
    this.rate = rate
    active.node.playbackRate.setValueAtTime(rate, time)
    // Updating a pending stop replaces the old one on the same audio clock.
    if (active.node.loop) active.node.stop(this.at(active.endMs))
    for (const future of this.blocks.splice(1)) this.detach(future)
    this.cursorMs = active.endMs
    this.refresh()
  }

  joinAt(time: number, target: number): number {
    if (
      time >= this.startTime &&
      target > time &&
      (this.rate !== 1 || Math.abs(this.endTime - target) * 1000 >= SOFT_DRIFT_MS)
    ) {
      this.setRate(
        (this.options.asset.durationMs - this.position(time)) / (1000 * (target - time)),
        time,
      )
    }
    return this.endTime
  }

  refresh(): void {
    if (this.stopped || this.finished) return
    try {
      this.fill()
    } catch {
      this.failure = '无法排程分段音频，请重新启用本机播放'
      if (!this.blocks.length) this.finish(this.failure)
    }
  }

  private fill(): void {
    const { context, asset } = this.options
    while (this.blocks.length < PCM_BLOCK_COUNT) {
      // A late response must never replay the time spent waiting for it.
      const time = context.currentTime
      const ms = Math.max(this.cursorMs, this.position(time))
      if (ms >= asset.durationMs) {
        if (!this.blocks.length) this.finish()
        return
      }
      const index = Math.floor(ms / PCM_BLOCK_MS)
      const buffer = asset.cached(index)
      if (!buffer) {
        if (this.failure) {
          if (!this.blocks.length) this.finish(this.failure)
        } else if (!this.request) this.fetchBlock(index)
        return
      }
      const endMs = Math.min((index + 1) * PCM_BLOCK_MS, asset.durationMs)
      const when = Math.max(time, this.at(ms))
      const block = { node: context.createBufferSource(), when, endMs }
      const { node } = block
      try {
        node.buffer = buffer
        node.connect(this.options.output)
        // playbackRate is a k-rate param. Set it before the first quantum,
        // even when "when" falls part way through a future quantum.
        node.playbackRate.setValueAtTime(this.rate, time)
        node.onended = () => this.complete(block)
        const offset = (ms - index * PCM_BLOCK_MS) / 1000
        if (buffer.sampleRate > context.sampleRate) {
          // Chromium can retire a downsampled, slowed node several quanta
          // before its real end. Keep the source alive through the explicit
          // stop at the next boundary. No second pass is scheduled.
          node.loop = true
          node.start(when, offset)
          node.stop(this.at(endMs))
        } else {
          node.start(when, offset, (endMs - ms) / 1000)
        }
      } catch (error) {
        this.detach(block)
        throw error
      }
      this.blocks.push(block)
      this.cursorMs = endMs
    }
  }

  private fetchBlock(index: number): void {
    const request = new AbortController()
    this.request = request
    this.deadline = setTimeout(() => {
      if (this.request !== request) return
      this.cancelRequest()
      this.failure = '分段音频下载超时，请检查网络后重试'
      this.refresh()
    }, AUDIO_TRANSFER_TIMEOUT_MS)
    const attempt = async (retry: boolean): Promise<void> => {
      try {
        await this.options.asset.read(index, request.signal)
      } catch (error) {
        if (this.request !== request) return
        if (!retry && error instanceof StreamTransferError) {
          this.retry = setTimeout(() => void attempt(true), 350)
          return
        }
        this.failure = this.options.asset.nativeFallback
          ? '当前音频段无法解码，请重新启用播放以使用浏览器播放器'
          : '读取分段音频失败，请检查网络后重试'
      }
      if (this.request !== request) return
      clearTimeout(this.deadline)
      this.request = undefined
      this.refresh()
    }
    void attempt(false)
  }

  private complete(block: Block): void {
    const index = this.blocks.indexOf(block)
    if (index === -1) return
    block.node.onended = null
    block.node.disconnect()
    this.blocks.splice(index, 1)
    this.refresh()
  }

  private finish(error?: string): void {
    if (this.finished || this.stopped) return
    this.finished = true
    this.cancelRequest()
    // Avoid invoking the player in the middle of a render or correction.
    queueMicrotask(() => {
      if (this.stopped) return
      if (error) this.options.failed(this, error)
      else this.options.ended(this)
    })
  }

  private cancelRequest(): void {
    clearTimeout(this.deadline)
    clearTimeout(this.retry)
    this.request?.abort()
    this.request = undefined
  }

  private detach(block: Block): void {
    block.node.onended = null
    try {
      block.node.stop()
    } catch {
      // Node creation may have succeeded while start() failed.
    }
    block.node.disconnect()
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.cancelRequest()
    for (const block of this.blocks.splice(0)) this.detach(block)
  }
}
