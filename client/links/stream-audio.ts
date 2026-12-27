import { timingMax } from './playout.ts'

const MAX_DELAY_SECONDS = (timingMax.buffer + timingMax.audio) / 1000

/**
 * Exactly one path can be audible. A zero-delay track uses native A/V playback.
 * Only an explicit local unmute may start the optional Web Audio path.
 */
export class ScreenAudio {
  readonly #video: HTMLVideoElement
  readonly #onChange: (enabled: boolean) => void
  readonly #onError: (message: string) => void
  #track?: MediaStreamTrack
  #context?: AudioContext
  #input?: MediaStreamAudioSourceNode
  #delay?: DelayNode
  #timeout?: ReturnType<typeof setTimeout>
  #generation = 0
  #ms = 0
  #enabled = false
  #visible = true
  #disposed = false

  constructor(
    video: HTMLVideoElement,
    options: {
      onChange: (enabled: boolean) => void
      onError: (message: string) => void
    },
  ) {
    this.#video = video
    this.#onChange = options.onChange
    this.#onError = options.onError
    this.#video.muted = true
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
    if (!visible) {
      this.#silence(false)
      return
    }
    if (this.#ms && this.#delay) {
      this.#delay.delayTime.value = this.#ms / 1000
      return
    }
    this.#start()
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
      if (!this.#ms) {
        this.#releaseGraph(true)
        this.#video.muted = false
        ready = this.#video.play()
      } else {
        this.#video.muted = true
        const context = (this.#context ??= new AudioContext({ latencyHint: 'interactive' }))
        const input = (this.#input = context.createMediaStreamSource(new MediaStream([this.#track])))
        const delay = (this.#delay = context.createDelay(MAX_DELAY_SECONDS))
        delay.delayTime.value = this.#ms / 1000
        input.connect(delay)
        delay.connect(context.destination)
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
            context.onstatechange = () => {
              if (context.state !== 'running') this.#failed(generation)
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

  #releaseGraph(close: boolean) {
    this.#input?.disconnect()
    this.#delay?.disconnect()
    this.#input = undefined
    this.#delay = undefined
    const context = this.#context
    if (!context) return
    context.onstatechange = null
    if (close || context.state === 'closed') {
      this.#context = undefined
      if (context.state !== 'closed') void context.close().catch(() => {})
    } else {
      // Dropping the DelayNode also discards audio from before the tab was hidden.
      void context.suspend().catch(() => {})
    }
  }

  #silence(close: boolean) {
    ++this.#generation
    clearTimeout(this.#timeout)
    this.#video.muted = true
    this.#releaseGraph(close)
  }

  #mute() {
    this.#silence(true)
    if (this.#enabled) {
      this.#enabled = false
      if (!this.#disposed) this.#onChange(false)
    }
  }

  dispose() {
    this.#disposed = true
    this.#mute()
    this.#track = undefined
  }
}
