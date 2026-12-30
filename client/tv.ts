import { mountPinPad, pickOption, pressPin } from './tv/controls.ts'
import {
  landing,
  layer,
  neighbor,
  selectedPage,
  stepRange,
  targets,
  type Direction,
} from './tv/navigation.ts'
import { remoteZoom } from './tv/zoom.ts'

type Field = HTMLInputElement | HTMLTextAreaElement
const isText = (item: HTMLElement): item is Field =>
  item instanceof HTMLTextAreaElement ||
  (item instanceof HTMLInputElement &&
    ['text', 'search', 'url', 'number', 'password'].includes(item.type))

const directions = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
const current = () => (document.activeElement instanceof HTMLElement ? document.activeElement : null)
const expanded = () =>
  document.fullscreenElement ??
  document.querySelector('.video-box.stream-expanded, .film-player.movie-large')
let dispose: (() => void) | undefined

/** Called for the TV shell only. Keep the host's room components and all permission checks intact. */
export function installTV(): () => void {
  if (dispose) return dispose
  const html = document.documentElement
  html.classList.add('nearcast-tv')
  const guide = document.createElement('div')
  guide.className = 'tv-guide'
  guide.setAttribute('aria-hidden', 'true')
  const action = document.createElement('strong')
  const hint = document.createElement('span')
  guide.append(action, hint)
  document.body.append(guide)
  let pin: HTMLInputElement | null = null
  let pad: HTMLElement | undefined
  let zoom: ReturnType<typeof remoteZoom> | undefined
  let lastPage: HTMLElement | null = null
  let lastLayer: Element | null = null
  let picker: HTMLDialogElement | undefined
  let editing: Field | undefined
  let pendingSpeakers = false
  let frame = 0
  let hideTools = 0
  let restoreInputMode: (() => void) | undefined
  const inspected = new WeakSet<HTMLElement>()

  function describe() {
    const item = current()
    const label = item instanceof HTMLInputElement ? item.labels?.[0] : null
    action.textContent =
      item?.getAttribute('aria-label') ||
      item?.title ||
      label?.querySelector('strong')?.textContent ||
      (item !== pin ? label?.textContent?.trim() : null) ||
      (item?.matches('.text-preview') ? '查看文字' : item?.querySelector('h2')?.textContent) ||
      (isTextField(item) ? (item === pin ? '配对码' : '编辑文字') : item?.textContent?.trim()) ||
      '邻享电视'
    hint.textContent = zoom?.active
      ? '方向键移动画面 · 确定还原'
      : editing instanceof HTMLInputElement && editing.type === 'range'
        ? '左右调节 · 确定或返回完成'
        : editing
          ? '左右移动光标 · 确定完成'
          : item?.matches('input[type="range"]')
            ? '确定调节 · 上下切换'
            : isTextField(item) && item !== pin
              ? '确定编辑 · 方向键移动'
              : pin
                ? '方向键移动 · 确定输入 · 返回菜单'
                : item?.closest('.sidebar')
                  ? '上下切换 · 确定进入 · 返回菜单'
                  : '方向键移动 · 确定选择 · 返回导航'
  }

  function isTextField(item: HTMLElement | null): item is Field {
    return !!item && isText(item)
  }

  function wakeTools() {
    window.clearTimeout(hideTools)
    html.classList.remove('tv-idle')
    if (expanded()) hideTools = window.setTimeout(() => html.classList.add('tv-idle'), 3200)
  }

  function focus(target?: HTMLElement | null) {
    if (!target?.isConnected || target.matches(':disabled')) return
    restoreInputMode?.()
    if (isText(target) && editing !== target) {
      // Navigating through the composer must not open the IME. OK explicitly enters edit mode.
      const mode = target.getAttribute('inputmode')
      target.inputMode = 'none'
      restoreInputMode = () => {
        if (mode === null) target.removeAttribute('inputmode')
        else target.setAttribute('inputmode', mode)
        restoreInputMode = undefined
      }
    }
    target.focus({ preventScroll: true })
    const view = target.closest('.pair-steps label, .remember-device') ?? target
    view.scrollIntoView({
      block: view.clientHeight > innerHeight * 0.8 ? 'start' : 'nearest',
      inline: 'nearest',
    })
    describe()
  }

  function finishEdit() {
    const field = editing
    if (!field) return
    editing = undefined
    delete field.dataset.tvEdit
    if (isText(field)) field.blur()
    focus(field)
  }

  function beginEdit(field: Field) {
    editing = field
    field.dataset.tvEdit = ''
    if (isText(field)) {
      restoreInputMode?.()
      field.blur()
      field.focus()
      field.click()
    }
    describe()
  }

  function back() {
    if (zoom?.active) zoom.reset()
    else if (editing) finishEdit()
    else if (picker?.open) picker.querySelector<HTMLButtonElement>('.tv-cancel')?.click()
    else if (document.querySelector('dialog[open]'))
      document.querySelector<HTMLButtonElement>('dialog[open] [aria-label="关闭"]')?.click()
    else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    else if (expanded()) expanded()?.querySelector<HTMLButtonElement>('[aria-label="切换全屏"]')?.click()
    else if (!document.querySelector('.reconnect') && selectedPage() && !current()?.closest('.sidebar'))
      focus(selectedPage())
    else return false
    describe()
    return true
  }

  function speakers() {
    if (!selectedPage() || document.querySelector('.reconnect')) return false
    if (editing) finishEdit()
    if (picker?.open) back()
    if (document.querySelector('dialog[open]')) back()
    pendingSpeakers = true
    if (location.hash !== '#audio') location.hash = 'audio'
    schedule()
    return true
  }

  function enter(item: HTMLElement) {
    if (editing) finishEdit()
    else if (item === pin) focus(pad?.querySelector('button'))
    else if (item.matches('.sidebar .nav-item[aria-current="page"]')) {
      const page = layer()
      if (page) focus(landing(page))
    } else if (item instanceof HTMLSelectElement) picker = pickOption(item, focus)
    else if (isText(item) || (item instanceof HTMLInputElement && item.type === 'range')) beginEdit(item)
    else item.click()
    describe()
  }

  function move(item: HTMLElement, key: Direction) {
    const root = layer()
    if (!root) return
    if (zoom?.active) return zoom.pan(key)
    const vertical = key === 'ArrowDown' || key === 'ArrowUp'
    if (editing) {
      if (!vertical && editing instanceof HTMLInputElement && editing.type === 'range')
        return stepRange(editing, key)
      finishEdit()
    }
    const sidebar = item.closest('.sidebar')
    if (sidebar && root.matches('.workspace')) {
      if (vertical) {
        const links = targets(sidebar)
        focus(links[links.indexOf(item) + (key === 'ArrowUp' ? -1 : 1)])
      } else if (key === 'ArrowRight') {
        if (item.matches('.nav-item') && item.querySelector('span')) enter(item)
        else focus(landing(root))
      }
      return
    }
    // From either edge channel the nearest button by geometry can be in
    // the volume panel. Keep the channel choice and its action together.
    const receiver = item.closest('.film-join')
    if (receiver && item.matches('.film-channels button') && key === 'ArrowDown') {
      focus(receiver.querySelector<HTMLButtonElement>('.film-subscribe'))
      return
    }
    if (receiver && item.matches('.film-subscribe') && key === 'ArrowUp') {
      focus(receiver.querySelector<HTMLButtonElement>('.film-channels button[aria-pressed="true"]'))
      return
    }
    if (vertical && item.matches('.expanded .text-preview, [data-tv-readable]')) {
      // Scroll a long message or help panel before jumping past its unread portion.
      const rect = item.getBoundingClientRect()
      const bottom = innerHeight - guide.offsetHeight - 12
      const forward = key === 'ArrowDown'
      const remaining = forward ? rect.bottom - bottom : 12 - rect.top
      if (remaining > 1) {
        window.scrollBy(0, (forward ? 1 : -1) * Math.min(remaining, innerHeight * 0.65))
        return
      }
    }
    const next = neighbor(item, key, targets(root))
    if (next) focus(next)
    else if (key === 'ArrowLeft' && root.matches('.workspace')) focus(selectedPage())
  }

  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey)
      return
    const key = event.key
    const item = current()
    if (!item) return
    const cancel = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    wakeTools()
    const hiddenMovie = document.querySelector<HTMLElement>('.film-player.movie-large.movie-hidden')
    if (
      hiddenMovie &&
      (directions.includes(key) || key === 'Enter' || key === 'Accept' || event.keyCode === 23)
    ) {
      // The first remote action wakes the transport. Never activate an
      // invisible seek or full-screen control left focused before auto-hide.
      cancel()
      focus(hiddenMovie.querySelector<HTMLButtonElement>('.film-main'))
      return
    }
    if (editing && editing !== item) finishEdit()
    const typing = editing && isText(editing)
    if (key === 'Escape' || key === 'BrowserBack' || (key === 'Backspace' && !typing && !pin)) {
      if (!event.repeat && back()) cancel()
      return
    }
    if (pin && !typing && (/^[0-9]$/.test(key) || key === 'Backspace' || key === 'Delete')) {
      cancel()
      if (!event.repeat || key === 'Backspace') pressPin(pin, key.length === 1 ? key : '删除', focus)
    } else if (directions.includes(key)) {
      if (typing && (key === 'ArrowLeft' || key === 'ArrowRight')) return
      cancel()
      move(item, key as Direction)
    } else if (key === 'Enter' || key === 'Accept' || event.keyCode === 23) {
      cancel()
      if (!event.repeat) enter(item)
    }
  }

  function sync() {
    frame = 0
    const nextPin = document.querySelector<HTMLInputElement>('.entry-card input.pin')
    if (pin !== nextPin) {
      pad?.remove()
      pin = nextPin
      pad = pin ? mountPinPad(pin, focus) : undefined
      pin?.closest('.entrance')?.classList.add('tv-pairing')
      if (!pin) document.querySelector('.entrance')?.classList.remove('tv-pairing')
    }
    const box = document.querySelector<HTMLElement>('.video-box')
    const streamStarted = !!box && zoom?.box !== box
    if (zoom?.box !== (box ?? undefined)) {
      zoom?.dispose()
      zoom = box ? remoteZoom(box) : undefined
    }
    const root = layer()
    if (!root) return
    const page = selectedPage()
    html.classList.toggle('tv-room', !!page)
    const changed = page !== lastPage
    const entered = root !== lastLayer
    if (entered) {
      wakeTools()
      html.classList.toggle('tv-full', !!expanded())
    }
    if (root.matches('.workspace')) {
      for (const panel of root.querySelectorAll<HTMLElement>(
        '.detail-card, .settings-card, .steps, .storage, .members, #local-ble',
      )) {
        if (inspected.has(panel)) continue
        inspected.add(panel)
        if (!targets(panel).length) {
          panel.dataset.tvReadable = panel.getAttribute('tabindex') ?? ''
          panel.tabIndex = 0
        }
      }
    }
    const item = current()
    const usable =
      item &&
      item !== document.body &&
      item.isConnected &&
      !item.matches(':disabled') &&
      item.getClientRects().length &&
      (root.contains(item) || (root.matches('.workspace') && item.closest('.sidebar')))
    if (editing && (!editing.isConnected || editing !== item)) {
      delete editing.dataset.tvEdit
      editing = undefined
    }
    if (pendingSpeakers && root.querySelector('.audio-switch')) {
      pendingSpeakers = false
      const tab = Array.from(root.querySelectorAll<HTMLButtonElement>('.audio-switch button')).find(
        (button) => button.textContent?.includes('音箱组'),
      )
      if (tab) {
        tab.click()
        focus(tab)
      }
    } else if (page && changed && !lastPage) focus(page)
    else if (streamStarted && root.matches('.workspace') && !item?.closest('.sidebar') && !editing)
      focus(box.querySelector<HTMLButtonElement>('[aria-label="切换全屏"]'))
    else if (item?.matches('.entry-card button[aria-expanded="true"]'))
      root.querySelector('.entry-help')?.scrollIntoView({ block: 'nearest' })
    else if (changed || !usable || (entered && !root.matches('.workspace'))) focus(landing(root))
    else describe()
    lastPage = page
    lastLayer = root
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(sync)
  }

  const observer = new MutationObserver(schedule)
  observer.observe(document.getElementById('root') ?? document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['open', 'hidden', 'disabled', 'aria-current', 'class'],
  })
  const cinemaKey = (action: string) => {
    const player = document.querySelector<HTMLElement>('.cinema .film-player')
    if (!player || !player.getClientRects().length || document.querySelector('dialog[open],.reconnect'))
      return false
    const buttons: Record<string, string> = {
      toggle: '.film-main',
      play: '[aria-label="播放影片"]',
      pause: '[aria-label="暂停影片"]',
      forward: '[aria-label="前进 10 秒"]',
      backward: '[aria-label="后退 10 秒"]',
    }
    if (!Object.prototype.hasOwnProperty.call(buttons, action)) return false
    const button = player.querySelector<HTMLButtonElement>(buttons[action]!)
    if (button && !button.disabled) button.click()
    return true
  }
  const host = window as Window & {
    nearcastTV?: { back: typeof back; speakers: typeof speakers; cinemaKey: typeof cinemaKey }
  }
  host.nearcastTV = { back, speakers, cinemaKey }
  window.addEventListener('keydown', keydown, true)
  document.addEventListener('fullscreenchange', schedule)
  document.addEventListener('focusin', describe)
  sync()
  dispose = () => {
    observer.disconnect()
    cancelAnimationFrame(frame)
    window.clearTimeout(hideTools)
    window.removeEventListener('keydown', keydown, true)
    document.removeEventListener('fullscreenchange', schedule)
    document.removeEventListener('focusin', describe)
    delete host.nearcastTV
    if (editing) delete editing.dataset.tvEdit
    restoreInputMode?.()
    for (const panel of document.querySelectorAll<HTMLElement>('[data-tv-readable]')) {
      if (panel.dataset.tvReadable) panel.setAttribute('tabindex', panel.dataset.tvReadable)
      else panel.removeAttribute('tabindex')
      delete panel.dataset.tvReadable
    }
    html.classList.remove('nearcast-tv', 'tv-full', 'tv-idle', 'tv-room')
    document.querySelector('.tv-pairing')?.classList.remove('tv-pairing')
    pad?.remove()
    picker?.remove()
    zoom?.dispose()
    guide.remove()
    dispose = undefined
  }
  return dispose
}
