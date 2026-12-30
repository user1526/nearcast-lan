import type { FileEntry } from '../shared/protocol.ts'
import { roomWindow } from './visibility.ts'

export type NativeBus = 'playlist' | 'live' | 'screen' | 'cinema'
type Platform = 'android' | 'tv' | 'windows'
export interface NativeInfo {
  platform: Platform
  origin?: string
  enabled: boolean
  reconfiguring?: boolean
  leadMs: number
  outputs?: number
  tailMs?: number
  cinema?: boolean
  cinemaPcm?: boolean
  songPcm?: boolean
  roomGain?: boolean
  appAudio?: boolean
}
export type NativeMovieEvent =
  | { type: 'cinemaReady'; name: string; durationMs: number; reserveMs?: number }
  | { type: 'cinemaCancel' }
  | { type: 'cinemaPrimed'; epoch: number }
  | { type: 'cinemaError'; message: string }
  | { type: 'cinemaStall'; epoch: number; message: string; reason?: 'picture' }
  | { type: 'cinemaFrame'; epoch: number; positionMs: number; pcm: string }
export type SystemMediaVolume = {
  type: 'mediaVolume'
  current: number
  max: number
  muted: boolean
  fixed: boolean
}
export type NativeSongEvent =
  | { type: 'songReady'; id: string; name: string; durationMs: number }
  | { type: 'songCancel'; id: string }
  | { type: 'songError'; id: string; epoch?: number; message: string }
  | { type: 'songFrame'; id: string; epoch: number; positionMs: number; pcm: string }
  | { type: 'songEnd'; id: string; epoch: number }
export type NativeEvent =
  | NativeSongEvent
  | NativeMovieEvent
  | SystemMediaVolume
  | { type: 'mediaVolumeUnavailable' }
  | { type: 'networkRestored' | 'playbackStalled' }
  | { type: 'appOpened'; id: string; sync: boolean }
  | { type: 'appPcm'; id: string; seq: number; pcm: string }
  | { type: 'appSynced'; id: string }
  | { type: 'appEnded'; id: string; message?: string }
  | { type: 'roomGainAck'; seq: number }
  | { type: 'senderMonitor'; ids: string[]; shared?: string[] }
  | { type: 'liveControls'; trackId: string }
  | { type: 'ready' }
  | { type: 'active' | 'error'; id: NativeBus; message?: string; paused?: true }
  | { type: 'action'; action: 'pause' | 'play' | 'stop' }
  | { type: 'notice'; message: string }

interface DesktopPort {
  postMessage(message: string): void
  addEventListener(type: 'message', callback: (e: { data: unknown }) => void): void
}
let desktop: DesktopPort | undefined
let port: MessagePort | undefined
let pendingCookieSync = false
const preferences = new Map<string, string | null>()
/** A transient local gateway can have a new origin each time. Transfer
 * only UI choices and never send pairing/session records to the bridge. */
export function persistPreference(key: string, value: string | null) {
  if (
    (!desktop && !/\bNearcastAndroid\b/.test(navigator.userAgent)) ||
    !/^(?:name|guestName|skipDevice|volume|(?:speaker|guestSpeaker)\.(?:role|volume)|native\.(?:(?:liveDelay|playlistDelay)(?:\.center)?|screen\.(?:send|watch)|cinema\.(?:sync|role)|live\.fast|room\.limit))$/.test(
      key,
    ) ||
    (value !== null && (typeof value !== 'string' || value.length > 256))
  )
    return
  if ((!desktop && !port) || !postNative({ type: 'preference', key, value })) preferences.set(key, value)
  else preferences.delete(key)
}
let info: NativeInfo | null = null
const observers = new Set<(event: NativeEvent) => void>()
let installed = false
const dispatch = (event: NativeEvent) => {
  for (const cb of observers) cb(event)
}
export function observeNative(cb: (event: NativeEvent) => void) {
  observers.add(cb)
  return () => {
    observers.delete(cb)
  }
}
export function nativeNotice(message: string) {
  dispatch({ type: 'notice', message })
}
export function nativeInfo() {
  return info
}
/** A delayed bridge handshake must not open a second, audible browser path. */
export function awaitingNative() {
  return (
    !info &&
    (!!desktop ||
      !!port ||
      (typeof navigator !== 'undefined' && /\bNearcast(?:Android|TV)\b/i.test(navigator.userAgent)))
  )
}
export function browserAudio() {
  return (
    typeof window !== 'undefined' && !info && !awaitingNative() && typeof AudioContext === 'function'
  )
}
function liveIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 3 &&
    value.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id))
  )
}
export function appAudioEvent(value: Record<string, unknown>): NativeEvent | undefined {
  const { type, id, seq, pcm, sync } = value
  if (value.v !== 1 || typeof id !== 'string' || !liveIds([id])) return
  if (type === 'appOpened' && typeof sync === 'boolean') return { type, id, sync }
  if (
    type === 'appPcm' &&
    typeof seq === 'number' &&
    Number.isSafeInteger(seq) &&
    seq > 0 &&
    typeof pcm === 'string' &&
    pcm.length === 10240
  )
    return { type, id, seq, pcm }
  if (type === 'appSynced') return { type, id }
  if (type === 'appEnded')
    return {
      type,
      id,
      message: typeof value.message === 'string' ? value.message.slice(0, 180) : undefined,
    }
}
export function songEvent(value: Record<string, unknown>): NativeSongEvent | undefined {
  const { type, id, epoch, positionMs, pcm, name, durationMs, message } = value
  if (value.v !== 1 || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return
  if (type === 'songCancel') return { type, id }
  if (
    type === 'songReady' &&
    typeof name === 'string' &&
    typeof durationMs === 'number' &&
    Number.isSafeInteger(durationMs) &&
    durationMs > 0 &&
    durationMs <= 86400000
  )
    return { type, id, name: name.slice(0, 180), durationMs }
  if (
    type === 'songError' &&
    (epoch === undefined ||
      epoch === 0 ||
      (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch > 0))
  )
    return {
      type,
      id,
      epoch: epoch || undefined,
      message: typeof message === 'string' ? message.slice(0, 180) : '无法读取这首歌。',
    }
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return
  if (type === 'songEnd') return { type, id, epoch }
  if (
    type === 'songFrame' &&
    typeof positionMs === 'number' &&
    Number.isSafeInteger(positionMs) &&
    positionMs >= 0 &&
    positionMs < 86400000 &&
    typeof pcm === 'string' &&
    pcm.length === 10240
  )
    return { type, id, epoch, positionMs, pcm }
}
function receive(data: unknown, source: 'android' | 'windows') {
  try {
    const value = typeof data === 'string' ? JSON.parse(data) : data
    if (!value || value.v !== 1) return
    const { type, platform, id, enabled, leadMs, action, outputs, tailMs } = value
    const message = typeof value.message === 'string' ? value.message.slice(0, 180) : undefined
    if (type === 'ready') {
      if (source === 'windows' ? platform !== 'windows' : !['android', 'tv'].includes(platform)) return
      if (typeof enabled !== 'boolean') return
      const next: NativeInfo = {
        platform,
        ...(typeof value.origin === 'string' &&
          /^https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?$/.test(value.origin) && {
            origin: value.origin,
          }),
        enabled,
        cinema: value.cinema === true,
        cinemaPcm: value.cinemaPcm === true,
        songPcm: source === 'android' && value.songPcm === true,
        roomGain: value.roomGain === true,
        appAudio: source === 'windows' && value.appAudio === true,
        reconfiguring: value.reconfiguring === true,
        leadMs: Number.isFinite(leadMs) ? Math.max(120, Math.min(1200, Math.round(leadMs))) : 200,
        ...(Number.isSafeInteger(tailMs) && tailMs >= 0 && tailMs <= 5015 && { tailMs }),
        ...(Number.isSafeInteger(outputs) && outputs >= 0 && outputs <= 64 && { outputs }),
      }
      if (
        info?.platform === platform &&
        info?.origin === next.origin &&
        info?.enabled === enabled &&
        info?.cinema === next.cinema &&
        info?.cinemaPcm === next.cinemaPcm &&
        info?.songPcm === next.songPcm &&
        info?.roomGain === next.roomGain &&
        info?.appAudio === next.appAudio &&
        info?.reconfiguring === next.reconfiguring &&
        info?.leadMs === next.leadMs &&
        info?.outputs === next.outputs &&
        info?.tailMs === next.tailMs
      )
        return
      info = next
      dispatch({ type })
    } else if (info) {
      if (
        (type === 'active' || type === 'error') &&
        ['playlist', 'live', 'screen', 'cinema'].includes(id)
      )
        dispatch({
          type,
          id,
          message,
          ...(source === 'android' &&
            type === 'active' &&
            value.paused === true && { paused: true as const }),
        })
      else if (type === 'roomGainAck' && Number.isSafeInteger(value.seq))
        dispatch({ type, seq: value.seq })
      else if (source === 'android' && type === 'roomWindow' && typeof value.visible === 'boolean')
        roomWindow(value.visible)
      else if (source === 'android' && (type === 'networkRestored' || type === 'playbackStalled'))
        dispatch({ type })
      else if (
        source === 'windows' &&
        info.appAudio &&
        typeof type === 'string' &&
        type.startsWith('app')
      ) {
        const event = appAudioEvent(value)
        if (event) dispatch(event)
      } else if (
        source === 'android' &&
        info.songPcm &&
        typeof type === 'string' &&
        type.startsWith('song')
      ) {
        const event = songEvent(value)
        if (event) dispatch(event)
      } else if (source === 'android' && type === 'senderMonitor' && liveIds(value.ids))
        dispatch({ type, ids: value.ids, shared: liveIds(value.shared) ? value.shared : undefined })
      else if (source === 'android' && type === 'liveControls' && liveIds([id]))
        dispatch({ type, trackId: id })
      else if (source === 'android' && type === 'mediaVolumeUnavailable') dispatch({ type })
      else if (
        type === 'mediaVolume' &&
        Number.isInteger(value.max) &&
        value.max > 0 &&
        Number.isInteger(value.current) &&
        value.current >= 0 &&
        value.current <= value.max
      )
        dispatch({
          type,
          current: value.current,
          max: value.max,
          muted: value.muted === true,
          fixed: value.fixed === true,
        })
      else if (
        source === 'android' &&
        info.cinema &&
        typeof type === 'string' &&
        type.startsWith('cinema')
      ) {
        if (type === 'cinemaCancel') dispatch({ type })
        else if (
          type === 'cinemaReady' &&
          Number.isSafeInteger(value.durationMs) &&
          typeof value.name === 'string'
        )
          dispatch({
            type,
            name: value.name.slice(0, 180),
            durationMs: value.durationMs,
            reserveMs:
              info.platform === 'tv' && Number.isSafeInteger(value.reserveMs)
                ? Math.max(0, Math.min(2600, value.reserveMs))
                : 0,
          })
        else if (type === 'cinemaError') dispatch({ type, message: message || '无法读取影片' })
        else if (Number.isSafeInteger(value.epoch)) {
          const epoch = value.epoch
          if (type === 'cinemaPrimed') dispatch({ type, epoch })
          else if (type === 'cinemaStall')
            dispatch({
              type,
              epoch,
              message: message || '视频读取中断，已暂停',
              ...(info.platform === 'tv' &&
                value.reason === 'picture' && { reason: 'picture' as const }),
            })
          else if (
            type === 'cinemaFrame' &&
            Number.isInteger(value.positionMs) &&
            typeof value.pcm === 'string' &&
            value.pcm.length === 10240
          )
            dispatch({ type, epoch, positionMs: value.positionMs, pcm: value.pcm })
        }
      } else if (type === 'action' && (action === 'pause' || action === 'play' || action === 'stop'))
        dispatch({ type, action })
      else if ((type === 'notice' || type === 'error') && message) dispatch({ type: 'notice', message })
    }
  } catch {
    /* Unrecognised host messages are ignored. */
  }
}

export function postNative(packet: Record<string, unknown>): boolean {
  try {
    if (!port && !desktop) return false
    const data = JSON.stringify({ ...packet, v: 1 })
    if (port) port.postMessage(data)
    else desktop!.postMessage(data)
    return true
  } catch {
    return false
  }
}

export function setupNative() {
  if (installed || typeof window === 'undefined' || window.top !== window) return
  installed = true
  const webview = (window as Window & { chrome?: { webview?: DesktopPort } }).chrome?.webview
  if (webview?.addEventListener && typeof webview.postMessage === 'function') {
    desktop = webview
    desktop.addEventListener('message', (e) => receive(e.data, 'windows'))
    postNative({ type: 'hello' })
    for (const delay of [300, 1500])
      window.setTimeout(() => {
        if (!info) postNative({ type: 'hello' })
      }, delay)
    return
  }
  // The host transfers a fresh MessagePort to the selected top-level origin.
  // A frame/window posting to this page has a non-null WindowProxy source.
  window.addEventListener('message', (e) => {
    if (e.source !== null || e.data !== 'nearcast.android' || !e.ports[0] || !e.isTrusted) return
    port?.close()
    if (info) {
      info = { ...info, reconfiguring: true }
      dispatch({ type: 'ready' })
    }
    const channel = (port = e.ports[0])
    roomWindow(true)
    channel.onmessage = (ev) => {
      if (port === channel) receive(ev.data, 'android')
    }
    channel.onmessageerror = () => {
      if (port === channel) {
        port = undefined
        roomWindow(true)
        info = info && { ...info, reconfiguring: true }
        dispatch({ type: 'ready' })
      }
    }
    postNative({ type: 'hello' })
    if (pendingCookieSync) syncNativeCookies()
    for (const [key, value] of preferences) persistPreference(key, value)
  })
}

/** Request a disk flush after the browser has processed Set-Cookie.
 * Session secrets stay HttpOnly and never cross this message port. */
export function syncNativeCookies() {
  if (desktop) return
  pendingCookieSync = !port || !postNative({ type: 'cookiesChanged' })
}

export function nativeDownload(file: FileEntry, token: string) {
  if (!port || (info?.platform !== 'android' && info?.platform !== 'tv')) return false
  return postNative({
    type: 'download',
    id: file.id,
    token,
    name: file.name,
    size: file.size,
    segmented: !!file.segmented,
  })
}
