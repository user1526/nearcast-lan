// Exercise the browser's own Web Bluetooth implementation with a CDP-only peripheral.
// Never replace navigator.bluetooth or fall back to the machine's adapter.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { harness, button, click } from './browser-kit.mjs'

const id = randomBytes(5).toString('hex').toUpperCase()
const address = '02:' + id.match(/../g).join(':')
const name = 'Nearcast BLE ' + id
const serviceUuid = '0000180f-0000-1000-8000-00805f9b34fb'
const characteristicUuid = '00002a19-0000-1000-8000-00805f9b34fb'

const h = await harness()
try {
  const page = await h.page('virtual-bluetooth')
  const browser = page.context().browser()
  const radio = await browser.newBrowserCDPSession()
  const chooser = await page.context().newCDPSession(page)

  // Enable the virtual adapter before loading any application code. If any CDP
  // setup command fails, exit immediately without clicking the device picker.
  await radio.send('BluetoothEmulation.enable', { state: 'powered-on', leSupported: true })
  await chooser.send('DeviceAccess.enable')
  await radio.send('BluetoothEmulation.simulatePreconnectedPeripheral', {
    address,
    name,
    knownServiceUuids: [serviceUuid],
    manufacturerData: [],
  })
  const { serviceId } = await radio.send('BluetoothEmulation.addService', { address, serviceUuid })
  const { characteristicId } = await radio.send('BluetoothEmulation.addCharacteristic', {
    serviceId,
    characteristicUuid,
    properties: { read: true },
  })

  const origin = new URL(h.app.url).origin
  const prompts = new Set()
  const operations = new Set()
  const levels = [82, 37, null]
  let reads = 0
  let messages = 0
  const failure = Promise.withResolvers()
  function listen(session, event, run) {
    session.on(event, (payload) =>
      Promise.resolve()
        .then(() => run(payload))
        .catch(failure.reject),
    )
  }

  listen(chooser, 'DeviceAccess.deviceRequestPrompted', async ({ id, devices }) => {
    // Chrome can announce the same prompt twice, initially with no display name.
    if (prompts.has(id) || !devices.length) return
    assert.ok(devices.length === 1 && devices[0].id === address, '设备列表与虚拟外设不一致，已停止选择')
    assert.ok(!devices[0].name || devices[0].name === name, '出现非预期的蓝牙设备名')
    prompts.add(id)
    await chooser.send('DeviceAccess.selectPrompt', { id, deviceId: address })
  })
  listen(radio, 'BluetoothEmulation.gattOperationReceived', async (event) => {
    assert.equal(event.address, address)
    assert.ok(['connection', 'discovery'].includes(event.type))
    operations.add(event.type)
    await radio.send('BluetoothEmulation.simulateGATTOperationResponse', { ...event, code: 0 })
  })
  listen(radio, 'BluetoothEmulation.characteristicOperationReceived', async (event) => {
    assert.equal(event.characteristicId, characteristicId)
    assert.equal(event.type, 'read')
    const level = levels[reads++]
    assert.notEqual(level, undefined, '出现多余的 GATT 读取')
    await radio.send('BluetoothEmulation.simulateCharacteristicOperationResponse', {
      characteristicId,
      type: 'read',
      // GATT 0x02 means read not permitted. The connection should survive.
      ...(level === null ? { code: 2 } : { code: 0, data: Buffer.from([level]).toString('base64') }),
    })
  })
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  page.on('websocket', (socket) => {
    listen(socket, 'framesent', ({ payload }) => {
      messages++
      const frame = payload.toString()
      assert.ok(!frame.includes(name) && !frame.includes(address), '蓝牙设备信息不应出现在房间消息')
    })
  })

  async function run() {
    await page.goto(origin + '/#bluetooth')
    await button(page, '选择蓝牙设备').waitFor()
    assert.ok(
      await page.evaluate(
        () =>
          isSecureContext &&
          typeof navigator.bluetooth?.requestDevice === 'function' &&
          navigator.bluetooth.requestDevice === Object.getPrototypeOf(navigator.bluetooth).requestDevice,
      ),
      '当前浏览器未提供原生 Web Bluetooth',
    )
    assert.equal(prompts.size, 0)
    for (const [index, level] of levels.entries()) {
      await click(page, '选择蓝牙设备')
      await page.getByText(name, { exact: true }).waitFor()
      const text = level === null ? '设备未提供电量信息' : '剩余电量 ' + level + '%'
      await page.getByText(text, { exact: true }).waitFor()
      await button(page, '断开连接').waitFor()
      assert.equal(prompts.size, index + 1)
      assert.equal(reads, index + 1)
      const dropped = index === levels.length - 1
      if (dropped) await radio.send('BluetoothEmulation.simulateGATTDisconnection', { address })
      else await click(page, '断开连接')
      await button(page, '选择蓝牙设备').waitFor()
      assert.equal(await page.getByText(name, { exact: true }).count(), 0)
      console.log('• ' + text + '，' + (dropped ? '模拟掉线' : '主动断开') + '后已恢复未连接状态')
    }
    assert.deepEqual(operations, new Set(['connection', 'discovery']))
    assert.ok(messages > 0, '未能检查客户端的房间消息')
    assert.deepEqual(h.errors, [])
  }
  await Promise.race([run(), failure.promise])
  console.log(
    'Chrome ' +
      browser.version() +
      ' 虚拟 BLE 通过。三次原生设备选择，GATT 连接、发现、电量变化、主动断开、外设掉线和电量不可读均符合预期。',
  )
} finally {
  // Keep emulation enabled until the temporary browser is completely closed.
  await h.close()
}
