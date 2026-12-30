// Address and certificate prompts shared by the receiver and two-APK sender tests.
// Both callers use the AVD guards in receiver-emulator.mjs.
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { until } from './receiver-emulator.mjs'

export async function checkTestHost(
  device,
  { identity, leafFingerprint, useDpad = false, rejectUntrusted = false, beforeAccept },
) {
  const fingerprint = new X509Certificate(identity.cert).fingerprint256
  assert.equal(fingerprint, leafFingerprint, '测试主机校验码和当前证书不一致')
  const short = fingerprint.replaceAll(':', '').slice(0, 12)
  const prompt = await until(
    () => {
      const current = device.ui()
      return current.some((e) => e.text === '核对主机证书') && current
    },
    '没有出现应用内证书核对提示',
    30000,
  )
  assert.ok(
    prompt.some((e) => e.text === short),
    '阻止错误的主机指纹',
  )
  assert.ok(
    prompt.some((e) => e.text === '信任此主机' && !e.enabled),
    '首次信任必须在核对前保持禁用',
  )
  beforeAccept?.()
  if (rejectUntrusted) {
    await device.tap('Button', '取消')
    await wait(1000)
    return
  }
  if (useDpad) {
    // The dialog tree can appear a frame before focus moves off the address form.
    // Observe the default without sending any keys or accepting a different control.
    if (!prompt.some((item) => item.focused && item.text === '取消')) {
      await until(
        () => device.ui().some((item) => item.focused && item.text === '取消'),
        '电视必须默认取消',
        7000,
      )
    }
    for (let i = 0; i < 6; i++) {
      if (device.ui().some((e) => e.focused && e.kind === 'CheckBox')) break
      device.key('DPAD_UP')
      await wait(280)
    }
    assert.ok(
      device.ui().some((e) => e.focused && e.kind === 'CheckBox'),
      '电视遥控器无法勾选指纹核对',
    )
    device.key('DPAD_CENTER')
    await until(
      () => device.ui().some((e) => e.text === '信任此主机' && e.focused),
      '电视未聚焦信任确认',
    )
    device.key('DPAD_CENTER')
  } else {
    const box = '我已核对主机上的指纹'
    if (!prompt.some((e) => e.text === box)) {
      if (device.pkg === 'lan.nearcast.tv')
        device.shell('input', 'swipe', '900', '765', '900', '345', '400')
      else device.shell('input', 'swipe', '350', '990', '350', '520', '400')
      await wait(600)
    }
    await device.tap('CheckBox', box)
    await device.tap('Button', '信任此主机')
  }
  console.log('PASS · 干净模拟器核对 SSL 指纹，无系统证书安装')
}

export async function prepareTvPairing(main, { televisionImage, url, code, approveTestIdentity }) {
  const { shell, ui, key, pkg } = main
  const endpoint = new URL(url)
  const secure = endpoint.protocol === 'https:'
  assert.match(code, /^\d{6}$/)
  const remote = (...keys) => shell('input', 'keyevent', ...keys.map((k) => 'KEYCODE_' + k))
  const focused = (text) => ui().some((n) => n.text === text && n.focused)
  // Start on the top left key, and enter the entire value via the visible
  // keypad. Some remotes have no number row or external keyboard.
  async function usePad(grid, entries) {
    const width = grid[0].length
    const keys = grid.flat()
    let col = 0
    let row = 0
    for (const value of entries) {
      const index = keys.indexOf(value)
      assert.ok(index >= 0)
      const nextCol = index % width
      const nextRow = Math.floor(index / width)
      remote(
        ...Array(Math.abs(nextRow - row)).fill(nextRow > row ? 'DPAD_DOWN' : 'DPAD_UP'),
        ...Array(Math.abs(nextCol - col)).fill(nextCol > col ? 'DPAD_RIGHT' : 'DPAD_LEFT'),
        'DPAD_CENTER',
      )
      col = nextCol
      row = nextRow
      await wait(160)
    }
    return col
  }
  if (televisionImage) {
    const launcher = shell(
      'cmd',
      'package',
      'resolve-activity',
      '--brief',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LEANBACK_LAUNCHER',
      pkg,
    )
    const component = launcher.trim().split(/\s+/).at(-1)
    assert.equal(component, 'lan.nearcast.tv/lan.nearcast.TvRoomActivity')
    // The TV launcher explicitly opens the resolved component. A package-only
    // am start instead requires CATEGORY_DEFAULT, absent on launcher filters.
    const opened = shell(
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LEANBACK_LAUNCHER',
      '-n',
      component,
    )
    assert.match(opened, /Status: ok/)
    console.log('PASS · Android TV 系统识别并启动 Leanback 电视入口')
  } else shell('am', 'start', '-W', '-n', pkg + '/lan.nearcast.TvRoomActivity')
  await until(() => ui().some((n) => n.kind === 'Button' && n.text === '连接房间'), '缺少电视连接页')
  if (focused('1')) key('DPAD_LEFT')
  assert.ok(focused('连接房间'))
  if (ui().some((n) => n.kind === 'Button' && n.text.includes('HTTPS')) !== secure)
    remote('DPAD_LEFT', 'DPAD_CENTER', 'DPAD_RIGHT')
  const address = endpoint.host
  if (televisionImage) {
    key('DPAD_RIGHT')
    await until(() => focused('1'), '无法切换到电视地址键盘')
    const col = await usePad(
      [
        ['1', '2', '3', '删除'],
        ['4', '5', '6', '清空'],
        ['7', '8', '9', '192.168.'],
        ['.', '0', ':', ':4777'],
      ],
      ['清空', ...address],
    )
    remote(...Array(col + 1).fill('DPAD_LEFT'))
  } else {
    remote(...Array(21).fill('DEL'))
    shell('input', 'text', address)
  }
  await until(() => ui().some((n) => n.text === address), '电视未正确输入完整地址')
  assert.ok(focused('连接房间'))
  key('DPAD_CENTER')
  if (!secure) {
    await until(() => ui().some((n) => n.text === '继续连接'), '电视未提示明文风险')
    // Long addresses can make the warning scrollable, above the button row.
    for (const direction of ['RIGHT', 'DOWN', 'RIGHT', 'UP', 'RIGHT']) {
      if (focused('继续连接')) break
      key('DPAD_' + direction)
      await wait(240)
    }
    assert.ok(focused('继续连接'), '遥控器无法到达明文确认按钮')
    key('DPAD_CENTER')
    await wait(1200)
  }
  console.log('PASS · 电视已确认目标地址与协议')
  if (secure && globalThis.__NEARCAST_NATIVE_PREVIEW__ === true)
    await approveTestIdentity(main, televisionImage)
  await until(
    async () => {
      // The temporary room runs in this Node process. A synchronous UI dump on a
      // busy TV can block the very HTTP handshake that the test is waiting for.
      const nodes = await main.asyncUi()
      if (nodes.some((n) => n.text === '1' && n.focused) && nodes.some((n) => n.text === '加入空间'))
        return true
      const failure = nodes
        .map((n) => /连接失败|无法连接房间|无法连接主机|无法连接|验证失败|连接超时/.exec(n.text)?.[0])
        .find(Boolean)
      if (failure) throw Error('电视房间连接失败 · ' + failure)
      return false
    },
    '缺少电视配对页',
    30000,
  )
  if (televisionImage) {
    await usePad(
      [
        ['1', '2', '3'],
        ['4', '5', '6'],
        ['7', '8', '9'],
        ['清空', '0', '删除'],
      ],
      code,
    )
  } else remote(...code)
  await until(() => focused('加入空间'), '未聚焦加入空间')
  return { focused, remote }
}
