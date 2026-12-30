// A speaker belongs to the operating system. The removed pairing walkthrough
// must never prompt for a device, leak a name or offer a native-only button.
import assert from 'node:assert/strict'
import axe from 'axe-core'
import { harness, button, click } from './browser-kit.mjs'

const h = await harness()
try {
  let code
  for (const [name, width, ble] of [
    ['control', 1366, true],
    ['phone', 390, false],
    ['viewer', 768, false],
  ]) {
    const page = await h.page(name, width, 860)
    const sent = []
    await page.addInitScript((ble) => {
      window.testBleCalls = 0
      Object.defineProperty(navigator, 'bluetooth', {
        value: ble
          ? {
              requestDevice: async () => {
                window.testBleCalls++
                throw new DOMException('模拟取消', 'NotFoundError')
              },
            }
          : undefined,
      })
    }, ble)
    page.on('websocket', (ws) =>
      ws.on('framesent', ({ payload }) => {
        if (typeof payload === 'string') sent.push(JSON.parse(payload).type)
      }),
    )
    await page.goto(h.app.url + (code ? '/?join=1' : ''))
    if (!code) code = (await page.getByTestId('pair-code').first().textContent()).replace(/\s/g, '')
    else {
      await page.getByLabel('设备名称').fill('测试设备' + name)
      await page.getByLabel('配对码', { exact: true }).fill(code)
      await click(page, '加入空间')
    }
    await page.getByRole('navigation').getByRole('button', { name: '蓝牙设备', exact: true }).click()
    await page.getByRole('heading', { name: '本机声音输出' }).waitFor()
    assert.equal(await page.locator('.pair-guide, .pair-plan').count(), 0)
    assert.equal(await button(page, '输出设置').count(), 0)
    assert.equal(await page.getByRole('region', { name: '本机低功耗蓝牙' }).count(), ble ? 1 : 0)
    assert.equal(await page.evaluate(() => window.testBleCalls), 0)
    sent.length = 0
    for (const w of [320, 390, 768, 980, 1366]) {
      await page.setViewportSize({ width: w, height: 812 })
      assert.ok(
        await page.evaluate(() =>
          [
            document.documentElement,
            ...document.querySelectorAll('.native-bluetooth, .native-bluetooth .card'),
          ].every((el) => el.scrollWidth <= el.clientWidth + 1),
        ),
        '横向溢出 ' + w,
      )
    }
    await page.evaluate(axe.source)
    const violations = await page.evaluate(async () => {
      const { violations } = await window.axe.run(document.querySelector('.native-bluetooth'), {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
        resultTypes: ['violations'],
      })
      return violations.flatMap((v) => v.nodes.map((n) => [v.id, n.target, n.failureSummary]))
    })
    assert.deepEqual(violations, [])
    if (ble) {
      await click(page, '选择蓝牙设备')
      assert.equal(await page.evaluate(() => window.testBleCalls), 1)
    }
    assert.deepEqual(
      sent.filter((type) => !['clock.ping', 'audio.status', 'speaker.configure'].includes(type)),
      [],
    )
    await click(page, '打开音频同播')
    await page.getByRole('heading', { level: 1, name: '音频同播' }).waitFor()
  }
  assert.deepEqual(h.errors, [])
  console.log('PASS · 三端均无旧版蓝牙引导，五种宽度、可访问性、无 BLE 回退、用户授权与本机隐私')
} finally {
  await h.close()
}
