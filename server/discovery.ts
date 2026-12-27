import { spawn, type ChildProcess } from 'node:child_process'

/** Only public connection metadata crosses this boundary. Never advertise a PIN or token. */
export interface Announcement {
  port: number
  tls: boolean
  version: number
}

export interface DiscoveryPublisher {
  publish(service: Announcement): () => void
}

export function bonjourArguments({ port, tls, version }: Announcement): string[] {
  return [
    '-R',
    'Nearcast ' + port,
    '_nearcast._tcp',
    'local.',
    String(port),
    'v=' + version,
    'tls=' + (tls ? '1' : '0'),
    'path=/',
  ]
}

/** Opt-in macOS registration. Failure leaves direct IP / QR access available. */
export class MacBonjour implements DiscoveryPublisher {
  private readonly launch: (args: string[]) => ChildProcess
  private readonly warn: (text: string) => void

  constructor(
    launch = (args: string[]): ChildProcess => spawn('/usr/bin/dns-sd', args, { stdio: 'ignore' }),
    warn = (text: string) => console.warn(text),
  ) {
    this.launch = launch
    this.warn = warn
  }
  publish(service: Announcement) {
    const child = this.launch(bonjourArguments(service))
    let stopped = false
    const failed = () => {
      if (!stopped) this.warn('Bonjour 注册已停止，仍可通过地址或二维码加入。')
      stopped = true
    }
    child.once('error', failed)
    child.once('exit', failed)
    return () => {
      if (stopped) return
      stopped = true
      child.kill('SIGTERM')
    }
  }
}
