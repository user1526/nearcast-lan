export interface ClockStats {
  rttMs: number | null
  offsetMs: number
  samples: number
}

type Sample = { localMs: number; rttMs: number; offsetMs: number }

// An epoch-sized timestamp with monotonic deltas, also used by our ping sender.
function localNow(): number {
  return performance.timeOrigin + performance.now()
}

/**
 * Estimates server time from four timestamps. Prefer the middle offset among
 * recent, low-latency round trips over the most recent (possibly queued) reply.
 */
export class RoomClock {
  private readonly local: () => number
  private samples: Sample[] = []
  private offsetMs = 0
  private rttMs: number | null = null
  private readonly listeners = new Set<() => void>()

  constructor(local: () => number = localNow) {
    this.local = local
  }

  now(): number {
    return this.local() + this.offsetMs
  }

  /** Sample the native wall clock between two monotonic readings. A task switch
   * between Date.now() and performance.now() must not move an entire PCM batch. */
  nativeTime() {
    let before = this.local()
    for (let attempt = 0; ; attempt++) {
      const wall = Date.now()
      const after = this.local()
      if (after - before <= 1 || attempt === 3) {
        const now = (before + after) / 2 + this.offsetMs
        return { wall, now, offset: wall - now }
      }
      before = after
    }
  }

  observe(sentAt: number, receivedAtServer: number, sentAtServer: number, receivedAt: number): void {
    if (![sentAt, receivedAtServer, sentAtServer, receivedAt].every(Number.isFinite)) return
    const elapsed = receivedAt - sentAt
    const processing = sentAtServer - receivedAtServer
    // Date.now on the server may round the duration by a millisecond.
    if (elapsed < 0 || elapsed > 10_000 || processing < 0 || processing > elapsed + 1) return
    const rttMs = Math.max(0, elapsed - processing)
    const offsetMs = (receivedAtServer - sentAt + (sentAtServer - receivedAt)) / 2
    if (!Number.isFinite(offsetMs)) return

    const previous = this.samples[this.samples.length - 1]
    if (previous && previous.localMs > receivedAt) return
    // Two clean, agreeing samples can recover from a system sleep or clock step
    // even if low-latency measurements from the old epoch are still cached.
    const jump = Math.abs(offsetMs - this.offsetMs)
    if (
      previous &&
      jump >= 25 &&
      Math.abs(offsetMs - previous.offsetMs) < Math.min(20, jump / 5) &&
      Math.max(rttMs, previous.rttMs) < Math.min(100, jump / 2)
    ) {
      this.samples = [previous]
    }
    this.samples = this.samples.filter((sample) => receivedAt - sample.localMs < 30_000).slice(-11)
    this.samples.push({ localMs: receivedAt, rttMs, offsetMs })
    const ranked = [...this.samples].sort((a, b) => a.rttMs - b.rttMs || b.localMs - a.localMs)
    this.rttMs = ranked[0]!.rttMs
    const cutoff = this.rttMs + Math.max(3, this.rttMs / 2)
    const offsets = ranked
      .slice(0, 5)
      .filter((sample) => sample.rttMs <= cutoff)
      .map((sample) => sample.offsetMs)
      .sort((a, b) => a - b)
    const middle = Math.floor(offsets.length / 2)
    const oldOffset = this.offsetMs
    this.offsetMs = offsets.length % 2 ? offsets[middle]! : (offsets[middle - 1]! + offsets[middle]!) / 2
    if (this.samples.length === 1 || Math.abs(oldOffset - this.offsetMs) >= 5) {
      for (const listener of this.listeners) listener()
    }
  }

  stats(): ClockStats {
    return { rttMs: this.rttMs, offsetMs: this.offsetMs, samples: this.samples.length }
  }

  reset(): void {
    this.samples = []
    this.rttMs = null
    this.offsetMs = 0
  }

  /** Wake queued playback when a first measurement or a large correction arrives. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}
