import { nativeInfo, observeNative, postNative, type NativeBus } from '../native.ts'
import { NativeSink, nativeLatency, observeSink, sinkStatus } from './native-sink.ts'
import { speakerGraph } from './speakers.ts'
import { clientKind } from '../helpers.ts'

type AudioSession = { type: string }
const active = new Set<PlaybackOutput>()
// A room pause, track boundary or reconnect must not undo a local pause
// (including the safety pause when a headset is unplugged). Keep that choice
// until explicit resume or the last listening endpoint has been disposed.
const listening = new Set<PlaybackOutput>()
let stopProbe: (() => void) | undefined
let previousType: string | undefined
let pausedByUser = false
const observers = new Set<() => void>()

export function observePause(listener: () => void) {
  observers.add(listener)
  return () => {
    observers.delete(listener)
  }
}

export function resumeLocalPlayback() {
  if (listening.size && pausedByUser) setPaused(false)
}

export function playbackPaused() {
  return pausedByUser
}

export function mobilePlayback() {
  return typeof Audio === 'function' && typeof navigator !== 'undefined' && clientKind() !== 'desktop'
}

export function outputLatencySeconds(context: AudioContext) {
  const valid = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0)
  return nativeLatency(context) ?? Math.min(valid(context.baseLatency) + valid(context.outputLatency), 2)
}

function setPaused(paused: boolean, fromNative = false) {
  if (!fromNative && nativeInfo()?.enabled)
    postNative({ type: 'action', action: paused ? 'pause' : 'play' })
  pausedByUser = paused
  for (const output of active) {
    if (paused) output.updatePlayback()
    else output.resume()
  }
  try {
    navigator.mediaSession.playbackState = !active.size ? 'none' : paused ? 'paused' : 'playing'
  } catch {
    /* Media Session is optional. */
  }
  for (const notify of observers) notify()
}

observeNative((event) => {
  if (event.type === 'active') {
    if (event.paused) {
      if (listening.size && !pausedByUser) setPaused(true, true)
    } else if (pausedByUser && active.size) postNative({ type: 'action', action: 'pause' })
  }
  if (event.type !== 'action') return
  if (event.action === 'stop') {
    stopProbe?.()
    return
  }
  if (listening.size) setPaused(event.action === 'pause', true)
})

function updateSession() {
  const playing = active.size > 0
  if (!mobilePlayback() && !nativeInfo() && previousType === undefined) return
  try {
    const session = (navigator as Navigator & { audioSession?: AudioSession }).audioSession
    if (session && playing) {
      previousType ??= session.type
      session.type = 'playback'
    } else if (session && previousType !== undefined) session.type = previousType
  } catch {
    /* The browser owns audio focus on some devices. */
  }
  if (!playing) {
    previousType = undefined
    if (pausedByUser && !listening.size) {
      pausedByUser = false
      for (const notify of observers) notify()
    }
  }
  try {
    const media = navigator.mediaSession
    if (!media) return
    media.playbackState = playing ? (pausedByUser ? 'paused' : 'playing') : 'none'
    if (typeof MediaMetadata === 'function')
      media.metadata = playing ? new MediaMetadata({ title: '邻享', artist: '本机收听' }) : null
    media.setActionHandler('pause', playing ? () => setPaused(true) : null)
    media.setActionHandler('play', playing ? () => setPaused(false) : null)
  } catch {
    /* Older WebKit versions only support some actions. */
  }
}

// Chromium treats a MediaStream as one-shot audio. Android needs an ordinary
// media element (duration >= 5 s) for persistent media controls. Use a local
// silent PCM input only while the user is listening. The audible signal stays
// on the original sample clock, without a MediaStream encode/playout hop.
function androidSessionURL() {
  const rate = 8000
  const size = rate * 6 * 2
  const data = new ArrayBuffer(44 + size)
  const header = new DataView(data)
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) header.setUint8(offset + i, value.charCodeAt(i))
  }
  text(0, 'RIFF')
  header.setUint32(4, size + 36, true)
  text(8, 'WAVEfmt ')
  header.setUint32(16, 16, true)
  header.setUint16(20, 1, true)
  header.setUint16(22, 1, true)
  header.setUint32(24, rate, true)
  header.setUint32(28, rate * 2, true)
  header.setUint16(32, 2, true)
  header.setUint16(34, 16, true)
  text(36, 'data')
  header.setUint32(40, size, true)
  return URL.createObjectURL(new Blob([data], { type: 'audio/wav' }))
}

/** Exactly one audible path. Android mixes the session input into Web Audio.
 * Other phones play the post-gain stream through their native media element. */
export class PlaybackOutput {
  readonly destination: AudioNode
  private readonly context: AudioContext
  private bus?: GainNode
  private media?: HTMLAudioElement
  private stream?: MediaStream
  private sessionInput?: MediaElementAudioSourceNode
  private sessionURL?: string
  private startTimeout?: ReturnType<typeof setTimeout>
  private readonly onResume: () => void
  private generation = 0
  private disposed = false

  private graph?: ReturnType<typeof speakerGraph>
  private browser?: GainNode
  private native?: NativeSink
  constructor(context: AudioContext, onResume?: () => void, id: NativeBus = 'playlist', playing = true) {
    if (id === 'screen') stopProbe?.()
    this.context = context
    this.onResume = onResume ?? (() => this.updatePlayback())
    this.destination = context.destination
    if (!context.createGain || !context.createChannelSplitter) return
    const bus = (this.bus = context.createGain())
    this.destination = bus
    const graph = (this.graph = speakerGraph(context, bus, id === 'cinema'))
    const browser = (this.browser = context.createGain())
    graph.output.connect(browser)
    this.native = new NativeSink(context, graph.output, browser, id)
    if (mobilePlayback() && !nativeInfo() && !/NearcastAndroid|NearcastTV/i.test(navigator.userAgent)) {
      try {
        const media = (this.media = new Audio())
        media.setAttribute('playsinline', '')
        if (/Android/i.test(navigator.userAgent) && context.createMediaElementSource) {
          this.sessionURL = androidSessionURL()
          media.loop = true
          media.src = this.sessionURL
          this.sessionInput = context.createMediaElementSource(media)
          this.sessionInput.connect(bus)
        } else {
          const sink = context.createMediaStreamDestination()
          this.stream = sink.stream
          media.srcObject = sink.stream
          browser.connect(sink)
        }
      } catch {
        this.releaseMedia()
      }
    }
    if (!this.stream) browser.connect(context.destination)
    if (playing) this.setPlaying(true)
    else this.updatePlayback()
  }

  flushNative() {
    if (!this.disposed) this.native?.flush()
  }

  setPlaying(playing: boolean, standby = false) {
    if (this.disposed || !this.bus) return
    if (active.has(this) === playing) {
      if (!playing && !standby) this.native?.endStandby()
      return
    }
    if (playing) {
      listening.add(this)
      active.add(this)
    } else active.delete(this)
    this.native?.play(playing, standby)
    updateSession()
    this.updatePlayback()
  }

  resume() {
    if (!this.disposed) this.onResume()
  }

  updatePlayback() {
    if (this.disposed || !this.bus) return
    const play = active.has(this) && !pausedByUser
    this.bus.gain.value = play ? 1 : 0
    this.native?.pause(pausedByUser)
    const media = this.media
    if (!play) {
      ++this.generation
      clearTimeout(this.startTimeout)
      return media?.pause()
    }
    if (!media || !media.paused) return
    const generation = ++this.generation
    const fallback = () => {
      if (generation !== this.generation || this.disposed || !this.bus) return
      ++this.generation
      const redirected = !!this.stream
      this.releaseMedia()
      if (redirected && this.browser) {
        this.browser.disconnect()
        this.browser.connect(this.context.destination)
      }
    }
    try {
      // A browser may also leave play() pending indefinitely. Fall back to
      // the already unlocked context, disconnecting the element first.
      clearTimeout(this.startTimeout)
      this.startTimeout = setTimeout(fallback, 4000)
      void media.play().then(() => {
        if (generation === this.generation) clearTimeout(this.startTimeout)
      }, fallback)
    } catch {
      fallback()
    }
  }

  private releaseMedia() {
    clearTimeout(this.startTimeout)
    this.sessionInput?.disconnect()
    this.sessionInput = undefined
    if (this.media) {
      this.media.pause()
      if (this.stream) this.media.srcObject = null
      if (this.sessionURL) {
        this.media.removeAttribute('src')
        this.media.load()
      }
      this.media = undefined
    }
    if (this.sessionURL) URL.revokeObjectURL(this.sessionURL)
    this.sessionURL = undefined
    this.stream?.getTracks().forEach((track) => track.stop())
    this.stream = undefined
  }

  dispose() {
    this.disposed = true
    active.delete(this)
    if (listening.delete(this)) updateSession()
    this.releaseMedia()
    this.native?.dispose()
    this.graph?.dispose()
    this.browser?.disconnect()
    this.bus?.disconnect()
  }
}

/** Send two quiet, short noise bursts only to the local output path. A live
 * receiver can reuse its existing graph. Otherwise open a temporary graph. */
export async function probeSpeakers(signal: AbortSignal) {
  if (pausedByUser) throw new Error('本机已暂停，请先恢复收听再试音')
  stopProbe?.()
  const existing = [...active].find((output) => output.destination.context.state === 'running')
  const ctx = existing
    ? (existing.destination.context as AudioContext)
    : new AudioContext({ latencyHint: 'interactive' })
  const output = existing ?? new PlaybackOutput(ctx, undefined, 'screen')
  let source: AudioBufferSourceNode | undefined
  let resolveStop!: () => void
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve
  })
  const stop = () => {
    if (stopProbe !== stop) return
    stopProbe = undefined
    source?.disconnect()
    if (!existing) {
      output.dispose()
      if (ctx.state !== 'closed') void ctx.close().catch(() => {})
    }
    resolveStop()
  }
  stopProbe = stop
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(stop, 12000)
  let timer: ReturnType<typeof setTimeout> | undefined
  let off: (() => void) | undefined
  try {
    await Promise.race([stopped, ctx.resume()])
    if (sinkStatus() === 'opening') {
      const ready = new Promise<void>((resolve) => {
        off = observeSink(() => {
          if (sinkStatus() !== 'opening') resolve()
        })
      })
      await Promise.race([stopped, ready])
    }
    if (stopProbe !== stop || signal.aborted) return
    const noise = ctx.createBuffer(2, Math.ceil(ctx.sampleRate * 1.3), ctx.sampleRate)
    for (let channel = 0; channel < 2; channel++) {
      const data = noise.getChannelData(channel)
      const offset = Math.floor((0.12 + channel * 0.74) * ctx.sampleRate)
      const n = Math.floor(0.21 * ctx.sampleRate)
      for (let i = 0; i < n; i++)
        data[offset + i] = (Math.random() - 0.5) * 0.16 * Math.sin((i * Math.PI) / n)
    }
    source = ctx.createBufferSource()
    source.buffer = noise
    source.connect(output.destination)
    source.start()
    const native = nativeLatency(ctx) ?? 0
    // An idle, specially delayed output may still have samples in its queue.
    const drain = !existing && native && nativeInfo()?.outputs ? (nativeInfo()?.tailMs ?? 5015) : 0
    timer = setTimeout(stop, 1400 + native * 1000 + drain)
    await stopped
  } finally {
    off?.()
    clearTimeout(timer)
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
    stop()
  }
}
