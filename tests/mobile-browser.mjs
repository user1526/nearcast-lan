// Explicit LAN browser test. Only this machine's private address is used. All sender
// launches, display sources, Bluetooth capabilities and wake locks are test doubles.
import assert from 'node:assert/strict'
import { webkit } from 'playwright-core'
import { button, click, harness, installDisplaySource } from './browser-kit.mjs'

const ios = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
  viewport: { width: 390, height: 844 },
  locale: 'zh-CN',
  isMobile: true,
  hasTouch: true,
  reducedMotion: 'reduce',
}
const touchPages = new Set()
function installMobile(locks) {
  const state = {
    nativeClicks: 0,
    requests: [],
    releases: 0,
    active: 0,
    hidden: false,
    mode: 'allow',
    pendings: [],
  }
  window.testMobile = state
  // Verify the actual link action and its in-page fallback without opening a native application.
  window.addEventListener(
    'click',
    (event) => {
      if (event.target.closest?.('a[href^="nearcast:"]')) {
        event.preventDefault()
        state.nativeClicks++
      }
    },
    { capture: true },
  )
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: undefined })
  const fake = {
    async request(type) {
      state.requests.push(type)
      if (state.mode === 'deny') throw new DOMException('模拟省电限制', 'NotAllowedError')
      if (state.mode === 'defer') await new Promise((resolve) => state.pendings.push(resolve))
      state.active++
      return {
        released: false,
        async release() {
          if (this.released) return
          this.released = true
          state.active--
          state.releases++
        },
      }
    },
  }
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: locks ? fake : undefined })
  if (locks) Object.defineProperty(document, 'hidden', { configurable: true, get: () => state.hidden })
}
async function width(page) {
  const extent = await page.evaluate(() => [
    document.documentElement.clientWidth,
    document.documentElement.scrollWidth,
  ])
  assert.ok(extent[1] <= extent[0] + 1, '横向溢出 ' + extent.join('/'))
}
async function activate(control) {
  if (!touchPages.has(control.page())) return control.click()
  await control.waitFor()
  await control.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  // Mobile WebKit may apply visual zoom after editing a text field. Center the
  // control and verify its hit target before sending a simulated touch.
  const hit = await control.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return {
      accessible: el.contains(target),
      tag: target?.tagName,
      x: rect.x,
      y: rect.y,
      w: innerWidth,
      h: innerHeight,
      scale: visualViewport?.scale,
    }
  })
  assert.ok(hit.accessible, '点击目标被遮挡 ' + JSON.stringify(hit))
  await control.tap()
}
async function nav(page, title) {
  const item = page.getByRole('navigation').getByRole('button', { name: title, exact: true })
  await activate(item)
  await page.getByRole('heading', { level: 1, name: title, exact: true }).waitFor()
  await width(page)
}
async function join(page, url, code, name, locks = false) {
  await page.addInitScript(installMobile, locks)
  page.setDefaultTimeout(9000)
  let joins = 0
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/join') joins++
  })
  await page.goto(url)
  const pin = page.getByLabel('配对码', { exact: true })
  await pin.waitFor()
  assert.equal(await pin.count(), 1)
  assert.equal(await pin.inputValue(), '')
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(await page.locator('.entry-foot').textContent(), new URL(url).origin)
  await width(page)
  await page.getByLabel('设备名称').fill(name)
  await pin.fill(code.slice(0, 3) + ' ' + code.slice(3))
  assert.ok((await pin.inputValue()) === code)
  await activate(button(page, '加入空间'))
  await page.getByText('已加入共享空间', { exact: true }).waitFor()
  assert.equal(await page.getByText('已加入共享空间', { exact: true }).count(), 1)
  assert.equal(await page.getByTestId('pair-code').count(), 0)
  assert.equal(joins, 1)
  return () => joins
}

async function sender(page, label, mode, address) {
  const link = page.getByRole('link', { name: '打开 ' + label + ' 发送端', exact: true })
  await link.waitFor()
  assert.equal(await page.locator('a[href^="nearcast:"]').count(), 1)
  const raw = await link.getAttribute('href')
  const url = new URL(raw)
  assert.equal(url.protocol, 'nearcast:')
  assert.equal(url.host, 'join')
  assert.ok(!url.username && !url.password && !url.pathname && !url.hash)
  assert.deepEqual([...url.searchParams.keys()].sort(), ['address', 'mode'])
  assert.ok(url.searchParams.get('address') === address, '只应包含完整房间地址')
  assert.equal(url.searchParams.get('mode'), mode)
  const panel = page.locator('.native-connect')
  assert.equal(await panel.locator('code').textContent(), address)
  if (process.argv.includes('--screens')) {
    await page.evaluate(() => scrollTo(0, 0))
    await page.screenshot({
      path: 'artifacts/mobile-' + label + '-' + mode + '.png',
      mask: [panel.locator('code')],
      maskColor: '#d8e6de',
      animations: 'disabled',
    })
  }
  const hint = panel.getByRole('status')
  assert.equal(await hint.count(), 0)
  const prior = await page.evaluate(() => window.testMobile.nativeClicks)
  await activate(link)
  await hint.waitFor()
  await activate(link)
  assert.equal(await hint.count(), 1)
  assert.equal(await page.evaluate(() => window.testMobile.nativeClicks), prior + 2)
  assert.equal(await button(page, mode === 'screen' ? '开始共享' : '选择应用声音').count(), 0)
  await width(page)
}
async function watch(page) {
  await activate(button(page, '观看屏幕'))
  await page.waitForFunction(() => document.querySelector('.video-box img')?.naturalWidth === 640)
  await button(page, '停止观看').waitFor()
}
async function lockState(page, requests, releases, active) {
  await page.waitForFunction(
    ([count, released, held]) => {
      const state = window.testMobile
      return state.requests.length === count && state.releases === released && state.active === held
    },
    [requests, releases, active],
  )
  assert.ok(await page.evaluate(() => window.testMobile.requests.every((kind) => kind === 'screen')))
}
function visibility(page, hidden) {
  return page.evaluate((value) => {
    window.testMobile.hidden = value
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

const h = await harness({ lan: true })
let engine
try {
  assert.ok(h.app.addresses.length, '需要主机上可用的私网 IPv4')
  const host = await h.page('mobile-control')
  await host.addInitScript(installDisplaySource)
  await host.goto(h.app.url)
  await button(host, '邀请设备').waitFor()
  const code = (await host.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  await click(host, '邀请设备')
  const link = host.getByRole('dialog').locator('.copy-address code a').first()
  await link.waitFor()
  const address = await link.getAttribute('href')
  assert.ok(h.app.addresses.includes(address))
  assert.equal(address, new URL(address).origin)
  assert.equal(new URL(address).protocol, 'http:')
  assert.ok(new URL(address).port)
  assert.equal(await link.textContent(), address)
  await host.keyboard.press('Escape')

  engine = await webkit.launch({ headless: true })
  const mobile = await engine.newPage(ios)
  const awake = await engine.newPage(ios)
  const android = await h.page('mobile-android', 360, 800)
  for (const page of [mobile, awake, android]) {
    touchPages.add(page)
    page.on('dialog', async (dialog) => {
      h.errors.push('不应触发系统确认框 ' + dialog.type())
      await dialog.dismiss()
    })
    page.on('pageerror', (error) => h.errors.push('移动端 ' + error.message))
  }
  const attempts = await join(mobile, address, code, '手持终端')
  assert.match(await mobile.evaluate(() => navigator.userAgent), /iPhone/)
  assert.equal(await mobile.evaluate(() => location.origin), address)
  await host.getByText('手持终端', { exact: true }).waitFor()
  await mobile.reload()
  await mobile.getByText('已加入共享空间', { exact: true }).waitFor()
  assert.equal(attempts(), 1, '刷新会话不应再次请求配对')
  assert.equal(await mobile.getByLabel('配对码', { exact: true }).count(), 0)
  await mobile.getByLabel('分享内容').fill('手机已接入')
  await activate(button(mobile, '发送'))
  await host.getByText('手机已接入', { exact: true }).waitFor()

  await join(android, address, code, '安卓终端')
  for (const [page, label] of [
    [mobile, 'iOS'],
    [android, 'Android'],
  ]) {
    await nav(page, '屏幕共享')
    await sender(page, label, 'screen', address)
    await nav(page, '音频同播')
    await activate(button(page, '应用声音'))
    await sender(page, label, 'audio', address)
    await nav(page, '蓝牙设备')
    assert.ok(await button(page, '选择蓝牙设备').isDisabled())
    if (label === 'iOS') {
      await page.getByText(/iPhone 和 iPad 请在系统设置中配对蓝牙设备/).waitFor()
      assert.equal(await page.getByRole('combobox', { name: '本机系统' }).inputValue(), 'iphone')
    } else await page.getByText(/连接 BLE 外设需从本机地址/).waitFor()
    await nav(page, '屏幕共享')
    await lockState(page, 0, 0, 0)
  }
  console.log(
    '• WebKit ' +
      engine.version() +
      ' 的 iPhone 模拟端与 Android 模拟端通过私网完整链接配对，原生入口仅含地址和模式',
  )

  // Model the capability only in a separate secure loopback guest. The HTTP clients
  // have no wake lock and must still be able to watch a relay stream.
  await join(awake, h.app.url + '/?join=1', code, '唤醒测试', true)
  assert.ok(await awake.evaluate(() => isSecureContext))
  await nav(awake, '屏幕共享')
  await nav(host, '屏幕共享')
  await click(host, '主机中转')
  await click(host, '开始共享')
  await button(awake, '观看屏幕').waitFor()
  await lockState(awake, 0, 0, 0)
  await watch(mobile)
  await lockState(mobile, 0, 0, 0)
  await watch(awake)
  await lockState(awake, 1, 0, 1)
  await visibility(awake, true)
  await lockState(awake, 1, 1, 0)
  await visibility(awake, false)
  await lockState(awake, 2, 1, 1)
  await visibility(awake, false)
  await lockState(awake, 2, 1, 1)
  await nav(awake, '蓝牙设备')
  await lockState(awake, 2, 2, 0)
  await nav(awake, '屏幕共享')
  await lockState(awake, 3, 2, 1)
  await activate(button(awake, '停止观看'))
  await lockState(awake, 3, 3, 0)
  await awake.evaluate(() => {
    window.testMobile.mode = 'deny'
  })
  await watch(awake)
  await lockState(awake, 4, 3, 0)
  await activate(button(awake, '停止观看'))
  await awake.evaluate(() => {
    window.testMobile.mode = 'defer'
  })
  await watch(awake)
  await lockState(awake, 5, 3, 0)
  await activate(button(awake, '停止观看'))
  await button(awake, '观看屏幕').waitFor()
  await awake.evaluate(() => window.testMobile.pendings.shift()())
  await lockState(awake, 5, 4, 0)
  await awake.evaluate(() => {
    window.testMobile.mode = 'allow'
  })
  await watch(awake)
  await lockState(awake, 6, 4, 1)
  await click(host, '停止共享')
  await lockState(awake, 6, 5, 0)
  await mobile.getByRole('link', { name: '打开 iOS 发送端' }).waitFor()
  assert.equal(attempts(), 1)
  assert.deepEqual(h.errors, [])
  console.log(
    'PASS · 手机端无重复配对、BLE 回退、画面中转和模拟唤醒锁的切页、可见性变化、拒绝、延迟返回和释放',
  )
} finally {
  try {
    await engine?.close()
  } finally {
    await h.close()
  }
}
