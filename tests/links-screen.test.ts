import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { BrowserCapture, ScreenLink, type ScreenStatus } from '../client/links/index.ts'
import type { CaptureSource, ScreenSignal } from '../shared/media.ts'
import { command } from '../shared/protocol.ts'

const deviceA = '80fd95aa-87e3-47fd-b92b-c9cbed09691a'
const deviceB = '4850d6e7-5efe-4516-a1f7-6ce85018e9bd'
const firstId = '1'.repeat(24)
const secondId = '2'.repeat(24)

function stub(t: TestContext, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  })
}

class Track extends EventTarget {
  kind: string
  readyState = 'live'
  muted = false
  constructor(kind: string) {
    super()
    this.kind = kind
  }
  stop() {
    this.readyState = 'ended'
  }
  end() {
    this.stop()
    this.dispatchEvent(new Event('ended'))
  }
}

class Stream {
  tracks: Track[]
  constructor(...tracks: Track[]) {
    this.tracks = tracks
  }
  getTracks() {
    return this.tracks.slice()
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === 'video')
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio')
  }
  removeTrack(track: Track) {
    this.tracks = this.tracks.filter((item) => item !== track)
  }
  addTrack(track: Track) {
    this.tracks.push(track)
  }
  media() {
    return this as unknown as MediaStream
  }
}

class Connection {
  localDescription?: RTCSessionDescriptionInit
  remoteDescription?: RTCSessionDescriptionInit
  onconnectionstatechange?: () => void
  ontrack?: (event: { track: Track }) => void
  onicecandidate?: (event: { candidate: RTCIceCandidateInit }) => void
  connectionState = 'new'
  candidates: string[] = []
  outgoing: Track[] = []
  addTransceiver(track: Track, opts: RTCRtpTransceiverInit) {
    assert.equal(opts.direction, 'sendonly')
    this.outgoing.push(track)
  }
  async createOffer() {
    return { type: 'offer', sdp: 'offer' }
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'answer' }
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.onicecandidate?.({ candidate: { candidate: 'local', sdpMid: '0', sdpMLineIndex: 0 } })
    this.localDescription = desc
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    if (desc.sdp === 'invalid') throw new Error('Rejected SDP')
    this.remoteDescription = desc
  }
  async addIceCandidate(candidate: RTCIceCandidateInit) {
    if (candidate.candidate === 'invalid' || !this.remoteDescription) throw new Error('Bad route')
    this.candidates.push(candidate.candidate!)
  }
  state(state: string) {
    this.connectionState = state
    this.onconnectionstatechange?.()
  }
  close() {
    this.state('closed')
  }
}

function setup(t: TestContext, capture?: CaptureSource) {
  const connections: Connection[] = []
  stub(t, 'MediaStream', Stream)
  stub(
    t,
    'RTCPeerConnection',
    class extends Connection {
      constructor(options: RTCConfiguration) {
        super()
        assert.deepEqual(options.iceServers, [])
        connections.push(this)
      }
    },
  )
  const signals: Array<{ to: string; signal: ScreenSignal }> = []
  const errors: string[] = []
  const states: ScreenStatus[] = []
  const ended = t.mock.fn()
  const link = new ScreenLink({
    capture,
    send: (to, signal) => {
      command.parse({ type: 'screen.signal', to, signal })
      signals.push({ to, signal })
    },
    onError: (message) => errors.push(message),
    onChange: (state) => states.push(state),
    onEnded: ended,
  })
  t.after(() => link.dispose())
  return { link, connections, signals, errors, states, ended, current: () => states.at(-1)! }
}

test('screen: multi-viewer fan-out isolates peers and preserves capture until browser stops it', async (t) => {
  const video = new Track('video')
  const audio = new Track('audio')
  const source = new Stream(video, audio)
  const { link, connections, signals, current, ended, errors } = setup(t, {
    capture: async () => source.media(),
  })
  await link.start({ audio: true, fps: 30 })
  link.receive(deviceA, { kind: 'watch', sessionId: firstId })
  link.receive(deviceA, { kind: 'watch', sessionId: firstId }) // duplicate
  link.receive(deviceB, { kind: 'watch', sessionId: secondId })
  await drain()
  assert.equal(connections.length, 2)
  for (const pc of connections) {
    assert.deepEqual(pc.outgoing, [video, audio])
    pc.state('connected')
  }
  assert.equal(current().viewers, 2)
  assert.deepEqual(
    signals.filter((m) => m.to === deviceA).map((m) => m.signal.kind),
    ['offer', 'ice'],
  )
  link.receive(deviceA, { kind: 'answer', sessionId: firstId, sdp: 'answer' })
  await drain()
  assert.equal(connections[0]?.remoteDescription?.type, 'answer')
  link.receive(deviceA, { kind: 'leave', sessionId: firstId })
  assert.equal(connections[0]?.connectionState, 'closed')
  assert.equal(current().viewers, 1)
  assert.equal(video.readyState, 'live')
  video.end()
  assert.equal(connections[1]?.connectionState, 'closed')
  assert.equal(audio.readyState, 'ended')
  assert.equal(current().phase, 'idle')
  assert.equal(ended.mock.callCount(), 1)
  assert.deepEqual(errors, [])
})

test('screen: viewer accepts reordered ICE, waits for live video, leaves and rejects stale offers', async (t) => {
  const { link, connections, signals, current, errors } = setup(t)
  link.receive(deviceA, { kind: 'offer', sessionId: firstId, sdp: 'unsolicited' })
  assert.equal(connections.length, 0)
  link.watch(deviceA)
  const sessionId = signals[0]!.signal.sessionId
  assert.match(sessionId, /^[0-9a-f]{24}$/)
  const pc = connections[0]!
  link.receive(deviceA, { kind: 'ice', sessionId, candidate: { candidate: 'invalid' } })
  link.receive(deviceA, { kind: 'ice', sessionId, candidate: { candidate: 'early' } })
  link.receive(deviceA, { kind: 'offer', sessionId, sdp: 'offer' })
  link.receive(deviceA, { kind: 'offer', sessionId, sdp: 'duplicate' })
  link.receive(deviceA, { kind: 'ice', sessionId, candidate: { candidate: 'late' } })
  await drain()
  assert.deepEqual(
    signals.map((m) => m.signal.kind),
    ['watch', 'answer', 'ice'],
  )
  assert.deepEqual(pc.candidates, ['early', 'late'])
  assert.equal(pc.remoteDescription?.sdp, 'offer')
  assert.deepEqual(pc.outgoing, [])
  const video = new Track('video')
  video.muted = true
  pc.ontrack?.({ track: video })
  pc.state('connected')
  assert.equal(current().phase, 'connecting')
  video.muted = false
  video.dispatchEvent(new Event('unmute'))
  assert.equal(current().phase, 'watching')
  link.stop()
  assert.equal(video.readyState, 'ended')
  assert.equal(signals.at(-1)?.signal.kind, 'leave')
  assert.equal(pc.connectionState, 'closed')
  link.watch(deviceA)
  assert.notEqual(signals.at(-1)?.signal.sessionId, sessionId)
  link.receive(deviceA, { kind: 'offer', sessionId, sdp: 'old' })
  link.receive(deviceA, { kind: 'leave', sessionId })
  await drain()
  assert.equal(connections[1]?.remoteDescription, undefined)
  assert.equal(current().phase, 'connecting')
  link.removePeer(deviceA)
  assert.equal(current().phase, 'idle')
  assert.deepEqual(errors, [])
})

test('screen: a new watch cancels the old negotiation, disabled audio never reaches a peer', async (t) => {
  const audio = new Track('audio')
  const video = new Track('video')
  const { link, connections, signals, current, errors } = setup(t, {
    capture: async () => new Stream(video, audio).media(),
  })
  await link.start({ audio: false, fps: 15 })
  assert.equal(audio.readyState, 'ended')
  link.receive(deviceA, { kind: 'watch', sessionId: firstId })
  link.receive(deviceA, { kind: 'watch', sessionId: secondId })
  await drain()
  assert.equal(connections[0]?.connectionState, 'closed')
  assert.deepEqual(connections[1]?.outgoing, [video])
  assert.deepEqual(
    signals.map((m) => m.signal.sessionId),
    [secondId, secondId],
  )
  connections[1]?.state('failed')
  assert.equal(signals.at(-1)?.signal.kind, 'leave')
  assert.equal(errors.length, 1)
  assert.equal(current().phase, 'sharing')
  assert.equal(video.readyState, 'live')
})

test('screen: stopping with a picker open invalidates its late response and releases tracks', async (t) => {
  let select!: (stream: MediaStream) => void
  const { link, states, current } = setup(t, {
    capture: () =>
      new Promise((resolve) => {
        select = resolve
      }),
  })
  const open = link.start({ audio: false, fps: 30 })
  assert.equal(current().phase, 'capturing')
  await assert.rejects(link.start({ audio: false, fps: 30 }), /请先/)
  link.stop()
  const track = new Track('video')
  select(new Stream(track).media())
  await assert.rejects(open, { name: 'AbortError' })
  assert.equal(track.readyState, 'ended')
  assert.deepEqual(
    states.map((s) => s.phase),
    ['capturing', 'idle'],
  )
})

test('screen: insecure capture and rejected picker have clear errors and no silent fallback', async (t) => {
  stub(t, 'isSecureContext', false)
  const { link, current } = setup(t)
  assert.equal(link.canCapture(), false)
  await assert.rejects(link.start({ audio: true, fps: 60 }), /HTTPS/)
  const picker = t.mock.fn(async () => {
    throw new DOMException('Denied', 'NotAllowedError')
  })
  stub(t, 'navigator', { mediaDevices: { getDisplayMedia: picker } })
  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true })
  await assert.rejects(link.start({ audio: true, fps: 60 }), /权限/)
  assert.equal(current().phase, 'idle')
  await assert.rejects(new BrowserCapture().capture({ audio: false, fps: 999 }), {
    name: 'NotAllowedError',
  })
  const options = {
    video: { frameRate: { ideal: 60, max: 60 } },
    windowAudio: 'window',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'exclude',
  }
  assert.deepEqual(
    picker.mock.calls.map((call) => call.arguments),
    [
      [
        {
          ...options,
          audio: {
            channelCount: 2,
            echoCancellation: false,
            autoGainControl: false,
            noiseSuppression: false,
            suppressLocalAudioPlayback: true,
            restrictOwnAudio: true,
          },
        },
      ],
      [{ ...options, audio: false }],
    ],
  )
})

test('screen: malformed SDP and timeout each close their own connection and permit another try', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { link, errors, signals, current, connections } = setup(t)
  link.watch(deviceA)
  link.receive(deviceA, { kind: 'offer', sessionId: signals[0]!.signal.sessionId, sdp: 'invalid' })
  await drain()
  assert.match(errors[0]!, /协商失败/)
  assert.equal(current().phase, 'idle')
  link.watch(deviceA)
  t.mock.timers.tick(15_001)
  assert.match(errors[1]!, /超时/)
  assert.equal(current().phase, 'idle')
  link.watch(deviceA)
  const pc = connections.at(-1)!
  pc.ontrack?.({ track: new Track('video') })
  pc.state('connected')
  pc.state('disconnected')
  t.mock.timers.tick(5_999)
  pc.state('connected')
  t.mock.timers.tick(5_999)
  assert.equal(current().phase, 'watching')
  pc.state('disconnected')
  t.mock.timers.tick(6_001)
  assert.equal(current().phase, 'idle')
  assert.equal(errors.length, 3)
})

test('screen: an audio track arriving after video notifies the UI and can end without stopping playback', (t) => {
  const { link, connections, states, current } = setup(t)
  link.watch(deviceA)
  const pc = connections[0]!
  pc.ontrack?.({ track: new Track('video') })
  pc.state('connected')
  assert.equal(current().phase, 'watching')
  const stream = current().stream
  const before = states.length
  const audio = new Track('audio')
  pc.ontrack?.({ track: audio })
  assert.equal(states.length, before + 1)
  assert.equal(stream, current().stream)
  assert.equal(stream?.getAudioTracks().length, 1)
  audio.end()
  assert.equal(states.length, before + 2)
  assert.equal(stream?.getAudioTracks().length, 0)
  assert.equal(current().phase, 'watching')
  pc.ontrack?.({ track: new Track('audio') })
  assert.equal(stream?.getAudioTracks().length, 1)
  link.stop()
  assert.equal(current().phase, 'idle')
})
