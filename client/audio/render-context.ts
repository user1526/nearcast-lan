import { LIVE_RATE } from '../../shared/live.ts'

/** Keep the room at 48 kHz even on 96/192 kHz outputs. Resample at the
 * destination instead of running all queues, effects and taps at device rate.
 * Some embedded browsers only support their hardware's default sample rate. */
export function renderContext(
  create: (options: AudioContextOptions) => AudioContext = (options) => new AudioContext(options),
) {
  try {
    return create({ latencyHint: 'interactive', sampleRate: LIVE_RATE })
  } catch (error) {
    if (!(error instanceof Error) || !['NotSupportedError', 'TypeError'].includes(error.name))
      throw error
    return create({ latencyHint: 'interactive' })
  }
}
