import type { BoardItem, Command } from '../shared/protocol.ts'

/** A single in-memory composer shared by Overview and History. Never store clipboard content on disk. */
export class TextDraft {
  private listeners = new Set<() => void>()
  private state = { text: '', sending: false }
  private pending?: { known: Set<string>; timer: number }

  snapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private update(text: string, sending: boolean) {
    this.state = { text, sending }
    for (const listener of this.listeners) listener()
  }
  edit(text: string) {
    if (!this.pending) this.update(text, false)
  }
  submit(items: BoardItem[], send: (command: Command) => boolean, onTimeout: () => void) {
    const text = this.state.text.trim()
    if (!text || this.pending || !send({ type: 'board.post', text })) return
    this.pending = {
      known: new Set(items.map((item) => item.id)),
      timer: window.setTimeout(() => {
        this.release()
        onTimeout()
      }, 8000),
    }
    this.update(this.state.text, true)
  }
  /** One outstanding post per session. Existing copies or another member's identical post cannot confirm it. */
  observe(items: BoardItem[], authorId: string) {
    const pending = this.pending
    if (!pending) return
    const text = this.state.text.trim()
    if (
      items.some(
        (item) =>
          item.kind === 'text' &&
          item.authorId === authorId &&
          item.text === text &&
          !pending.known.has(item.id),
      )
    )
      this.reset()
  }
  release() {
    if (!this.pending) return
    clearTimeout(this.pending.timer)
    this.pending = undefined
    this.update(this.state.text, false)
  }
  reset() {
    clearTimeout(this.pending?.timer)
    this.pending = undefined
    this.update('', false)
  }
}
