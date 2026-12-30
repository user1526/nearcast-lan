// Optional system test used by package.mjs. The packaged process owns both
// listeners. Use isolated browser profiles, never alter the system trust store.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { get } from 'node:https'
import { chromium, webkit } from 'playwright-core'
import jsQR from 'jsqr'
import axe from 'axe-core'
import { button, click, silentWave } from './browser-kit.mjs'
import { AUDIO_PART_BYTES } from '../shared/media.ts'

async function qr(page, alt) {
  const pixels = await page.getByAltText(alt, { exact: true }).evaluate(async (img) => {
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = img.naturalWidth
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    return { data: [...ctx.getImageData(0, 0, canvas.width, canvas.height).data], w: canvas.width }
  })
  const value = jsQR(Uint8ClampedArray.from(pixels.data), pixels.w, pixels.w)
  assert.ok(value, '无法读取打包版二维码')
  return value.data
}
async function verifyServer(url, root) {
  return new Promise((resolve, reject) => {
    get(
      url + '/api/info',
      { agent: false, ca: root.toString(), rejectUnauthorized: true, signal: AbortSignal.timeout(7000) },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 200)
            const publicInfo = JSON.parse(Buffer.concat(chunks).toString())
            assert.ok(publicInfo.tls && !publicInfo.local && !publicInfo.certificate && !publicInfo.code)
            resolve()
          } catch (e) {
            reject(e)
          }
        })
      },
    ).once('error', reject)
  })
}
// Verify the actual packaged host, cookie persistence across browser processes,
// and a fresh HTTPS login without silently reusing a tab's sessionStorage.
export async function androidRemember(control, info, profile, restart) {
  const [address] = info.addresses
  assert.ok(address && info.deviceMemory === 'month')
  const root = new X509Certificate(
    Buffer.from(await (await fetch(control + info.certificate.path)).arrayBuffer()),
  )
  assert.equal(root.fingerprint256, info.certificate.fingerprint)
  const attempts = []
  for (const step of ['pair', 'restore', 'forgot']) {
    // Validate the private CA and LAN hostname separately on each run.
    await verifyServer(address, root)
    const browser = await chromium.launchPersistentContext(profile, {
      ...(process.env.NEARCAST_CHROME
        ? { executablePath: process.env.NEARCAST_CHROME }
        : { channel: 'chrome' }),
      chromiumSandbox: true,
      headless: true,
      args: ['--mute-audio', '--disable-background-networking'],
      ignoreHTTPSErrors: true,
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36',
      viewport: { width: 360, height: 760 },
      isMobile: true,
      hasTouch: true,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    try {
      const page = await browser.newPage()
      page.setDefaultTimeout(9000)
      page.on('request', (req) => {
        const path = new URL(req.url()).pathname
        if (req.method() === 'POST' && ['/api/join', '/api/device'].includes(path)) attempts.push(path)
      })
      await page.goto(address + '/#settings')
      if (step === 'pair') {
        assert.equal(await page.getByLabel('记住此设备').isChecked(), false)
        await page.getByLabel('记住此设备').check()
        await page.getByLabel('设备名称').fill('安卓记忆验收')
        await page.getByLabel('配对码', { exact: true }).fill(info.code)
        await button(page, '加入空间').tap()
      }
      if (step === 'forgot') {
        await page.getByLabel('配对码', { exact: true }).waitFor()
      } else {
        await button(page, '取消记住').waitFor()
        const cookies = await browser.cookies(address + '/api/info')
        assert.equal(
          cookies.filter(
            (c) =>
              c.name.startsWith('__Secure-nearcast-device-') &&
              c.httpOnly &&
              c.secure &&
              c.sameSite === 'Strict' &&
              c.expires > Date.now() / 1000,
          ).length,
          1,
        )
        if (step === 'pair') {
          const host = await browser.newPage()
          host.setDefaultTimeout(10000)
          await host.setViewportSize({ width: 1280, height: 840 })
          await host.goto(control)
          await encryptedUpload(host, page, 'Chromium')
          await host.close()
        } else if (step === 'restore') {
          await button(page, '取消记住').tap()
          await button(page, '记住此设备').waitFor()
        }
      }
      await page.close()
    } finally {
      await browser.close()
    }
    if (step === 'pair') await restart()
  }
  assert.deepEqual(attempts, ['/api/join', '/api/device'])
  console.log(
    'PASS · HTTPS 运行包与模拟 Android 的 Chrome 进程重启后免配对，取消记住后再次打开需重新输入配对码',
  )
}

async function encryptedUpload(host, phone, engine = 'WebKit') {
  // The package smoke test leaves two ordinary short files in the room.
  // Replace only its queue so that the invitation and session are unchanged.
  for (const page of [host, phone]) {
    await page.getByRole('navigation').getByRole('button', { name: '音频同播', exact: true }).click()
    await button(page, '清空播放列表').waitFor()
  }
  await click(host, '清空播放列表')
  await click(host, '清空列表')
  for (const page of [host, phone]) {
    await button(page, '选择音频').waitFor()
    await click(page, '加入同播')
  }
  const input = silentWave(183, 48000, 2, 16)
  const offsets = []
  const ranges = { host: [], phone: [] }
  for (const [id, page] of Object.entries({ host, phone })) {
    page.on('response', (res) => {
      const url = new URL(res.url())
      if (
        id === 'phone' &&
        url.pathname.startsWith('/api/audio/uploads/') &&
        url.searchParams.has('offset')
      ) {
        offsets.push([Number(url.searchParams.get('offset')), res.status()])
      }
      if (url.pathname.startsWith('/api/audio/play/')) {
        ranges[id].push([res.status(), Number(res.headers()['content-length'])])
      }
    })
  }
  await phone
    .getByLabel('上传同播音频')
    .setInputFiles({ name: '加密传输验证.wav', mimeType: 'application/octet-stream', buffer: input })
  await host.getByText(/2 台设备已就绪/).waitFor({ timeout: 30000 })
  assert.deepEqual(
    offsets,
    Array.from({ length: Math.ceil(input.length / AUDIO_PART_BYTES) }, (_, i) => [
      i * AUDIO_PART_BYTES,
      200,
    ]),
  )
  await button(phone, '同步播放').tap()
  for (const page of [host, phone]) {
    await page.getByText('WAV 分段预解码', { exact: true }).waitFor()
    await page.getByText('同步播放中', { exact: true }).first().waitFor()
    await page.waitForFunction(
      () => document.querySelector('[aria-label="房间播放进度"]')?.valueAsNumber > 500,
    )
  }
  for (const hits of Object.values(ranges)) {
    assert.ok(hits.length >= 4)
    assert.ok(
      hits.every(([status, length]) => status === 206 && length > 0 && length <= AUDIO_PART_BYTES),
    )
    assert.ok(hits.reduce((sum, [, length]) => sum + length, 0) < input.length / 2)
  }
  await click(host, '暂停同播')
  await button(phone, '同步播放').waitFor()
  console.log(
    'PASS · HTTPS ' +
      engine +
      ' 上传 17 段，手机和回环控制台独立 Range 读取、分段预解码、同步播放与暂停',
  )
}
export async function phoneHTTPS(control, info) {
  const hostBrowser = await chromium.launch({
    ...(process.env.NEARCAST_CHROME
      ? { executablePath: process.env.NEARCAST_CHROME }
      : { channel: 'chrome' }),
    chromiumSandbox: true,
    headless: true,
    args: ['--mute-audio', '--disable-background-networking'],
  })
  let engine
  try {
    const host = await hostBrowser.newPage({ viewport: { width: 1280, height: 820 } })
    host.setDefaultTimeout(9000)
    await host.goto(control)
    await click(host, '邀请设备')
    assert.equal(await host.locator('.app-identity code').textContent(), info.leafFingerprint)
    assert.notEqual(info.leafFingerprint, info.certificate.fingerprint)
    await host.getByText('用浏览器加入', { exact: true }).click()
    const address = await qr(host, '访问地址二维码')
    assert.equal(address, info.addresses[0])
    assert.equal(new URL(address).protocol, 'https:')
    assert.equal(
      await host
        .getByRole('dialog')
        .getByRole('link', { name: address, exact: true })
        .getAttribute('href'),
      address,
    )
    await host.getByText('仅浏览器需要的证书安装步骤', { exact: true }).click()
    const help = host.locator('.certificate-help')
    assert.ok(!(await host.getByAltText('访问地址二维码').isVisible()))
    assert.ok(
      !(await host.getByAltText('获取公开证书的二维码').isVisible()),
      '未主动选择时不应显示 HTTP 证书二维码',
    )
    await host.evaluate(axe.source)
    const checkGuide = async () => {
      const problems = await host.evaluate(async () => {
        const report = await window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
          resultTypes: ['violations'],
        })
        return report.violations.map((rule) => [
          rule.id,
          rule.nodes.map((n) => [n.target, n.failureSummary]),
        ])
      })
      assert.deepEqual(problems, [])
    }
    await checkGuide()
    const save = host.getByRole('link', { name: '下载本机公开证书', exact: true })
    const [file] = await Promise.all([host.waitForEvent('download'), save.click()])
    assert.equal(file.suggestedFilename(), 'Nearcast-LAN.cer')
    const localBytes = await readFile(await file.path())
    const localCA = new X509Certificate(localBytes)
    assert.equal(localCA.fingerprint256, info.certificate.fingerprint)
    assert.ok(localCA.ca && localCA.raw.equals(localBytes), '只下载 DER 公开根证书')
    await file.delete()
    if (process.argv.includes('--screens')) {
      await host.setViewportSize({ width: 1250, height: 1180 })
      await help.screenshot({
        path: 'artifacts/first-https.png',
        mask: [help.locator('.fingerprint')],
        maskColor: '#d8e6de',
        animations: 'disabled',
      })
      await host.setViewportSize({ width: 1280, height: 820 })
    }
    await help.locator('.cert-option > summary').click()
    const download = new URL(await qr(host, '获取公开证书的二维码'))
    await host.setViewportSize({ width: 320, height: 680 })
    const dialog = host.getByRole('dialog')
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), '证书说明横向溢出')
    await checkGuide()
    await host.setViewportSize({ width: 1280, height: 820 })
    console.log('PASS · 公开证书仅含 DER，备用码默认收起，两种配置视图通过布局与可访问性检查')
    assert.equal(download.protocol, 'http:')
    assert.equal(download.hostname, new URL(address).hostname)
    assert.equal(download.pathname, info.certificate.path)
    assert.equal(download.port, String(info.certificate.port))
    assert.equal(download.search + download.hash, '')
    const root = new X509Certificate(Buffer.from(await (await fetch(download)).arrayBuffer()))
    assert.equal(root.fingerprint256, info.certificate.fingerprint)
    assert.ok(root.raw.equals(localBytes), '两种方式下载的必须是同一张公开证书')
    assert.equal(await host.locator('.fingerprint').textContent(), root.fingerprint256)
    await verifyServer(address, root)
    assert.ok(!(await host.getByAltText('访问地址二维码').isVisible()), '首次配置时只显示证书二维码')
    await click(host, '返回房间二维码')
    await host.getByAltText('访问地址二维码').waitFor()
    await host.locator('.cert-option[open]').waitFor({ state: 'detached' })
    await help.locator('summary').first().click()
    assert.ok(!(await host.getByAltText('获取公开证书的二维码').isVisible()))
    await click(host, '返回房间二维码')
    await host.getByAltText('访问地址二维码').waitFor()
    await host.keyboard.press('Escape')
    // Simulate a changed Wi-Fi network without touching a network interface.
    const infoPath = control + '/api/info'
    await host.route(infoPath, (route) =>
      route.fulfill({ json: { ...info, addresses: [], uncoveredAddress: true } }),
    )
    await click(host, '邀请设备')
    const invite = host.getByRole('dialog')
    await invite.getByText(/当前没有证书覆盖/).waitFor()
    assert.equal(await invite.locator('.copy-address,.qr,.invite-code').count(), 0)
    assert.ok(!(await invite.innerText()).includes('127.0.0.1'))
    await host.unroute(infoPath)
    await click(host, '刷新地址')
    await host.getByText('用浏览器加入', { exact: true }).click()
    assert.equal(await qr(host, '访问地址二维码'), address)
    await host.keyboard.press('Escape')
    // The ephemeral test CA is trusted only by verifyServer. Playwright WebKit
    // cannot install a per-context CA, so this browser leg exercises UI/WSS only.
    engine = await webkit.launch({ headless: true })
    const phoneOptions = {
      ignoreHTTPSErrors: true,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'reduce',
    }
    const phone = await engine.newPage(phoneOptions)
    phone.setDefaultTimeout(10000)
    const sockets = [],
      errors = [],
      requests = []
    phone.on('websocket', (ws) => sockets.push(ws.url()))
    phone.on('pageerror', (error) => errors.push(error.message))
    await phone.route('**/*', (route) => {
      const allowed = new URL(route.request().url()).origin === address
      requests.push(allowed)
      return allowed ? route.continue() : route.abort()
    })
    await phone.goto(address)
    assert.equal(await phone.evaluate(() => window.isSecureContext), true)
    await phone.getByLabel('设备名称').fill('手机 HTTPS 验收')
    await phone.getByLabel('配对码', { exact: true }).fill(info.code)
    await button(phone, '加入空间').tap()
    await phone.getByText('已加入共享空间', { exact: true }).waitFor()
    assert.equal(await phone.getByText(/HTTP 未加密|当前连接未加密/).count(), 0)
    await phone.getByLabel('分享内容').fill('从加密页面发送')
    await button(phone, '发送').tap()
    await host.getByText('从加密页面发送', { exact: true }).waitFor()
    await phone.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).tap()
    const launch = new URL(
      await phone.getByRole('link', { name: '打开 iOS 发送端', exact: true }).getAttribute('href'),
    )
    assert.equal(launch.searchParams.get('address'), address)
    assert.deepEqual([...launch.searchParams.keys()].sort(), ['address', 'mode'])
    await click(host, '邀请设备')
    await click(host, '锁定房间')
    await phone.getByText(/房间已锁定，请主机/).waitFor()
    assert.equal(await phone.locator('a[href^="nearcast:"]').count(), 0)
    await click(host, '解锁房间')
    await phone.getByRole('link', { name: '打开 iOS 发送端', exact: true }).waitFor()
    await host.keyboard.press('Escape')
    const webAudio = await phone.evaluate(() => typeof AudioContext === 'function')
    if (!webAudio && process.argv.includes('--ui-only')) {
      console.log('SKIP · 本机 WebKit 未提供 Web Audio，未测试 WebKit 双端音频')
    } else {
      assert.ok(webAudio, '此 WebKit 未提供 Web Audio。仅验证非音频功能时可显式传入 --ui-only')
      await encryptedUpload(host, phone)
    }
    assert.ok(requests.length >= 3 && requests.every(Boolean), '手机请求了非房间地址')
    assert.deepEqual(sockets, [address.replace('https:', 'wss:') + '/ws'])
    assert.deepEqual(errors, [])
    // Withhold the first socket's snapshots while allowing a real HTTPS
    // pairing and WSS handshake. A retry must reuse that one authorization.
    const delayed = await engine.newPage(phoneOptions)
    delayed.setDefaultTimeout(14000)
    const attempts = []
    let joined = 0
    delayed.on('websocket', (ws) => attempts.push(ws.url()))
    delayed.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/join') joined++
    })
    delayed.on('pageerror', (e) => errors.push(e.message))
    await delayed.addInitScript(() => {
      const Original = window.WebSocket
      let first = true
      window.WebSocket = class extends Original {
        constructor(...args) {
          super(...args)
          if (first) {
            first = false
            this.addEventListener('message', (event) => event.stopImmediatePropagation())
          }
        }
      }
    })
    await delayed.goto(address)
    await delayed.getByLabel('设备名称').fill('首次回应超时测试')
    await delayed.getByLabel('配对码', { exact: true }).fill(info.code)
    const at = Date.now()
    await button(delayed, '加入空间').tap()
    await button(delayed, '取消连接').waitFor()
    await delayed.getByText(/等待房间回应超时/).waitFor()
    assert.ok(Date.now() - at >= 7700)
    await button(delayed, '使用其他配对码').waitFor()
    await button(delayed, '重新连接').tap()
    await delayed.getByText('已加入共享空间', { exact: true }).waitFor()
    assert.equal(joined, 1, '首次回应超时后不得再次提交配对码')
    assert.ok(
      attempts.length >= 2 && attempts.every((url) => url === address.replace('https:', 'wss:') + '/ws'),
    )
    await delayed.close()
    assert.deepEqual(errors, [])
    console.log('PASS · 移动 WebKit 等待首包超时，显示重试入口，第二条加密连接使用首次配对凭据恢复')
    console.log(
      'PASS · 实际 HTTPS 启动器的房间码、公开证书码、独立证书链验证，移动 WebKit 通过 WSS 加入、发送和打开手机入口',
    )
  } finally {
    await engine?.close()
    await hostBrowser.close()
  }
}
