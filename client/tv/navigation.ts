/** The DOM is also the focus model. New room controls and dynamic playlists appear automatically. */
const controls =
  'button, a[href], input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable="true"]'

export type Direction = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

export function targets(root: ParentNode) {
  return Array.from(root.querySelectorAll<HTMLElement>(controls)).filter(
    (item) =>
      item.tabIndex >= 0 &&
      !item.matches(':disabled, [aria-disabled="true"]') &&
      item.getClientRects().length > 0 &&
      getComputedStyle(item).visibility === 'visible',
  )
}

export function selectedPage() {
  return document.querySelector<HTMLElement>('.sidebar .nav-item[aria-current="page"]')
}

export function layer() {
  return (
    document.querySelector<HTMLElement>('dialog.tv-options[open]') ??
    document.querySelector<HTMLElement>('dialog[open], .reconnect') ??
    document.fullscreenElement ??
    document.querySelector<HTMLElement>('.film-player.movie-large') ??
    document.querySelector<HTMLElement>('.video-box.stream-expanded') ??
    document.querySelector<HTMLElement>('.entrance, .workspace')
  )
}

export function landing(root: ParentNode) {
  // Skip the header's rename button on page entry, but leave it accessible via Up.
  const items = targets(root)
  for (const selector of [
    '.film-keep',
    '.tv-pad button',
    '.name-form input',
    '.reconnect .primary',
    '.screen-empty .primary',
    '.film-player .film-main',
    '.film-hero .film-primary',
    '.film-channels button[aria-pressed="true"]',
    '.video-tools [aria-label="切换全屏"]',
    '.audio-switch [aria-pressed="true"]',
    '.pair-goals [aria-pressed="true"]',
    '.history-filter [aria-pressed="true"]',
    '.feature',
  ]) {
    const preferred = items.find((item) => item.matches(selector))
    if (preferred) return preferred
  }
  return items.find((item) => !item.closest('header')) ?? items[0]
}

function locate(element: HTMLElement) {
  const { left, top, width, height } = element.getBoundingClientRect()
  return { element, left, right: left + width, x: left + width / 2, y: top + height / 2, height }
}

/** Navigate by visible rows, keeping vertical movement within a column where possible. */
export function neighbor(active: HTMLElement, direction: Direction, items: HTMLElement[]) {
  const source = locate(active)
  const horizontal = direction === 'ArrowRight' || direction === 'ArrowLeft'
  const sign = direction === 'ArrowRight' || direction === 'ArrowDown' ? 1 : -1
  const column = active.closest(
    '.stack, .pair-guide, .history-card, .pair-card, .composer, .tv-pad, .entry-card, .settings-card',
  )
  let best: HTMLElement | undefined
  let score = Infinity
  for (const item of items) {
    if (item === active) continue
    const point = locate(item)
    const horizontalGap = Math.max(source.left - point.right, point.left - source.right, 0)
    const dx = (point.x - source.x) * sign
    const dy = (point.y - source.y) * sign
    const sameRow = Math.abs(dy) < Math.min(point.height, source.height) * 0.55
    let cost: number
    if (horizontal) {
      if (dx <= 0 || (sign > 0 ? point.left < source.right - 2 : point.right > source.left + 2)) continue
      if (item.closest('header, .audio-switch') && !sameRow) continue
      // A lateral move can cross a gutter between panels, but never hop to another row
      // of the same keypad or list.
      if (!sameRow && (!column || column.contains(item) || Math.abs(dy) > innerHeight * 0.45)) continue
      cost = horizontalGap + Math.abs(dy) * 2 + (sameRow ? 0 : innerWidth)
    } else {
      if (dy <= 0 || sameRow) continue
      // Narrow WebViews stack the two panels vertically. A right-aligned
      // action (e.g. Join) in the next panel must still be the next row.
      const nextColumn = item.closest('.stack')
      const panelsStacked =
        column?.matches('.stack') &&
        nextColumn &&
        nextColumn !== column &&
        (!column.getClientRects().length ||
          (column.getBoundingClientRect().left < nextColumn.getBoundingClientRect().right &&
            column.getBoundingClientRect().right > nextColumn.getBoundingClientRect().left))
      const otherColumn = column && !column.contains(item) && horizontalGap > 0 && !panelsStacked
      cost = panelsStacked
        ? dy + Math.abs(dx) * 0.06
        : dy + Math.abs(dx) * 0.16 + horizontalGap * 0.35 + (otherColumn ? innerHeight * 0.45 : 0)
    }
    if (cost < score) {
      score = cost
      best = item
    }
  }
  return best
}

/** Set through the native setter so controlled inputs receive the same event as keyboard entry. */
export function putInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

export function stepRange(input: HTMLInputElement, direction: Direction) {
  const step = input.closest('.timeline') ? 5000 : Number(input.step) || 1
  const next = input.valueAsNumber + (direction === 'ArrowRight' ? step : -step)
  // The input itself clamps to min/max and snaps to the declared step.
  putInput(input, String(next))
}
