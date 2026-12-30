import { nativeInfo, observeNative } from '../native.ts'
import { nativeLatency, observeSink } from '../audio/native-sink.ts'
import { speakerSettings, observeSpeakers } from '../audio/speakers.ts'
import { timingMax } from './playout.ts'
import { mobilePlayback, outputLatencySeconds, PlaybackOutput } from '../audio/playback-session.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { renderContext } from '../audio/render-context.ts'

function useGraph() {
  return (
    nativeEdition ||
    !!nativeInfo() ||
    mobilePlayback() ||
    speakerSettings().role !== 'stereo' ||
    speakerSettings().volume !== 100
  )
}

const MAX_DELAY_SECONDS = nativeEdition ? 10 : (timingMax.buffer + timingMax.audio) / 1000

/**
 * Exactly one path can be audible. A zero-delay track uses native A/V playback.
 * Only an explicit local unmute may start the optional Web Audio path.
 */
export class ScreenAudio {
  readonly #video: HTMLVideoElement
  readonly #onChange: (enabled: boolean) => void
  readonly #onError: (message: string) => void
  readonly #onOutputLead?: (ms: number) => void
  #track?: MediaStreamTrack
  #context?: AudioContext
  #input?: MediaStreamAudioSourceNode
  #delay?: DelayNode
  #playback?: PlaybackOutput
  #timeout?: ReturnType<typeof setTimeout>
  #probe?: ReturnType<typeof setTimeout>
  #browserLatency?: number
  #reportedLead = 0
  #generation = 0
  #ms = 0
  #enabled = false
  #visible = true
  #disposed = false
  readonly #unsubscribe: Array<() => void> = []

  constructor(
    video: HTMLVideoElement,
    options: {
      onChange: (enabled: boolean) => void
      onError: (message: string) => void
      onOutputLead?: (ms: number) => void
    },
  ) {
    this.#video = video
    this.#onChange = options.onChange
    this.#onError = options.onError
    this.#onOutputLead = options.onOutputLead
    const change = () => {
      if (!this.#enabled || !this.#visible) return
      if (!this.#context && useGraph()) this.#start()
      else this.#applyDelay()
    }
    this.#unsubscribe.push(
      observeSpeakers(change),
      observeNative((e) => {
        if (e.type === 'ready') change()
        if (e.type === 'action' && e.action === 'stop') this.#mute()
      }),
      observeSink(() => this.#applyDelay()),
    )
    this.#video.muted = true
  }

  // WebView can report zero outputLatency until the hardware has rendered a
  // few blocks. Settle the output budget on start, resume and device changes.
  // A manual offset must never be the trigger for discovering this latency.
  #calibrate = () => {
    if (!nativeEdition) return
    clearTimeout(this.#probe)
    const context = this.#context
    if (!context) return
    const waits = [80, 240, 600, 1080]
    const sample = () => {
      if (context !== this.#context || context.state !== 'running' || this.#disposed) return
      if (nativeLatency(context) === undefined) {
        this.#browserLatency = outputLatencySeconds(context)
        this.#applyDelay()
        const wait = waits.shift()
        if (wait) this.#probe = setTimeout(sample, wait)
      }
    }
    sample()
  }

  #applyDelay() {
    if (!this.#delay || !this.#context) return
    const device = nativeLatency(this.#context)
    const latency =
      device ?? (nativeEdition ? (this.#browserLatency ??= outputLatencySeconds(this.#context)) : 0)
    this.#delay.delayTime.value = Math.max(0, this.#ms / 1000 - latency)
    if (!nativeEdition || this.#disposed) return
    if (device !== undefined) this.#browserLatency = undefined
    const ms = Math.round(latency * 1000)
    if (ms !== this.#reportedLead) {
      this.#reportedLead = ms
      this.#onOutputLead?.(ms)
    }
  }

  configure(track: MediaStreamTrack | undefined, ms: number, visible: boolean) {
    if (this.#disposed) return
    if (track?.readyState !== 'live') track = undefined
    if (this.#track === track && this.#ms === ms && this.#visible === visible) return
    const replaced = this.#track !== track
    this.#track = track
    this.#visible = visible
    this.#ms = Number.isFinite(ms) ? Math.min(MAX_DELAY_SECONDS * 1000, Math.max(0, ms)) : 0
    if (replaced) {
      // New incoming audio always requires a fresh opt-in.
      this.#mute()
      return
    }
    if (!this.#enabled) return
    // Video buffers can sleep while the locally enabled audio continues.
    if (!visible) return
    if ((this.#ms || useGraph()) && this.#delay) {
      this.#applyDelay()
      this.#resume()
      return
    }
    this.#start()
  }

  #resume() {
    const context = this.#context
    this.#playback?.updatePlayback()
    if (!context || context.state === 'running' || !this.#enabled) return
    const generation = this.#generation
    void context.resume().catch(() => {
      if (this.#visible) this.#failed(generation)
    })
  }

  mute() {
    if (this.#enabled) this.#mute()
  }
  toggle() {
    if (this.#disposed || !this.#track || !this.#visible) return
    if (this.#enabled) return this.#mute()
    this.#enabled = true
    this.#onChange(true)
    this.#start()
  }

  #start() {
    if (!this.#track) return
    const generation = ++this.#generation
    clearTimeout(this.#timeout)
    try {
      let ready: Promise<unknown>
      if (
        !this.#ms &&
        (!useGraph() || typeof AudioContext !== 'function' || !AudioContext.prototype.createDelay)
      ) {
        this.#releaseGraph()
        this.#video.muted = false
        ready = this.#video.play()
      } else {
        this.#video.muted = true
        const context = (this.#context ??= renderContext())
        this.#playback = new PlaybackOutput(context, () => this.#resume(), 'screen')
        const input = (this.#input = context.createMediaStreamSource(new MediaStream([this.#track])))
        const delay = (this.#delay = context.createDelay(MAX_DELAY_SECONDS))
        this.#applyDelay()
        input.connect(delay)
        delay.connect(this.#playback.destination)
        ready = Promise.all([context.resume(), this.#video.play()])
      }
      // Some browsers leave resume() pending until the next user action.
      this.#timeout = setTimeout(() => this.#failed(generation), 4_000)
      void ready.then(
        () => {
          if (this.#generation !== generation) return
          clearTimeout(this.#timeout)
          if (this.#context) {
            const context = this.#context
            if (context.state !== 'running') return this.#failed(generation)
            if (nativeEdition) {
              context.addEventListener?.('sinkchange', this.#calibrate)
              this.#calibrate()
            }
            context.onstatechange = () => {
              if (context.state === 'closed') this.#failed(generation)
              else if (context.state !== 'running') this.#resume()
              else this.#calibrate()
            }
          }
        },
        () => this.#failed(generation),
      )
    } catch {
      this.#failed(generation)
    }
  }

  #failed(generation: number) {
    if (this.#generation !== generation || this.#disposed) return
    this.#mute()
    this.#onError(
      this.#ms
        ? '浏览器未能启动声音缓冲。请再次点击开启声音，或将播放缓冲和声音延迟归零。'
        : '浏览器暂停了声音，请点击开启声音重试。',
    )
  }

  #releaseGraph() {
    this.#playback?.dispose()
    this.#playback = undefined
    this.#input?.disconnect()
    this.#delay?.disconnect()
    this.#input = undefined
    this.#delay = undefined
    const context = this.#context
    if (!context) return
    clearTimeout(this.#probe)
    if (nativeEdition) context.removeEventListener?.('sinkchange', this.#calibrate)
    this.#browserLatency = undefined
    this.#reportedLead = 0
    context.onstatechange = null
    this.#context = undefined
    if (context.state !== 'closed') void context.close().catch(() => {})
  }

  #mute() {
    ++this.#generation
    clearTimeout(this.#timeout)
    this.#video.muted = true
    this.#releaseGraph()
    if (this.#enabled) {
      this.#enabled = false
      if (!this.#disposed) this.#onChange(false)
    }
  }

  dispose() {
    this.#disposed = true
    for (const stop of this.#unsubscribe) stop()
    this.#mute()
    this.#track = undefined
  }
}
