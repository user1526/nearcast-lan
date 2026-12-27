/** Uncompressed signed 16-bit little-endian PCM, interleaved left/right. */
export const LIVE_RATE = 48_000
export const LIVE_CHANNELS = 2
export const LIVE_FRAME_MS = 40
export const LIVE_FRAMES = (LIVE_RATE * LIVE_FRAME_MS) / 1000
export const LIVE_BYTES = LIVE_FRAMES * LIVE_CHANNELS * 2
export const LIVE_LEAD_MS = 650
export const LIVE_PER_DEVICE = 3
export const LIVE_ROOM_MAX = 8
export const LIVE_HEADER = 52
export const LIVE_PACKET = LIVE_HEADER + LIVE_BYTES
export type LiveKind = 'tab' | 'app' | 'system'
export interface LiveSource {
  id: string
  ownerId: string
  label: string
  source: LiveKind
  listeners: string[]
}
export interface LiveFrame {
  id: string
  sequence: number
  playAt: number
  pcm: Uint8Array
}

const signature = 0x4e434c31 // NCL1
const liveId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Header fields are big endian. Only the server writes an actual playAt. */
export function encodeLiveFrame(frame: LiveFrame): Uint8Array {
  const { id, sequence, playAt, pcm } = frame
  if (
    !liveId.test(id) ||
    pcm.length !== LIVE_BYTES ||
    !Number.isInteger(sequence) ||
    sequence < 0 ||
    sequence > 0xffffffff ||
    !Number.isSafeInteger(playAt) ||
    playAt < 0
  )
    throw new Error('无效的实时音频帧')
  const data = new Uint8Array(LIVE_PACKET)
  const header = new DataView(data.buffer)
  header.setUint32(0, signature)
  for (let i = 0; i < 36; i++) data[i + 4] = id.charCodeAt(i)
  header.setUint32(40, sequence)
  header.setFloat64(44, playAt)
  data.set(pcm, LIVE_HEADER)
  return data
}

export function decodeLiveFrame(data: Uint8Array): LiveFrame | null {
  if (data.length !== LIVE_PACKET) return null
  const header = new DataView(data.buffer, data.byteOffset, LIVE_HEADER)
  if (header.getUint32(0) !== signature) return null
  const id = String.fromCharCode(...data.subarray(4, 40))
  const playAt = header.getFloat64(44)
  if (!liveId.test(id) || !Number.isSafeInteger(playAt) || playAt < 0) return null
  return { id, sequence: header.getUint32(40), playAt, pcm: data.subarray(LIVE_HEADER) }
}
