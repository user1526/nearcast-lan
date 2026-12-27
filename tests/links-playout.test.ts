import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import {
  ScreenVideoBuffer,
  framePlan,
  nativeTiming,
  playoutDelay,
  restoreTiming,
  stepBuffer,
  stepMillisecond,
  timingMax,
  timingStep,
} from '../client/links/playout.ts'
import { ScreenAudio } from '../client/links/stream-audio.ts'

function stub(t: TestContext, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original)
    else Reflect.deleteProperty(globalThis, key)
  })
}

test('screen timing: shared buffer adds to both tracks, saved values are bounded and malformed data is safe', () => {
  assert.deepEqual(restoreTiming(null), nativeTiming)
  assert.deepEqual(restoreTiming('{'), nativeTiming)
  assert.deepEqual(restoreTiming('{"buffer":"130","audio":-10,"video":1e100}'), {
    buffer: 0,
    audio: 0,
    video: 500,
  })
  assert.deepEqual(restoreTiming('{"buffer":180,"audio":52,"video":237}'), {
    buffer: 180,
    audio: 52,
    video: 237,
  })
  assert.deepEqual(playoutDelay({ buffer: 180, audio: 50, video: 240 }), { audio: 230, video: 420 })
  assert.deepEqual(playoutDelay({ buffer: 9000, audio: 500, video: 9999 }), { audio: 5500, video: 5500 })
})

test('screen timing: each 1 ms nudge is independent, saved exactly and blocked at its bounds', () => {
  assert.equal(timingStep, 1)
  const base = { buffer: 1039, audio: 127, video: 345 }
  for (const field of ['buffer', 'audio', 'video'] as const) {
    const advanced = stepMillisecond(base, field, 1)
    assert.deepEqual(advanced, { ...base, [field]: base[field] + 1 })
    assert.deepEqual(restoreTiming(JSON.stringify(advanced)), advanced)
    assert.deepEqual(stepMillisecond(advanced, field, -1), base)
    assert.deepEqual(stepMillisecond(nativeTiming, field, -1), nativeTiming)
    assert.deepEqual(stepMillisecond(timingMax, field, 1), timingMax)
  }
  assert.deepEqual(stepBuffer(base, -1), { buffer: 39, audio: 127, video: 345 })
  assert.deepEqual(playoutDelay(stepMillisecond(base, 'audio', 1)), { audio: 1167, video: 1384 })
  assert.deepEqual(restoreTiming('{"audio":23.6,"video":45.2}'), { buffer: 0, audio: 24, video: 45 })
})

test('screen timing: repeated 1 s steps preserve fine offset, track settings and local bounds', () => {
  const original = { buffer: 160, audio: 80, video: 120 }
  const plus = stepBuffer(original, 1)
  assert.deepEqual(plus, { ...original, buffer: 1160 })
  assert.deepEqual(playoutDelay(plus), { audio: 1240, video: 1280 })
  assert.deepEqual(stepBuffer(plus, -1), original)
  assert.deepEqual(stepBuffer(original, -1), { ...original, buffer: 0 })
  let state = original
  for (let i = 0; i < 7; i++) state = stepBuffer(state, 1)
  assert.deepEqual(state, { ...original, buffer: 5000 })
  assert.deepEqual(restoreTiming(JSON.stringify(state)), state)
  assert.deepEqual(playoutDelay(state), { audio: 5080, video: 5120 })
  for (let i = 0; i < 7; i++) state = stepBuffer(state, -1)
  assert.deepEqual(state, { ...original, buffer: 0 })
  assert.equal(original.buffer, 160)
})

test('screen timing: video and presentation surfaces stay within the raw pixel budget in each orientation', () => {
  for (const compact of [true, false]) {
    for (const [width, height] of [
      [7680, 4320],
      [1080, 1920],
      [3840, 1440],
      [1920, 1080],
      [320, 180],
      [640, 640],
    ] as const) {
      for (let ms = 1; ms <= timingMax.buffer + timingMax.video; ms++) {
        const plan = framePlan(width, height, ms, compact)
        assert.ok(plan.width <= width && plan.height <= height)
        assert.ok(Math.max(plan.width, plan.height) <= 1280 && Math.min(plan.width, plan.height) <= 720)
        assert.ok(plan.fps <= 30)
        assert.ok(plan.slots > (ms * plan.fps) / 1000)
        assert.ok((plan.slots + 2) * plan.width * plan.height * 4 <= (compact ? 24 : 48) * 1024 ** 2)
      }
    }
  }
})

function videoSetup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  stub(t, 'performance', { now: Date.now })
  class Surface {
    width = 0
    height = 0
    hidden = false
    frame = -1
    getContext() {
      return {
        canvas: this,
        drawImage: (input: { frame: number }) => {
          this.frame = input.frame
        },
      }
    }
  }
  const surfaces: Surface[] = []
  stub(t, 'document', {
    createElement: () => {
      const canvas = new Surface()
      surfaces.push(canvas)
      return canvas
    },
  })
  let callback: (() => void) | undefined
  const video = {
    frame: 0,
    videoWidth: 640,
    videoHeight: 360,
    readyState: 2,
    requestVideoFrameCallback: (fn: () => void) => {
      callback = fn
      return 1
    },
    cancelVideoFrameCallback: () => {
      callback = undefined
    },
  }
  const output = new Surface()
  const waiting: boolean[] = []
  const error = t.mock.fn()
  const buffer = new ScreenVideoBuffer(
    video as unknown as HTMLVideoElement,
    output as unknown as HTMLCanvasElement,
    {
      compact: false,
      onBuffering: (active) => waiting.push(active),
      onError: error,
    },
  )
  function next() {
    video.frame++
    callback?.()
  }
  t.after(() => buffer.dispose())
  return {
    buffer,
    video,
    next,
    output,
    waiting,
    surfaces,
    error,
    tick: (ms: number) => t.mock.timers.tick(ms),
  }
}

test('screen timing: present a static frame at its own deadline and re-time queued frames without another capture', (t) => {
  const { buffer, next, tick, output, waiting, surfaces, error } = videoSetup(t)
  buffer.configure(0, true)
  assert.equal(output.hidden, true)
  assert.equal(surfaces.length, 0)
  buffer.configure(200, true)
  assert.equal(output.hidden, false)
  tick(100)
  next()
  tick(99)
  assert.equal(output.frame, -1)
  tick(1)
  assert.equal(output.frame, 0)
  buffer.configure(230, true)
  tick(129)
  assert.equal(output.frame, 0)
  tick(1)
  assert.equal(output.frame, 1)
  assert.deepEqual(waiting, [true, false])
  assert.equal(error.mock.callCount(), 0)
})

test('screen timing: buffering one millisecond creates a real deadline and zero restores native output', (t) => {
  const { buffer, output, waiting, tick } = videoSetup(t)
  buffer.configure(1, true)
  assert.equal(output.hidden, false)
  assert.equal(output.frame, -1)
  tick(1)
  assert.equal(output.frame, 0)
  assert.deepEqual(waiting, [true, false])
  buffer.configure(0, true)
  assert.equal(output.hidden, true)
})

test('screen timing: stale frames are skipped, canvas allocation is bounded and window hiding frees all slots', (t) => {
  const { buffer, next, tick, video, output, surfaces } = videoSetup(t)
  buffer.configure(1000, true)
  for (let i = 0; i < 200; i++) {
    tick(10)
    next()
  }
  assert.ok(surfaces.length <= framePlan(640, 360, 1000, false).slots)
  assert.ok(output.frame >= 95 && output.frame <= 100)
  buffer.configure(100, true)
  assert.ok(output.frame >= 185 && output.frame <= 190)
  buffer.configure(100, false)
  assert.ok(surfaces.every((frame) => frame.width === 0 && frame.height === 0))
  assert.equal(output.hidden, true)
  const hidden = output.frame
  tick(1000)
  next()
  assert.equal(output.frame, hidden)
  video.videoWidth = 360
  video.videoHeight = 640
  buffer.configure(100, true)
  tick(100)
  assert.equal(output.frame, video.frame)
  assert.deepEqual([output.width, output.height], [360, 640])
  buffer.dispose()
  assert.equal(output.width * output.height, 0)
  assert.ok(surfaces.every((frame) => frame.width * frame.height === 0))
})

test('screen timing: reducing a long buffer across size and frame-rate thresholds keeps the live picture', (t) => {
  const { buffer, output, tick, next, video, waiting, surfaces, error } = videoSetup(t)
  video.videoWidth = 1920
  video.videoHeight = 1080
  buffer.configure(5000, true)
  const sample = (ms: number) => {
    for (let i = 0; i < ms / 50; i++) {
      tick(50)
      next()
      assert.equal(output.hidden, false)
      const bytes = [...surfaces, output].reduce(
        (total, canvas) => total + canvas.width * canvas.height * 4,
        0,
      )
      assert.ok(bytes <= 48 * 1024 * 1024, '画面池超出预算')
    }
  }
  sample(5500)
  assert.ok(output.frame >= 8 && output.frame <= 10)
  for (const target of [4000, 3000, 2000, 1000, 160]) {
    buffer.configure(target, true)
    sample(250)
    const waitMs = (video.frame - output.frame) * 50
    assert.ok(waitMs >= target && waitMs <= target + 120, JSON.stringify({ target, waitMs }))
  }
  assert.deepEqual(waiting, [true, false])
  const last = output.frame
  buffer.configure(1160, true)
  sample(900)
  assert.equal(output.frame, last)
  sample(250)
  assert.ok(output.frame > last)
  assert.equal(error.mock.callCount(), 0)
  buffer.configure(0, true)
  assert.equal(output.hidden, true)
  assert.ok(surfaces.every((frame) => !frame.width && !frame.height))
})

test('screen timing: unavailable canvas restores the native video path', (t) => {
  const { buffer, output, error } = videoSetup(t)
  output.getContext = () => {
    throw new Error('allocation failed')
  }
  buffer.configure(30, true)
  assert.equal(output.hidden, true)
  assert.equal(error.mock.callCount(), 1)
})

function audioSetup(t: TestContext, hold = false) {
  class Node {
    connected = false
    disconnect() {
      this.connected = false
    }
    connect() {
      this.connected = true
    }
  }
  const contexts: Context[] = []
  class Context {
    state = 'suspended'
    destination = {}
    input = new Node()
    delay = Object.assign(new Node(), { delayTime: { value: 0 } })
    constructor() {
      contexts.push(this)
    }
    createMediaStreamSource() {
      return this.input
    }
    createDelay() {
      return this.delay
    }
    async close() {
      this.state = 'closed'
    }
    async suspend() {
      this.state = 'suspended'
    }
    async resume() {
      if (hold) await new Promise(() => {})
      this.state = 'running'
    }
  }
  stub(t, 'MediaStream', class {})
  stub(t, 'AudioContext', Context)
  const video = { muted: false, play: async () => {} }
  const track = { readyState: 'live' } as MediaStreamTrack
  const states: boolean[] = []
  const errors: string[] = []
  const audio = new ScreenAudio(video as unknown as HTMLVideoElement, {
    onChange: (enabled) => states.push(enabled),
    onError: (message) => errors.push(message),
  })
  t.after(() => audio.dispose())
  return { audio, video, track, states, errors, contexts }
}

test('screen timing: one audible path, no audio graph before a gesture, no reusing an unmute on another track', async (t) => {
  const { audio, video, track, states, errors, contexts } = audioSetup(t)
  audio.configure(track, 200, true)
  assert.equal(video.muted, true)
  assert.equal(contexts.length, 0)
  audio.toggle()
  await drain()
  assert.equal(video.muted, true)
  assert.equal(contexts[0]?.delay.connected, true)
  assert.equal(contexts[0]?.delay.delayTime.value, 0.2)
  audio.configure(track, 5500, true)
  assert.equal(contexts[0]?.delay.delayTime.value, 5.5)
  audio.configure(track, 5499, true)
  assert.equal(contexts[0]?.delay.delayTime.value, 5.499)
  audio.configure(track, 130, true)
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0]?.delay.delayTime.value, 0.13)
  audio.configure(track, 0, true)
  assert.equal(contexts[0]?.state, 'closed')
  assert.equal(contexts[0]?.delay.connected, false)
  assert.equal(video.muted, false)
  audio.configure(track, 100, true)
  assert.equal(video.muted, true)
  audio.configure(track, 100, false)
  assert.equal(contexts[1]?.state, 'suspended')
  assert.equal(contexts[1]?.delay.connected, false)
  audio.configure(track, 100, true)
  assert.equal(contexts[1]?.delay.connected, true)
  audio.configure({ readyState: 'live' } as MediaStreamTrack, 100, true)
  assert.equal(contexts[1]?.state, 'closed')
  assert.equal(video.muted, true)
  assert.deepEqual(states, [true, false])
  assert.deepEqual(errors, [])
})

test('screen timing: a blocked audio context times out muted and cannot override a later manual mute', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { audio, video, track, states, errors, contexts } = audioSetup(t, true)
  audio.configure(track, 400, true)
  audio.toggle()
  t.mock.timers.tick(4001)
  assert.equal(video.muted, true)
  assert.equal(contexts[0]?.state, 'closed')
  assert.deepEqual(states, [true, false])
  assert.equal(errors.length, 1)
  audio.toggle()
  audio.toggle()
  t.mock.timers.tick(4001)
  assert.equal(errors.length, 1)
  assert.equal(contexts[1]?.state, 'closed')
})
