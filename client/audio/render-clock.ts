/**
 * Large Web Audio render bursts can shift currentTime for one output cycle
 * when an Android WebView goes into the background. Avoid clearing scheduled
 * audio for a single observation. Each stream keeps its own confirmation.
 */
export class RenderClockGuard {
  private readonly floorMs: number
  private readonly factor: number
  private direction = 0
  private since = 0

  constructor(floorMs: number, factor: number) {
    this.floorMs = floorMs
    this.factor = factor
  }

  reset() {
    this.direction = 0
  }

  jumped(errorMs: number, nowMs: number, baseLatency: number) {
    const burst = Number.isFinite(baseLatency) && baseLatency > 0 ? baseLatency * 1000 : 0
    const threshold = Math.max(this.floorMs, Math.min(300, burst * this.factor))
    const distance = Math.abs(errorMs)
    const direction = Math.sign(errorMs)
    const pending = this.direction !== 0 && this.direction === direction && nowMs >= this.since
    // Once outside the normal window, a return within one burst cancels the
    // observation. A sustained error is confirmed even between burst edges.
    if (distance <= (pending ? Math.min(burst, threshold) : threshold)) {
      this.reset()
      return false
    }
    if (burst < 40 || distance > Math.min(300, 3 * burst)) {
      this.reset()
      return true
    }
    if (!pending) {
      this.direction = direction
      this.since = nowMs
      return false
    }
    if (nowMs - this.since < Math.min(120, burst)) return false
    this.reset()
    return true
  }
}
