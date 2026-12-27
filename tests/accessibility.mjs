import assert from 'node:assert/strict'
import axe from 'axe-core'
import { harness, button, click, silentWave } from './browser-kit.mjs'

const h = await harness()
const findings = new Map()
let checks = 0
async function inspect(page, label) {
  const report = await page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      resultTypes: ['violations'],
    })
    return result.violations.flatMap((rule) =>
      rule.nodes.map((node) => ({
        rule: rule.id,
        target: node.target.join(' '),
        reason: node.failureSummary,
      })),
    )
  })
  for (const hit of report) {
    const key = hit.rule + '/' + hit.target
    if (!findings.has(key)) findings.set(key, { ...hit, label })
  }
  checks++
}
try {
  const host = await h.page('a11y-host', 1300, 800)
  const guest = await h.page('a11y-phone', 390, 844)
  await host.goto(h.app.url)
  await button(host, '邀请设备').waitFor()
  const code = (await host.getByTestId('pair-code').textContent()).replace(' ', '')
  await host.evaluate(axe.source)
  await inspect(host, '首页')
  await button(host, '邀请设备').focus()
  await host.keyboard.press('Enter')
  await host.getByRole('dialog').waitFor()
  await inspect(host, '邀请弹窗')
  await host.keyboard.press('Escape')
  await host.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.ok(
    await button(host, '邀请设备').evaluate((el) => el === document.activeElement),
    '关闭邀请后应恢复焦点',
  )
  await guest.goto(h.app.url + '/?join=1')
  await guest.getByLabel('设备名称').waitFor()
  await guest.evaluate(axe.source)
  await inspect(guest, '配对表单')
  await guest.getByLabel('设备名称').fill('手机')
  await guest.getByLabel('配对码', { exact: true }).fill(code)
  await click(guest, '加入空间')
  await guest.getByText('已加入共享空间', { exact: true }).waitFor()
  await inspect(guest, '手机首页')
  await guest.getByLabel('分享内容').fill('测试内容')
  await click(guest, '发送')
  await host.getByText('测试内容', { exact: true }).waitFor()
  for (const [id, label] of Object.entries({
    history: '共享记录',
    screen: '屏幕共享',
    audio: '音频同播',
    bluetooth: '蓝牙设备',
    settings: '连接设置',
  })) {
    await host.goto(h.app.url + '/#' + id)
    await host.getByRole('heading', { level: 1, name: label, exact: true }).waitFor()
    await inspect(host, label)
    if (id === 'audio') {
      await host.getByLabel('上传同播音频').setInputFiles([
        { name: '第一段.wav', mimeType: 'audio/wav', buffer: silentWave(9) },
        { name: '第二段.wav', mimeType: 'audio/wav', buffer: silentWave(5) },
      ])
      await host.getByRole('region', { name: '房间播放列表' }).waitFor()
      await click(host, '加入同播')
      await host.getByText(/1 台设备已就绪/).waitFor()
      await click(host, '同步播放')
      await host.getByText('1 / 1 台已预载').waitFor()
      await inspect(host, '播放列表和预载状态')
      await click(host, '暂停同播')
      await guest.getByRole('navigation').getByRole('button', { name: '音频同播', exact: true }).click()
      await guest.getByText('已暂停', { exact: true }).waitFor()
      await inspect(guest, '手机播放列表')
      await click(guest, '清空播放列表')
      await guest.getByRole('dialog').waitFor()
      await inspect(guest, '清空播放列表弹窗')
      await click(guest, '取消')
      await guest.getByRole('dialog').waitFor({ state: 'hidden' })
      await click(guest, '移出 第二段.wav')
      await guest.locator('.track-row').waitFor()
      await inspect(guest, '房间音频重新入队')
      for (const page of [host, guest]) {
        await click(page, '应用声音')
        await page.getByRole('heading', { name: '正在分享的声音' }).waitFor()
        await inspect(page, page === host ? '电脑应用声音' : '手机应用声音')
      }
      await guest.getByRole('navigation').getByRole('button', { name: '屏幕共享', exact: true }).click()
      await button(guest, '选择图片并遮挡').waitFor()
      await inspect(guest, '手机屏幕发送入口')
      const png = await guest.evaluate(() => {
        const sample = document.createElement('canvas')
        sample.width = 300
        sample.height = 480
        return sample.toDataURL('image/png').split(',')[1]
      })
      await guest
        .getByLabel('演示图片')
        .setInputFiles({ name: '演示.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
      await guest.getByRole('dialog').waitFor()
      await inspect(guest, '图片遮挡工具')
      await guest.keyboard.press('Escape')
    }
  }
  for (const hit of findings.values())
    console.log(hit.label, hit.rule, hit.target, hit.reason.split('\n').slice(-1)[0])
  assert.equal(findings.size, 0, '存在自动化可访问性检查项')
  assert.deepEqual(h.errors, [])
  console.log('PASS · ' + checks + ' 组页面、移动版配对表单与弹窗键盘焦点')
} finally {
  await h.close()
}
