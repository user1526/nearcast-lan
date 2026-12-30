import type { Member } from '../shared/protocol.ts'
import { nativeEdition } from '../shared/edition.ts'
import { persistPreference } from './native.ts'

/** This hint only selects presentation defaults. Native capabilities require the room handshake. */
export function tvWebView(): boolean {
  return /\bNearcastTV\b/i.test(navigator.userAgent)
}

export function clientKind(): Member['kind'] {
  // Protocol v3 has three device classes. Use the wide-screen class for TV.
  if (tvWebView()) return 'desktop'
  if (
    /iPad|Tablet/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  )
    return 'tablet'
  return /Android|Mobile|iPhone/i.test(navigator.userAgent) ? 'phone' : 'desktop'
}
export function defaultName(): string {
  const agent = navigator.userAgent
  if (tvWebView()) return '客厅电视'
  if (clientKind() === 'tablet') return /Macintosh|iPad/.test(agent) ? 'iPad' : '我的平板'
  if (clientKind() === 'phone') return /iPhone/.test(agent) ? 'iPhone' : '我的手机'
  return /Macintosh/.test(agent) ? '我的 Mac' : /Windows/.test(agent) ? '我的电脑' : '我的设备'
}
export function sizeText(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return +(bytes / 1024).toFixed(1) + ' KiB'
  if (bytes >= 1024 ** 3) return +(bytes / 1024 ** 3).toFixed(2) + ' GiB'
  return +(bytes / 1024 / 1024).toFixed(1) + ' MiB'
}
export function mediaTime(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}
export function deviceTime(ms: number) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}
export function friendlyError(error: unknown) {
  if (error instanceof DOMException && error.name === 'TimeoutError') return '连接超时，请确认主机已启动'
  if (error instanceof TypeError && /fetch|load/i.test(error.message))
    return '无法访问主机，请检查网络连接'
  return error instanceof Error ? error.message : '操作未完成，请重试'
}

export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      /* HTTP and restricted WebViews need a fallback. */
    }
  }
  const control = document.createElement('textarea')
  control.value = text
  control.readOnly = true
  control.style.cssText = 'position:fixed;opacity:0;top:0;left:0'
  const focused = document.activeElement
  const wrapper = document.querySelector('dialog[open]') ?? document.body
  wrapper.appendChild(control)
  try {
    control.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    control.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

export const store = {
  get(key: string, session = false): string | null {
    try {
      return (session ? sessionStorage : localStorage).getItem('nearcast.' + key)
    } catch {
      return null
    }
  },
  put(key: string, value: string | null, session = false): void {
    try {
      const storage = session ? sessionStorage : localStorage
      if (value === null) storage.removeItem('nearcast.' + key)
      else storage.setItem('nearcast.' + key, value)
      if (nativeEdition && !session) persistPreference(key, value)
    } catch {
      /* Incognito and embedded browsers may disable storage. */
    }
  },
}
