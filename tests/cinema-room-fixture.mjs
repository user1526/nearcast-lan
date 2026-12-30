import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const durationMs = 18000

// Only diagnostic pulses. Each second starts with the left signal at 80 ms,
// a common pulse at 400 ms and the right signal at 720 ms, all 80 ms long.
export async function fixture() {
  const local = 'D:/tools/FormatFactory/ffmpeg.exe'
  const binary = process.env.NEARCAST_FFMPEG || (existsSync(local) ? local : 'ffmpeg')
  const directory = await mkdtemp(join(tmpdir(), 'nearcast-room-'))
  const name = 'private-cinema-pattern.mp4'
  const path = join(directory, name)
  const seconds = durationMs / 1000
  try {
    const pcm = Buffer.alloc(durationMs * 192)
    for (let s = 0; s < seconds; s++)
      for (const [start, hz, channels] of [
        [80, 320, [0]],
        [400, 960, [0, 1]],
        [720, 740, [1]],
      ])
        for (let i = 0; i < 80 * 48; i++)
          for (const side of channels)
            pcm.writeInt16LE(
              Math.round(6500 * Math.sin((2 * Math.PI * hz * i) / 48000)),
              (s * 1000 + start) * 192 + i * 4 + side * 2,
            )
    execFileSync(
      binary,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=240x144:rate=25:duration=' + seconds,
        '-f',
        's16le',
        '-ac',
        '2',
        '-ar',
        '48000',
        '-i',
        'pipe:0',
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        path,
      ],
      { input: pcm, timeout: 30000, windowsHide: true },
    )
    // The TV test emulates only the system picker/decoder. Windows must
    // demux the original MP4 and decode it with its own production path.
    const frames = []
    for (let ms = 0; ms < 12000; ms += 40)
      frames.push(pcm.subarray(ms * 192, (ms + 40) * 192).toString('base64'))
    return { file: { name, mimeType: 'video/mp4', buffer: await readFile(path) }, frames }
  } finally {
    await rm(path, { force: true })
    await rmdir(directory)
  }
}

// The only simulated boundary is the WebView host. Keep native commands in
// the originating page, including exactly the PCM that would be queued.
export function installBridge({ platform, frames }) {
  const events = []
  const video = []
  let emit
  let next = 0
  const probe = (window.cinemaProbe = {
    events,
    video,
    defer: false,
    ack: (seq) => emit({ type: 'roomGainAck', seq }),
  })
  for (const type of ['play', 'playing', 'pause', 'ended', 'volumechange'])
    document.addEventListener(
      type,
      (e) => {
        const v = e.target
        if (v instanceof HTMLVideoElement)
          video.push({
            type,
            wall: Date.now(),
            muted: v.muted,
            volume: v.volume,
            ms: v.currentTime * 1000,
          })
      },
      true,
    )

  function command(message) {
    const m = JSON.parse(message)
    if (m.v !== 1) throw new Error('Unsupported bridge version')
    if (m.id === 'cinema' || m.type.startsWith('cinema') || m.type === 'roomGain')
      events.push({ ...m, wall: Date.now() })
    if (m.type === 'hello')
      emit({
        type: 'ready',
        platform,
        enabled: true,
        cinema: true,
        cinemaPcm: true,
        roomGain: true,
        leadMs: 200,
      })
    if (m.type === 'roomGain' && !probe.defer) probe.ack(m.seq)
    if (m.type === 'open') emit({ type: 'active', id: m.id })
    if (m.type === 'cinemaPick')
      emit({ type: 'cinemaReady', name: 'private-tv-pattern.mp4', durationMs: frames.length * 40 })
    if (m.type === 'cinemaSeek') {
      next = m.positionMs
      emit({ type: 'cinemaPrimed', epoch: m.epoch })
    }
    if (m.type === 'cinemaRead') {
      while (next < m.untilMs) {
        emit({ type: 'cinemaFrame', epoch: m.epoch, positionMs: next, pcm: frames[next / 40] })
        next += 40
      }
    }
  }
  if (platform === 'windows') {
    window.chrome ??= {}
    Object.defineProperty(window.chrome, 'webview', {
      value: {
        addEventListener(_, fn) {
          emit = (event) => queueMicrotask(() => fn({ data: { ...event, v: 1 } }))
        },
        postMessage: command,
      },
    })
  } else {
    const ua = navigator.userAgent + ' NearcastAndroid' + (platform === 'tv' ? ' NearcastTV' : '')
    Object.defineProperty(navigator, 'userAgent', { value: ua })
    // Mock Android's trusted handoff directly to the registered listener.
    // All subsequent traffic uses a real asynchronous MessageChannel.
    const original = window.addEventListener
    window.addEventListener = function (type, fn, ...rest) {
      original.call(this, type, fn, ...rest)
      if (type !== 'message') return
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = ({ data }) => command(data)
      emit = (event) => port1.postMessage(JSON.stringify({ ...event, v: 1 }))
      queueMicrotask(() =>
        fn({ source: null, isTrusted: true, data: 'nearcast.android', ports: [port2] }),
      )
      window.addEventListener = original
    }
  }
}
