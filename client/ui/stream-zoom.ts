import { useLayoutEffect, useRef, useState } from 'react'
import { ScreenZoom } from '../links/zoom.ts'
import { observeVisibility } from '../visibility.ts'

/** Only the transparent hit area receives gestures. Tools and the page remain native. */
export function useScreenZoom(watching: boolean) {
  const area = useRef<HTMLDivElement>(null)
  const reset = useRef<() => void>(undefined)
  const [zoomed, setZoomed] = useState(false)

  useLayoutEffect(() => {
    const target = area.current
    const player = target?.parentElement
    const media = player?.querySelector('video, img')
    if (
      !watching ||
      !target ||
      !player ||
      !(media instanceof HTMLVideoElement || media instanceof HTMLImageElement)
    )
      return
    const zoom = new ScreenZoom()
    const controller = new AbortController()
    const { signal } = controller
    let magnified = false
    const paint = () => {
      const { x, y, scale } = zoom.view
      const active = scale > 1
      if (active)
        player.style.setProperty(
          '--stream-transform',
          'translate3d(' + x + 'px,' + y + 'px,0) scale(' + scale + ')',
        )
      else player.style.removeProperty('--stream-transform')
      if (active !== magnified) {
        magnified = active
        setZoomed(active)
      }
    }
    const measure = () => {
      const { width, height } = target.getBoundingClientRect()
      if (media instanceof HTMLVideoElement)
        zoom.resize(width, height, media.videoWidth, media.videoHeight)
      else zoom.resize(width, height, media.naturalWidth, media.naturalHeight)
      paint()
    }
    const position = (event: PointerEvent) => {
      const bounds = target.getBoundingClientRect()
      return {
        x: event.clientX - bounds.left - bounds.width / 2,
        y: event.clientY - bounds.top - bounds.height / 2,
      }
    }

    target.addEventListener(
      'pointerdown',
      (event) => {
        if (event.button !== 0 || !zoom.begin(event.pointerId, position(event), event.timeStamp)) return
        if (target.hasPointerCapture?.(event.pointerId)) return
        try {
          target.setPointerCapture?.(event.pointerId)
        } catch {
          zoom.cancel(event.pointerId)
        }
      },
      { signal },
    )
    target.addEventListener(
      'pointermove',
      (event) => {
        if (!event.buttons && event.pointerType === 'mouse') return
        zoom.move(event.pointerId, position(event))
        paint()
      },
      { signal },
    )
    target.addEventListener(
      'pointerup',
      (event) => {
        zoom.end(event.pointerId, position(event), event.timeStamp)
        paint()
      },
      { signal },
    )
    for (const name of ['pointercancel', 'lostpointercapture'] as const)
      target.addEventListener(name, (event) => zoom.cancel(event.pointerId), { signal })
    // Older WebKit versions may additionally dispatch their own pinch events.
    for (const name of ['gesturestart', 'gesturechange', 'gestureend'])
      target.addEventListener(name, (event) => event.preventDefault(), { signal, passive: false })
    const interrupt = () => zoom.cancel()
    const unwatch = observeVisibility(interrupt)
    window.addEventListener('blur', interrupt, { signal })
    const resize = () => {
      interrupt()
      measure()
    }
    document.addEventListener('fullscreenchange', resize, { signal })
    window.addEventListener('resize', resize, { signal })
    for (const name of ['load', 'loadedmetadata', 'resize'])
      media.addEventListener(name, measure, { signal })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null
    observer?.observe(target)
    measure()
    reset.current = () => {
      zoom.reset()
      paint()
    }
    return () => {
      observer?.disconnect()
      unwatch()
      controller.abort()
      player.style.removeProperty('--stream-transform')
      reset.current = undefined
    }
  }, [watching])

  return { area, zoomed, reset: () => reset.current?.() }
}
