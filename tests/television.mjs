// Use real room pages. The TV navigates with arrows, OK and Back only. The test supplies
// the IME text and the OS file picker's payload. No real display, microphone or radio is used.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { button, click, harness, installDisplaySource, silentWave } from './browser-kit.mjs'

import { nativeEdition as nativePreview } from '../shared/edition.ts'

function simulatedTab() {
  // An isolated silent track drives the real AudioWorklet and room transport.
  Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
    value: async () => {
      const display = document.createElement('canvas').captureStream(0)
      display.getVideoTracks()[0].getSettings = () => ({ displaySurface: 'browser' })
      const context = new AudioContext({ sampleRate: 48000 })
      const bus = context.createMediaStreamDestination()
      const source = context.createBufferSource()
      source.buffer = context.createBuffer(2, 48000, 48000)
      source.loop = true
      source.connect(bus)
      source.start()
      await context.resume()
      display.addTrack(bus.stream.getAudioTracks()[0])
      return display
    },
  })
}

const h = await harness()
try {
  const host = await h.page('tv-host')
  await host.addInitScript(installDisplaySource)
  await host.goto(h.app.url)
  const code = (await host.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  assert.equal(await host.locator('.tv-guide').count(), 0)
  const context = await host
    .context()
    .browser()
    .newContext({
      userAgent:
        'Mozilla/5.0 (Linux; Android 12; TV; wv) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36 NearcastAndroid NearcastTV',
      viewport: { width: 960, height: 540 },
      locale: 'zh-CN',
      isMobile: true,
      reducedMotion: 'reduce',
    })
  const tv = await context.newPage()
  tv.setDefaultTimeout(8500)
  tv.on('pageerror', (error) => h.errors.push(error.message))
  // Playwright asynchronously enables interception on the first listener. Arm
  // it before navigation so the first remote OK cannot race that registration.
  let chooserCount = 0
  tv.on('filechooser', () => chooserCount++)
  await tv.addInitScript(() => {
    Object.defineProperty(navigator, 'bluetooth', { value: undefined })
  })
  const frame = () =>
    tv.evaluate(
      () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok()))),
    )
  const selector = (name) => tv.locator(name)
  const remote = async (...keys) => {
    for (const key of keys) {
      await tv.keyboard.press(key === 'OK' ? 'Enter' : key === 'Back' ? 'Escape' : 'Arrow' + key)
      if (key === 'OK' || key === 'Back') await frame()
    }
    await frame()
  }
  async function focused(locator) {
    await frame()
    const result = await locator.first().evaluate((item) => {
      const active = document.activeElement
      const { left, right, top, bottom } = item.getBoundingClientRect()
      const limit =
        item.closest('.workspace') && !document.querySelector('.tv-full')
          ? document.querySelector('.tv-guide').getBoundingClientRect().top
          : innerHeight
      if (active !== item)
        return '实际焦点 ' + active?.outerHTML.slice(0, 155) + ' 预期 ' + item.outerHTML.slice(0, 140)
      if (left < -1 || right > innerWidth + 1 || bottom > limit + 1 || top < -1)
        return '焦点超出画面 ' + [left, top, right, bottom, limit] + ' ' + item.outerHTML.slice(0, 90)
      return null
    })
    assert.equal(result, null)
  }
  // Drive real directional keys. Do not set DOM focus, click an element, or
  // assume fixed pixel coordinates for the new responsive timing controls.
  async function reach(locator) {
    await locator.waitFor()
    for (let i = 0; i < 12; i++) {
      const key = await locator.evaluate((target) => {
        const active = document.activeElement
        if (active === target) return null
        const a = active.getBoundingClientRect(),
          b = target.getBoundingClientRect()
        if (a.bottom <= b.top + 1) return 'Down'
        if (a.top >= b.bottom - 1) return 'Up'
        return a.left < b.left ? 'Right' : 'Left'
      })
      if (!key) break
      await remote(key)
    }
    await focused(locator)
  }
  const previews = nativePreview ? 'artifacts/native-0.7/qa-results/' : 'artifacts/'
  const shot = (name) =>
    tv.screenshot({ path: previews + 'tv-' + name + '.png', animations: 'disabled' })
  const next = async (title) => {
    if (!(await selector('.sidebar :focus').count())) await remote('Back')
    await remote('Down', 'OK')
    await tv.getByRole('heading', { name: title, level: 1 }).waitFor()
    await frame()
    assert.equal(await tv.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
  }
  const hostPage = async (title) => {
    await host.getByRole('navigation').getByRole('button', { name: title }).click()
    await host.getByRole('heading', { name: title, level: 1 }).waitFor()
  }

  await tv.goto(h.app.url + '/?join=1')
  await selector('.tv-pad').waitFor()
  assert.equal(await tv.getByLabel('设备名称').inputValue(), '客厅电视')
  for (const [width, height] of [
    [728, 360],
    [1280, 720],
    [1920, 1080],
    [960, 540],
  ]) {
    await tv.setViewportSize({ width, height })
    await focused(button(tv, '1'))
    const hidden = await tv.evaluate(() => {
      const bottom = document.querySelector('.tv-guide').getBoundingClientRect().top
      return Array.from(document.querySelectorAll('.tv-pad button'))
        .filter((button) => {
          const r = button.getBoundingClientRect()
          return r.top < 0 || r.bottom > bottom || r.left < 0 || r.right > innerWidth
        })
        .map((button) => button.textContent)
    })
    assert.deepEqual(hidden, [], '数字键超出视口 ' + width)
  }
  await shot('pair')
  await remote('OK', 'Down', 'OK', 'Down', 'OK', 'Down', 'OK')
  assert.equal(await selector('input.pin').inputValue(), '')
  let row = 3,
    col = 0
  for (const digit of code) {
    const index = digit === '0' ? 10 : Number(digit) - 1
    const y = Math.floor(index / 3),
      x = index % 3
    const steps = (delta, plus, minus) => Array(Math.abs(delta)).fill(delta > 0 ? plus : minus)
    await remote(...steps(x - col, 'Right', 'Left'), ...steps(y - row, 'Down', 'Up'))
    await focused(button(tv, digit))
    await remote('OK')
    row = y
    col = x
  }
  await focused(button(tv, '加入空间'))
  await remote('OK')
  await selector('.workspace').waitFor()
  await focused(selector('.sidebar [aria-current]'))
  assert.equal(await selector('.roster .member:first-child small').textContent(), '电视')
  await shot('overview')
  await remote('Right', 'Up', 'Up')
  await focused(tv.getByLabel('分享内容'))
  await remote('OK')
  const note = '电视遥控器输入'
  await tv.keyboard.insertText(note)
  await remote('OK', 'Down', 'Right')
  await focused(button(tv, '发送'))
  await remote('OK')
  await host.getByText(note, { exact: true }).waitFor()
  await remote('Back', 'Right', 'Up', 'Right')
  await focused(button(tv, '发送文件'))
  const file = {
    name: 'TV-room.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('TV keyboard transfer'),
  }
  assert.equal(chooserCount, 0, '方向键移动时不应打开文件选择器')
  const [chooser] = await Promise.all([tv.waitForEvent('filechooser'), remote('OK')])
  assert.equal(await chooser.element().getAttribute('aria-label'), '共享文件')
  assert.equal(chooser.isMultiple(), false)
  await chooser.setFiles(file)
  await host.getByText(file.name).waitFor()
  assert.equal(chooserCount, 1, '按一次确定只应打开一个文件选择器')
  await next('共享记录')
  await remote('Right', 'Right', 'OK', 'Down', 'Down')
  await focused(button(tv, '下载 ' + file.name))
  const download = tv.waitForEvent('download')
  await remote('OK')
  const saved = await download
  assert.equal(saved.suggestedFilename(), file.name)
  assert.deepEqual(await readFile(await saved.path()), file.buffer)
  console.log('TV · 遥控配对、四种尺寸、文字发送、选择文件与下载校验通过')

  await hostPage('屏幕共享')
  await host.getByLabel('尝试共享声音').check()
  await click(host, '开始共享')
  await next('屏幕共享')
  await focused(button(tv, '观看屏幕'))
  await remote('OK')
  await tv.waitForFunction(() => document.querySelector('.video-box video')?.videoWidth > 0)
  await focused(button(tv, '切换全屏'))
  await remote('OK')
  await selector('.video-box:fullscreen').waitFor()
  await remote('Left', 'OK')
  await button(tv, '静音').waitFor()
  await remote('Left', 'OK', 'Right')
  await selector('[data-tv-zoom]').waitFor()
  const transform = await selector('.video-box video').evaluate((node) => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform)
    return [matrix.a, matrix.e]
  })
  assert.equal(transform[0], 2)
  assert.ok(transform[1] < 0)
  await remote('OK', 'Back')
  await tv.waitForFunction(() => !document.fullscreenElement)
  if (nativePreview) {
    const picture = tv.getByRole('slider', { name: '画面补偿', exact: true })
    const audio = tv.getByRole('slider', { name: '声音补偿', exact: true })
    assert.equal(await picture.getAttribute('min'), '-3000')
    await reach(button(tv, '±5 秒'))
    await remote('OK')
    assert.equal(await picture.getAttribute('max'), '5000')
    await reach(picture)
    await remote('OK', 'Right', 'OK')
    assert.equal(await picture.inputValue(), '50')
    assert.equal(await audio.inputValue(), '0')
    await reach(button(tv, '画面补偿归零'))
    await remote('OK')
    assert.equal(await picture.inputValue(), '0')
    await reach(audio)
    await remote('OK', 'Left', 'OK')
    assert.equal(await audio.inputValue(), '-50')
    await reach(button(tv, '声音补偿归零'))
    await remote('OK')
    assert.equal(await audio.inputValue(), '0')
    console.log('TV · 方向键切换五秒档、画面与声音独立调节和归零')
  } else {
    await remote('Down', 'OK', 'Right', 'OK')
    assert.equal(await tv.getByRole('slider', { name: '播放缓冲' }).inputValue(), '50')
  }
  await shot('screen')
  await click(host, '停止共享')
  await selector('.video-box').waitFor({ state: 'detached' })
  await click(host, '主机中转')
  await click(host, '开始共享')
  await button(tv, '观看屏幕').waitFor()
  await remote('Back', 'OK', 'OK')
  await tv.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth > 0)
  // WebViews without a custom fullscreen implementation use the existing CSS fallback.
  await selector('.video-box').evaluate((item) =>
    Object.defineProperty(item, 'requestFullscreen', { value: undefined }),
  )
  await remote('OK')
  await selector('.stream-expanded').waitFor()
  await remote('Back')
  await selector('.stream-expanded').waitFor({ state: 'detached' })
  await click(host, '停止共享')
  console.log('TV · 直连、开声、全屏、遥控放大平移、缓冲微调及中转全屏通过')

  await hostPage('音频同播')
  await host.getByLabel('上传同播音频').setInputFiles({
    name: 'TV-silent.wav',
    mimeType: 'audio/wav',
    buffer: silentWave(30),
  })
  await host.locator('.timeline').waitFor()
  await next('音频同播')
  await focused(selector('.audio-switch button').first())
  // On compact AOSP WebViews the two panels form a single vertical column.
  await tv.setViewportSize({ width: 728, height: 360 })
  await frame()
  for (let n = 0; n < 15; n++) {
    await remote('Down')
    if (await button(tv, '加入同播').evaluate((item) => document.activeElement === item)) break
    assert.equal(
      await tv.getByLabel('本机音量').evaluate((item) => document.activeElement === item),
      false,
      '不能跳过加入同播',
    )
  }
  await focused(button(tv, '加入同播'))
  await tv.setViewportSize({ width: 960, height: 540 })
  await remote('Back', 'OK')
  await focused(selector('.audio-switch button').first())
  await remote('Down', 'Right')
  await focused(button(tv, '加入同播'))
  await remote('OK')
  await button(tv, '退出同播').waitFor()
  await remote('Down', 'OK', 'Left', 'OK')
  assert.equal(await tv.getByLabel('本机音量').inputValue(), '79')
  await remote('Back', 'OK', 'Down', 'Down')
  await focused(tv.getByLabel('房间播放进度'))
  await remote('OK', 'Right', 'OK', 'Down')
  await host.waitForFunction(() => document.querySelector('.timeline input')?.value === '5000')
  await focused(button(tv, '同步播放'))
  await remote('OK')
  await button(host, '暂停同播').waitFor()
  await remote('OK')
  await button(host, '同步播放').waitFor()
  await remote('Down', 'OK')
  await selector('dialog.tv-options').waitFor()
  await remote('Down', 'OK')
  await host.waitForFunction(() => document.querySelector('.playlist select')?.value === 'all')
  await remote('Back', 'OK', 'Right', 'OK')
  await selector('.live-grid').waitFor()
  const producer = await h.page('tv-live-source')
  await producer.addInitScript(simulatedTab)
  await producer.goto(h.app.url + '/?join=1')
  await producer.getByLabel('设备名称').fill('电视测试源')
  await producer.getByLabel('配对码', { exact: true }).fill(code)
  await click(producer, '加入空间')
  await producer.getByRole('navigation').getByRole('button', { name: '音频同播' }).click()
  await click(producer, '应用声音')
  await click(producer, '选择应用声音')
  await button(tv, '收听').waitFor()
  await remote('Down')
  await focused(button(tv, '收听'))
  await remote('OK')
  await button(tv, '停止收听').waitFor()
  await remote('Back', 'OK', 'Down', 'Down')
  const sourceGain = selector('.live-source input[type="range"]')
  await focused(sourceGain)
  await remote('OK', 'Left', 'OK')
  assert.equal(await sourceGain.inputValue(), '79')
  await remote('Up', 'OK')
  await button(tv, '收听').waitFor()
  await producer.close()
  await selector('.live-source').waitFor({ state: 'detached' })
  await remote('Back', 'OK', 'Right', 'OK')
  await selector('.speaker-page').waitFor()
  await remote('Down', 'Down', 'Right')
  await focused(button(tv, '右后'))
  await remote('OK')
  assert.equal(await button(tv, '右后').getAttribute('aria-pressed'), 'true')
  await shot('speakers')
  await remote('Down', 'OK', 'Left', 'OK')
  assert.equal(await tv.getByLabel('本机总音量').inputValue(), '99')
  await remote('Down')
  await focused(button(tv, '本机试音'))
  await remote('OK', 'Down')
  const allow = tv.getByLabel('允许主机分配声道')
  await focused(allow)
  await remote('OK')
  await click(host, '音箱组')
  await host.getByLabel('分配声道给客厅电视').selectOption('left')
  await tv.waitForFunction(() =>
    document.querySelector('.speaker-options button[aria-pressed="true"]')?.textContent.includes('左前'),
  )
  await remote('OK')
  await tv.waitForFunction(() =>
    document.querySelector('.speaker-options button[aria-pressed="true"]')?.textContent.includes('右后'),
  )
  console.log('TV · 同播、进度、播放模式、应用声音收听和音量、声道、试音及主机授权撤回通过')

  if (nativePreview) {
    await next('邻享观影')
    await tv.getByRole('heading', { name: '哪些影片能同步' }).waitFor()
    assert.equal(await tv.evaluate(() => window.nearcastTV.cinemaKey('play')), false)
    // This navigation suite intentionally has no native bridge. The disabled
    // file chooser falls through to the movie compatibility/requirements card.
    await focused(selector('.film-intro').first())
    await remote('Back')
    await focused(selector('.sidebar [aria-current]'))
  }
  await next('蓝牙设备')
  if (nativePreview) {
    assert.equal(await selector('.pair-guide').count(), 0)
    await focused(button(tv, '打开音频同播'))
    assert.equal(await button(tv, '输出设置').count(), 0, '无原生握手时不显示无效的输出设置')
    await tv.getByText(/多路同时出声取决于硬件支持/).waitFor()
  } else {
    await focused(button(tv, '耳机音箱'))
    await tv.getByText(/部分小米电视/).waitFor()
    await remote('Down', 'Down')
    await focused(tv.getByLabel('本机系统'))
    await remote('OK', 'Down', 'Back')
    assert.equal(await tv.getByLabel('本机系统').inputValue(), 'tv')
    await remote('Down', 'OK')
    await tv.getByText('已核对 1 / 4').waitFor()
  }
  await next('连接设置')
  await remote('OK')
  await focused(selector('dialog .name-form input'))
  await remote('OK', 'Back')
  assert.ok(await selector('dialog').isVisible())
  await remote('Back')
  await selector('dialog').waitFor({ state: 'detached' })
  await focused(button(tv, '编辑名称'))
  await remote('Back', 'Down', 'OK')
  await selector('dialog').waitFor()
  await remote('Down', 'Left', 'Up', 'Right')
  assert.ok(await selector('dialog :focus').count(), '确认框内焦点不能进入底层页面')
  await remote('Back')
  // Exercise the two callbacks invoked by Android's Back and Menu keys.
  assert.equal(await tv.evaluate(() => window.nearcastTV.speakers()), true)
  await selector('.speaker-page').waitFor()
  assert.equal(await tv.evaluate(() => window.nearcastTV.back()), true)
  await focused(selector('.sidebar [aria-current]'))
  assert.equal(await tv.evaluate(() => window.nearcastTV.back()), false)
  assert.deepEqual(h.errors, [])
  console.log('PASS · 安卓电视遥控器全部页面、菜单、蓝牙页、编辑与确认框')
} finally {
  await h.close()
}
