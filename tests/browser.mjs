// System browser smoke & media integration. No real screen, microphone, camera or Bluetooth access.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { harness, button, click, shot, silentWave, installDisplaySource } from './browser-kit.mjs'

function browserFixtures() {
  // Observe the codec used on the receiver, not the ordered list of supported codecs.
  let peer
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(...args) {
      super(...args)
      peer = this
    }
  }
  window.testInbound = async () => {
    if (!peer || peer.connectionState !== 'connected') return null
    const report = await peer.getStats()
    const incoming = [...report.values()].filter((value) => value.type === 'inbound-rtp')
    const audio = incoming.find((value) => value.kind === 'audio')
    const video = incoming.find((value) => value.kind === 'video')
    const codec = report.get(audio?.codecId)
    if (!codec || !audio?.bytesReceived || !video?.framesDecoded) return null
    return {
      bytes: audio.bytesReceived,
      energy: audio.totalAudioEnergy,
      frames: video.framesDecoded,
      codec: codec.mimeType,
      clock: codec.clockRate,
      channels: codec.channels,
    }
  }
  const WebSocketImpl = WebSocket
  const connections = new Set()
  // Only the test can trigger this page-local event, to exercise reconnect with an actual dropped socket.
  window.WebSocket = class extends WebSocketImpl {
    constructor(...args) {
      super(...args)
      connections.add(this)
      this.addEventListener('close', () => connections.delete(this))
    }
  }
  document.addEventListener('drop-test-connection', () => {
    for (const socket of connections) socket.close(4099, 'Test')
  })
  const device = new EventTarget()
  device.name = 'BLE 测试仪'
  device.id = 'mock-ble-1'
  device.gatt = {
    connected: false,
    connect: async function () {
      this.connected = true
      return this
    },
    disconnect: function () {
      this.connected = false
      device.dispatchEvent(new Event('gattserverdisconnected'))
    },
    getPrimaryService: async () => ({
      getCharacteristic: async () => ({ readValue: async () => new DataView(Uint8Array.of(73).buffer) }),
    }),
  }
  Object.defineProperty(navigator, 'bluetooth', { value: { requestDevice: async () => device } })
}

const h = await harness()
const pages = []
let step = '启动'
function stage(name) {
  step = name
  console.log('• ' + name)
}
const visible = async (page, text) =>
  page.getByText(text, { exact: true }).first().waitFor({ state: 'visible' })
const open = async (page, id) => {
  await page.goto(h.app.url + '/#' + id)
  await page
    .locator('h1')
    .filter({
      hasText: {
        overview: '共享空间',
        screen: '屏幕共享',
        settings: '连接设置',
        bluetooth: '蓝牙设备',
        audio: '音频同播',
        history: '共享记录',
      }[id],
    })
    .waitFor()
}
async function nav(page, title) {
  await page.getByRole('navigation').getByRole('button', { name: title, exact: true }).click()
  await page.locator('h1').filter({ hasText: title }).waitFor()
}
async function verifyWidth(page) {
  const extent = await page.evaluate(() => ({
    url: location.hash,
    viewport: document.documentElement.clientWidth,
    page: document.documentElement.scrollWidth,
  }))
  assert.ok(extent.page <= extent.viewport + 1, JSON.stringify(extent))
}
async function join(page, name, code) {
  await page.goto(h.app.url + '/?join=1')
  await page.getByLabel('设备名称').fill(name)
  await page.getByLabel('配对码', { exact: true }).fill(code)
  await click(page, '加入空间')
  await visible(page, '已加入共享空间')
}
try {
  const host = await h.page('host', 1366, 860)
  const guest = await h.page('phone', 390, 844)
  const other = await h.page('viewer', 1100, 870)
  pages.push(host, guest, other)
  for (const page of pages) await page.addInitScript(browserFixtures)
  await host.addInitScript(installDisplaySource)
  stage('回环主机自动加入，验证管理入口、配对信息和访客拒绝')
  await host.goto(h.app.url)
  await button(host, '邀请设备').waitFor()
  const pin = async () => (await host.getByTestId('pair-code').first().textContent()).replace(' ', '')
  const code = await pin()
  assert.match(code, /^\d{6}$/)
  await click(host, '隐藏配对码')
  await visible(host, '••• •••')
  await click(host, '显示配对码')
  await click(host, '邀请设备')
  await host.getByRole('dialog').waitFor()
  await host.getByText('在新标签页配对').waitFor()
  await host.keyboard.press('Escape')
  await guest.goto(h.app.url + '/?join=1')
  await guest.getByLabel('设备名称').fill('会客厅手机')
  await guest.getByLabel('配对码', { exact: true }).fill(code === '123456' ? '123455' : '123456')
  await click(guest, '加入空间')
  await visible(guest, '配对码不正确或已更换')
  await guest.getByLabel('配对码', { exact: true }).fill(code)
  await click(guest, '加入空间')
  await visible(guest, '已加入共享空间')
  await visible(host, '会客厅手机')
  assert.equal(await guest.getByTestId('pair-code').count(), 0)
  await join(other, '书房平板', code)
  await host.locator('.member').nth(2).waitFor()
  stage('真实文字与文件传输、内容转义、搜索、下载、设备名称与刷新恢复')
  const message = '先打开会议资料，再一起看屏幕。'
  await guest.getByLabel('分享内容').fill(message)
  await nav(guest, '音频同播')
  await nav(guest, '共享空间')
  assert.equal(await guest.getByLabel('分享内容').inputValue(), message)
  await click(guest, '发送')
  await visible(host, message)
  await guest.waitForFunction(
    () => document.querySelector('textarea[aria-label="分享内容"]').value === '',
  )
  const sample = Buffer.from('第一行\n第二行\n0️⃣ <b>测试</b>')
  const filename = '研讨会资料 #1.txt'
  await host
    .locator('input[aria-label="共享文件"]')
    .setInputFiles({ name: filename, mimeType: 'text/plain', buffer: sample })
  await visible(guest, filename)
  const downloaded = guest.waitForEvent('download')
  await click(guest, '下载 ' + filename)
  const result = await downloaded
  assert.equal(result.suggestedFilename(), filename)
  assert.deepEqual(await readFile(await result.path()), sample)
  await host.getByLabel('分享内容').fill('屏幕演示将在 15:00 开始')
  await host.getByLabel('分享内容').press('Enter')
  await visible(guest, '屏幕演示将在 15:00 开始')
  await click(host, '隐藏配对码')
  await host.locator('h1').click()
  await host.locator('.toast').waitFor({ state: 'hidden' })
  await shot(host, 'room-in-use')
  await click(host, '显示配对码')
  await guest.screenshot({ path: 'artifacts/phone-in-use.png' })
  await nav(guest, '共享记录')
  await click(guest, '文件')
  assert.equal(await guest.locator('.board-entry').count(), 1)
  await guest.getByLabel('搜索记录').fill('不存在的内容')
  await visible(guest, '没有匹配的记录')
  await guest.getByLabel('搜索记录').clear()
  await click(guest, '全部')
  assert.equal(await guest.locator('.board-entry').count(), 3)
  await guest.reload()
  await visible(guest, message)
  await host.locator('.member').nth(2).waitFor()
  await host.getByRole('button', { name: /修改本机名称$/ }).click()
  await host.getByLabel('房间内可见的设备名称').fill('演示主机')
  await click(host, '保存名称')
  await visible(host, '演示主机')
  const escaped = '<b>仅文本，不执行标记</b>'
  await host.getByLabel('分享内容').fill(escaped)
  await click(host, '发送')
  await visible(guest, escaped)
  assert.equal(await guest.locator('.text-preview b').count(), 0)

  stage('三端音频调度、晚加入、暂停和跳转、断线后追时、退出播放')
  for (const page of pages) await nav(page, '音频同播')
  await click(host, '加入同播')
  await click(guest, '加入同播')
  await host
    .locator('input[aria-label="上传同播音频"]')
    .setInputFiles({ name: '静音测试.wav', mimeType: 'audio/wav', buffer: silentWave(30) })
  await host.getByText(/2 台设备已就绪/).waitFor()
  await click(host, '同步播放')
  await visible(guest, '即将开始')
  await visible(host, '播放中')
  await visible(guest, '播放中')
  await click(other, '加入同播')
  await visible(other, '播放中')
  await host.getByText(/3 台设备已就绪/).waitFor()
  await shot(host, 'audio-playing')
  await click(guest, '暂停同播')
  for (const page of pages) await visible(page, '已暂停')
  const seekbar = host.getByLabel('房间播放进度')
  await seekbar.click({ position: { x: Math.floor((await seekbar.boundingBox()).width * 0.5), y: 10 } })
  await guest.waitForFunction(
    () => Number(document.querySelector('input[aria-label="房间播放进度"]').value) > 12000,
  )
  await click(other, '同步播放')
  await visible(guest, '播放中')
  await guest.evaluate(() => document.dispatchEvent(new Event('drop-test-connection')))
  await visible(guest, '连接中断，正在重试')
  await visible(guest, '播放中')
  await host.getByText(/3 台设备已就绪/).waitFor()
  await click(host, '暂停同播')
  await visible(other, '已暂停')
  await click(host, '移出同播')
  for (const page of pages) {
    await visible(page, '选择一段音频，同步播放')
    await click(page, '退出同播')
  }

  stage('WebRTC 一发两收，输入为动态画布，接收端验证实际解码像素')
  for (const page of pages) await nav(page, '屏幕共享')
  await host.getByLabel('尝试共享声音').check()
  await click(host, '开始共享')
  await click(guest, '观看屏幕')
  await click(other, '观看屏幕')
  async function received(page, selector) {
    await page.waitForFunction(
      (selector) => {
        const media = document.querySelector(selector)
        if (!media || (media.tagName === 'VIDEO' ? media.videoWidth : media.naturalWidth) < 100)
          return false
        const ctx = document.createElement('canvas').getContext('2d')
        ctx.drawImage(media, 0, 0, 100, 100)
        const [r, g, b] = ctx.getImageData(50, 50, 1, 1).data
        return r > 160 && g > 200 && b > 170 && ctx.getImageData(10, 80, 1, 1).data[0] < 80
      },
      selector,
      { timeout: 18_000 },
    )
  }
  await Promise.all([received(guest, '.video-box video'), received(other, '.video-box video')])
  await visible(host, '2 台设备观看')
  stage('核对两台接收端的投屏音轨，连接和断开 BLE 时媒体流保持独立')
  for (const page of [guest, other]) {
    await button(page, '开启声音').waitFor()
    assert.equal(await page.locator('.video-box video').evaluate((video) => video.muted), true)
    await page.waitForFunction(async () => (await window.testInbound())?.energy > 0)
    const media = await page.evaluate(() => window.testInbound())
    console.log(
      '  收到 ' + media.codec + ' · RTP 时钟 ' + media.clock + ' Hz · 通道参数 ' + media.channels,
    )
    assert.ok(media.codec.startsWith('audio/'))
    if (media.codec.toLowerCase() === 'audio/opus') assert.equal(media.clock, 48000)
  }
  const before = await guest.evaluate(() => window.testInbound())
  await nav(guest, '蓝牙设备')
  await click(guest, '选择蓝牙设备')
  await visible(guest, '剩余电量 73%')
  await click(guest, '断开连接')
  await visible(guest, '连接低功耗蓝牙设备')
  await nav(guest, '音频同播')
  await button(guest, '加入同播').waitFor()
  await nav(guest, '屏幕共享')
  await received(guest, '.video-box video')
  await guest.waitForFunction(async (previous) => {
    const current = await window.testInbound()
    return (
      current &&
      current.bytes > previous.bytes &&
      current.energy > previous.energy &&
      current.frames > previous.frames
    )
  }, before)
  await visible(host, '2 台设备观看')
  await click(other, '停止观看')
  await visible(host, '1 台设备观看')
  await click(host, '停止共享')
  await visible(guest, '尚未共享')
  await visible(guest, 'Android · 手机屏幕')
  await button(guest, '选择图片并遮挡').waitFor()
  assert.equal(await button(guest, '观看屏幕').count(), 0)
  assert.equal(await guest.locator('.video-box').count(), 0)
  stage('同源 JPEG 中转，实际显示及停止清理')
  await click(host, '主机中转')
  await click(host, '开始共享')
  await click(guest, '观看屏幕')
  await received(guest, '.video-box img')
  await click(host, '停止共享')
  await visible(guest, '尚未共享')
  await visible(guest, 'Android · 手机屏幕')
  await button(guest, '选择图片并遮挡').waitFor()
  assert.equal(await button(guest, '观看屏幕').count(), 0)
  assert.equal(await guest.locator('.video-box img').count(), 0)

  stage('BLE GATT 替身、电量、断开和移动布局')
  await nav(guest, '蓝牙设备')
  await click(guest, '选择蓝牙设备')
  await visible(guest, 'BLE 测试仪')
  await visible(guest, '剩余电量 73%')
  await click(guest, '断开连接')
  await visible(guest, '连接低功耗蓝牙设备')
  await guest.getByRole('button', { name: '连接设置' }).first().click()
  await visible(guest, '本机能力')
  for (const width of [320, 375, 390, 768, 920, 1024, 1230, 1440]) {
    await host.setViewportSize({ width, height: 830 })
    for (const id of ['overview', 'screen', 'audio', 'history', 'bluetooth', 'settings']) {
      await open(host, id)
      await verifyWidth(host)
    }
  }
  stage('锁定、配对码轮换、移出成员及全房间清空')
  await open(host, 'overview')
  await click(host, '邀请设备')
  await click(host, '锁定房间')
  await visible(guest, '房间已锁定')
  await click(host, '解锁房间')
  await visible(host, '允许新设备配对')
  await click(host, '更换')
  await host.waitForFunction(
    (original) =>
      document.querySelector('[data-testid=pair-code]').textContent.replace(' ', '') !== original,
    code,
  )
  await host.keyboard.press('Escape')
  await click(host, '移除 会客厅手机')
  await click(host, '移除设备')
  await visible(guest, '主机已将此设备移出房间')
  await nav(host, '共享记录')
  await click(host, '清空记录')
  await click(host, '确认清空')
  await visible(host, '还没有共享记录')
  await nav(other, '共享空间')
  await visible(other, '还没有共享记录')
  assert.deepEqual(h.errors, [])
  console.log('PASS · 三个独立浏览器会话及 8 种视口')
} catch (error) {
  console.error('失败阶段：' + step)
  for (const [i, page] of pages.entries()) {
    if (page.isClosed()) continue
    await shot(page, 'failure-' + i).catch(() => {})
    console.log(i, page.url(), (await page.locator('body').innerText()).slice(0, 900))
  }
  throw error
} finally {
  await h.close()
}
