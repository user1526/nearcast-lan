import {
  awaitingNative,
  nativeInfo,
  nativeNotice,
  observeNative,
  postNative,
  type NativeBus,
} from '../native.ts'
import { RenderClockGuard } from './render-clock.ts'
import { OUTPUT_RATE, PacketEncoder, type AudioPacket } from './receiver-processor.ts'

const worklets = new WeakMap<AudioContext, Promise<void>>()
const latency = new WeakMap<AudioContext, number>()
const leadByBus = new Map<NativeBus, number>()
// Older WebViews process a whole output burst before the main thread runs.
// A ScriptProcessor block smaller than that burst silently loses input.
export function scriptBlockSize(rate: number, baseSeconds: number) {
  const burst = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds * rate : 0
  let size = 1024
  while (size < 8192 && size < burst * 1.15) size *= 2
  return size
}
export function reserveForScript(rate: number, baseSeconds: number) {
  const ms = (scriptBlockSize(rate, baseSeconds) * 1000) / rate
  const burst = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds * 1000 : 0
  // A callback can arrive one render burst late and the context can already
  // have advanced into the next burst. Preserve the normal small-block lead.
  const margin = ms + burst + Math.max(0, burst - 40) - 40
  return Math.min(300, Math.max(0, Math.ceil(margin / 50) * 50))
}
// AudioWorklet packets are produced every 40 ms, but Android can drain several
// of them together. The context clock can advance by a second device burst
// before the UI thread delivers the packet. Of 200 ms, native rendering may
// need 120 ms and packet assembly needs 40 ms. Cover both bursts beyond the
// remaining 40 ms, without changing the requested room presentation time.
export function reserveForWorklet(baseSeconds: number) {
  if (!Number.isFinite(baseSeconds) || baseSeconds <= 0.02) return 0
  return Math.min(300, Math.ceil((baseSeconds * 2000 - 40) / 50) * 50)
}
export function liveLeadMs() {
  const info = nativeInfo()
  return leadByBus.get('live') ?? (info?.enabled ? info.leadMs : 0)
}
export function nativeLatency(ctx: AudioContext) {
  return latency.get(ctx)
}
type SinkState = 'opening' | 'active' | 'blocked'
const states = new Map<NativeBus, SinkState>()
const subscribers = new Set<() => void>()
export function observeSink(callback: () => void) {
  subscribers.add(callback)
  return () => {
    subscribers.delete(callback)
  }
}
export function sinkStatus() {
  const values = [...states.values()]
  return values.includes('blocked')
    ? 'blocked'
    : values.includes('opening')
      ? 'opening'
      : values.includes('active')
        ? 'active'
        : 'idle'
}
export function playlistStatus() {
  return states.get('playlist') ?? 'idle'
}
export function liveStatus() {
  return states.get('live') ?? 'idle'
}
export function hasActiveSink() {
  for (const state of states.values()) if (state === 'active') return true
  return false
}
export function activeLeadMs() {
  return Math.max(0, ...leadByBus.values())
}
export function screenLeadMs() {
  return leadByBus.get('screen') ?? 0
}
export function playlistLeadMs() {
  const info = nativeInfo()
  return leadByBus.get('playlist') ?? (info?.enabled ? info.leadMs + 300 : 0)
}
function mark(id: NativeBus, state?: SinkState) {
  if (states.get(id) === state) return
  if (state) states.set(id, state)
  else states.delete(id)
  for (const cb of subscribers) cb()
}

export async function openPcmTap(
  ctx: AudioContext,
  onData: (p: AudioPacket) => void,
  onError: () => void,
) {
  if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
    try {
      let loaded = worklets.get(ctx)
      if (!loaded) {
        loaded = ctx.audioWorklet.addModule('/receiver-processor.js')
        worklets.set(ctx, loaded)
      }
      await loaded
      const node = new AudioWorkletNode(ctx, 'nearcast-receiver', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
      })
      let flushing = 0
      node.port.onmessage = (e: MessageEvent<AudioPacket | 'flushed'>) => {
        if (e.data === 'flushed') {
          flushing--
          return
        }
        // The port delivers each reset marker after all preceding PCM. Return
        // credits even for packets discarded while waiting for the last one.
        node.port.postMessage(1)
        if (!flushing) onData(e.data)
      }
      node.onprocessorerror = onError
      return {
        script: false,
        node,
        pause(value: boolean) {
          // Acknowledge but never forward packets from before the transition.
          flushing++
          node.port.postMessage(value ? 'park' : 'wake')
        },
        flush() {
          flushing++
          node.port.postMessage('flush')
        },
        release() {
          node.port.onmessage = null
          node.onprocessorerror = null
          node.port.postMessage('end')
          node.port.close()
          node.disconnect()
        },
      }
    } catch {
      /* LAN HTTP and older WebViews can lack AudioWorklet. */
    }
  }
  const size = scriptBlockSize(ctx.sampleRate, ctx.baseLatency)
  const encoder = new PacketEncoder(ctx.sampleRate, onData)
  let end = -1
  let parked = false
  function createNode() {
    const next = ctx.createScriptProcessor(size, 2, 1)
    next.onaudioprocess = (e) => {
      if (parked || next !== node) return
      const data = e.inputBuffer
      const cursor = Math.round(ctx.currentTime * ctx.sampleRate) - data.length
      // currentTime is rounded to render quanta on some WebViews.
      const frame = end < 0 || Math.abs(cursor - end) > data.length ? cursor : end
      end = frame + data.length
      encoder.push(data.getChannelData(0), data.getChannelData(1), frame)
    }
    return next
  }
  let node = createNode()
  function release() {
    node.onaudioprocess = null
    node.disconnect()
  }
  return {
    script: true,
    get node() {
      return node
    },
    pause(value: boolean) {
      parked = value
      encoder.reset()
      end = -1
    },
    flush(input: AudioNode, output: AudioNode) {
      // ScriptProcessor can already hold part of the old mix in its input
      // buffer. Replace just the tap, keeping the context and stream alive.
      input.disconnect(node)
      release()
      encoder.reset()
      end = Math.max(end, Math.round(ctx.currentTime * ctx.sampleRate))
      node = createNode()
      input.connect(node)
      node.connect(output)
    },
    release,
  }
}

/** Render each room stream through one native endpoint group. Never send the room
 * token, source URL or other members' data on the real-time PCM channel. */
export class NativeSink {
  private readonly ctx: AudioContext
  private readonly input: AudioNode
  private readonly browser: GainNode
  private readonly id: NativeBus
  private readonly unobserve: () => void
  private tap?: Awaited<ReturnType<typeof openPcmTap>>
  private streamSink?: MediaStreamAudioDestinationNode
  private serial = 0
  private seq = 0
  private playing = false
  private opened = false
  private connected = false
  private paused = false
  private standby = false
  private lead = 0
  private timeout?: ReturnType<typeof setTimeout>
  constructor(ctx: AudioContext, input: AudioNode, browser: GainNode, id: NativeBus) {
    this.ctx = ctx
    this.id = id
    this.input = input
    this.browser = browser
    this.browser.gain.value = 0
    this.unobserve = observeNative((event) => {
      if (event.type === 'ready') this.update()
      else if ('id' in event && event.id === id && this.opened) {
        if (event.type === 'active') this.activate()
        else if (event.type === 'error') this.fail(event.message)
      }
    })
  }
  endStandby() {
    if (this.standby) postNative({ type: 'close', id: this.id })
    this.standby = false
  }
  pause(value: boolean) {
    const platform = nativeInfo()?.platform
    if ((platform !== 'android' && platform !== 'tv') || this.paused === value) return
    this.paused = value
    this.tap?.pause(value)
    if (!value && this.seq) this.seq++
  }
  flush() {
    if (!this.opened || !this.connected || !this.tap) return
    postNative({ type: 'flush', id: this.id })
    if (this.id !== 'live') return
    // A skipped sequence keeps native jitter correction from snapping the
    // next packet back to the start of the discarded samples.
    if (this.seq) this.seq++
    try {
      this.tap.flush(this.input, this.streamSink ?? this.ctx.destination)
    } catch {
      this.fail()
    }
  }
  play(value: boolean, standby = false) {
    if (this.playing === value) return
    this.playing = value
    if (value) this.standby = false
    const info = nativeInfo()
    const hold =
      standby &&
      !value &&
      this.id === 'playlist' &&
      this.connected &&
      (info?.platform === 'android' || info?.platform === 'tv')
    this.update(hold)
  }
  private update(hold = false) {
    const info = nativeInfo()
    // Quiesce the system speaker before opening or changing any route. A
    // headset disconnect must never switch private audio to a different sink.
    const waiting = awaitingNative() || info?.reconfiguring
    this.browser.gain.value = info?.enabled || waiting ? 0 : 1
    if (!hold) this.endStandby()
    this.stop(hold)
    if (this.playing && waiting) {
      mark(this.id, 'opening')
      this.timeout = setTimeout(
        () => this.fail(info ? '未能重新连接音箱' : '未收到本机播放器的响应，请重新进入房间'),
        5000,
      )
      return
    }
    if (!this.playing || !info?.enabled) return
    const setLead = (script: boolean) => {
      this.lead =
        info.leadMs +
        (script
          ? reserveForScript(this.ctx.sampleRate, this.ctx.baseLatency)
          : reserveForWorklet(this.ctx.baseLatency))
      latency.set(this.ctx, this.lead / 1000)
      leadByBus.set(this.id, this.lead)
    }
    setLead(!this.ctx.audioWorklet || typeof AudioWorkletNode !== 'function')
    mark(this.id, 'opening')
    const serial = this.serial
    const clock = new RenderClockGuard(65, 1.6)
    this.seq = 0
    let firstFrame = 0,
      epoch = 0
    const send = ({ frame, bytes }: AudioPacket) => {
      if (serial !== this.serial || !this.connected || this.paused) return
      const now = Date.now()
      const due = now + this.lead + (frame / this.ctx.sampleRate - this.ctx.currentTime) * 1000
      if (due < now - 25 || due > now + this.lead + 100) return
      // Preserve sample continuity across message-loop jitter. Correct drift
      // slowly unless the context was suspended or the wall clock changed.
      const elapsed = ((frame - firstFrame) * 1000) / this.ctx.sampleRate
      const drift = due - epoch - elapsed
      if (!this.seq || clock.jumped(drift, now, this.ctx.baseLatency)) {
        firstFrame = frame
        epoch = due
      } else epoch += Math.max(-0.2, Math.min(0.2, drift / 32))
      const at = Math.round(epoch + ((frame - firstFrame) * 1000) / this.ctx.sampleRate)
      const pcm = btoa(String.fromCharCode(...new Uint8Array(bytes)))
      if (!postNative({ type: 'pcm', id: this.id, seq: this.seq++, at, pcm })) this.fail()
    }
    this.timeout = setTimeout(() => this.fail('原生播放器没有响应'), 5000)
    void openPcmTap(this.ctx, send, () => {
      if (this.serial === serial) this.fail()
    })
      .then((tap) => {
        if (serial !== this.serial) {
          tap.release()
          return
        }
        this.tap = tap
        if (this.paused) tap.pause(true)
        setLead(tap.script)
        this.opened = true
        if (!postNative({ type: 'open', id: this.id, rate: OUTPUT_RATE, channels: 2 })) this.fail()
      })
      .catch(() => {
        if (this.serial === serial) this.fail()
      })
  }
  private activate() {
    if (this.connected || !this.tap) return
    try {
      this.input.connect(this.tap.node)
      // The tap sends samples to AudioTrack and has a silent Web Audio output.
      // A speaker-only graph can be suspended in a hidden Android WebView.
      // Make the tap an explicit stream producer while the native bus is open.
      // Nothing plays or transmits this stream, and it needs no capture access.
      const platform = nativeInfo()?.platform
      if (platform === 'android' || platform === 'tv') {
        try {
          this.streamSink = this.ctx.createMediaStreamDestination?.()
        } catch {
          // Older embedded browsers may only support the default destination.
        }
      }
      this.tap.node.connect(this.streamSink ?? this.ctx.destination)
      this.browser.gain.value = 0
      this.connected = true
      clearTimeout(this.timeout)
      mark(this.id, 'active')
    } catch {
      this.fail()
    }
  }
  private fail(message?: string) {
    this.stop()
    this.browser.gain.value = 0
    mark(this.id, 'blocked')
    nativeNotice((message || '原生播放不可用') + '。本路已静音，请在音箱组重新选择输出。')
  }
  private stop(hold = false) {
    this.serial++
    clearTimeout(this.timeout)
    latency.delete(this.ctx)
    leadByBus.delete(this.id)
    if (this.tap) {
      try {
        this.input.disconnect(this.tap.node)
      } catch {
        /* Already detached. */
      }
      this.tap.release()
      this.tap = undefined
    }
    if (this.streamSink) {
      for (const track of this.streamSink.stream.getTracks()) track.stop()
      this.streamSink = undefined
    }
    const open = this.opened
    this.opened = this.connected = false
    if (open) {
      this.standby = hold
      postNative({ type: 'close', id: this.id, ...(hold && { standby: true }) })
    }
    mark(this.id)
  }
  dispose() {
    this.unobserve()
    this.endStandby()
    this.stop()
  }
}
