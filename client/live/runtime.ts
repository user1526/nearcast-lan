export interface LivePlatform {
  canCapture(): boolean
  requestDisplay(options: DisplayMediaStreamOptions): Promise<MediaStream>
  createContext(options: AudioContextOptions): AudioContext
  audioOnly(track: MediaStreamTrack): MediaStream
  createProcessor(
    context: AudioContext,
    name: string,
    options: AudioWorkletNodeOptions,
  ): AudioWorkletNode
}

export const browserLivePlatform: LivePlatform = {
  canCapture: () =>
    !!globalThis.isSecureContext &&
    typeof globalThis.crypto?.randomUUID === 'function' &&
    typeof globalThis.navigator?.mediaDevices?.getDisplayMedia === 'function' &&
    typeof AudioContext === 'function' &&
    'audioWorklet' in AudioContext.prototype &&
    typeof AudioWorkletNode === 'function',
  requestDisplay: (options) => navigator.mediaDevices.getDisplayMedia(options),
  createContext: (options) => new AudioContext(options),
  audioOnly: (track) => new MediaStream([track]),
  createProcessor: (context, name, options) => new AudioWorkletNode(context, name, options),
}

// Browser permission prompts cannot be closed programmatically. Detach a
// canceled caller immediately, then let the picker release any late tracks.
export function waitFor<T>(task: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => finish(() => reject(signal.reason))
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      settle()
    }
    const timer = timeoutMs
      ? setTimeout(() => finish(() => reject(new Error('启动实时声音超时，请重新点击。'))), timeoutMs)
      : undefined
    signal.addEventListener('abort', abort, { once: true })
    task.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    )
    if (signal.aborted) abort()
  })
}

export function closeContext(context?: AudioContext): void {
  if (!context) return
  context.onstatechange = null
  if (context.state !== 'closed') void context.close().catch(() => {})
}
