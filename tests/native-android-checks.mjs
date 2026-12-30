// Exercise the Android-only message port and audio graph without a real WebView.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as next } from 'node:timers/promises'
import { setupNative } from '../client/native.ts'
import { observeVisibility, roomHidden, visibleInterval } from '../client/visibility.ts'
import { StreamVoice } from '../client/audio/stream.ts'
import { NativeSink, sinkStatus } from '../client/audio/native-sink.ts'
import { PlaybackOutput, playbackPaused } from '../client/audio/playback-session.ts'

let offer
globalThis.window = globalThis
window.top = window
window.addEventListener = (type, fn) => {
  if (type === 'message') offer = fn
}
setupNative()
const messages = []
const port = { postMessage: (message) => messages.push(JSON.parse(message)) }
const invite = { source: null, isTrusted: true, data: 'nearcast.android', ports: [port] }
offer({ ...invite, isTrusted: false })
offer({ ...invite, source: window })
assert.deepEqual(messages, [])
offer(invite)
assert.equal(messages[0].type, 'hello')
function packet(message) {
  port.onmessage({ data: JSON.stringify({ v: 1, ...message }) })
}

test('the foreground room transport never makes a hidden Android window visible to video', () => {
  const doc = Object.assign(new EventTarget(), { hidden: false })
  globalThis.document = doc
  const changes = []
  const stop = observeVisibility(() => changes.push(roomHidden()))
  const show = (visible) => packet({ type: 'roomWindow', visible })
  try {
    show(false)
    assert.equal(roomHidden(), false, 'ignore unnegotiated events')
    packet({ type: 'ready', platform: 'android', enabled: true, leadMs: 200 })
    show('false')
    show(false)
    show(false)
    assert.equal(roomHidden(), true)
    assert.equal(doc.hidden, false, 'do not alter DOM lifecycle')
    doc.hidden = true
    doc.dispatchEvent(new Event('visibilitychange'))
    show(true)
    assert.equal(roomHidden(), true)
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    show(false)
    doc.dispatchEvent(new Event('visibilitychange'))
    show(true)
    assert.deepEqual(changes, [true, false, true, false])
    stop()
    show(false)
    show(true)
    doc.dispatchEvent(new Event('visibilitychange'))
    assert.equal(changes.length, 4)
  } finally {
    stop()
    show(true)
    delete globalThis.document
  }
})
test('Locking the receiver parks UI-only timers and immediately refreshes on unlock', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  let ticks = 0
  const show = (visible) => packet({ type: 'roomWindow', visible })
  const stop = visibleInterval(() => ticks++, 125)
  try {
    t.mock.timers.tick(250)
    assert.equal(ticks, 3)
    show(false)
    t.mock.timers.tick(10 * 60 * 1000)
    assert.equal(ticks, 3)
    show(true)
    assert.equal(ticks, 4)
    t.mock.timers.tick(250)
    assert.equal(ticks, 6)
    stop()
    show(false)
    show(true)
    t.mock.timers.tick(250)
    assert.equal(ticks, 6)
  } finally {
    stop()
    show(true)
    delete globalThis.document
  }
})

function graph(platform, legacy = false) {
  packet({ type: 'ready', platform, enabled: true, leadMs: 200 })
  const destinations = [],
    sinks = []
  const context = {
    sampleRate: 48000,
    currentTime: 0,
    baseLatency: 0.09,
    destination: { speaker: true },
    createScriptProcessor() {
      return {
        connect(to) {
          destinations.push(to)
        },
        disconnect() {},
      }
    },
    createMediaStreamDestination() {
      if (legacy) throw Error('No MediaStream destination')
      const track = {
        stops: 0,
        stop() {
          this.stops++
        },
      }
      const sink = { stream: { getTracks: () => [track] }, track }
      sinks.push(sink)
      return sink
    },
  }
  const browser = { gain: { value: 1 } }
  const nodes = new Set()
  const input = { connect: (node) => nodes.add(node), disconnect: (node) => nodes.delete(node) }
  const output = new NativeSink(context, input, browser, 'playlist')
  const open = async () => {
    output.play(true)
    await next()
    assert.equal(sinkStatus(), 'opening')
    assert.equal(browser.gain.value, 0)
    packet({ type: 'active', id: 'playlist' })
    assert.equal(sinkStatus(), 'active')
    assert.equal(nodes.size, 1)
  }
  return { open, output, sinks, nodes, context, destinations, browser }
}

test('Locked Range decoder rejoins at room time on bounded retries, never on a permission denial', async () => {
  const { open, output, context } = graph('android')
  const attempts = []
  let denial = 'AbortError'
  const audio = {
    paused: true,
    ended: false,
    readyState: 3,
    async play() {
      attempts.push(this.currentTime)
      if (denial) throw new DOMException('interrupted', denial)
      this.paused = false
    },
  }
  const voice = new StreamVoice(
    {
      context: Object.assign(context, { state: 'running', createGain: () => ({ disconnect() {} }) }),
      asset: { audio, detach() {} },
      track: { durationMs: 300000 },
      failed: assert.fail,
      ended: assert.fail,
    },
    0,
    0,
  )
  const retry = async (t) => {
    voice.retryWhileLocked((context.currentTime = t))
    await next()
  }
  try {
    await open()
    packet({ type: 'roomWindow', visible: false })
    voice.started = true
    context.currentTime = 2
    await voice.resume()
    await retry(9)
    assert.deepEqual(attempts, [2])
    await retry(10)
    await retry(30)
    assert.deepEqual(attempts, [2, 10])
    denial = ''
    await retry(32)
    assert.deepEqual(attempts, [2, 10, 32])
    assert.equal(audio.paused, false)
    audio.paused = true
    denial = 'NotAllowedError'
    context.currentTime = 40
    await voice.resume()
    await retry(50)
    await retry(80)
    assert.deepEqual(attempts, [2, 10, 32, 40])
    packet({ type: 'roomWindow', visible: true })
    denial = ''
    await voice.resume()
    assert.equal(audio.paused, false)
    assert.deepEqual(attempts, [2, 10, 32, 40, 80])
  } finally {
    voice.stop()
    packet({ type: 'roomWindow', visible: true })
    output.dispose()
  }
})

for (const platform of ['android', 'tv']) {
  test(platform + ' parks PCM while locally paused and resumes without reopening', async () => {
    const { open, output, nodes, context } = graph(platform)
    try {
      await open()
      const before = messages.length
      const [node] = nodes
      const inputBuffer = { length: 1920, getChannelData: () => new Float32Array(1920).fill(0.1) }
      const render = () => {
        context.currentTime += 0.04
        node.onaudioprocess({ inputBuffer })
      }
      render()
      output.pause(true)
      for (let i = 0; i < 125; i++) render()
      assert.deepEqual(
        messages.slice(before).map((p) => p.type),
        ['pcm'],
      )
      output.pause(false)
      render()
      assert.deepEqual(
        messages.slice(before).map((p) => p.type),
        ['pcm', 'pcm'],
      )
      assert.equal(messages.at(-1).seq, 2)
      assert.ok(Buffer.from(messages.at(-1).pcm, 'base64').readInt16LE(0) > 3000)
    } finally {
      output.dispose()
    }
  })
  test(platform + ' adopts a paused mixer for a new input without sending a manual pause', async () => {
    packet({ type: 'ready', platform, enabled: true, leadMs: 200 })
    const node = () => ({ context, gain: { value: 1 }, connect() {}, disconnect() {} })
    const context = {
      sampleRate: 48000,
      currentTime: 0,
      destination: {},
      createGain: node,
      createChannelSplitter: node,
      createScriptProcessor: node,
    }
    const previous = messages.length
    const input = new PlaybackOutput(context, undefined, 'live')
    try {
      await next()
      packet({ type: 'active', id: 'live', paused: true })
      assert.equal(playbackPaused(), true)
      assert.equal(input.destination.gain.value, 0)
      packet({ type: 'active', id: 'cinema', paused: true })
      assert.equal(messages.slice(previous).filter((m) => m.type === 'action').length, 0)
      packet({ type: 'action', action: 'play' })
      assert.equal(playbackPaused(), false)
      assert.equal(input.destination.gain.value, 1)
    } finally {
      input.dispose()
    }
  })

  test(platform + ' keeps a silent stream only while native audio is active', async () => {
    const { open, output, sinks, nodes, destinations, browser } = graph(platform)
    try {
      await open()
      assert.equal(destinations[0], sinks[0])
      assert.equal(sinks[0].track.stops, 0)
      packet({ type: 'active', id: 'playlist' })
      assert.equal(sinks.length, 1)
      output.play(false, true)
      assert.equal(nodes.size, 0)
      assert.equal(sinks[0].track.stops, 1)
      assert.equal(messages.at(-1).standby, true)
      await open()
      packet({ type: 'error', id: 'playlist', message: 'Route disconnected' })
      assert.equal(sinks[1].track.stops, 1)
      assert.equal(sinkStatus(), 'blocked')
      assert.equal(browser.gain.value, 0)
      assert.equal(nodes.size, 0)
      output.play(false)
      await open()
      assert.equal(destinations[2], sinks[2])
    } finally {
      output.dispose()
    }
    assert.deepEqual(
      sinks.map((s) => s.track.stops),
      [1, 1, 1],
    )
    assert.equal(nodes.size, 0)
  })
}
test('Legacy Android without a stream destination continues the silent tap', async () => {
  const { open, output, destinations, browser, context } = graph('android', true)
  try {
    await open()
    assert.equal(destinations[0], context.destination)
    assert.equal(browser.gain.value, 0)
  } finally {
    output.dispose()
  }
})
