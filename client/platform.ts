import type { BluetoothAdapter, BluetoothPeer, CaptureSource } from '../shared/media.ts'
import { type TransferPort, httpTransfer } from './api.ts'
import {
  SyncPlayer,
  probeAudioDuration,
  probeStreamDuration,
  type AudioOutputAdapter,
  type PlayerOptions,
} from './audio/index.ts'
import {
  WebBluetoothAdapter,
  ScreenLink,
  FrameRelay,
  type ScreenOptions,
  type RelayOptions,
} from './links/index.ts'

// Only these public operations are required. A native implementation need not inherit a browser class.
export type AudioRenderer = Pick<
  SyncPlayer,
  | 'sync'
  | 'enable'
  | 'disable'
  | 'suspend'
  | 'reset'
  | 'dispose'
  | 'setVolume'
  | 'setDelay'
  | 'supportsOutputSelection'
  | 'selectOutput'
  | 'useDefaultOutput'
> & { retryPreload?(): void; wake?(): void }
export type ScreenSession = Pick<
  ScreenLink,
  'start' | 'watch' | 'receive' | 'removePeer' | 'stop' | 'dispose' | 'canCapture' | 'canWatch'
>
export type ScreenRelay = Pick<FrameRelay, 'publish' | 'watch' | 'stop' | 'dispose'> & {
  present?: (id: string, still: Blob) => void
  setDelay?: (ms: number) => void
}

export interface MediaFactories {
  createPlayer: (options: PlayerOptions) => AudioRenderer
  createScreen: (options: ScreenOptions) => ScreenSession
  createRelay: (options: RelayOptions) => ScreenRelay
  probeDuration: typeof probeAudioDuration
  probeStreamDuration: typeof probeStreamDuration
}
/** The three original ports are sufficient. Additional media factories override browser defaults. */
export interface Platform extends Partial<MediaFactories> {
  files: TransferPort
  socket: () => WebSocket
  bluetooth: (onChange: (peer: BluetoothPeer | null) => void) => BluetoothAdapter
  capture?: CaptureSource
  output?: AudioOutputAdapter
  audioContext?: () => AudioContext
}

export const browserPlatform: Platform & MediaFactories = {
  files: httpTransfer,
  socket: () => {
    const url = new URL('/ws', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    return new WebSocket(url)
  },
  bluetooth: (onChange) => new WebBluetoothAdapter(onChange),
  createPlayer: (options) => new SyncPlayer(options),
  createScreen: (options) => new ScreenLink(options),
  createRelay: (options) => new FrameRelay(options),
  probeDuration: probeAudioDuration,
  probeStreamDuration,
}
