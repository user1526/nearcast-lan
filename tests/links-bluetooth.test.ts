import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { WebBluetoothAdapter } from '../client/links/index.ts'
import type { BluetoothPeer } from '../shared/media.ts'

class Device extends EventTarget {
  id = 'device-1'
  name = '传感器'
  battery: number | null = 42
  connected = false
  disconnects = 0
  get gatt() {
    return this
  }
  async connect() {
    this.connected = true
    return this
  }
  disconnect() {
    this.disconnects++
    this.connected = false
    this.dispatchEvent(new Event('gattserverdisconnected'))
  }
  async getPrimaryService(service: string) {
    assert.equal(service, 'battery_service')
    if (this.battery === null) throw new DOMException('Unsupported', 'NotFoundError')
    return {
      getCharacteristic: async (name: string) => {
        assert.equal(name, 'battery_level')
        return { readValue: async () => new DataView(Uint8Array.of(this.battery!).buffer) }
      },
    }
  }
}

function bluetooth(t: TestContext, select: () => Promise<unknown>, secure = true) {
  const requestDevice = t.mock.fn(select)
  const browser = { navigator: { bluetooth: { requestDevice } }, isSecureContext: secure }
  for (const [name, value] of Object.entries(browser)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const updates: Array<BluetoothPeer | null> = []
  const adapter = new WebBluetoothAdapter((peer) => updates.push(peer))
  t.after(() => adapter.dispose())
  return { adapter, requestDevice, updates }
}

test('bluetooth: opt-in GATT request, battery and spontaneous disconnect', async (t) => {
  const device = new Device()
  const { adapter, requestDevice, updates } = bluetooth(t, async () => device)
  assert.equal(adapter.supported(), true)
  assert.equal(requestDevice.mock.callCount(), 0)
  const result = await adapter.connect()
  assert.deepEqual(result, { id: 'device-1', name: '传感器', battery: 42 })
  assert.deepEqual(requestDevice.mock.calls[0]?.arguments, [
    { acceptAllDevices: true, optionalServices: ['battery_service'] },
  ])
  assert.deepEqual(await adapter.connect(), result)
  assert.equal(requestDevice.mock.callCount(), 1)
  device.disconnect()
  adapter.disconnect()
  assert.deepEqual(updates, [result, null])
  assert.equal(device.disconnects, 1)
  await adapter.connect()
  adapter.dispose()
  assert.equal(device.connected, false)
  assert.deepEqual(updates, [result, null, result])
  await assert.rejects(adapter.connect(), /已关闭/)
})

test('bluetooth: optional or out-of-range battery and unnamed devices do not break GATT', async (t) => {
  const device = new Device()
  device.battery = null
  device.name = '  '
  const { adapter } = bluetooth(t, async () => device)
  assert.deepEqual(await adapter.connect(), { id: device.id, name: '未命名蓝牙设备', battery: null })
  adapter.disconnect()
  device.battery = 255
  assert.equal((await adapter.connect()).battery, null)
  adapter.disconnect()
  device.battery = 0
  assert.equal((await adapter.connect()).battery, 0)
})

test('bluetooth: insecure context never opens the picker', async (t) => {
  const { adapter, requestDevice } = bluetooth(t, async () => new Device(), false)
  assert.equal(adapter.supported(), false)
  await assert.rejects(adapter.connect(), /HTTPS/)
  assert.equal(requestDevice.mock.callCount(), 0)
})

test('bluetooth: chooser cancellation, permission denial and missing GATT permit user retry', async (t) => {
  const selections = [
    new DOMException('Cancelled', 'NotFoundError'),
    new DOMException('Denied', 'SecurityError'),
  ]
  const { adapter, updates } = bluetooth(t, async () => {
    if (selections.length) throw selections.shift()
    return { id: 'n/a' }
  })
  await assert.rejects(adapter.connect(), /未选择/)
  await assert.rejects(adapter.connect(), /权限/)
  await assert.rejects(adapter.connect(), /BLE GATT/)
  assert.deepEqual(updates, [])
})

test('bluetooth: stale selection cannot reconnect after local cancellation', async (t) => {
  let choose!: (device: Device) => void
  const { adapter, updates } = bluetooth(
    t,
    () =>
      new Promise((resolve) => {
        choose = resolve
      }),
  )
  const pending = adapter.connect()
  await assert.rejects(adapter.connect(), /稍候/)
  adapter.disconnect()
  await assert.rejects(pending, { name: 'AbortError' })
  const late = new Device()
  choose(late)
  await drain()
  assert.equal(late.connected, false)
  assert.deepEqual(updates, [])
})

test('bluetooth: dispose releases a GATT connection that comes up late', async (t) => {
  const device = new Device()
  let finish!: () => void
  device.connect = () =>
    new Promise((resolve) => {
      finish = () => {
        device.connected = true
        resolve(device)
      }
    })
  const { adapter, updates } = bluetooth(t, async () => device)
  const pending = adapter.connect()
  await drain()
  adapter.dispose()
  await assert.rejects(pending, { name: 'AbortError' })
  finish()
  await drain()
  assert.equal(device.disconnects, 1)
  assert.equal(device.connected, false)
  assert.deepEqual(updates, [])
})

test('bluetooth: a hanging battery read has a deadline without losing the device', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const device = new Device()
  device.getPrimaryService = () => new Promise(() => {})
  const { adapter } = bluetooth(t, async () => device)
  const pending = adapter.connect()
  await drain()
  t.mock.timers.tick(2_001)
  assert.equal((await pending).battery, null)
  assert.equal(device.connected, true)
  adapter.disconnect()
  assert.equal(device.connected, false)
})
