/** Coordinates use CSS pixels relative to the centre of the untransformed player. */
interface Point {
  x: number
  y: number
}
interface View extends Point {
  scale: number
}
interface Tap extends Point {
  at: number
}

const original: Readonly<View> = { scale: 1, x: 0, y: 0 }
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y)
const between = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

/**
 * Absolute anchors avoid accumulating drift as the two fingers move in separate
 * events. Resize and pointer-count changes each begin a new coordinate space.
 */
export class ScreenZoom {
  readonly #points = new Map<number, Point>()
  #view = original
  #width = 0
  #height = 0
  #start?: { centre: Point; gap: number; view: View }
  #tap?: Tap
  #lastTap?: Tap

  get view() {
    return this.#view
  }

  resize(width: number, height: number, sourceWidth: number, sourceHeight: number) {
    if (!(width > 0 && height > 0)) return
    if (sourceWidth > 0 && sourceHeight > 0) {
      const fit = Math.min(width / sourceWidth, height / sourceHeight)
      width = sourceWidth * fit
      height = sourceHeight * fit
    }
    if (width === this.#width && height === this.#height) return
    // Keep the same point of the source under the centre after rotation.
    const { scale, x, y } = this.#view
    const rx = this.#width ? x / this.#width : 0
    const ry = this.#height ? y / this.#height : 0
    this.#width = width
    this.#height = height
    this.cancel()
    this.#place(scale, rx * width, ry * height)
  }

  #place(scale: number, x: number, y: number) {
    if (scale <= 1) {
      this.#view = original
      return
    }
    // Even a portrait frame in a landscape player must cover its original
    // fitted area. This still allows anchoring at either edge of that frame.
    const bound = (value: number, size: number) => {
      const limit = ((scale - 1) * size) / 2
      return Math.min(limit, Math.max(-limit, value))
    }
    this.#view = { scale, x: bound(x, this.#width), y: bound(y, this.#height) }
  }

  #rebase() {
    const [a, b] = this.#points.values()
    this.#start = a
      ? { centre: b ? between(a, b) : a, gap: b ? distance(a, b) : 0, view: this.#view }
      : undefined
  }

  begin(id: number, point: Point, at: number) {
    if (this.#points.size >= 2 || this.#points.has(id)) return false
    this.#points.set(id, point)
    if (this.#points.size === 1) this.#tap = { ...point, at }
    else this.#tap = this.#lastTap = undefined
    this.#rebase()
    return true
  }

  move(id: number, point: Point) {
    const start = this.#start
    if (!start || !this.#points.has(id)) return
    this.#points.set(id, point)
    if (this.#tap && distance(point, this.#tap) > 10) this.#tap = this.#lastTap = undefined
    const [a, b] = this.#points.values()
    if (!a) return
    const { view, centre, gap } = start
    const focus = b ? between(a, b) : a
    if (b && gap < 1) {
      this.#rebase()
      return
    }
    const scale = b ? Math.max(1, Math.min(6, (view.scale * distance(a, b)) / gap)) : view.scale
    const factor = scale / view.scale
    // The source pixel under the initial midpoint follows the current midpoint.
    this.#place(scale, focus.x - (centre.x - view.x) * factor, focus.y - (centre.y - view.y) * factor)
  }

  end(id: number, point: Point, at: number) {
    if (!this.#points.has(id)) return
    this.move(id, point)
    this.#points.delete(id)
    this.#rebase()
    const tap = this.#tap
    this.#tap = undefined
    if (!tap || at - tap.at > 350) return
    const last = this.#lastTap
    if (last && at - last.at <= 340 && distance(last, point) <= 26) {
      this.#lastTap = undefined
      if (this.#view.scale > 1) this.reset()
      else this.#place(2.5, -1.5 * point.x, -1.5 * point.y)
    } else {
      this.#lastTap = { ...point, at }
    }
  }

  cancel(id?: number) {
    // A normal pointerup is followed by lostpointercapture for that same id.
    if (id !== undefined && !this.#points.has(id)) return
    this.#points.clear()
    this.#tap = this.#lastTap = this.#start = undefined
  }

  reset() {
    this.cancel()
    this.#view = original
  }
}
