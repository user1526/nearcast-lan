import { useLayoutEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Check, CircleAlert, Monitor, Smartphone, Tablet, X, type LucideIcon } from 'lucide-react'
import type { Member } from '../../shared/protocol.ts'
import type { ViewState } from '../controller.ts'

export function Brand() {
  return (
    <div className="brand">
      <img src="/mark.svg" alt="" width="38" height="38" />
      <span>邻享</span>
      <strong>Nearcast</strong>
    </div>
  )
}
export function DeviceIcon({ kind, size = 19 }: { kind: Member['kind']; size?: number }) {
  const Icon = kind === 'desktop' ? Monitor : kind === 'tablet' ? Tablet : Smartphone
  return <Icon size={size} />
}
export function Tool({
  label,
  icon: Icon,
  size = 17,
  ...props
}: { label: string; icon: LucideIcon; size?: number } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="tool" aria-label={label} title={label} {...props}>
      <Icon size={size} />
    </button>
  )
}
export function Toast({ toast }: { toast: ViewState['toast'] }) {
  return toast ? (
    <div className={'toast' + (toast.error ? ' error' : '')} role={toast.error ? 'alert' : 'status'}>
      {toast.error ? <CircleAlert size={18} /> : <Check size={18} />} {toast.message}
    </div>
  ) : null
}
export function Modal({
  title,
  close,
  children,
  toast,
}: {
  title: string
  close: () => void
  children: ReactNode
  toast?: ViewState['toast']
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const dialog = ref.current!
    const trigger = document.activeElement
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      aria-labelledby={id}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <div className="modal-body">
        <div className="row split">
          <h2 id={id}>{title}</h2>
          <Tool label="关闭" icon={X} onClick={close} />
        </div>
        {children}
        <Toast toast={toast} />
      </div>
    </dialog>
  )
}

export function LiveDot({ active = true }: { active?: boolean }) {
  return <i aria-hidden className={'live-dot' + (active ? '' : ' inactive')} />
}

export function Tags({ member, me, sharing }: { member: Member; me: boolean; sharing: boolean }) {
  return (
    <span className="row tags">
      {me && <span className="tag">本机</span>}
      {member.host && <span className="tag host">主机</span>}
      {sharing && <span className="tag live">共享中</span>}
    </span>
  )
}

export function Hint({
  children,
  icon: Icon = CircleAlert,
}: {
  children: ReactNode
  icon?: LucideIcon
}) {
  return (
    <div className="hint">
      <Icon size={16} />
      <div>{children}</div>
    </div>
  )
}
