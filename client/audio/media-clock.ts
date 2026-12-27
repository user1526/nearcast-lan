/** Some versions of AVFoundation freeze currentTime during the first
 * second even though Web Audio is still rendering. Recognise only a
 * bounded plateau witnessed between two stretches of a moving clock.
 * A waiting event or a long gap in observations invalidates the sample. */
export class MediaCursor {
  private first?: number
  private last?: { at: number; position: number }
  private plateau = 0
  private bias = 0
  private sampled = false

  observe(at: number, position: number): void {
    if (this.sampled || at < 0 || position <= 0) return
    const previous = this.last
    this.last = { at, position }
    const difference = position - at
    if (!previous) {
      if (at > 500) this.cancel()
      else this.first = difference
      return
    }
    const elapsed = at - previous.at
    const progress = position - previous.position
    if (elapsed > 160 || progress < -5 || at > 1400) return this.cancel()
    if (elapsed < 25) return
    if (progress < 5) {
      this.plateau += elapsed
    } else if (this.plateau >= 90 && Math.abs(progress - elapsed) < 15) {
      const gap = (this.first ?? difference) - difference
      if (gap >= 100 && gap <= 450 && gap >= this.plateau - 35 && gap <= this.plateau + 170)
        this.bias = gap
      this.sampled = true
    } else if (!this.plateau && Math.abs(progress - elapsed) < 15) {
      this.first = difference
    }
  }

  cancel(): void {
    this.sampled = true
    this.bias = 0
  }
  get done(): boolean {
    return this.sampled
  }
  corrected(raw: number, expected: number): number {
    if (this.bias && Math.abs(raw - expected) < 60) this.cancel()
    return raw + this.bias
  }
}
