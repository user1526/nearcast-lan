import assert from 'node:assert/strict'
import axe from 'axe-core'
import { harness, button, click } from './browser-kit.mjs'

const h = await harness()
const select = (page, name) => page.getByRole('combobox', { name, exact: true })
const guide = (page) => page.getByRole('region', { name: '蓝牙配对引导' })
const title = (page, name) => guide(page).getByRole('heading', { name, exact: true }).waitFor()
async function openGuide(page) {
  await page.getByRole('navigation').getByRole('button', { name: '蓝牙设备', exact: true }).click()
  await guide(page).waitFor()
}
async function checkWidth(page, width) {
  await page.setViewportSize({ width, height: 812 })
  const bad = await page.evaluate(() =>
    [
      document.documentElement,
      ...document.querySelectorAll(
        '.pairing-page, .pair-guide, .pair-goals, .pair-select, .pair-plan, .pair-meter, .pair-steps, .pair-help, #local-ble',
      ),
    ]
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .map((node) => [node.className || node.tagName, node.scrollWidth, node.clientWidth]),
  )
  assert.deepEqual(bad, [], '横向溢出 ' + width + ' px ' + JSON.stringify(bad))
}
async function inspect(page) {
  await page.evaluate(axe.source)
  const violations = await page.evaluate(async () => {
    const { violations } = await window.axe.run(document.querySelector('.pairing-page'), {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      resultTypes: ['violations'],
    })
    return violations.flatMap((v) => v.nodes.map((n) => [v.id, n.target, n.failureSummary]))
  })
  assert.deepEqual(violations, [])
}

try {
  const host = await h.page('pairing-host', 1366, 860)
  const phone = await h.page('pairing-phone', 390, 844)
  const tablet = await h.page('viewer', 768, 1024)
  const frames = []
  const writes = []
  for (const page of [host, phone, tablet]) {
    // Install before the first visit. Never invoke a physical radio or an OS picker.
    await page.addInitScript((available) => {
      window.testBleCalls = 0
      Object.defineProperty(navigator, 'bluetooth', {
        value: available
          ? {
              requestDevice: async () => {
                window.testBleCalls++
                throw new DOMException('模拟取消', 'NotFoundError')
              },
            }
          : undefined,
      })
    }, page === host)
    page.on('websocket', (ws) =>
      ws.on('framesent', ({ payload }) => frames.push(JSON.parse(payload.toString()).type)),
    )
    page.on('request', (req) => {
      if (req.method() !== 'GET') writes.push(req.method())
    })
  }
  await host.goto(h.app.url)
  await button(host, '邀请设备').waitFor()
  const code = (await host.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
  await openGuide(host)
  await title(host, '先确认两端的用途')
  const target = select(host, '另一端设备')
  const remote = select(host, '另一端系统')
  const local = select(host, '本机系统')
  assert.equal(await target.locator('option').count(), 1)
  await phone.goto(h.app.url + '/?join=1')
  const name = '测试手机ABCDEFGHIJKLM'
  await phone.getByLabel('设备名称').fill(name)
  await phone.getByLabel('配对码', { exact: true }).fill(code)
  await click(phone, '加入空间')
  await phone.getByText('已加入共享空间', { exact: true }).waitFor()
  await openGuide(phone)
  assert.equal(await select(phone, '本机系统').inputValue(), 'android')
  assert.equal(await target.locator('option').count(), 2)
  assert.match(await target.locator('option').last().textContent(), /测试手机.*手机/)
  frames.length = writes.length = 0
  await local.selectOption('windows')
  await remote.selectOption('mac')
  await target.selectOption({ index: 1 })
  assert.equal(await remote.inputValue(), '')
  await guide(host)
    .getByText(/房间名称可能与蓝牙名称不同/)
    .waitFor()
  await remote.selectOption('iphone')
  await title(host, '用「手机连接」配对')
  await guide(host)
    .getByText(/专用二维码/)
    .waitFor()
  const checks = guide(host).getByRole('checkbox')
  assert.equal(await checks.count(), 4)
  for (const box of await checks.all()) await box.check()
  await guide(host).getByText('清单已核对完。连接结果请在实际设备上确认。').waitFor()
  await click(host, '重新核对')
  await guide(host).getByText('已核对 0 / 4').waitFor()
  await checks.first().check()
  await local.selectOption('ipad')
  await title(host, '用隔空投送互传文件')
  assert.equal(await checks.first().isChecked(), false)
  await remote.selectOption('android')
  await title(host, '通过局域网互传')
  await local.selectOption('windows')
  await title(host, 'Windows 与 Android 配对')
  await guide(host)
    .getByText(/通过蓝牙发送或接收文件/)
    .waitFor()
  await guide(host).locator('summary').click()
  await guide(host)
    .getByText(/让两端靠近/)
    .waitFor()
  for (const width of [1366, 1080, 768, 390, 320]) await checkWidth(host, width)
  await inspect(host)
  await host.setViewportSize({ width: 1366, height: 820 })
  await click(host, '耳机音箱')
  for (const [system, label] of Object.entries({
    android: 'Android',
    iphone: 'iPhone',
    ipad: 'iPad',
    mac: 'Mac',
    windows: 'Windows',
    linux: 'Linux',
    other: '其他系统',
  })) {
    await local.selectOption(system)
    await title(host, label + ' 连接耳机或音箱')
  }
  assert.equal(await target.count(), 0)
  await click(host, '低功耗外设')
  await click(host, '查看本机 BLE 面板')
  assert.equal(await host.evaluate(() => document.activeElement.id), 'local-ble')
  assert.ok(await button(host, '选择蓝牙设备').isEnabled())
  await click(phone, '低功耗外设')
  await guide(phone)
    .getByText(/此页面无法发起 BLE 连接/)
    .waitFor()
  await phone.getByText(/浏览器未提供 Web Bluetooth/).waitFor()
  assert.ok(await button(phone, '选择蓝牙设备').isDisabled())
  await checkWidth(phone, 320)
  await inspect(phone)
  await click(host, '两端同播')
  await title(host, '让两台设备一起播放')
  await guide(host)
    .getByText(/两端已在这个房间中/)
    .waitFor()
  await guide(host)
    .getByText(/两台设备之间无需蓝牙配对/)
    .waitFor()
  for (const page of [host, phone]) assert.equal(await page.evaluate(() => window.testBleCalls), 0)
  assert.deepEqual(writes, [])
  assert.deepEqual(
    frames.filter((type) => type !== 'clock.ping'),
    [],
  )
  await tablet.goto(h.app.url + '/?join=1')
  await tablet.getByLabel('设备名称').fill('测试平板')
  await tablet.getByLabel('配对码', { exact: true }).fill(code)
  await click(tablet, '加入空间')
  await tablet.getByText('已加入共享空间', { exact: true }).waitFor()
  await openGuide(tablet)
  assert.equal(await select(tablet, '本机系统').inputValue(), 'ipad')
  await tablet.getByText(/iPhone 和 iPad 请在系统设置中配对蓝牙设备/).waitFor()
  await tablet.getByText(/浏览器未提供 Web Bluetooth/).waitFor()
  assert.ok(await button(tablet, '选择蓝牙设备').isDisabled())
  await select(tablet, '另一端系统').selectOption('mac')
  await title(tablet, '用隔空投送互传文件')
  await checkWidth(tablet, 768)
  assert.equal(await tablet.evaluate(() => window.testBleCalls), 0)
  assert.equal(await target.locator('option').count(), 3)
  await click(phone, '两端同播')
  await click(phone, '前往音频同播')
  await phone.getByRole('heading', { level: 1, name: '音频同播' }).waitFor()
  await phone.close()
  await guide(host)
    .getByText(/所选设备已离开房间/)
    .waitFor()
  await target.selectOption('')
  await click(host, '设备互联')
  await click(host, '打开共享空间')
  await host.getByRole('heading', { level: 1, name: '共享空间' }).waitFor()
  assert.deepEqual(h.errors, [])
  console.log(
    'PASS · 设备互联、耳机音箱、低功耗外设和两端同播，覆盖 7 种系统、3 个会话、5 种宽度、无 BLE 回退和本机隐私',
  )
} finally {
  await h.close()
}
