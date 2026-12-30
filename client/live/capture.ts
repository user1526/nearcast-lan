import { ensureActive } from '../cancel.ts'
import { LIVE_BYTES, LIVE_CHANNELS, LIVE_FRAME_MS, LIVE_FRAMES, LIVE_RATE } from '../../shared/live.ts'
import { closeContext, waitFor, type LivePlatform } from './runtime.ts'

// Newer picker hints are not all represented in lib.dom.d.ts. Validate the
// selected surface independently because browsers may ignore these hints.
const selection = {
  video: { displaySurface: 'browser', frameRate: { ideal: 1, max: 1 } },
  audio: {
    channelCount: LIVE_CHANNELS,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    suppressLocalAudioPlayback: true,
    restrictOwnAudio: true,
  },
  systemAudio: 'exclude',
  windowAudio: 'window',
  monitorTypeSurfaces: 'exclude',
  selfBrowserSurface: 'exclude',
  surfaceSwitching: 'exclude',
}

interface CaptureCallbacks {
  frame(pcm: Uint8Array): void
  ended(message?: string): void
}

interface Packet {
  pcm: Uint8Array
  at: number
  epoch: number
}

export class LiveCapture {
  private readonly platform: LivePlatform
  private readonly callbacks: CaptureCallbacks
  private readonly cancel = new AbortController()
  private context?: AudioContext
  private track?: MediaStreamTrack
  private input?: MediaStreamAudioSourceNode
  private worklet?: AudioWorkletNode
  private epoch = 0

  constructor(platform: LivePlatform, callbacks: CaptureCallbacks) {
    this.platform = platform
    this.callbacks = callbacks
  }

  private async select(music: boolean): Promise<MediaStreamTrack> {
    let stream: MediaStream
    try {
      stream = await this.platform.requestDisplay(selection)
    } catch (error) {
      if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name)) {
        throw new Error('未授权共享。请选择一个有声音的标签页或窗口，并勾选共享音频。')
      }
      throw new Error('浏览器无法选择应用声音，请确认系统录屏权限并重新点击。')
    }

    try {
      ensureActive(this.cancel.signal)
      const video = stream.getVideoTracks()[0]
      const surface = video?.getSettings().displaySurface
      if (surface !== 'browser' && surface !== 'window') {
        throw new Error('仅支持可识别的标签页或单个应用窗口，请勿共享整个屏幕。')
      }
      const audio = stream.getAudioTracks().find((track) => track.readyState === 'live')
      if (!audio) throw new Error('没有可用的音轨，请选择有声音的标签页，并勾选共享音频。')
      if (audio.getSettings().displaySurface === 'monitor') {
        throw new Error('不支持系统混音，请选择单个有声音的标签页。')
      }
      const settings = audio.getSettings() as MediaTrackSettings & {
        suppressLocalAudioPlayback?: boolean
      }
      if (music && (surface !== 'browser' || settings.suppressLocalAudioPlayback !== true)) {
        throw new Error(
          '浏览器没有确认关闭原声。请在支持的 Chrome 或 Edge 中选另一个标签页，或用播放列表。',
        )
      }
      this.track = audio
      return audio
    } finally {
      // No video is attached to a player, canvas, worklet or network sender.
      for (const track of stream.getTracks()) {
        if (track !== this.track) track.stop()
      }
    }
  }

  private async activate(): Promise<AudioContext> {
    const context = (this.context = this.platform.createContext({
      sampleRate: LIVE_RATE,
      latencyHint: 'interactive',
    }))
    if (context.sampleRate !== LIVE_RATE) throw new Error('这台设备无法启动 48 kHz 实时采集。')
    await waitFor(
      Promise.all([context.resume(), context.audioWorklet.addModule('/live-processor.js')]),
      this.cancel.signal,
      8000,
    )
    return context
  }

  async start(music = false): Promise<void> {
    const { signal } = this.cancel
    // Both operations start in the user's click, before the first await.
    const [track, context] = await waitFor(Promise.all([this.select(music), this.activate()]), signal)
    ensureActive(signal)
    if (context.state !== 'running' || track.readyState !== 'live') {
      throw new Error('共享已中断，请重新选择一个有声音的标签页。')
    }
    const input = (this.input = context.createMediaStreamSource(this.platform.audioOnly(track)))
    const node = (this.worklet = this.platform.createProcessor(context, 'nearcast-live-pcm', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: LIVE_CHANNELS,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { frames: LIVE_FRAMES },
    }))

    const failure = () => this.callbacks.ended('应用声音采集中断，请重新选择声音来源。')
    track.onended = () => this.callbacks.ended()
    track.onmute = track.onunmute = () => {
      // Drop partial blocks and in-flight messages across a mute boundary.
      node.port.postMessage({ epoch: ++this.epoch, muted: track.muted })
    }
    if (track.muted) node.port.postMessage({ epoch: ++this.epoch, muted: true })
    node.onprocessorerror = node.port.onmessageerror = failure
    context.onstatechange = () => {
      if (context.state !== 'running') failure()
    }
    node.port.onmessage = ({ data }: MessageEvent<Packet>) => {
      if (signal.aborted) return
      try {
        node.port.postMessage('ack')
        if (
          data.epoch !== this.epoch ||
          !Number.isFinite(data.at) ||
          (context.currentTime - data.at) * 1000 > LIVE_FRAME_MS * 3
        )
          return
        if (!(data.pcm instanceof Uint8Array) || data.pcm.length !== LIVE_BYTES) return failure()
        if (track.readyState !== 'live') return this.callbacks.ended()
        if (!track.enabled || track.muted) data.pcm.fill(0)
        this.callbacks.frame(data.pcm)
      } catch {
        failure()
      }
    }
    // The worklet writes only silence to its output. The connection keeps
    // rendering active without creating a local monitor/feedback path.
    input.connect(node)
    node.connect(context.destination)
  }

  stop(): void {
    if (this.cancel.signal.aborted) return
    this.cancel.abort()
    if (this.track) {
      this.track.onended = this.track.onmute = this.track.onunmute = null
      this.track.stop()
    }
    this.input?.disconnect()
    if (this.worklet) {
      this.worklet.onprocessorerror =
        this.worklet.port.onmessage =
        this.worklet.port.onmessageerror =
          null
      this.worklet.port.close()
      this.worklet.disconnect()
    }
    closeContext(this.context)
  }
}
