import type { ScreenSignal } from '../../shared/media.ts'

const SETUP_TIMEOUT_MS = 15_000
const DISCONNECT_GRACE_MS = 6_000
const MAX_PENDING_ICE = 64

interface PeerOptions {
  sessionId: string
  /** Set only by the owner. Receiving peers never ask for a local track. */
  source: MediaStream | null
  send: (signal: ScreenSignal) => void
  changed: () => void
  failed: (message: string) => void
}

/** A single WebRTC connection, with the owner as its only offerer. */
export class ScreenPeer {
  readonly sessionId: string
  readonly incoming: MediaStream | null
  readonly #options: PeerOptions
  readonly #pc: RTCPeerConnection
  #closed = false
  #connected = false
  #descriptionSent = false
  #descriptionReceived = false
  #pendingRemote: RTCIceCandidateInit[] = []
  #pendingLocal: RTCIceCandidateInit[] = []
  #operations = Promise.resolve()
  #setupTimer: ReturnType<typeof setTimeout>
  #disconnectTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: PeerOptions) {
    this.#options = options
    this.sessionId = options.sessionId
    this.incoming = options.source ? null : new MediaStream()
    const pc = (this.#pc = new RTCPeerConnection({ iceServers: [] }))
    pc.onconnectionstatechange = pc.oniceconnectionstatechange = this.#checkConnection
    pc.onicecandidate = ({ candidate }) => {
      if (this.#closed || !candidate?.candidate) return
      const { sdpMid, sdpMLineIndex, usernameFragment } = candidate
      const data = { candidate: candidate.candidate, sdpMid, sdpMLineIndex, usernameFragment }
      if (this.#descriptionSent) this.#send({ kind: 'ice', sessionId: this.sessionId, candidate: data })
      else this.#pendingLocal.push(data)
    }
    if (this.incoming) {
      pc.ontrack = ({ track }) => {
        if (
          this.#closed ||
          !this.incoming ||
          this.incoming.getTracks().some((t) => t.kind === track.kind)
        )
          return
        this.incoming.addTrack(track)
        if (track.kind === 'video') {
          track.addEventListener('unmute', this.#checkConnection, { once: true })
          track.addEventListener('ended', this.#videoEnded, { once: true })
        } else {
          track.addEventListener('ended', this.#audioEnded, { once: true })
          // addTrack() here is local stream assembly. Browsers need not emit
          // addtrack on this MediaStream, so notify a viewer already playing.
          if (this.#connected) this.#options.changed()
        }
        this.#checkConnection()
      }
    }
    this.#setupTimer = setTimeout(
      () => this.#fail('屏幕直连超时，请检查同网设备能否互访，或请分享者改用主机中转。'),
      SETUP_TIMEOUT_MS,
    )
  }

  get connected(): boolean {
    return this.#connected
  }

  start(): void {
    const stream = this.#options.source
    if (!stream) {
      this.#send({ kind: 'watch', sessionId: this.sessionId })
      return
    }
    this.#enqueue(async () => {
      for (const track of stream.getTracks()) {
        if (track.readyState === 'live') {
          this.#pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] })
        }
      }
      await this.#describe('offer')
    })
  }

  receive(signal: ScreenSignal): void {
    if (this.#closed || this.sessionId !== signal.sessionId) return
    this.#enqueue(async () => {
      if (signal.kind === 'ice') {
        if (this.#descriptionReceived) await this.#addCandidate(signal.candidate)
        else if (this.#pendingRemote.length < MAX_PENDING_ICE) this.#pendingRemote.push(signal.candidate)
        return
      }
      const expected = this.incoming ? 'offer' : 'answer'
      if (signal.kind !== expected || this.#descriptionReceived) return
      await this.#pc.setRemoteDescription({ type: signal.kind, sdp: signal.sdp })
      if (this.#closed) return
      this.#descriptionReceived = true
      for (const ice of this.#pendingRemote) {
        if (this.#closed) return
        await this.#addCandidate(ice)
      }
      this.#pendingRemote = []
      if (this.incoming) await this.#describe('answer')
    })
  }

  // Serialize signaling per peer. In particular, never apply an answer until
  // setLocalDescription(offer) has completed, even on a synchronous transport.
  #enqueue(operation: () => Promise<void>): void {
    this.#operations = this.#operations
      .then(() => (this.#closed ? undefined : operation()))
      .catch(() => this.#fail('屏幕连接协商失败，请重新观看。'))
  }

  async #describe(kind: 'offer' | 'answer'): Promise<void> {
    const description = kind === 'offer' ? await this.#pc.createOffer() : await this.#pc.createAnswer()
    if (this.#closed) return
    await this.#pc.setLocalDescription(description)
    if (this.#closed) return
    const sdp = this.#pc.localDescription?.sdp
    if (!sdp) throw new Error('Missing SDP')
    this.#send({ kind, sessionId: this.sessionId, sdp })
    this.#descriptionSent = true
    for (const candidate of this.#pendingLocal)
      this.#send({ kind: 'ice', sessionId: this.sessionId, candidate })
    this.#pendingLocal = []
  }

  async #addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await this.#pc.addIceCandidate(candidate)
    } catch {
      // One unusable route (e.g. unsupported address family) must not prevent
      // the remaining candidates from connecting. The setup deadline still applies.
    }
  }

  #checkConnection = (): void => {
    if (this.#closed) return
    const { connectionState: state, iceConnectionState: ice } = this.#pc
    if (state === 'failed' || ice === 'failed' || state === 'closed' || ice === 'closed') {
      this.#fail('屏幕直连已中断，请检查网络后重新观看。')
      return
    }
    if (state === 'disconnected' || ice === 'disconnected') {
      this.#disconnectTimer ??= setTimeout(
        () => this.#fail('屏幕直连已断开，请重新观看。'),
        DISCONNECT_GRACE_MS,
      )
      return
    }
    const ready = state ? state === 'connected' : ice === 'connected' || ice === 'completed'
    if (!ready) return
    clearTimeout(this.#disconnectTimer)
    this.#disconnectTimer = undefined
    if (this.#connected) return
    if (
      this.incoming &&
      !this.incoming.getVideoTracks().some((t) => !t.muted && t.readyState === 'live')
    )
      return
    clearTimeout(this.#setupTimer)
    this.#connected = true
    this.#options.changed()
  }

  #videoEnded = (): void => {
    this.#fail('共享画面已结束。')
  }

  #audioEnded = (): void => {
    if (this.#closed || !this.incoming) return
    for (const track of this.incoming.getAudioTracks()) {
      if (track.readyState === 'ended') this.incoming.removeTrack(track)
    }
    if (this.#connected) this.#options.changed()
  }

  #send(signal: ScreenSignal): void {
    if (this.#closed) return
    try {
      this.#options.send(signal)
    } catch {
      this.#fail('无法发送屏幕连接请求，请检查房间连接后重试。')
    }
  }

  #fail(message: string): void {
    if (!this.#closed) this.#options.failed(message)
  }

  close(notify: boolean): void {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#setupTimer)
    clearTimeout(this.#disconnectTimer)
    this.#pc.ontrack =
      this.#pc.onicecandidate =
      this.#pc.onconnectionstatechange =
      this.#pc.oniceconnectionstatechange =
        null
    for (const track of this.incoming?.getTracks() ?? []) {
      track.removeEventListener('unmute', this.#checkConnection)
      track.removeEventListener('ended', this.#videoEnded)
      track.removeEventListener('ended', this.#audioEnded)
      track.stop()
    }
    this.#pc.close()
    // The source stream belongs to ScreenLink, never to an individual viewer.
    if (notify) {
      try {
        this.#options.send({ kind: 'leave', sessionId: this.sessionId })
      } catch {
        /* Room membership cleanup also tears down this connection. */
      }
    }
  }
}
