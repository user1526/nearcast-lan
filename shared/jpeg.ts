import { MAX_FRAME_BYTES } from './media.ts'

const LONG_SIDE = 1280
const SHORT_SIDE = 720

/** Preserve aspect ratio, never upscale, and use the same budget in portrait. */
export function fitScreenFrame(width: number, height: number) {
  const scale = Math.min(1, LONG_SIDE / Math.max(width, height), SHORT_SIDE / Math.min(width, height))
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  }
}

/**
 * Check the JPEG envelope and dimensions before accepting or decoding a frame.
 * This intentionally supports the 8-bit, grayscale or RGB baseline/progressive
 * output of canvas.toBlob. The browser decoder still checks the compressed data.
 */
export function isScreenJpeg(bytes: Uint8Array): boolean {
  const end = bytes.byteLength
  if (end < 4 || end > MAX_FRAME_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, end)
  let at = 2
  let channels = 0
  let inScan = false
  let hasPixels = false
  while (at < end) {
    if (inScan) {
      const next = bytes.indexOf(0xff, at)
      if (next === -1) return false
      if (next > at) hasPixels = true
      at = next
    }
    if (bytes[at] !== 0xff) return false
    while (bytes[at] === 0xff) at++
    if (at >= end) return false
    const marker = bytes[at++]!
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      if (marker === 0) hasPixels = true // stuffed 0xff byte inside the entropy-coded data
      continue
    }
    if (marker === 0xd9) return hasPixels && at === end
    inScan = false
    if (at + 2 > end) return false
    const length = view.getUint16(at)
    if (length < 2 || at + length > end) return false
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (channels || length < 8 || bytes[at + 2] !== 8) return false
      const height = view.getUint16(at + 3)
      const width = view.getUint16(at + 5)
      channels = bytes[at + 7]!
      if ((channels !== 1 && channels !== 3) || length !== 8 + 3 * channels) return false
      if (
        !width ||
        !height ||
        Math.max(width, height) > LONG_SIDE ||
        Math.min(width, height) > SHORT_SIDE
      ) {
        return false
      }
    } else if (marker === 0xda) {
      const components = bytes[at + 2] ?? 0
      if (!components || components > channels || length !== 6 + 2 * components) return false
      inScan = true
    } else if (
      !(marker >= 0xe0 && marker <= 0xef) && // APPn
      marker !== 0xfe &&
      marker !== 0xdb &&
      marker !== 0xc4 &&
      marker !== 0xdd // COM, DQT, DHT, DRI
    ) {
      return false
    }
    at += length
  }
  return false
}
