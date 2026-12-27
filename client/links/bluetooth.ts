import { ensureActive } from '../cancel.ts'
import type { BluetoothAdapter, BluetoothPeer } from '../../shared/media.ts'

// Keep this experimental browser API local. Native implementations only need
// shared/media.ts and never need to merge declarations into global Navigator.
interface BatteryService {
  getCharacteristic(name: 'battery_level'): Promise<{ readValue(): Promise<DataView> }>
}

interface Gatt {
  connected: boolean
  connect(): Promise<Gatt>
  disconnect(): void
  getPrimaryService(name: 'battery_service'): Promise<BatteryService>
}

interface BleDevice extends EventTarget {
  id: string
  name?: string
  gatt?: Gatt
}

interface BluetoothApi {
  requestDevice(opts: {
    acceptAllDevices: true
    optionalServices: ['battery_service']
  }): Promise<BleDevice>
}

interface Connection {
  device?: BleDevice
  controller: AbortController
  disconnected: () => void
}

function deviceApi(): BluetoothApi | undefined {
  const browser = globalThis.navigator as (Navigator & { bluetooth?: BluetoothApi }) | undefined
  return globalThis.isSecureContext ? browser?.bluetooth : undefined
}

function bluetoothError(error: unknown): Error {
  switch ((error as { name?: string } | null)?.name) {
    case 'AbortError':
      return new DOMException('已取消蓝牙连接。', 'AbortError')
    case 'NotFoundError':
      return new Error('未选择设备。请确认蓝牙外设已开启且可连接。')
    case 'SecurityError':
    case 'NotAllowedError':
      return new Error('蓝牙访问被拒绝，请检查系统与浏览器的蓝牙权限。')
    case 'NotSupportedError':
      return new Error('所选设备不支持 BLE GATT 连接，请更换设备。')
    case 'TimeoutError':
      return new Error('蓝牙连接超时，请将设备靠近本机后重试。')
    default:
      return new Error('蓝牙连接失败，请检查外设是否可用或已被其他设备占用。')
  }
}

async function readBattery(gatt: Gatt): Promise<number | null> {
  const service = await gatt.getPrimaryService('battery_service')
  const characteristic = await service.getCharacteristic('battery_level')
  const data = await characteristic.readValue()
  if (data.byteLength !== 1) return null
  const level = data.getUint8(0)
  return level <= 100 ? level : null
}

/** The browser chooser itself cannot be dismissed programmatically. Invalidate
 * the operation immediately, and leave late results to their cleanup handlers. */
function waitFor<T>(operation: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function cleanup() {
      signal.removeEventListener('abort', cancel)
      clearTimeout(timer)
    }
    function cancel() {
      cleanup()
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel)
    if (timeoutMs)
      timer = setTimeout(() => {
        cleanup()
        reject(new DOMException('Timeout', 'TimeoutError'))
      }, timeoutMs)
    operation.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
    if (signal.aborted) cancel()
  })
}

/** A single opt-in BLE GATT connection local to this browser. */
export class WebBluetoothAdapter implements BluetoothAdapter {
  readonly #onChange: (peer: BluetoothPeer | null) => void
  #active: Connection | null = null
  #peer: BluetoothPeer | null = null
  #disposed = false

  constructor(onChange: (peer: BluetoothPeer | null) => void) {
    this.#onChange = onChange
  }

  supported(): boolean {
    return typeof deviceApi()?.requestDevice === 'function'
  }

  async connect(): Promise<BluetoothPeer> {
    if (this.#disposed) throw new Error('蓝牙连接已关闭。')
    const api = deviceApi()
    if (typeof api?.requestDevice !== 'function') {
      throw new Error(
        globalThis.isSecureContext
          ? '当前浏览器不支持 Web Bluetooth，请使用支持该功能的 Chrome 或 Edge。'
          : '请从主机 localhost 或受信任的 HTTPS 地址连接蓝牙。',
      )
    }
    if (this.#peer && this.#active?.device?.gatt?.connected) return this.#peer
    if (this.#active) throw new Error('已有蓝牙连接正在处理，请稍候。')

    const attempt: Connection = {
      controller: new AbortController(),
      disconnected: () => {
        if (this.#active === attempt && !attempt.device?.gatt?.connected) {
          this.#release(false, new DOMException('Disconnected', 'NetworkError'))
        }
      },
    }
    const { signal } = attempt.controller
    this.#active = attempt
    try {
      const device = await waitFor(
        api.requestDevice({
          acceptAllDevices: true,
          optionalServices: ['battery_service'],
        }),
        signal,
      )
      ensureActive(signal)
      if (!device.gatt) throw new DOMException('No GATT', 'NotSupportedError')
      attempt.device = device
      device.addEventListener('gattserverdisconnected', attempt.disconnected)
      const connecting = device.gatt.connect().then((server) => {
        // Some platforms complete the connection even after disconnect/dispose.
        // Avoid disconnecting a newer attempt targeting the very same device.
        if (this.#active !== attempt && this.#active?.device?.id !== device.id && server.connected) {
          server.disconnect()
        }
        return server
      })
      const server = await waitFor(connecting, signal, 20_000)
      ensureActive(signal)
      if (!server.connected) throw new DOMException('Disconnected', 'NetworkError')
      const battery = await waitFor(readBattery(server), signal, 2_000).catch(() => null)
      ensureActive(signal)
      if (!server.connected) throw new DOMException('Disconnected', 'NetworkError')
      const name = device.name
        ?.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
        .trim()
        .slice(0, 80)
      const peer = (this.#peer = { id: device.id, name: name || '未命名蓝牙设备', battery })
      this.#onChange(peer)
      return peer
    } catch (error) {
      if (this.#active === attempt) this.#release(true)
      throw bluetoothError(error)
    }
  }

  #release(close: boolean, reason?: DOMException): void {
    const attempt = this.#active
    if (!attempt) return
    this.#active = null
    const { device } = attempt
    device?.removeEventListener('gattserverdisconnected', attempt.disconnected)
    attempt.controller.abort(reason)
    if (close && device?.gatt?.connected) {
      try {
        device.gatt.disconnect()
      } catch {
        /* The local radio may already be off. */
      }
    }
    if (this.#peer) {
      this.#peer = null
      if (!this.#disposed) this.#onChange(null)
    }
  }

  disconnect(): void {
    this.#release(true)
  }

  dispose(): void {
    this.#disposed = true
    this.disconnect()
  }
}
