import { strict as assert } from 'node:assert'
import { resolveObjectURL } from 'node:buffer'
import { test, type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { FrameRelay } from '../client/links/index.ts'
import { roomWindow } from '../client/visibility.ts'
import { fitScreenFrame, isScreenJpeg } from '../shared/jpeg.ts'
import { MAX_FRAME_BYTES } from '../shared/media.ts'

const relayId = '9ac8edeb-2545-4636-8afb-819e037c2bcb'

// A structural fixture for the envelope checker. Full decoding is exercised
// in Chromium with canvas-generated frames, not by this synthetic bitstream.
function envelope(width = 1280, height = 720): Uint8Array<ArrayBuffer> {
  return Uint8Array.of(
    0xff,
    0xd8,
    0xff,
    0xe0,
    0,
    4,
    1,
    2,
    0xff,
    0xc0,
    0,
    11,
    8,
    height >> 8,
    height,
    width >> 8,
    width,
    1,
    1,
    0x11,
    0,
    0xff,
    0xda,
    0,
    8,
    1,
    1,
    0,
    0,
    63,
    0,
    0x43,
    0xff,
    0,
    0xff,
    0xd0,
    0x79,
    0xff,
    0xd9,
  )
}

function stub(t: TestContext, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original)
    else Reflect.deleteProperty(globalThis, key)
  })
}

function createRelay(
  t: TestContext,
  handler: (path: string, request: RequestInit) => Promise<Response>,
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 })
  const requests: { path: string; init: RequestInit }[] = []
  stub(t, 'fetch', (path: string, init: RequestInit) => {
    requests.push({ path, init })
    return handler(path, init)
  })
  const errors: string[] = []
  const frames: (string | null)[] = []
  const relay = new FrameRelay({
    token: () => 'local-token',
    onError: (message) => errors.push(message),
    onFrame: (frame) => frames.push(frame),
  })
  t.after(() => relay.dispose())
  const tick = async (ms = 200) => {
    t.mock.timers.tick(ms)
    await drain()
  }
  return { relay, requests, frames, errors, tick }
}

function response(seq: number, data = envelope()) {
  return new Response(data, {
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Frame-Seq': String(seq),
      'Content-Length': String(data.length),
    },
  })
}

test('relay: portrait and landscape fit the same budget without stretching or upscaling', () => {
  assert.deepEqual(fitScreenFrame(3840, 2160), { width: 1280, height: 720 })
  assert.deepEqual(fitScreenFrame(1080, 1920), { width: 720, height: 1280 })
  assert.deepEqual(fitScreenFrame(1500, 1500), { width: 720, height: 720 })
  assert.deepEqual(fitScreenFrame(300, 100), { width: 300, height: 100 })
  assert.deepEqual(fitScreenFrame(1600, 1200), { width: 960, height: 720 })
})

test('relay: reject invalid JPEG lengths, dimensions, truncation and extra payloads', () => {
  const frame = envelope()
  assert.equal(isScreenJpeg(frame), true)
  assert.equal(isScreenJpeg(envelope(720, 1280)), true)
  assert.equal(isScreenJpeg(Buffer.concat([Buffer.from('abc'), frame]).subarray(3)), true)
  for (let end = 0; end < frame.length; end++) assert.equal(isScreenJpeg(frame.slice(0, end)), false)
  assert.equal(isScreenJpeg(envelope(721, 721)), false)
  assert.equal(isScreenJpeg(envelope(1281, 720)), false)
  assert.equal(isScreenJpeg(envelope(0, 1)), false)
  assert.equal(isScreenJpeg(envelope(65535, 65535)), false)
  assert.equal(isScreenJpeg(Uint8Array.of(255, 216, 255, 217)), false)
  assert.equal(isScreenJpeg(new Uint8Array(MAX_FRAME_BYTES + 1)), false)
  assert.equal(isScreenJpeg(Uint8Array.of(...frame, ...frame)), false)
  frame[5] = 255
  assert.equal(isScreenJpeg(frame), false)
})

test('relay: sequential polling, skip unchanged frames, revoke replaced and stale frame URLs', async (t) => {
  stub(
    t,
    'Image',
    class {
      async decode() {}
    },
  )
  let step = 0
  const { relay, requests, frames, errors, tick } = createRelay(t, async () => {
    if (++step === 2) return new Response(null, { status: 204 })
    return response(Math.min(step, 3))
  })
  relay.setDelay(0)
  relay.watch(relayId)
  relay.watch(relayId)
  await drain()
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.path, '/api/screen/' + relayId + '?after=0')
  assert.deepEqual(requests[0]?.init.headers, { Authorization: 'Bearer local-token', 'X-Nearcast': '1' })
  assert.equal(requests[0]?.init.mode, 'same-origin')
  assert.equal(requests[0]?.init.redirect, 'error')
  assert.equal(requests[0]?.init.cache, 'no-store')
  assert.equal(resolveObjectURL(frames[0]!)?.type, 'image/jpeg')
  await tick(199)
  assert.equal(requests.length, 1)
  await tick(1)
  assert.equal(frames.length, 1)
  await tick()
  assert.equal(frames.length, 2)
  assert.equal(resolveObjectURL(frames[0]!), undefined)
  assert.ok(resolveObjectURL(frames[1]!))
  await tick()
  assert.match(errors[0]!, /无效/)
  assert.equal(frames[2], null)
  assert.equal(resolveObjectURL(frames[1]!), undefined)
  assert.deepEqual(
    requests.map(({ path }) => path.split('after=')[1]),
    ['0', '1', '1', '3'],
  )
  await tick(10_000)
  assert.equal(requests.length, 4)
})

test('锁屏仅暂停接收方的画面轮询，丢弃迟到帧，亮屏后重新请求最新画面', async (t) => {
  stub(t, 'document', Object.assign(new EventTarget(), { hidden: false }))
  stub(
    t,
    'Image',
    class {
      async decode() {}
    },
  )
  let old!: (value: Response) => void
  let seq = 0
  const { relay, requests, frames, errors, tick } = createRelay(t, async () => {
    if (++seq === 2)
      return new Promise<Response>((resolve) => {
        old = resolve
      })
    return response(seq)
  })
  t.after(() => roomWindow(true))
  relay.setDelay(0)
  relay.watch(relayId)
  await drain()
  await tick()
  assert.equal(requests.length, 2)
  roomWindow(false)
  assert.ok(requests[1]!.init.signal?.aborted)
  old(response(2))
  await tick(60000)
  assert.equal(requests.length, 2)
  assert.equal(frames.length, 1)
  assert.ok(resolveObjectURL(frames[0]!))
  roomWindow(true)
  await drain()
  assert.equal(requests.length, 3)
  assert.match(requests[2]!.path, /after=0$/)
  assert.equal(frames.length, 2)
  assert.equal(resolveObjectURL(frames[0]!), undefined)
  assert.deepEqual(errors, [])
  roomWindow(false)
  relay.stop()
  roomWindow(true)
  await tick()
  assert.equal(requests.length, 3)
})

test('relay: default 3 s buffer, immediate catch-up and replay of retained frames', async (t) => {
  stub(
    t,
    'Image',
    class {
      async decode() {}
    },
  )
  let seq = 0
  const { relay, frames, errors, tick } = createRelay(t, async () => {
    if (++seq > 2) return new Response(null, { status: 204 })
    return response(seq, envelope(800 + seq, 600))
  })
  relay.watch(relayId)
  await drain()
  await tick(200)
  await tick(2799)
  assert.deepEqual(frames, [])
  await tick(1)
  assert.equal(frames.length, 1)
  const width = async (index: number) => {
    const blob = resolveObjectURL(frames[index]!)!
    return new DataView(await blob.arrayBuffer()).getUint16(15)
  }
  assert.equal(await width(0), 801)
  relay.setDelay(0)
  await drain()
  assert.equal(await width(1), 802)
  assert.equal(resolveObjectURL(frames[0]!), undefined)
  relay.setDelay(3000)
  await drain()
  assert.equal(await width(2), 801)
  await tick(200)
  assert.equal(await width(3), 802)
  assert.deepEqual(errors, [])
})

test('relay: switching sessions aborts pending requests, rejects expired access and malformed data', async (t) => {
  let finish!: (value: Response) => void
  const { relay, requests, frames, errors } = createRelay(t, async (path) => {
    if (path.includes(relayId))
      return new Promise((resolve) => {
        finish = resolve
      })
    if (path.includes('revoked')) return new Response(null, { status: 403 })
    if (path.includes('oversized'))
      return new Response(new Uint8Array(MAX_FRAME_BYTES + 1), {
        headers: { 'X-Frame-Seq': '1', 'Content-Type': 'image/jpeg' },
      })
    return response(1, envelope(3000, 3000))
  })
  relay.watch(relayId)
  relay.watch('revoked')
  assert.equal(requests[0]?.init.signal?.aborted, true)
  finish(response(1))
  await drain()
  assert.match(errors[0]!, /无权/)
  relay.watch('oversized')
  await drain()
  assert.match(errors[1]!, /大小/)
  relay.watch('bad')
  await drain()
  assert.match(errors[2]!, /JPEG/)
  relay.watch('../files')
  assert.match(errors[3]!, /标识/)
  assert.equal(requests.length, 4)
  assert.deepEqual(frames, [])
})

test('relay: disposal while decoding revokes pending URL and suppresses late callbacks', async (t) => {
  let done!: () => void
  let pendingUrl = ''
  stub(
    t,
    'Image',
    class {
      src = ''
      decode() {
        pendingUrl = this.src
        return new Promise<void>((resolve) => {
          done = resolve
        })
      }
    },
  )
  const { relay, frames, errors, tick, requests } = createRelay(t, async () => response(1))
  relay.setDelay(0)
  relay.watch(relayId)
  await drain()
  assert.ok(resolveObjectURL(pendingUrl))
  relay.dispose()
  assert.equal(resolveObjectURL(pendingUrl), undefined)
  done()
  await tick(10_000)
  assert.deepEqual(frames, [])
  assert.deepEqual(errors, [])
  assert.equal(requests.length, 1)
})

test('relay: sender resizes, reduces quality, serializes JPEG uploads, retains caller-owned stream', async (t) => {
  const video = {
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 2,
    muted: false,
    playsInline: false,
    autoplay: false,
    srcObject: null,
    play: t.mock.fn(async () => {}),
    pause: t.mock.fn(),
  }
  const qualities: number[] = []
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob(done: (blob: Blob) => void, type: string, quality: number) {
      qualities.push(quality)
      const bytes = quality > 0.7 ? new Uint8Array(MAX_FRAME_BYTES + 1) : envelope()
      done(new Blob([bytes], { type }))
    },
  }
  stub(t, 'document', { createElement: (tag: string) => (tag === 'video' ? video : canvas) })
  const track = { readyState: 'live', stop: t.mock.fn() }
  const source = { getVideoTracks: () => [track] } as unknown as MediaStream
  let finish!: (response: Response) => void
  const { relay, requests, errors, tick } = createRelay(
    t,
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  relay.publish(relayId, source)
  relay.publish(relayId, source)
  await drain()
  assert.equal(video.muted && video.autoplay && video.playsInline, true)
  assert.equal(video.play.mock.callCount(), 1)
  assert.deepEqual([canvas.width, canvas.height], [1280, 720])
  assert.deepEqual(qualities, [0.76, 0.5])
  assert.equal(requests[0]?.init.method, 'POST')
  assert.equal(requests[0]?.path, '/api/screen/' + relayId)
  assert.equal((requests[0]?.init.body as Blob).type, 'image/jpeg')
  assert.ok((requests[0]?.init.body as Blob).size <= MAX_FRAME_BYTES)
  await tick(1_000)
  assert.equal(requests.length, 1)
  finish(new Response(null, { status: 204 }))
  await drain()
  video.videoWidth = 1080
  video.videoHeight = 1920
  await tick()
  assert.deepEqual([canvas.width, canvas.height], [720, 1280])
  assert.equal(requests.length, 2)
  relay.stop()
  assert.equal(requests[1]?.init.signal?.aborted, true)
  assert.equal(video.pause.mock.callCount(), 1)
  assert.equal(video.srcObject, null)
  assert.equal(track.stop.mock.callCount(), 0)
  finish(new Response(null, { status: 204 }))
  await tick(1_000)
  assert.equal(requests.length, 2)
  assert.deepEqual(errors, [])
})

test('relay: transient failures retry with backoff and then release the session', async (t) => {
  const { relay, tick, requests, errors } = createRelay(
    t,
    async () => new Response(null, { status: 503 }),
  )
  relay.watch(relayId)
  await drain()
  await tick(399)
  assert.equal(requests.length, 1)
  await tick(1)
  await tick(800)
  assert.match(errors[0]!, /重试/)
  await tick(10_000)
  assert.equal(requests.length, 3)
})
