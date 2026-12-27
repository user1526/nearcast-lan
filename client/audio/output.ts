/** Optional bridge to a platform's speaker picker. Never requests microphone access. */
export interface AudioOutputAdapter {
  supported(context?: AudioContext): boolean
  choose(): Promise<{ deviceId: string; label: string }>
  route(context: AudioContext, deviceId: string): Promise<void>
}

type OutputPicker = MediaDevices & { selectAudioOutput?(): Promise<MediaDeviceInfo> }
type RoutableContext = AudioContext & { setSinkId?(id: string): Promise<void> }

function picker(): OutputPicker | undefined {
  return globalThis.navigator?.mediaDevices as OutputPicker | undefined
}

export const browserOutput: AudioOutputAdapter = {
  supported(context) {
    const target = (context ?? globalThis.AudioContext?.prototype) as RoutableContext | undefined
    return typeof picker()?.selectAudioOutput === 'function' && typeof target?.setSinkId === 'function'
  },
  async choose() {
    const devices = picker()
    if (!devices?.selectAudioOutput) throw new Error('请在系统声音设置中选择输出设备')
    const { deviceId, label } = await devices.selectAudioOutput()
    return { deviceId, label: label || '已选择的设备' }
  },
  async route(context, id) {
    const target = context as RoutableContext
    if (!target.setSinkId) throw new Error('请在系统声音设置中选择输出设备')
    await target.setSinkId(id)
  },
}
