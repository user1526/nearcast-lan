/** Older mobile WebViews implement AbortController without all AbortSignal helpers. */
export function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('操作已取消', 'AbortError')
}

export function requestDeadline(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const ctrl = new AbortController()
  setTimeout(() => ctrl.abort(new DOMException('操作超时', 'TimeoutError')), ms)
  return ctrl.signal
}
