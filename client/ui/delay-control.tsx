import { useId, useEffect, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { adjustedMs, COARSE_MS, FINE_MS } from '../../shared/timing.ts'
import { centers, type Center } from '../../shared/monitor.ts'
import { Tool } from './parts.tsx'
import './delay-control.css'

interface DelayProps {
  label: string
  value: number
  min?: number
  max: number
  disabled?: boolean
  precise?: boolean
  commitOnRelease?: boolean
  onChange: (ms: number) => void
}

export function WindowChoice({
  center,
  onChange,
  label = '缓冲范围',
}: {
  center: Center
  onChange: (center: Center) => void
  label?: string
}) {
  return (
    <div className="time-window" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="time-presets">
        {centers.map((n) => (
          <button type="button" key={n} aria-pressed={center === n} onClick={() => onChange(n)}>
            ±{n / 1000} 秒
          </button>
        ))}
      </div>
    </div>
  )
}

/** Controlled by the owning page. Never share state or storage between instances. */
export function DelayControl({
  label,
  value,
  min = 0,
  max,
  disabled,
  onChange,
  precise,
  commitOnRelease,
}: DelayProps) {
  const id = useId()
  const [preview, show] = useState<number>()
  const draft = useRef<number | undefined>(undefined)
  const dragging = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const commit = () => {
    dragging.current = false
    clearTimeout(timer.current)
    const next = draft.current
    draft.current = undefined
    show(undefined)
    if (next !== undefined && !disabled) onChange(next)
  }
  const displayed = preview ?? value
  const display = (min < 0 && displayed > 0 ? '+' : '') + displayed
  return (
    <div className="delay-control">
      <div className="delay-row">
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={precise ? 1 : FINE_MS}
          disabled={disabled}
          aria-valuetext={display + ' 毫秒'}
          value={displayed}
          onPointerDown={
            commitOnRelease
              ? () => {
                  dragging.current = true
                }
              : undefined
          }
          onPointerUp={commitOnRelease ? commit : undefined}
          onPointerCancel={commitOnRelease ? commit : undefined}
          onBlur={commitOnRelease ? commit : undefined}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber
            if (!commitOnRelease) {
              onChange(next)
              return
            }
            draft.current = next
            show(next)
            clearTimeout(timer.current)
            if (!dragging.current) timer.current = setTimeout(commit, 200)
          }}
        />
        <output htmlFor={id}>{display} ms</output>
        <Tool
          label={label + '归零'}
          icon={RotateCcw}
          size={15}
          disabled={disabled || !value}
          onClick={() => onChange(0)}
        />
        <div className="delay-steps">
          {[-COARSE_MS, -FINE_MS, FINE_MS, COARSE_MS].map((step) => {
            const text = (step < 0 ? '−' : '+') + (Math.abs(step) === COARSE_MS ? '1s' : FINE_MS + 'ms')
            const next = precise
              ? Math.max(min, Math.min(max, value + step))
              : adjustedMs(value + step, max, min)
            return (
              <button
                key={step}
                type="button"
                className="timing-step"
                aria-label={label + ' ' + text}
                aria-controls={id}
                disabled={disabled || next === value}
                onClick={() => onChange(next)}
              >
                {text}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
