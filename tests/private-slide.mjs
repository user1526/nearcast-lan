import assert from 'node:assert/strict'
import { webkit } from 'playwright-core'
import { harness, button, click } from './browser-kit.mjs'
import { isScreenJpeg } from '../shared/jpeg.ts'

const h = await harness()
let engine
try {
  const control = await h.page('display')
  await control.goto(h.app.url)
  const pin = (await control.getByTestId('pair-code').textContent()).replace(/\D/g, '')
  await control.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).click()
  // Generated high-contrast test rectangles. No local pictures, camera, or microphone.
  const buffer = Buffer.from(
    (
      await control.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 720
        canvas.height = 1140
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = '#19b5ea'
        ctx.fillRect(0, 0, 720, 1140)
        ctx.fillStyle = '#ee173b'
        ctx.fillRect(0, 0, 720, 140)
        ctx.fillStyle = '#ff6b00'
        ctx.fillRect(0, 955, 720, 185)
        return canvas.toDataURL('image/png')
      })
    ).split(',')[1],
    'base64',
  )
  const pages = [await h.page('android-slide', 360, 800)]
  if (process.argv.includes('--webkit')) {
    engine = await webkit.launch({ headless: true })
    const page = await engine.newPage({
      viewport: { width: 393, height: 852 },
      isMobile: true,
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
    })
    // Exercise the phone route with an older, partial AbortSignal implementation.
    await page.addInitScript(() => {
      Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true })
      Object.defineProperty(AbortSignal.prototype, 'throwIfAborted', {
        value: undefined,
        configurable: true,
      })
    })
    page.setDefaultTimeout(8000)
    page.on('pageerror', (e) => h.errors.push(e.message))
    pages.push(page)
  }
  for (const [index, page] of pages.entries()) {
    await page.goto(h.app.url + '/?join=1')
    await page.getByLabel('设备名称').fill('演示终端 ' + index)
    await page.getByLabel('配对码', { exact: true }).fill(pin)
    await button(page, '加入空间').tap()
    await page.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).tap()
    await button(page, '选择图片并遮挡').waitFor()
    let originals = 0
    const sent = []
    page.on('request', (req) => {
      if (req.method() !== 'POST') return
      if (new URL(req.url()).pathname.startsWith('/api/screen/'))
        sent.push({ data: req.postDataBuffer(), url: req.url(), type: req.headers()['content-type'] })
      else originals++
    })
    const select = () =>
      page
        .locator('input[aria-label="演示图片"]')
        .setInputFiles({ name: 'must-stay-private.png', mimeType: 'image/png', buffer })
    await select()
    await button(page, '取消').tap()
    await select()
    await button(page, '遮住顶部').tap()
    await button(page, '遮住底部').tap()
    await button(page, '撤销').tap()
    const canvas = page.getByLabel('图片遮挡预览')
    await canvas.waitFor()
    if (!index) {
      const box = await canvas.boundingBox()
      const cdp = await page.context().newCDPSession(page)
      const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
      await touch('touchStart', [{ x: box.x + box.width * 0.25, y: box.y + box.height * 0.35 }])
      // Model a deliberate mask drag. With three same-tick events Chromium
      // can classify this as a fling and suppress the following confirm tap.
      await page.waitForTimeout(90)
      await touch('touchMove', [{ x: box.x + box.width * 0.75, y: box.y + box.height * 0.65 }])
      await page.waitForTimeout(175)
      await touch('touchEnd', [])
      await cdp.detach()
    }
    if (process.argv.includes('--screens'))
      await page.screenshot({ path: 'artifacts/phone-redact-' + index + '.png', animations: 'disabled' })
    assert.equal(sent.length, 0)
    assert.equal(originals, 0)
    assert.equal(await button(control, '观看屏幕').count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await button(page, '分享预览画面').tap()
    await click(control, '观看屏幕')
    await control.waitForFunction(() => document.querySelector('.video-box img')?.naturalHeight === 1140)
    const [redacted, middle, bottom] = await control.locator('.video-box img').evaluate((image) => {
      const output = document.createElement('canvas')
      output.width = image.naturalWidth
      output.height = image.naturalHeight
      const ctx = output.getContext('2d')
      ctx.drawImage(image, 0, 0)
      return [60, 540, 1070].map((y) => [...ctx.getImageData(360, y, 1, 1).data])
    })
    assert.ok(redacted[0] < 35 && redacted[1] < 85 && redacted[2] < 75)
    if (!index) assert.ok(middle[0] < 35 && middle[1] < 85 && middle[2] < 75)
    else assert.ok(middle[2] > 180)
    assert.ok(bottom[0] > 212 && bottom[1] > 65)
    assert.equal(originals, 0)
    assert.ok(sent.length)
    for (const frame of sent) {
      assert.equal(frame.type, 'image/jpeg')
      assert.ok(!frame.url.includes('private'))
      if (frame.data) assert.ok(isScreenJpeg(frame.data))
    }
    await button(page, '停止共享').tap()
    await button(page, '选择图片并遮挡').waitFor()
    await control.locator('.video-box img').waitFor({ state: 'detached' })
    console.log(
      'PASS · ' +
        (index ? 'WebKit' : 'Chrome') +
        ' 隐私演示、取消、遮挡与撤销、确认前零上传、JPEG 像素、停止清理',
    )
  }
  assert.deepEqual(h.errors, [])
} finally {
  await engine?.close()
  await h.close()
}
