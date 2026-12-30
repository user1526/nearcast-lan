// On Android the foreground audio service can still need the room transport
// after the window has disappeared. Video, gestures and display wake locks
// always follow the actual Activity as well as the document's own lifecycle.
let windowHidden = false
const listeners = new Set<() => void>()

export function roomHidden(): boolean {
  return windowHidden || (typeof document !== 'undefined' && !!document.hidden)
}

export function roomWindow(visible: boolean) {
  if (windowHidden === !visible) return
  windowHidden = !visible
  for (const notify of listeners) notify()
}

export function observeVisibility(change: () => void) {
  let previous = roomHidden()
  const check = () => {
    const hidden = roomHidden()
    if (hidden === previous) return
    previous = hidden
    change()
  }
  listeners.add(check)
  document.addEventListener('visibilitychange', check)
  return () => {
    listeners.delete(check)
    document.removeEventListener('visibilitychange', check)
  }
}

/** Keep display clocks out of hidden Android WebViews without interrupting
 * audio scheduling, transport heartbeats or media-session controls. */
export function visibleInterval(tick: () => void, interval: number) {
  let timer: ReturnType<typeof setInterval> | undefined
  const refresh = () => {
    clearInterval(timer)
    if (!roomHidden()) {
      tick()
      timer = setInterval(tick, interval)
    }
  }
  const stop = observeVisibility(refresh)
  refresh()
  return () => {
    clearInterval(timer)
    stop()
  }
}
