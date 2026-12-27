// Intentionally separate from the default suite. Briefly listens on LAN interfaces.
// Only this host's own private IPv4 is contacted. All connections close on exit.
import assert from 'node:assert/strict'
import jsQR from 'jsqr'
import { harness, click, button } from './browser-kit.mjs'

const h = await harness({ lan: true })
try {
  const host = await h.page('host', 1366, 840)
  const visitor = await h.page('guest', 390, 844)
  assert.ok(h.app.addresses.length, '没有可用的局域网 IPv4 地址')
  await host.goto(h.app.url)
  await button(host, '邀请设备').waitFor()
  const code = (await host.getByTestId('pair-code').textContent()).replace(' ', '')
  assert.match(code, /^\d{6}$/)
  await click(host, '邀请设备')
  const image = host.getByAltText('访问地址二维码')
  await image.waitFor()
  const pixels = await image.evaluate(async (img) => {
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = img.naturalWidth
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const bitmap = ctx.getImageData(0, 0, canvas.width, canvas.height)
    return { data: Array.from(bitmap.data), width: bitmap.width, height: bitmap.height }
  })
  const qr = jsQR(Uint8ClampedArray.from(pixels.data), pixels.width, pixels.height)
  assert.ok(qr, '二维码无法解码')
  assert.equal(qr.data, h.app.addresses[0])
  assert.ok(!qr.data.includes('?') && !qr.data.includes('#'))
  // The invite dialog contains a live LAN address and PIN. Do not save it as an artifact.
  await host.keyboard.press('Escape')
  const info = await (
    await visitor.request.get(qr.data + '/api/info', { headers: { 'X-Nearcast': '1' } })
  ).json()
  assert.equal(info.local, false)
  assert.equal(info.code, undefined)
  assert.deepEqual(info.addresses, [])
  await visitor.goto(qr.data)
  await visitor.getByLabel('设备名称').fill('无线终端')
  await visitor.getByLabel('配对码', { exact: true }).fill(code)
  await click(visitor, '加入空间')
  await host.getByText('无线终端', { exact: true }).waitFor()
  assert.equal(await visitor.getByTestId('pair-code').count(), 0)
  await visitor.getByLabel('分享内容').fill('通过局域网地址连接')
  await click(visitor, '发送')
  await host.getByText('通过局域网地址连接', { exact: true }).waitFor()
  await visitor.getByRole('navigation').getByRole('button', { name: '蓝牙设备', exact: true }).click()
  const secure = await visitor.evaluate(() => window.isSecureContext)
  if (!secure) {
    await visitor.getByText(/连接 BLE 外设需从本机地址/).waitFor()
    assert.equal(await button(visitor, '选择蓝牙设备').isDisabled(), true)
  }
  await visitor.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).click()
  if (!secure) {
    await visitor.getByRole('link', { name: '打开 Android 发送端' }).waitFor()
    assert.equal(await button(visitor, '开始共享').count(), 0)
  }
  await host.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).click()
  // Capture a generated canvas, never an actual window.
  await host.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => {
        const canvas = document.createElement('canvas')
        canvas.width = 320
        canvas.height = 180
        const ctx = canvas.getContext('2d')
        const stream = canvas.captureStream(5)
        const timer = setInterval(() => {
          ctx.fillStyle = '#23845a'
          ctx.fillRect(0, 0, 320, 180)
          if (!stream.active) clearInterval(timer)
        }, 120)
        return stream
      },
    })
  })
  await click(host, '主机中转')
  await click(host, '开始共享')
  await click(visitor, '观看屏幕')
  await visitor.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth === 320)
  await click(host, '停止共享')
  await visitor.getByText('尚未共享', { exact: true }).waitFor()
  await visitor.getByRole('link', { name: '打开 Android 发送端' }).waitFor()
  assert.equal(await visitor.locator('.video-box').count(), 0)
  assert.equal(await button(visitor, '观看屏幕').count(), 0)
  assert.deepEqual(h.errors, [])
  console.log('PASS · 本机回环与私网地址双入口、二维码独立解码、访客权限、消息收发、跨入口中转和清理')
} finally {
  await h.close()
}
