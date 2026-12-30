// Cross-engine interoperability without borrowing a Safari profile or capturing a real display.
import { webkit } from 'playwright-core'
import assert from 'node:assert/strict'
import { harness, button, click, silentWave, installDisplaySource } from './browser-kit.mjs'

const h = await harness()
let engine
try {
  engine = await webkit.launch({ headless: true })
  const host = await h.page('chromium-control')
  await host.addInitScript(installDisplaySource)
  const mobile = await engine.newPage({
    viewport: { width: 393, height: 852 },
    locale: 'zh-CN',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
  })
  mobile.setDefaultTimeout(10000)
  mobile.on('pageerror', (error) => {
    console.error(error.message)
    h.errors.push(error.message)
  })
  mobile.on('console', (message) => {
    if (message.type() === 'error') console.error(message.text())
  })
  await host.goto(h.app.url)
  const pin = (await host.getByTestId('pair-code').textContent()).replace(/\s/g, '')
  // Use native touch for the mobile viewport. Desktop WebKit on multi-monitor
  // Macs can map emulated mouse events outside the visual viewport.
  async function activate(page, control) {
    if (page !== mobile) return control.click()
    await control.scrollIntoViewIfNeeded()
    await control.tap()
  }
  async function press(page, label) {
    await activate(page, button(page, label))
  }
  await mobile.goto(h.app.url + '/?join=1')
  await mobile.getByLabel('设备名称').fill('WebKit 客户端')
  await mobile.getByLabel('配对码', { exact: true }).fill(pin)
  await press(mobile, '加入空间')
  await host.getByText('WebKit 客户端', { exact: true }).waitFor()
  await mobile.getByLabel('分享内容').fill('WebKit 已加入')
  await press(mobile, '发送')
  await host.getByText('WebKit 已加入', { exact: true }).waitFor()
  await host.getByLabel('分享内容').fill('已收到')
  await click(host, '发送')
  await mobile.getByText('已收到', { exact: true }).waitFor()
  await mobile.screenshot({ path: 'artifacts/webkit-mobile.png' })
  console.log('• WebKit ' + engine.version() + ' 与 Chrome 配对和双向收发')
  async function nav(page, name) {
    await activate(page, page.getByRole('navigation').getByRole('button', { name, exact: true }))
    await page.getByRole('heading', { name, exact: true, level: 1 }).waitFor()
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      ),
    )
  }
  for (const page of [host, mobile]) {
    await nav(page, '音频同播')
    await press(page, '加入同播')
  }
  await host.locator('input[aria-label="上传同播音频"]').setInputFiles([
    { name: '静音样本.wav', mimeType: 'audio/wav', buffer: silentWave(3) },
    { name: '静音续篇.wav', mimeType: 'audio/wav', buffer: silentWave(15) },
  ])
  const webAudio = await mobile.evaluate(() => typeof AudioContext === 'function')
  if (!webAudio && process.argv.includes('--ui-only')) {
    await mobile
      .getByRole('main')
      .getByText(/请在支持 Web Audio 的浏览器中点击启用/)
      .waitFor()
    await button(mobile, '重新加入').waitFor()
    console.log('SKIP · 本机 WebKit 不提供 Web Audio，已验证缺少能力的提示，未测试跨端音频')
  } else {
    assert.ok(webAudio, '此 WebKit 未提供 Web Audio。仅验证非音频功能时可显式传入 --ui-only')
    await host.getByText(/2 台设备已就绪/).waitFor()
    await click(host, '同步播放')
    await mobile.getByText('播放中', { exact: true }).waitFor()
    await mobile.getByText('2 / 2 台已预载').waitFor()
    await Promise.all(
      [host, mobile].map((page) =>
        page.locator('.now-playing').getByText('静音续篇.wav', { exact: true }).waitFor(),
      ),
    )
    await mobile.getByText('播放中', { exact: true }).waitFor()
    await press(mobile, '暂停同播')
    await host.getByText('已暂停', { exact: true }).waitFor()
    console.log('• 跨浏览器音频下载、解码、同播、预载、连续切换和暂停')
  }
  for (const page of [host, mobile]) await nav(page, '屏幕共享')
  await click(host, '主机中转')
  await click(host, '开始共享')
  await press(mobile, '观看屏幕')
  await mobile.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth === 640)
  await click(host, '停止共享')
  await mobile.getByText('尚未共享', { exact: true }).waitFor()
  await mobile.getByText('iPhone / iPad · 手机屏幕', { exact: true }).waitFor()
  await button(mobile, '选择图片并遮挡').waitFor()
  assert.equal(await mobile.locator('.video-box').count(), 0)
  assert.equal(await button(mobile, '观看屏幕').count(), 0)
  await nav(mobile, '蓝牙设备')
  if (!(await mobile.evaluate(() => Boolean(navigator.bluetooth?.requestDevice)))) {
    await mobile.getByText(/蓝牙音箱和耳机由系统管理/).waitFor()
    assert.equal(await button(mobile, '选择蓝牙设备').count(), 0)
    assert.equal(await mobile.getByRole('region', { name: '本机低功耗蓝牙' }).count(), 0)
    assert.ok(await button(mobile, '打开音频同播').isEnabled())
  }
  await nav(mobile, '共享记录')
  await press(mobile, '文件')
  await mobile.getByText('静音样本.wav', { exact: true }).waitFor()
  assert.deepEqual(h.errors, [])
  console.log('PASS · WebKit 画面中转、记录检索和蓝牙能力提示')
} catch (error) {
  for (const ctx of engine?.contexts() ?? []) {
    for (const page of ctx.pages()) console.log((await page.locator('body').innerText()).slice(0, 600))
  }
  throw error
} finally {
  try {
    await engine?.close()
  } finally {
    await h.close()
  }
}
