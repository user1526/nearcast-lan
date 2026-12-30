import type { Command, Member } from '../../shared/protocol.ts'
import { grantGain, type VolumeGrant } from '../../shared/room-volume.ts'
import { localId } from '../cinema/id.ts'
import { store } from '../helpers.ts'
import {
  nativeInfo,
  browserAudio,
  observeNative,
  postNative,
  type NativeEvent,
  type SystemMediaVolume,
} from '../native.ts'
import { observeSpeakers, speakerSettings, setFallbackLimit } from './speakers.ts'

/** Only a fresh local grant can make a remote slider audible. Mute and attenuation
 * survive process death and disconnection. Only the user may release a retained limit. */
export class RoomVolume {
  private readonly send: (command: Command) => boolean
  private readonly unsubscribe: (() => void)[]
  private readonly listeners = new Set<() => void>()
  private revision = 0
  private local: number
  private approval?: { grant: string; hostId: string }
  private applied?: VolumeGrant
  private serial = 0
  private pending?: { grant: string; seq: number; serial: number }
  private retry?: ReturnType<typeof setTimeout>
  private buffered?: ReturnType<typeof setTimeout>
  private lastSent = -1
  private latest?: Command
  private localVolume = speakerSettings().volume
  private saved: string | null
  media?: SystemMediaVolume
  constructor(send: (command: Command) => boolean) {
    this.send = send
    this.saved = store.get('native.room.limit')
    this.local =
      this.saved !== null && /^([0-9]{1,2}|100)$/.test(this.saved) ? Number(this.saved) / 100 : 1
    this.unsubscribe = [
      observeNative(this.onNative),
      observeSpeakers(() => {
        const volume = speakerSettings().volume
        if (volume === this.localVolume) return
        this.localVolume = volume
        this.apply()
        this.change()
      }),
    ]
    this.apply()
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  snapshot = () => this.revision
  private change() {
    this.revision++
    for (const fn of this.listeners) fn()
  }
  get retained() {
    return Math.round(this.local * 100)
  }
  get factor() {
    // Re-joining the same quiet group must never apply its attenuation twice.
    return Math.min(this.local, this.applied ? grantGain(this.applied) : 1)
  }
  get effective() {
    return Math.round(this.localVolume * this.factor)
  }
  get available() {
    const info = nativeInfo()
    return browserAudio() || !!(info?.enabled && info.roomGain && !info.reconfiguring)
  }
  get allowed() {
    return this.approval?.hostId
  }
  allow(hostId: string) {
    if (this.approval || !this.available) return
    const grant = localId()
    if (this.send({ type: 'volume.allow', hostId, grant })) {
      this.approval = { hostId, grant }
      this.change()
    }
  }
  revoke = () => {
    this.retain()
    this.send({ type: 'volume.revoke' })
  }
  restore = () => {
    if (this.approval) return
    this.local = 1
    this.apply()
    this.change()
  }
  private retain() {
    if (!this.approval) return
    if (this.applied) this.local = Math.floor(100 * this.factor + 1e-7) / 100
    this.applied = undefined
    this.approval = this.pending = undefined
    this.apply()
    this.change()
  }
  private onNative = (event: NativeEvent) => {
    if (event.type === 'ready') {
      if (!this.available && !nativeInfo()?.reconfiguring && this.approval) this.revoke()
      this.apply()
      this.change()
    } else if (event.type === 'mediaVolume' || event.type === 'mediaVolumeUnavailable') {
      this.media = event.type === 'mediaVolume' ? event : undefined
      this.change()
    } else if (event.type === 'roomGainAck' && this.pending && this.pending.serial === event.seq) {
      const { grant, seq } = this.pending
      this.pending = undefined
      clearTimeout(this.retry)
      if (grant === this.approval?.grant && seq === this.applied?.seq)
        this.send({ type: 'volume.ack', grant, seq })
    }
  }
  private apply(attempt = 0) {
    clearTimeout(this.retry)
    const v = this.applied
    const factor = this.factor
    const retained = String(Math.floor(factor * 100 + 1e-7))
    if (retained !== this.saved) {
      this.saved = retained
      store.put('native.room.limit', retained)
    }
    setFallbackLimit(factor)
    if (browserAudio() && v && this.approval?.grant === v.grant && v.ack !== v.seq) {
      // All browser gain nodes were updated synchronously by setFallbackLimit.
      // Do not wait for a bridge ACK or report a system volume we cannot read.
      this.send({ type: 'volume.ack', grant: v.grant, seq: v.seq })
      return
    }
    if (!nativeInfo()?.roomGain) return
    this.serial = this.serial >= 2147483647 ? 1 : this.serial + 1
    this.pending = v && v.ack !== v.seq ? { grant: v.grant, seq: v.seq, serial: this.serial } : undefined
    if (this.pending && attempt < 2) {
      const pending = this.pending
      this.retry = setTimeout(
        () => {
          if (this.pending === pending && this.approval?.grant === pending.grant) this.apply(attempt + 1)
        },
        attempt === 0 ? 1600 : 3000,
      )
    }
    postNative({
      type: 'roomGain',
      gain: Math.max(0, Math.min(1, (this.localVolume / 100) * factor)),
      seq: this.serial,
    })
  }
  observe(self: Member) {
    const v = self.volume
    if (!v) {
      if (this.applied) this.retain()
      return
    }
    if (v.grant !== this.approval?.grant || v.hostId !== this.approval.hostId) return
    if (v.seq === (this.applied?.seq ?? -1) && v.seq === v.ack) {
      this.applied = v
      this.pending = undefined
      clearTimeout(this.retry)
      return
    }
    if (v.seq <= (this.applied?.seq ?? 0)) return
    this.applied = v
    this.apply()
    this.change()
  }
  rejected(request: string) {
    if (request === 'volume.allow') this.retain()
  }
  // One outstanding command per drag. A change of target first commits the last value.
  edit(command: Extract<Command, { type: 'volume.group' | 'volume.trim' }>, final = false) {
    const previous = this.latest
    if (
      previous &&
      (previous.type !== command.type ||
        (previous.type === 'volume.trim' &&
          command.type === 'volume.trim' &&
          previous.id !== command.id))
    )
      this.flush()
    this.latest = command
    const wait = 160 - (Date.now() - this.lastSent)
    if (final || wait <= 0) this.flush()
    else this.buffered ??= setTimeout(() => this.flush(), wait)
  }
  flush = () => {
    clearTimeout(this.buffered)
    this.buffered = undefined
    if (!this.latest) return
    const command = this.latest
    this.latest = undefined
    this.lastSent = Date.now()
    this.send(command)
  }
  detach() {
    clearTimeout(this.retry)
    clearTimeout(this.buffered)
    this.buffered = undefined
    this.latest = undefined
    this.retain()
  }
  dispose() {
    this.detach()
    this.unsubscribe.forEach((fn) => fn())
    this.listeners.clear()
    setFallbackLimit(1)
  }
}
