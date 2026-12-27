import { decodeLiveFrame, encodeLiveFrame, LIVE_PER_DEVICE, type LiveSource } from '../../shared/live.ts'
import { deviceName, type Command } from '../../shared/protocol.ts'
import { LiveEngine } from './engine.ts'

interface LiveTransport {
  send: (command: Command) => boolean
  binary: (packet: Uint8Array) => void
  error: (message: string) => void
  now: () => number
}
interface Pending {
  status: 'opening' | 'sent' | 'active'
  timer?: ReturnType<typeof setTimeout>
}
interface Published extends Pending {
  sequence: number
}
interface Receiver extends Pending {
  volume: number
}

export class LiveController {
  private readonly transport: LiveTransport
  private readonly engine: LiveEngine
  private self?: string
  private sources: LiveSource[] = []
  private sending = new Map<string, Published>()
  private listening = new Map<string, Receiver>()
  private pictureOwner?: string
  private pictureDelay = 0
  setScreenDelay(owner: string | undefined, ms: number) {
    this.pictureOwner = owner
    this.pictureDelay = owner ? ms : 0
    for (const source of this.sources)
      this.engine.setTrackDelay(source.id, source.ownerId === owner ? ms : 0)
  }
  private listeners = new Set<() => void>()
  private revision = 0
  constructor(transport: LiveTransport) {
    this.transport = transport
    this.engine = new LiveEngine({
      now: transport.now,
      onError: transport.error,
      onEnded: (id) => this.stop(id),
      onListeningEnded: (id) => this.unlisten(id),
      onFrame: (id, pcm) => {
        const entry = this.sending.get(id)
        if (entry?.status !== 'active') return
        const packet = encodeLiveFrame({ id, pcm, playAt: 0, sequence: entry.sequence })
        entry.sequence = (entry.sequence + 1) >>> 0
        transport.binary(packet)
      },
    })
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.revision
  private change() {
    this.revision++
    for (const listener of this.listeners) listener()
  }
  get available() {
    return this.engine.canCapture()
  }
  get pending() {
    return Array.from(this.sending.values()).some((entry) => entry.status !== 'active')
  }
  get count() {
    return this.sending.size
  }
  volume(id: string) {
    return this.listening.get(id)?.volume ?? 0.8
  }
  receiving(id: string) {
    return this.listening.get(id)?.status
  }
  setVolume(id: string, volume: number) {
    const entry = this.listening.get(id)
    if (!entry || !Number.isFinite(volume)) return
    entry.volume = Math.min(1, Math.max(0, volume))
    this.engine.setVolume(id, entry.volume)
    this.change()
  }
  setDelay(ms: number) {
    this.engine.setDelay(ms)
  }

  private expect(id: string, entry: Pending, kind: 'publish' | 'listen') {
    entry.status = 'sent'
    entry.timer = setTimeout(() => {
      if (entry.status !== 'sent') return
      if (kind === 'publish') this.stop(id)
      else this.unlisten(id)
      this.transport.error('主机未确认声音请求，请重试')
    }, 8000)
    this.change()
  }
  async publish(label: string) {
    if (!this.self || !this.available) throw new Error('此设备无法直接选择应用声音')
    if (this.pending || this.count >= LIVE_PER_DEVICE)
      throw new Error('请先完成选择，每台设备最多同时分享 3 路声音')
    const parsed = deviceName.safeParse(label)
    if (!parsed.success) throw new Error('请输入 1–24 字的声音名称')
    const id = crypto.randomUUID()
    const entry: Published = { status: 'opening', sequence: 0 }
    this.sending.set(id, entry)
    this.change()
    try {
      await this.engine.capture(id)
      if (this.sending.get(id) !== entry) return
      if (!this.transport.send({ type: 'live.publish', id, source: 'tab', label: parsed.data }))
        throw new Error('请重新连接房间')
      this.expect(id, entry, 'publish')
    } catch (error) {
      this.removeCapture(id)
      throw error
    }
  }
  private removeCapture(id: string) {
    const entry = this.sending.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.sending.delete(id)
    this.engine.stopCapture(id)
    this.change()
  }
  stop(id: string) {
    this.removeCapture(id)
    this.transport.send({ type: 'live.stop', id })
  }
  async listen(id: string) {
    if (
      !this.self ||
      !this.sources.some((s) => s.id === id && s.ownerId !== this.self) ||
      this.listening.has(id)
    )
      return
    const entry: Receiver = { status: 'opening', volume: 0.8 }
    this.listening.set(id, entry)
    this.change()
    try {
      await this.engine.listen(id)
      if (this.listening.get(id) !== entry) return
      this.engine.setVolume(id, entry.volume)
      if (this.sources.some((s) => s.id === id && s.ownerId === this.pictureOwner))
        this.engine.setTrackDelay(id, this.pictureDelay)
      if (!this.transport.send({ type: 'live.listen', id, enabled: true }))
        throw new Error('请重新连接房间')
      this.expect(id, entry, 'listen')
    } catch (error) {
      this.removeReceiver(id)
      throw error
    }
  }
  private removeReceiver(id: string) {
    const entry = this.listening.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.listening.delete(id)
    this.engine.stopListening(id)
    this.change()
  }
  unlisten(id: string) {
    this.removeReceiver(id)
    this.transport.send({ type: 'live.listen', id, enabled: false })
  }
  receive(bytes: ArrayBuffer) {
    if (!this.listening.size) return
    const frame = decodeLiveFrame(new Uint8Array(bytes))
    if (frame && frame.playAt > 0 && this.listening.get(frame.id)?.status === 'active')
      this.engine.receive(frame.id, frame.playAt, frame.pcm)
  }
  reject(id: string, request?: string) {
    if (request === 'live.publish') this.removeCapture(id)
    if (request === 'live.listen') this.removeReceiver(id)
  }
  observe(sources: LiveSource[], self: string) {
    this.sources = sources
    this.self = self
    for (const [id, entry] of this.sending) {
      const own = sources.some((s) => s.id === id && s.ownerId === self)
      if (own && entry.status === 'sent') {
        clearTimeout(entry.timer)
        entry.status = 'active'
        this.change()
      }
      if (!own && entry.status === 'active') {
        this.removeCapture(id)
        this.transport.error('本路声音分享已结束')
      }
    }
    for (const [id, entry] of this.listening) {
      const source = sources.find((s) => s.id === id)
      if (!source || (entry.status === 'active' && !source.listeners.includes(self))) {
        this.removeReceiver(id)
        continue
      }
      if (source.listeners.includes(self) && entry.status === 'sent') {
        clearTimeout(entry.timer)
        entry.status = 'active'
        this.change()
      }
    }
  }
  reset() {
    this.self = undefined
    this.pictureOwner = undefined
    this.pictureDelay = 0
    this.sources = []
    for (const id of this.sending.keys()) this.removeCapture(id)
    for (const id of this.listening.keys()) this.removeReceiver(id)
    this.engine.reset()
  }
  dispose() {
    this.reset()
    this.listeners.clear()
    this.engine.dispose()
  }
}
