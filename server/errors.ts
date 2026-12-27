export class RoomError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** A single address or connection gets a small burst, followed by a steady refill. */
export class RateLimit {
  private available: number
  private last = Date.now()
  private readonly capacity: number
  private readonly perSecond: number

  constructor(capacity: number, perSecond: number) {
    this.capacity = this.available = capacity
    this.perSecond = perSecond
  }

  take(): boolean {
    const now = Date.now()
    this.available = Math.min(
      this.capacity,
      this.available + (Math.max(0, now - this.last) * this.perSecond) / 1000,
    )
    this.last = now
    if (this.available < 1) return false
    this.available--
    return true
  }
}
