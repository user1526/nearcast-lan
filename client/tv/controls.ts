import { putInput } from './navigation.ts'

type Focus = (target: HTMLElement | null | undefined) => void

export function pressPin(input: HTMLInputElement, key: string, focus: Focus) {
  const previous = input.value
  const value =
    key === '清空'
      ? ''
      : key === '删除'
        ? previous.slice(0, -1)
        : (previous.length === 6 ? '' : previous) + key
  putInput(input, value)
  if (value.length === 6)
    queueMicrotask(() => focus(input.form?.querySelector<HTMLButtonElement>('.primary:enabled')))
}

/** Buttons share the real pairing form's state, validation, error path and device-memory consent. */
export function mountPinPad(input: HTMLInputElement, focus: Focus) {
  const pad = document.createElement('section')
  pad.className = 'tv-pad'
  pad.setAttribute('aria-label', '配对码数字键盘')
  for (const key of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '清空', '0', '删除']) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = key
    button.onclick = () => pressPin(input, key, focus)
    pad.append(button)
  }
  input.closest('.entrance')?.append(pad)
  return pad
}

/** A remote can review the alternatives before committing a shared playback or channel setting. */
export function pickOption(select: HTMLSelectElement, focus: Focus) {
  const dialog = document.createElement('dialog')
  const title = document.createElement('h2')
  title.textContent =
    select.getAttribute('aria-label') || select.labels?.[0]?.firstChild?.textContent || '请选择'
  dialog.className = 'tv-options'
  dialog.setAttribute('aria-label', title.textContent)
  dialog.append(title)
  const dismiss = () => {
    dialog.close()
    dialog.remove()
    focus(select)
  }
  dialog.oncancel = (event) => {
    event.preventDefault()
    dismiss()
  }
  for (const option of select.options) {
    if (option.hidden || option.matches(':disabled')) continue
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = option.label
    button.setAttribute('aria-pressed', String(option.selected))
    button.onclick = () => {
      if (option.isConnected && !select.disabled && !option.matches(':disabled')) {
        select.selectedIndex = option.index
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }
      dismiss()
    }
    dialog.append(button)
  }
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.className = 'tv-cancel'
  cancel.textContent = '取消'
  cancel.onclick = dismiss
  dialog.append(cancel)
  document.body.append(dialog)
  dialog.showModal()
  focus(
    dialog.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
      dialog.querySelector('button'),
  )
  return dialog
}
