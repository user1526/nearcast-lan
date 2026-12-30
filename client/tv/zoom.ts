import type { Direction } from './navigation.ts'

/** A local magnifier works for video, buffered frames and relay images without touching the stream. */
export function remoteZoom(box: HTMLElement) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'tool tv-zoom'
  const caption = document.createElement('span')
  caption.className = 'tv-zoom-tip'
  caption.textContent = '方向键移动画面 · 确定或返回还原'
  box.querySelector('.video-tools')?.prepend(button)
  box.append(caption)
  let x = 0
  let y = 0
  let active = false
  function reset() {
    active = false
    x = y = 0
    box.style.removeProperty('--tv-zoom')
    box.removeAttribute('data-tv-zoom')
    button.setAttribute('aria-label', '放大画面')
    button.textContent = '2×'
  }
  function pan(key?: Direction) {
    const media = box.querySelector('video, img')
    if (!(media instanceof HTMLVideoElement || media instanceof HTMLImageElement)) return
    const w = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth
    const h = media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight
    if (!w || !h) return
    const fit = Math.min(box.clientWidth / w, box.clientHeight / h)
    const boundX = Math.max(0, w * fit - box.clientWidth / 2)
    const boundY = Math.max(0, h * fit - box.clientHeight / 2)
    const step = Math.max(16, box.clientHeight / 9)
    if (key === 'ArrowRight') x -= step
    if (key === 'ArrowLeft') x += step
    if (key === 'ArrowUp') y += step
    if (key === 'ArrowDown') y -= step
    x = Math.max(-boundX, Math.min(boundX, x))
    y = Math.max(-boundY, Math.min(boundY, y))
    active = true
    box.dataset.tvZoom = ''
    box.style.setProperty('--tv-zoom', 'translate3d(' + x + 'px,' + y + 'px,0) scale(2)')
    button.setAttribute('aria-label', '还原画面')
    button.textContent = '1×'
  }
  reset()
  button.onclick = () => (active ? reset() : pan())
  return {
    box,
    button,
    get active() {
      return active
    },
    pan,
    reset,
    dispose() {
      reset()
      caption.remove()
      button.remove()
    },
  }
}
