import {
  decodeLiveFrame,
  encodeLiveFrame,
  LIVE_FRAME_MS,
  LIVE_PER_DEVICE,
  type LiveSource,
} from '../../shared/live.ts'
import { deviceName, type Command } from '../../shared/protocol.ts'
import { adjustedMs, FAST_LIVE_EXTRA_MS, LIVE_MIN_BUFFER_MS, musicRange } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { store } from '../helpers.ts'
import { awaitingNative, nativeInfo, observeNative, postNative } from '../native.ts'
import type { Center } from '../../shared/monitor.ts'
import { LiveEngine } from './engine.ts'
import { ProcessCapture } from './process.ts'
import { FileMusic } from './file.ts'
import { NativeSong, type SongChoice } from './native-song.ts'
import { localId } from '../cinema/id.ts'
import { liveStatus, observeSink } from '../audio/native-sink.ts'
import { observePause, playbackPaused } from '../audio/playback-session.ts'

const RECONNECT_MS = 120_000

interface LiveTransport {
  send: (command: Command) => boolean
  binary: (packet: Uint8Array) => void
  macToken?: () => string
  error: (message: string) => void
  prepareListen?: (id: string) => void
  followsWindow?: () => boolean
  now: () => number
}
interface Pending {
  status: 'opening' | 'sent' | 'active'
  timer?: ReturnType<typeof setTimeout>
}
interface Published extends Pending {
  sequence: number
  music?: boolean
  process?: ProcessCapture
  file?: FileMusic | NativeSong
  watch?: ReturnType<typeof setInterval>
  lastReturn?: number
  quietMs?: number
}
export type PublishMode = 'normal' | 'music' | 'process' | 'processMusic'
interface Receiver extends Pending {
  volume: number
  owner: string
  reconnect?: { deadline: number; timer: ReturnType<typeof setTimeout> }
}

export class LiveController {
  private readonly transport: LiveTransport
  private readonly engine: LiveEngine
  private self?: string
  private sources: LiveSource[] = []
  private sending = new Map<string, Published>()
  private listening = new Map<string, Receiver>()
  private readonly volumes = new Map<string, { owner: string; volume: number }>()
  private monitored = new Set<string>()
  private localShares = new Set<string>()
  private lastFollow = ''
  private followRetry?: ReturnType<typeof setTimeout>
  private reporting = false
  private focusSource?: string
  get focus() {
    return this.focusSource
  }
  clearFocus() {
    this.focusSource = undefined
    this.change()
  }
  private lastSources?: string
  private readonly unobserve?: () => void
  private readonly unpause: () => void
  private readonly unsink: () => void
  private fastMode = nativeEdition && store.get('native.live.fast') === '1'
  private fastExtra = 0
  private pictureOwner?: string
  private pictureDelay = 0
  // Older hosts reject subscriptions asking for over five seconds of history.
  // Longer targets can still fill locally from incoming packets.
  historyMs = 5000
  musicSync = false
  macMusic = false
  private musicExtra = 0
  center?: Center
  private interrupted = false
  private bufferedOffset?: number
  get screenOwner() {
    return this.pictureOwner
  }
  setScreenDelay(owner: string | undefined, ms: number) {
    const changed = this.pictureOwner !== owner
    this.pictureOwner = owner
    this.pictureDelay = owner ? ms : 0
    for (const source of this.sources)
      if (!source.music) this.engine.setTrackDelay(source.id, source.ownerId === owner ? ms : undefined)
    if (nativeEdition && changed) {
      this.reportFollow()
      this.change()
    }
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
      onInterruption: (interrupted) => {
        this.interrupted = interrupted
        if (interrupted) this.checkMonitor()
        this.change()
        if (!interrupted) this.refill()
      },
      onFrame: (id, pcm) => this.sendAudio(id, pcm),
    })
    this.unpause = observePause(() => this.checkMonitor())
    this.unsink = observeSink(() => {
      if (liveStatus() === 'blocked') queueMicrotask(() => this.checkMonitor())
    })
    if (nativeEdition) {
      if (this.fastMode) this.engine.setFast(0)
      this.unobserve = observeNative((event) => {
        if (event.type === 'ready') this.reportSources()
        if (
          event.type === 'liveControls' &&
          this.sharedBySender(event.trackId) &&
          this.listening.has(event.trackId)
        ) {
          this.focusSource = event.trackId
          const onScreen =
            location.hash === '#screen' && this.listening.get(event.trackId)?.owner === this.pictureOwner
          if (!onScreen && location.hash !== '#audio') location.hash = 'audio'
          this.change()
        }
        if (event.type !== 'senderMonitor') return
        const ids = new Set(event.ids)
        const shared = new Set(event.shared ?? event.ids)
        if (
          ids.size === this.monitored.size &&
          event.ids.every((id) => this.monitored.has(id)) &&
          shared.size === this.localShares.size &&
          [...shared].every((id) => this.localShares.has(id))
        )
          return
        this.monitored = ids
        this.localShares = shared
        for (const id of ids) if (this.listening.has(id)) this.unlisten(id)
        this.reportFollow()
        this.change()
      })
      this.reportSources()
    }
  }
  // The Android sender is another room member in this same process. Report
  // pending subscriptions too so it can reject a second local output before
  // either side starts rendering. A monitor update alone must never echo back.
  private reportSources() {
    if (!nativeEdition) return
    const info = nativeInfo()
    if (!info || info.platform === 'windows') return
    if (info.reconfiguring) {
      this.lastSources = undefined
      return
    }
    const ids = [...this.listening.keys()].sort()
    const member = ids.length ? this.self : undefined
    const key = (member ?? '') + ':' + ids.join(',')
    if (key === this.lastSources) return
    this.lastSources = key
    if (!postNative({ type: 'liveSources', ids, member })) this.lastSources = undefined
  }
  monitoredBySender(id: string) {
    return this.monitored.has(id)
  }
  sharedBySender(id: string) {
    return this.localShares.has(id)
  }
  retryFollow() {
    clearTimeout(this.followRetry)
    this.followRetry = setTimeout(() => {
      this.lastFollow = ''
      this.reportFollow()
    }, 500)
  }
  // Mode, screen pairing and room snapshots can change in one turn. Report
  // only the resulting selection, without replaying a listen or its history.
  reportFollow() {
    if (!nativeEdition || this.reporting || !this.transport.followsWindow) return
    this.reporting = true
    queueMicrotask(() => {
      this.reporting = false
      const self = this.self
      const centerMs = this.center
      if (!self || !centerMs || !this.sources.some((s) => s.followers)) {
        this.lastFollow = ''
        return
      }
      const active = this.sources.filter(
        (s) =>
          !s.music &&
          s.ownerId !== this.pictureOwner &&
          (s.ownerId === self || s.listeners.includes(self)),
      )
      // A mixed set of presets falls back to 3 s. Coinciding with one of the
      // sources by chance does not mean that we actually follow that source.
      const follow =
        !this.fastMode &&
        this.transport.followsWindow?.() &&
        active.every((s) => (s.centerMs ?? 3000) === centerMs)
      const ids = follow
        ? active
            .filter(
              (s) =>
                s.ownerId !== self &&
                s.followers &&
                s.centerMs === centerMs &&
                this.receiving(s.id) === 'active' &&
                !this.sharedBySender(s.id),
            )
            .map((s) => s.id)
            .sort()
        : []
      const key = ids.length ? [self, centerMs, ...ids].join(',') : ''
      if (this.lastFollow === key) return
      if (this.transport.send({ type: 'live.follow', centerMs, ids })) this.lastFollow = key
    })
  }
  get fast() {
    return this.fastMode
  }
  get musicDelay() {
    return this.musicExtra
  }
  setMusicDelay = (ms: number) => {
    const value = adjustedMs(ms, musicRange.max, musicRange.min)
    if (this.musicExtra === value) return
    this.engine.setMusicDelay(value)
    this.musicExtra = value
    this.change()
  }
  get processBusy() {
    return [...this.sending.values()].some((entry) => !!entry.process)
  }
  get fileBusy() {
    return [...this.sending.values()].some((entry) => !!entry.file)
  }
  fileMusic(id: string) {
    return this.sending.get(id)?.file
  }
  quietCapture(id: string) {
    return (this.sending.get(id)?.quietMs ?? 0) >= 8000
  }
  get standardCount() {
    return [...this.sending.values()].filter((entry) => !entry.music).length
  }
  musicReady(id: string) {
    const entry = this.sending.get(id)
    return (
      !!entry?.music &&
      entry.lastReturn !== undefined &&
      this.receiving(id) === 'active' &&
      (!entry.process || entry.process.synced)
    )
  }
  get fastDelay() {
    return this.fastExtra
  }
  setFast(enabled: boolean) {
    if (!nativeEdition || enabled === this.fastMode) return
    this.fastMode = enabled
    this.engine.setFast(enabled ? this.fastExtra : undefined)
    store.put('native.live.fast', enabled ? '1' : '0')
    this.reportFollow()
    this.change()
  }
  setFastDelay = (ms: number) => {
    if (!this.fastMode) return
    const value = adjustedMs(ms, FAST_LIVE_EXTRA_MS)
    if (this.fastExtra === value) return
    this.fastExtra = value
    this.engine.setFast(value)
    this.change()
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
  get needsResume() {
    return this.interrupted && this.listening.size > 0
  }
  wake = () => {
    this.expireReconnections()
    this.engine.wake()
  }
  calibrate(offsetChange: number) {
    if (Math.abs(offsetChange) >= LIVE_MIN_BUFFER_MS) {
      // After sleep, queued timestamps and the duplicate filter can both
      // belong to the old clock. Ask only for still-playable frames.
      this.engine.flush()
      this.refill()
    } else if (Math.abs(offsetChange) >= 15) this.engine.retime()
  }
  volume(id: string) {
    return this.listening.get(id)?.volume ?? this.volumes.get(id)?.volume ?? 0.8
  }
  receiving(id: string) {
    return this.listening.get(id)?.status
  }
  setVolume(id: string, volume: number) {
    const entry = this.listening.get(id)
    if (!entry || !Number.isFinite(volume)) return
    entry.volume = Math.min(1, Math.max(0, volume))
    if (nativeEdition) this.volumes.set(id, { owner: entry.owner, volume: entry.volume })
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
  private sendAudio(id: string, pcm: Uint8Array, skipped = 0) {
    const entry = this.sending.get(id)
    if (entry?.status !== 'active') return
    // Detect a silent tab/window at capture, independent of speaker volume.
    // Silence is valid content, never use it to terminate a subscription.
    if (!entry.process && !entry.file) {
      const quiet = this.quietCapture(id)
      let signal = false
      for (let i = 0; i < pcm.length; i += 2) {
        const sample = ((pcm[i]! | (pcm[i + 1]! << 8)) << 16) >> 16
        if (Math.abs(sample) >= 16) {
          signal = true
          break
        }
      }
      entry.quietMs = signal ? 0 : Math.min(8000, (entry.quietMs ?? 0) + LIVE_FRAME_MS)
      if (quiet !== this.quietCapture(id)) this.change()
    }
    entry.sequence = (entry.sequence + skipped) >>> 0
    const packet = encodeLiveFrame({ id, pcm, playAt: 0, sequence: entry.sequence })
    entry.sequence = (entry.sequence + 1) >>> 0
    this.transport.binary(packet)
  }
  private checkMonitor() {
    if (!this.interrupted && !playbackPaused() && liveStatus() !== 'blocked') return
    for (const [id, entry] of this.sending) {
      if (!entry.music) continue
      this.stop(id)
      this.transport.error('本机收听已暂停，已结束音乐分享并释放来源。')
    }
  }
  private async startMonitor(id: string, entry: Published) {
    try {
      await this.listen(id, true)
      if (this.sending.get(id) !== entry) return
      if (!this.listening.has(id)) throw new Error('未能连接本机同播。')
      this.checkMonitor()
    } catch (error) {
      if (this.sending.get(id) === entry) this.stop(id)
      this.transport.error(error instanceof Error ? error.message : '未能开始本机同播。')
    }
  }
  private watchReturn(id: string) {
    const entry = this.sending.get(id)
    if (!entry?.music || entry.watch) return
    const started = performance.now()
    entry.watch = setInterval(() => {
      if (this.sending.get(id) !== entry) return
      const since = entry.lastReturn ?? started
      if (performance.now() - since > (entry.lastReturn === undefined ? 5000 : 2500)) {
        this.stop(id)
        this.transport.error('未收到可播放的同播声音，已结束分享并释放来源。')
      }
    }, 500)
  }
  async publish(label: string, mode: PublishMode | File | SongChoice = 'normal') {
    const file = typeof mode === 'string' ? undefined : mode
    const process = mode === 'process' || mode === 'processMusic'
    const music = !!file || mode === 'music' || mode === 'processMusic'
    if (!this.self) throw new Error('正在重新连接房间，请连接成功后再开始分享。')
    if (!file && !(process ? nativeInfo()?.appAudio || this.macMusic : this.available))
      throw new Error('此设备无法直接选择应用声音')
    if (file && this.fileBusy) throw new Error('请先结束正在分享的单曲。')
    if (process && this.processBusy) throw new Error('请先结束当前的应用分享。')
    if (music && !this.musicSync) throw new Error('请先更新房间主机以支持音乐同播。')
    if (music && playbackPaused()) throw new Error('请先恢复本机收听。')
    if (this.pending || this.count >= LIVE_PER_DEVICE)
      throw new Error('请先完成选择，每台设备最多同时分享 3 路声音')
    const parsed = deviceName.safeParse(label)
    if (!parsed.success) throw new Error('请输入 1–24 字的声音名称')
    const id = localId()
    const entry: Published = { status: 'opening', sequence: 0, music }
    const callbacks = {
      frame: (pcm: Uint8Array, skipped?: number) => this.sendAudio(id, pcm, skipped),
      ended: (message?: string) => {
        if (this.sending.get(id) !== entry) return
        this.stop(id)
        if (message) this.transport.error(message)
      },
      change: () => this.change(),
    }
    if (process) entry.process = new ProcessCapture(id, music, callbacks, this.macMusic)
    if (file)
      entry.file = 'song' in file ? new NativeSong(file, callbacks) : new FileMusic(file, callbacks)
    this.sending.set(id, entry)
    this.change()
    try {
      // Unlock the return during the same gesture as the picker. Never
      // attenuate the originating app before a real round trip succeeds.
      await Promise.all([
        entry.file
          ? entry.file.start()
          : entry.process
            ? entry.process.start(this.macMusic ? this.transport.macToken?.() : undefined)
            : this.engine.capture(id, music),
        music && this.engine.listen(id, true, true),
      ])
      if (this.sending.get(id) !== entry) return
      if (
        !this.transport.send({
          type: 'live.publish',
          id,
          source: process || file ? 'app' : 'tab',
          label: parsed.data,
          ...(music ? { music: true as const } : this.center && { centerMs: this.center }),
        })
      )
        throw new Error('请重新连接房间')
      this.expect(id, entry, 'publish')
    } catch (error) {
      if (this.sending.get(id) !== entry) return
      this.removeCapture(id)
      throw error
    }
  }
  private removeCapture(id: string) {
    const entry = this.sending.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.sending.delete(id)
    clearInterval(entry.watch)
    if (entry.music) {
      if (this.listening.has(id)) this.removeReceiver(id)
      else this.engine.stopListening(id)
    }
    entry.process?.stop()
    entry.file?.stop()
    this.engine.stopCapture(id)
    this.change()
  }
  stop(id: string) {
    const opening = this.sending.get(id)?.status === 'opening'
    this.removeCapture(id)
    if (!opening) this.transport.send({ type: 'live.stop', id })
  }
  stopPublishing() {
    // A late permission reply must not publish after Stop, even when no
    // corresponding source is yet visible in the room snapshot.
    const ids = new Set(this.sending.keys())
    for (const source of this.sources) if (source.ownerId === this.self) ids.add(source.id)
    for (const id of ids) this.stop(id)
  }
  async listen(id: string, monitor = false) {
    if (this.monitored.has(id)) return
    const source = this.sources.find((s) => s.id === id)
    if (!this.self || !source || (source.ownerId === this.self) !== monitor || this.listening.has(id))
      return
    if (monitor && this.sending.get(id)?.status !== 'active') return
    const entry: Receiver = { status: 'opening', volume: this.volume(id), owner: source.ownerId }
    this.listening.set(id, entry)
    this.reportSources()
    if (this.listening.get(id) !== entry) return
    this.change()
    try {
      await this.engine.listen(id, monitor, !!source.music)
      if (this.listening.get(id) !== entry) return
      this.engine.setVolume(id, entry.volume)
      if (!source.music && this.sources.some((s) => s.id === id && s.ownerId === this.pictureOwner))
        this.engine.setTrackDelay(id, this.pictureDelay)
      this.transport.prepareListen?.(id)
      if (!this.subscribeAudio(id)) throw new Error('请重新连接房间')
      this.expect(id, entry, 'listen')
    } catch (error) {
      if (nativeEdition && this.listening.get(id) !== entry) return
      this.removeReceiver(id)
      throw error
    }
  }
  private subscribeAudio(id: string) {
    return this.transport.send({
      type: 'live.listen',
      id,
      enabled: true,
      bufferMs: Math.min(this.historyMs, this.engine.bufferMs(id)),
      ...(this.listening.get(id)?.owner === this.self && { monitor: true as const }),
    })
  }
  private refill() {
    for (const [id, entry] of this.listening)
      if (entry.status === 'active' && !entry.reconnect) this.subscribeAudio(id)
  }
  // A suspended WebView may deliver a reply before its overdue timers run.
  // Check local elapsed time before waking an output or accepting that reply.
  private expireReconnections(now = Date.now()) {
    let expired = false
    for (const [id, entry] of this.listening) {
      if (!entry.reconnect || now < entry.reconnect.deadline) continue
      if (entry.status === 'sent') this.unlisten(id)
      else this.removeReceiver(id)
      expired = true
    }
    if (expired) this.transport.error('应用声音重连超时，请回到房间重新收听')
  }
  /** A disconnected socket loses subscriptions, but the device still has a playback grant.
   * Never restart a screen or application capture in the background. */
  suspend(offsetBeforeDrop?: number) {
    // Let already authorised, scheduled blocks bridge a brief transport outage.
    // Screen audio loses its reference picture and must discard its old queue.
    if (offsetBeforeDrop === undefined) this.bufferedOffset = undefined
    else this.bufferedOffset ??= offsetBeforeDrop
    const self = this.self
    this.self = undefined
    clearTimeout(this.followRetry)
    this.lastFollow = ''
    this.engine.flush(offsetBeforeDrop !== undefined)
    this.setScreenDelay(undefined, 0)
    this.sources = []
    for (const id of this.sending.keys()) this.removeCapture(id)
    const deadline = Date.now() + RECONNECT_MS
    for (const [id, entry] of this.listening) {
      if (entry.owner === self || (entry.status !== 'active' && !entry.reconnect))
        this.removeReceiver(id)
      else {
        clearTimeout(entry.timer)
        // Keep the first deadline across socket retries and unconfirmed requests.
        entry.reconnect ??= {
          deadline,
          timer: setTimeout(() => this.expireReconnections(deadline), RECONNECT_MS),
        }
        entry.status = 'opening'
      }
    }
  }
  reconnect(offset: number) {
    this.expireReconnections()
    if (this.bufferedOffset !== undefined) this.calibrate(offset - this.bufferedOffset)
    this.bufferedOffset = undefined
    this.engine.wake()
    for (const [id, entry] of this.listening) {
      if (!entry.reconnect || entry.status !== 'opening') continue
      if (this.subscribeAudio(id)) this.expect(id, entry, 'listen')
    }
  }
  private removeReceiver(id: string, report = true) {
    const entry = this.listening.get(id)
    if (!entry) return
    // Ownership of the return starts before the picker resolves. Release
    // capture and playback in one order, including a room-side rejection.
    if (this.sending.get(id)?.music) return this.stop(id)
    clearTimeout(entry.timer)
    clearTimeout(entry.reconnect?.timer)
    this.listening.delete(id)
    if (this.focusSource === id) this.focusSource = undefined
    if (report) this.reportSources()
    if (!this.listening.size) this.interrupted = false
    this.engine.stopListening(id)
    this.change()
  }
  unlisten(id: string) {
    this.removeReceiver(id)
    this.transport.send({ type: 'live.listen', id, enabled: false })
  }
  stopListening() {
    // A music handoff owns a return even while the picker or host is pending.
    // A regular send-only stream belongs to the independent sharing control.
    for (const [id, entry] of this.sending) if (entry.music) this.stop(id)
    for (const id of this.listening.keys()) this.unlisten(id)
  }
  receive(bytes: ArrayBuffer) {
    if (!this.listening.size) return
    const frame = decodeLiveFrame(new Uint8Array(bytes))
    if (!frame || frame.playAt <= 0 || this.listening.get(frame.id)?.status !== 'active') return
    if (!this.engine.receive(frame.id, frame.playAt, frame.pcm)) return
    const entry = this.sending.get(frame.id)
    if (!entry?.music || this.interrupted || playbackPaused()) return
    if (
      awaitingNative() ||
      nativeInfo()?.reconfiguring ||
      (nativeInfo()?.enabled && liveStatus() !== 'active')
    )
      return
    const first = entry.lastReturn === undefined
    entry.lastReturn = performance.now()
    entry.process?.heard()
    if (first) this.change()
  }
  reject(id: string, request?: string) {
    if (request === 'live.publish') this.removeCapture(id)
    if (request === 'live.listen') this.removeReceiver(id)
  }
  observe(sources: LiveSource[], self: string) {
    this.expireReconnections()
    this.sources = sources
    for (const [id, saved] of this.volumes)
      if (!sources.some((s) => s.id === id && s.ownerId === saved.owner)) this.volumes.delete(id)
    this.self = self
    if (this.listening.size) this.reportSources()
    this.reportFollow()
    for (const [id, entry] of this.sending) {
      const own = sources.find((s) => s.id === id && s.ownerId === self)
      if (own && entry.status === 'sent') {
        if (!!own.music !== !!entry.music) {
          this.stop(id)
          this.transport.error('房间未确认音乐同步模式。')
          continue
        }
        clearTimeout(entry.timer)
        entry.status = 'active'
        if (entry.music) void this.startMonitor(id, entry)
        this.change()
      }
      if (!own && entry.status === 'active') {
        this.removeCapture(id)
        this.transport.error('本路声音分享已结束')
      }
    }
    for (const [id, entry] of this.listening) {
      const source = sources.find((s) => s.id === id)
      if (
        !source ||
        source.ownerId !== entry.owner ||
        (entry.status === 'active' && !source.listeners.includes(self))
      ) {
        this.removeReceiver(id)
        continue
      }
      if (source.listeners.includes(self) && entry.status === 'sent') {
        clearTimeout(entry.timer)
        clearTimeout(entry.reconnect?.timer)
        entry.status = 'active'
        entry.reconnect = undefined
        this.watchReturn(id)
        this.change()
      }
    }
  }
  reset() {
    this.self = undefined
    clearTimeout(this.followRetry)
    this.lastFollow = ''
    this.focusSource = undefined
    this.bufferedOffset = undefined
    this.pictureOwner = undefined
    this.pictureDelay = 0
    this.sources = []
    for (const id of this.sending.keys()) this.removeCapture(id)
    for (const id of this.listening.keys()) this.removeReceiver(id, false)
    this.volumes.clear()
    this.fastExtra = 0
    this.setMusicDelay(0)
    if (this.fastMode) this.engine.setFast(0)
    this.reportSources()
    this.engine.reset()
  }
  dispose() {
    this.reset()
    this.unpause()
    this.unsink()
    this.unobserve?.()
    this.listeners.clear()
    this.engine.dispose()
  }
}
