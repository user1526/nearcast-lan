import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { mkdir } from 'node:fs/promises'
import { createNearcast } from '../server/app.ts'

export async function harness({
  lan = false,
  staticRoot = process.env.NEARCAST_TEST_STATIC_ROOT,
  testTLS,
  macMusic,
  captureTitle,
} = {}) {
  const app = await createNearcast({
    host: lan ? '0.0.0.0' : '127.0.0.1',
    port: 0,
    staticRoot,
    macMusic,
    ...(testTLS && {
      tls: { key: testTLS.key, cert: testTLS.cert },
      enrollment: { root: testTLS.root, fingerprint: testTLS.fingerprint },
      deviceFile: testTLS.deviceFile,
    }),
  })
  const errors = []
  const options = process.env.NEARCAST_CHROME
    ? { executablePath: process.env.NEARCAST_CHROME }
    : { channel: 'chrome' }
  let browser
  try {
    const tab = !!captureTitle && /^NearcastSignal-[a-f0-9]{16}$/.test(captureTitle)
    browser = await chromium.launch({
      ...options,
      headless: true,
      chromiumSandbox: true,
      // --mute-audio silences the synthetic tab before the capture point.
      // Keep the OS output disabled by substituting Chromium's null device.
      ...(tab && { ignoreDefaultArgs: ['--mute-audio'] }),
      args: [
        tab ? '--disable-audio-output' : '--mute-audio',
        '--disable-background-networking',
        '--allow-loopback-in-peer-connection',
        ...(tab
          ? ['--auto-select-tab-capture-source-by-title=' + captureTitle]
          : ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']),
      ],
    })
  } catch (err) {
    await app.close()
    throw err
  }
  await mkdir('artifacts', { recursive: true })
  async function page(name, width = 1440, height = 920) {
    const userAgent =
      width <= 480
        ? 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36'
        : name === 'viewer'
          ? 'Mozilla/5.0 (iPad; CPU OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1'
          : undefined
    const context = await browser.newContext({
      userAgent,
      locale: 'zh-CN',
      viewport: { width, height },
      isMobile: width <= 480,
      hasTouch: width <= 480,
      reducedMotion: 'reduce',
    })
    const tab = await context.newPage()
    tab.setDefaultTimeout(7500)
    tab.on('pageerror', (e) => {
      errors.push(name + ' ' + e.message)
      console.error(name, e.message)
    })
    tab.on('console', (e) => {
      if (e.type() === 'error' && !e.text().startsWith('Failed to load resource')) {
        errors.push(name + ' ' + e.text())
        console.error(name, e.text())
      }
    })
    return tab
  }
  async function close() {
    try {
      await browser.close()
    } finally {
      await app.close()
    }
  }
  return { page, errors, app, close }
}

export const button = (page, name) => page.getByRole('button', { name, exact: true }).first()
export const click = (page, name) => button(page, name).click()
export async function shot(page, name) {
  await page.screenshot({ path: 'artifacts/' + name + '.png', animations: 'disabled', fullPage: true })
}

if (
  process.argv.includes('--screens') &&
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const h = await harness()
  try {
    const host = await h.page('host', 1440, 930)
    await host.goto(h.app.url)
    await host.locator('h1').waitFor()
    await button(host, '邀请设备').waitFor()
    await shot(host, 'desktop')
    for (const [width, height] of [
      [1230, 780],
      [1024, 820],
      [768, 1024],
      [390, 844],
      [320, 700],
    ]) {
      await host.setViewportSize({ width, height })
      await shot(host, 'home-' + width)
    }
    await host.setViewportSize({ width: 1366, height: 860 })
    for (const id of ['history', 'screen', 'audio', 'bluetooth', 'settings']) {
      await host.goto(h.app.url + '/#' + id)
      await host
        .locator(
          '.' +
            {
              history: 'history-page',
              screen: 'screen-empty',
              audio: 'audio-empty',
              bluetooth: 'bt-empty',
              settings: 'settings-grid',
            }[id],
        )
        .waitFor()
      await shot(host, id)
    }
    console.log('Screens', h.errors)
  } finally {
    await h.close()
  }
}

export function silentWave(seconds, rate = 8000, channels = 1, bits = 16) {
  const blockSize = (channels * bits) / 8
  const dataBytes = rate * seconds * blockSize
  const bytes = Buffer.alloc(44 + dataBytes)
  bytes.write('RIFF')
  bytes.writeUInt32LE(36 + dataBytes, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(rate * blockSize, 28)
  bytes.writeUInt16LE(blockSize, 32)
  bytes.writeUInt16LE(bits, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(dataBytes, 40)
  return bytes
}

export function installDisplaySource() {
  if (navigator.mediaDevices)
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async ({ audio = false } = {}) => {
        const canvas = document.createElement('canvas')
        canvas.width = 640
        canvas.height = 360
        const ctx = canvas.getContext('2d')
        let i = 0
        function paint() {
          ctx.fillStyle = '#115e45'
          ctx.fillRect(0, 0, 640, 360)
          ctx.fillStyle = '#daffd8'
          ctx.fillRect(240, 145, 160, 70)
          ctx.fillRect((i++ * 8) % 520, 20, 90, 50)
        }
        paint()
        const timer = setInterval(paint, 80)
        const stream = canvas.captureStream(15)
        // A short, quiet diagnostic signal goes to the test stream only, never to a system output.
        let sound
        if (audio) {
          sound = new AudioContext({ sampleRate: 48000 })
          const bus = sound.createMediaStreamDestination()
          const sample = sound.createBuffer(1, 48000, 48000)
          const channel = sample.getChannelData(0)
          for (let index = 0; index < channel.length; index++)
            channel[index] = (Math.random() - 0.5) * 0.02
          const source = sound.createBufferSource()
          source.buffer = sample
          source.loop = true
          source.connect(bus)
          source.start()
          await sound.resume()
          stream.addTrack(bus.stream.getAudioTracks()[0])
        }
        const track = stream.getVideoTracks()[0]
        const stop = track.stop.bind(track)
        track.stop = () => {
          clearInterval(timer)
          if (sound) void sound.close()
          stop()
        }
        return stream
      },
    })
}
