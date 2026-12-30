import { LIVE_BYTES } from '../../shared/live.ts'
import { appAudioEvent, observeNative, postNative, type NativeEvent } from '../native.ts'

interface Callbacks {
  frame: (pcm: Uint8Array) => void
  ended: (message?: string) => void
  change: () => void
}

/** The process picker stays in a trusted desktop window.
 * Never send names, process ids, or original audio to peers during a handoff. */
export class ProcessCapture {
  private readonly id: string
  private readonly music: boolean
  private readonly callback: Callbacks
  private unobserve?: () => void
  private started?: () => void
  private reject?: (error: Error) => void
  private seq = 0
  private monitored = false
  private closed = false
  private verified = false
  private socket?: WebSocket
  private readonly mac: boolean

  constructor(id: string, music: boolean, callback: Callbacks, mac = false) {
    this.id = id
    this.music = music
    this.callback = callback
    this.mac = mac
  }

  get synced() {
    return this.verified
  }

  start(token?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.started = resolve
      this.reject = reject
      if (this.mac) {
        if (!token || location.hostname !== '127.0.0.1' || location.protocol !== 'http:')
          return this.fail('请从 Mac 版邻享的本机窗口打开房间。')
        const socket = (this.socket = new WebSocket('ws://' + location.host + '/mac-audio'))
        socket.onopen = () => {
          if (!this.send({ type: 'appOpen', id: this.id, sync: this.music, token }))
            this.fail('未能打开 Mac 应用选择器。')
        }
        socket.onmessage = ({ data }) => {
          try {
            const event =
              typeof data === 'string' && data.length <= 12000 && appAudioEvent(JSON.parse(data))
            if (!event || !('id' in event) || event.id !== this.id) throw new Error()
            this.receive(event)
          } catch {
            this.fail('Mac 声音传输异常，已结束分享。')
          }
        }
        socket.onclose = socket.onerror = () => this.fail('Mac 应用声音连接已断开。')
        return
      }
      this.unobserve = observeNative(this.receive)
      if (!this.send({ type: 'appOpen', id: this.id, sync: this.music }))
        this.fail('未能打开 Windows 应用选择器。')
    })
  }

  private send(data: Record<string, unknown>) {
    if (!this.mac) return postNative(data)
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    try {
      this.socket.send(JSON.stringify({ ...data, v: 1 }))
      return true
    } catch {
      return false
    }
  }

  /** Called only on a playable return frame after both room confirmations. */
  heard() {
    if (!this.music || !this.seq || this.closed || this.monitored) return
    this.monitored = true
    if (!this.send({ type: 'appMonitor', id: this.id, active: true })) this.fail('未能确认本机同播。')
  }

  private readonly receive = (event: NativeEvent) => {
    if (this.closed || !('id' in event) || event.id !== this.id) return
    if (event.type === 'appEnded') return this.fail(event.message)
    if (event.type === 'appOpened') {
      if (event.sync !== this.music || !this.started) return this.fail('应用共享模式不一致。')
      this.started()
      this.started = this.reject = undefined
      return
    }
    if (event.type === 'appSynced') {
      if (!this.monitored) return this.fail('本机同播尚未连接。')
      this.verified = true
      this.callback.change()
      return
    }
    if (event.type !== 'appPcm') return
    try {
      if (this.started || event.seq !== this.seq + 1) throw new Error()
      const raw = atob(event.pcm)
      if (raw.length !== LIVE_BYTES) throw new Error()
      const pcm = new Uint8Array(LIVE_BYTES)
      // Before native verification, circulate silence to test the complete
      // return path. The source application is still audible at this point.
      if (!this.music || this.verified) for (let i = 0; i < pcm.length; i++) pcm[i] = raw.charCodeAt(i)
      this.seq = event.seq
      this.callback.frame(pcm)
      if (!this.closed && !this.send({ type: 'appAck', id: this.id, seq: event.seq })) throw new Error()
    } catch {
      this.fail('应用声音传输中断，已停止分享。')
    }
  }

  private fail(message?: string) {
    if (this.closed) return
    const opened = !this.reject
    this.stop(message)
    if (opened) this.callback.ended(message)
  }

  stop(message?: string) {
    if (this.closed) return
    this.closed = true
    this.unobserve?.()
    this.send({ type: 'appClose', id: this.id })
    if (this.socket) {
      this.socket.onmessage = this.socket.onopen = this.socket.onclose = this.socket.onerror = null
      this.socket.close()
      this.socket = undefined
    }
    this.reject?.(message ? new Error(message) : new DOMException('已取消共享', 'AbortError'))
    this.started = this.reject = undefined
  }
}
