// A nonresponsive local endpoint lets us exercise cancellation before the
// nine-second probe timeout. No protocol messages or credentials are supplied.
import { createServer } from 'node:net'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { emulator, until } from './receiver-emulator.mjs'
import { lanIPs } from '../../../server/transport.ts'

const tv = process.argv.includes('--tv-image')
const device = emulator({ tv, televisionImage: tv })
const { key, shell, ui, tap } = device
const [ip] = lanIPs()
assert.ok(ip, '需要可访问测试主机的私网接口')
const peers = new Set()
let initiated = 0
const server = createServer((socket) => {
  initiated++
  peers.add(socket)
  socket.on('error', () => socket.destroy())
  socket.once('close', () => peers.delete(socket))
  socket.resume()
})
server.maxConnections = 3
const connect = tv ? '连接房间' : '进入房间'
const visible = (label) => ui().find((n) => n.text === label)
const focused = (label) => ui().some((n) => n.text === label && n.focused)
const remote = (...names) => shell('input', 'keyevent', ...names.map((n) => 'KEYCODE_' + n))

try {
  await device.install()
  server.listen(0, ip)
  await once(server, 'listening')
  const target = ip + ':' + server.address().port
  const origin = 'https://' + target
  if (tv) {
    const start = shell('am', 'start', '-W', '-n', device.pkg + '/lan.nearcast.TvRoomActivity')
    assert.match(start, /Status: ok/)
    await until(() => visible(connect), '未进入电视大厅')
    if (focused('1')) key('DPAD_LEFT')
    if (!ui().some((n) => n.kind === 'Button' && n.text.includes('HTTPS')))
      remote('DPAD_LEFT', 'DPAD_CENTER', 'DPAD_RIGHT')
    // The independent listening suite types the full address on the TV keypad.
    remote(...Array(21).fill('DEL'))
    shell('input', 'text', target)
    await until(() => visible(target), '未填入测试端口')
    assert.ok(focused(connect))
  } else {
    const start = shell(
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      'nearcast://room?address=' + encodeURIComponent(origin),
      device.pkg,
    )
    assert.match(start, /Status: ok/)
    await until(() => visible(connect), '未进入手机大厅')
  }

  // Return immediately, without waiting for a TCP connection, then retry.
  // The new attempt must be able to reach the endpoint within five seconds
  // even though the old probe would otherwise time out after nine.
  if (tv) key('DPAD_CENTER')
  else {
    const item = visible(connect)
    assert.ok(item && item.kind === 'Button')
    shell('input', 'tap', item.x, item.y)
  }
  key('BACK')
  await wait(400)
  await until(() => !peers.size, '快速返回后旧探测未释放', 3500)
  await until(() => visible(connect), '快速返回后未恢复大厅')
  if (tv) assert.ok(focused(connect), '快速返回后连接按钮失去焦点')
  console.log('PASS · 连接后立即返回，准备重试')
  for (const back of [true, false]) {
    const previous = initiated
    if (tv) key('DPAD_CENTER')
    else await tap('Button', connect)
    await until(() => peers.size === 1 && initiated === previous + 1, '未收到连接探测', 5000)
    const started = Date.now()
    const panel = ui()
    const cancel = panel.find((n) => n.text === '取消' && n.kind === 'Button')
    assert.ok(cancel && panel.some((n) => n.text.includes('正在连接房间')), '找不到连接进度和取消')
    assert.ok(!panel.some((n) => n.text === connect), '连接中大厅应不可交互')
    if (tv) {
      assert.ok(cancel.focused, '取消按钮应获得焦点')
      key('8')
    }
    if (back) key('BACK')
    else if (tv) key('DPAD_CENTER')
    else shell('input', 'tap', cancel.x, cancel.y)
    await until(() => !peers.size, '取消后网络仍在连接', 3500)
    assert.ok(Date.now() - started < 8000, '不应靠网络超时退出')
    const restored = await until(() => {
      const nodes = ui()
      if (nodes.some((n) => n.text === connect)) return nodes
    }, '取消后没有恢复大厅')
    assert.ok(
      restored.some((n) => n.text === (tv ? target : origin)),
      '取消后地址被意外更改',
    )
    if (tv)
      assert.ok(
        restored.some((n) => n.text === connect && n.focused),
        '取消后应回到连接按钮',
      )
    console.log(
      'PASS ·',
      tv ? '电视' : '手机',
      back ? '返回' : '取消按钮',
      '中断连接，网络已释放，地址保留',
    )
  }
  if (tv) {
    const beforeSender = initiated
    const row = ['电视音频输出', '系统蓝牙', '分享电视画面', '分享应用声音']
    for (const which of [2, 3]) {
      const focus = ui().find((n) => n.focused)
      if (!row.includes(focus?.text)) key('DPAD_DOWN')
      const index = row.indexOf(ui().find((n) => n.focused)?.text)
      assert.ok(index >= 0, '未抵达电视操作行')
      if (index !== which)
        remote(...Array(Math.abs(index - which)).fill(index < which ? 'DPAD_RIGHT' : 'DPAD_LEFT'))
      assert.ok(focused(row[which]))
      key('DPAD_CENTER')
      await until(() => visible('分享这台电视'), '未打开电视发送端')
      const page = ui()
      assert.ok(
        page.some((n) => n.kind === 'EditText' && n.text === origin),
        '发送端未填写当前房间地址',
      )
      const expected = which === 2 ? '整个屏幕' : '只传声音，不发送画面'
      let matched = false
      let reachedCode = false
      for (let n = 0; n < 15; n++) {
        const fields = ui()
        // Android TV can omit the password flag for a numeric EditText.
        // The untouched sender field must have its six-digit hint and focus.
        if (fields.some((item) => item.kind === 'EditText' && item.text === '6 位数字' && item.focused))
          reachedCode = true
        if (fields.some((item) => item.text === expected && item.checked)) matched = true
        if (matched && reachedCode) break
        key('DPAD_DOWN')
      }
      assert.ok(reachedCode, '遥控器未到达空白的配对码输入框')
      assert.ok(matched, '默认分享范围异常')
      key('BACK')
      await until(() => visible(connect), '发送页未返回电视大厅')
      assert.equal(initiated, beforeSender, '没有确认配对和授权时不能发起共享')
      console.log('PASS ·', row[which], '地址预填、配对码焦点、分享范围与返回，未发起采集')
    }
  }
} finally {
  for (const socket of peers) socket.destroy()
  server.close()
  device.forceStop()
  await device.wake()
}
