import React, { useCallback, useEffect, useRef } from 'react'
import { clamp } from '../../shared/musicTheory'

export interface DialProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  defaultValue: number
  formatValue: (value: number) => string
  onChange: (value: number) => void
  onDragStart?: () => void
  onDragEnd?: () => void
  disabled?: boolean
  dimmed?: boolean
  size?: number
  bipolar?: boolean
  hideLabel?: boolean
  hideValue?: boolean
  testId?: string
  ariaLabel?: string
}

const MIN_ANGLE_DEG = -135
const MAX_ANGLE_DEG = 135
const FULL_SWEEP_PX = 150
const FINE_MULTIPLIER = 5
const TICK_COUNT = 11

function snapValue(val: number, min: number, max: number, step?: number): number {
  const clamped = clamp(val, min, max)
  if (!step || step <= 0) return clamped
  const snapped = Math.round((clamped - min) / step) * step + min
  return clamp(Number(snapped.toFixed(6)), min, max)
}

export const Dial: React.FC<DialProps> = ({
  label,
  value,
  min,
  max,
  step,
  defaultValue,
  formatValue,
  onChange,
  onDragStart,
  onDragEnd,
  disabled = false,
  dimmed = false,
  size = 44,
  bipolar = false,
  hideLabel = false,
  hideValue = false,
  testId,
  ariaLabel,
}) => {
  const dragStateRef = useRef<{
    active: boolean
    pointerId: number
    lastY: number
    currentValue: number
  } | null>(null)
  const onDragEndRef = useRef(onDragEnd)
  onDragEndRef.current = onDragEnd

  const endActiveDrag = useCallback(() => {
    if (!dragStateRef.current?.active) return
    dragStateRef.current = null
    onDragEndRef.current?.()
  }, [])

  useEffect(() => {
    window.addEventListener('blur', endActiveDrag)
    return () => {
      window.removeEventListener('blur', endActiveDrag)
      endActiveDrag()
    }
  }, [endActiveDrag])

  const range = Math.max(1e-9, max - min)
  const norm = clamp((value - min) / range, 0, 1)
  const angleDeg = MIN_ANGLE_DEG + norm * (MAX_ANGLE_DEG - MIN_ANGLE_DEG)

  const handleReset = useCallback(() => {
    if (disabled) return
    onDragStart?.()
    onChange(snapValue(defaultValue, min, max, step))
    onDragEnd?.()
  }, [disabled, onDragStart, onChange, onDragEnd, defaultValue, min, max, step])

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || e.button !== 0) return
      if (e.altKey) {
        e.preventDefault()
        handleReset()
        return
      }
      e.preventDefault()
      e.currentTarget.focus()
      e.currentTarget.setPointerCapture(e.pointerId)
      dragStateRef.current = {
        active: true,
        pointerId: e.pointerId,
        lastY: e.clientY,
        currentValue: value,
      }
      onDragStart?.()
    },
    [disabled, handleReset, value, onDragStart],
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current
      if (!drag || !drag.active || drag.pointerId !== e.pointerId) return
      const dy = drag.lastY - e.clientY
      drag.lastY = e.clientY
      const divisor = e.shiftKey ? FULL_SWEEP_PX * FINE_MULTIPLIER : FULL_SWEEP_PX
      drag.currentValue = clamp(drag.currentValue + (dy / divisor) * range, min, max)
      const next = snapValue(drag.currentValue, min, max, step)
      if (next !== value) {
        onChange(next)
      }
    },
    [range, min, max, step, value, onChange],
  )

  const finishDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current
      if (!drag || !drag.active || drag.pointerId !== e.pointerId) return
      dragStateRef.current = null
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
      onDragEndRef.current?.()
    },
    [],
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled) return
      const coarseStep = step ? Math.max(step, range / 50) : range / 50
      const fineStep = step ?? range / 200
      const deltaStep = e.shiftKey ? fineStep : coarseStep

      let next: number | null = null
      switch (e.key) {
        case 'ArrowUp':
        case 'ArrowRight':
          next = snapValue(value + deltaStep, min, max, step)
          break
        case 'ArrowDown':
        case 'ArrowLeft':
          next = snapValue(value - deltaStep, min, max, step)
          break
        case 'PageUp':
          next = snapValue(value + range * 0.1, min, max, step)
          break
        case 'PageDown':
          next = snapValue(value - range * 0.1, min, max, step)
          break
        case 'Home':
          next = min
          break
        case 'End':
          next = max
          break
        default:
          return
      }

      e.preventDefault()
      if (next !== null && next !== value) {
        onDragStart?.()
        onChange(next)
        onDragEnd?.()
      }
    },
    [disabled, step, range, value, min, max, onDragStart, onChange, onDragEnd],
  )

  const cx = 24
  const cy = 24
  const outerTickR = 22.5
  const innerTickR = 19.6
  const bodyR = 16.2

  return (
    <div
      className="flex flex-col items-center select-none"
      style={{ opacity: disabled ? 0.38 : dimmed ? 0.48 : 1 }}
    >
      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel ?? label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Number(value.toFixed(4))}
        aria-valuetext={formatValue(value)}
        aria-disabled={disabled || undefined}
        data-testid={testId}
        data-value={String(value)}
        title={`${label}: ${formatValue(value)} (Drag vertically · Shift fine · Double-click reset)`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={endActiveDrag}
        onDoubleClick={handleReset}
        onKeyDown={handleKeyDown}
        className="relative flex items-center justify-center rounded-full"
        style={{
          width: size,
          height: size,
          cursor: disabled ? 'not-allowed' : 'ns-resize',
          touchAction: 'none',
        }}
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 48 48"
          aria-hidden="true"
          className="block overflow-visible"
        >
          {/* Radial Braun calibration ticks */}
          {Array.from({ length: TICK_COUNT }, (_, idx) => {
            const frac = idx / (TICK_COUNT - 1)
            const deg = MIN_ANGLE_DEG + frac * (MAX_ANGLE_DEG - MIN_ANGLE_DEG)
            const rad = ((deg - 90) * Math.PI) / 180
            const isCenter = bipolar && idx === Math.floor(TICK_COUNT / 2)
            const isEndpoint = idx === 0 || idx === TICK_COUNT - 1
            const r1 = isCenter || isEndpoint ? innerTickR - 0.8 : innerTickR
            const x1 = cx + Math.cos(rad) * r1
            const y1 = cy + Math.sin(rad) * r1
            const x2 = cx + Math.cos(rad) * outerTickR
            const y2 = cy + Math.sin(rad) * outerTickR
            return (
              <line
                key={idx}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={isCenter ? 'var(--ink-primary)' : 'var(--border-strong)'}
                strokeWidth={isCenter ? 1.3 : 1}
                strokeLinecap="square"
              />
            )
          })}

          {/* Matte circular dial cap */}
          <circle
            cx={cx}
            cy={cy}
            r={bodyR}
            fill="var(--bg-surface)"
            stroke="var(--ink-primary)"
            strokeWidth={1.35}
          />

          {/* Subtle recessed inner ring */}
          <circle
            cx={cx}
            cy={cy}
            r={bodyR - 3.2}
            fill="none"
            stroke="var(--bg-subtle)"
            strokeWidth={1}
          />

          {/* Matte charcoal indicator line */}
          <g transform={`rotate(${angleDeg} ${cx} ${cy})`}>
            <line
              x1={cx}
              y1={cy - 4.5}
              x2={cx}
              y2={cy - bodyR + 2.2}
              stroke="var(--ink-primary)"
              strokeWidth={1.85}
              strokeLinecap="round"
            />
          </g>
        </svg>
      </div>

      {!hideLabel && (
        <span
          className="mt-1 text-center uppercase"
          style={{
            fontSize: '9px',
            fontWeight: 700,
            letterSpacing: '0.09em',
            color: 'var(--ink-primary)',
            lineHeight: 1.15,
          }}
        >
          {label}
        </span>
      )}

      {!hideValue && (
        <span
          className="tabular text-center"
          style={{
            fontSize: '10px',
            color: 'var(--ink-secondary)',
            lineHeight: 1.25,
          }}
        >
          {formatValue(value)}
        </span>
      )}
    </div>
  )
}

export interface ScrubReadoutProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  defaultValue: number
  formatValue: (value: number) => string
  onChange: (value: number) => void
  onDragStart?: () => void
  onDragEnd?: () => void
  disabled?: boolean
  dimmed?: boolean
  testId?: string
  ariaLabel?: string
}

/**
 * Compact Swiss tabular scrub-readout paired with the primary Add Vibrato DEPTH dial
 * (for RATE Hz and ONSET ms) supporting vertical drag, Shift fine mode, double-click reset,
 * and full ARIA slider keyboard navigation.
 */
export const ScrubReadout: React.FC<ScrubReadoutProps> = ({
  label,
  value,
  min,
  max,
  step,
  defaultValue,
  formatValue,
  onChange,
  onDragStart,
  onDragEnd,
  disabled = false,
  dimmed = false,
  testId,
  ariaLabel,
}) => {
  const dragStateRef = useRef<{
    active: boolean
    pointerId: number
    lastY: number
    currentValue: number
  } | null>(null)
  const onDragEndRef = useRef(onDragEnd)
  onDragEndRef.current = onDragEnd

  const endActiveDrag = useCallback(() => {
    if (!dragStateRef.current?.active) return
    dragStateRef.current = null
    onDragEndRef.current?.()
  }, [])

  useEffect(() => {
    window.addEventListener('blur', endActiveDrag)
    return () => {
      window.removeEventListener('blur', endActiveDrag)
      endActiveDrag()
    }
  }, [endActiveDrag])

  const range = Math.max(1e-9, max - min)

  const handleReset = useCallback(() => {
    if (disabled) return
    onDragStart?.()
    onChange(snapValue(defaultValue, min, max, step))
    onDragEnd?.()
  }, [disabled, onDragStart, onChange, onDragEnd, defaultValue, min, max, step])

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || e.button !== 0) return
      if (e.altKey) {
        e.preventDefault()
        handleReset()
        return
      }
      e.preventDefault()
      e.currentTarget.focus()
      e.currentTarget.setPointerCapture(e.pointerId)
      dragStateRef.current = {
        active: true,
        pointerId: e.pointerId,
        lastY: e.clientY,
        currentValue: value,
      }
      onDragStart?.()
    },
    [disabled, handleReset, value, onDragStart],
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current
      if (!drag || !drag.active || drag.pointerId !== e.pointerId) return
      const dy = drag.lastY - e.clientY
      drag.lastY = e.clientY
      const divisor = e.shiftKey ? FULL_SWEEP_PX * FINE_MULTIPLIER : FULL_SWEEP_PX
      drag.currentValue = clamp(drag.currentValue + (dy / divisor) * range, min, max)
      const next = snapValue(drag.currentValue, min, max, step)
      if (next !== value) {
        onChange(next)
      }
    },
    [range, min, max, step, value, onChange],
  )

  const finishDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current
      if (!drag || !drag.active || drag.pointerId !== e.pointerId) return
      dragStateRef.current = null
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
      onDragEndRef.current?.()
    },
    [],
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled) return
      const deltaStep = e.shiftKey ? step : Math.max(step, range / 35)
      let next: number | null = null
      switch (e.key) {
        case 'ArrowUp':
        case 'ArrowRight':
          next = snapValue(value + deltaStep, min, max, step)
          break
        case 'ArrowDown':
        case 'ArrowLeft':
          next = snapValue(value - deltaStep, min, max, step)
          break
        case 'Home':
          next = min
          break
        case 'End':
          next = max
          break
        default:
          return
      }
      e.preventDefault()
      if (next !== null && next !== value) {
        onDragStart?.()
        onChange(next)
        onDragEnd?.()
      }
    },
    [disabled, step, range, value, min, max, onDragStart, onChange, onDragEnd],
  )

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel ?? label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Number(value.toFixed(4))}
      aria-valuetext={formatValue(value)}
      aria-disabled={disabled || undefined}
      data-testid={testId}
      data-value={String(value)}
      title={`${label}: ${formatValue(value)} (Drag vertically · Shift fine · Double-click reset)`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={endActiveDrag}
      onDoubleClick={handleReset}
      onKeyDown={handleKeyDown}
      className="flex items-center justify-between gap-2 px-2 py-1 rounded-[2px] border"
      style={{
        borderColor: 'var(--border-hairline)',
        backgroundColor: 'var(--bg-canvas)',
        opacity: disabled ? 0.38 : dimmed ? 0.48 : 1,
        cursor: disabled ? 'not-allowed' : 'ns-resize',
        touchAction: 'none',
        minWidth: 112,
      }}
    >
      <span
        style={{
          fontSize: '8.5px',
          fontWeight: 700,
          letterSpacing: '0.09em',
          color: 'var(--ink-secondary)',
        }}
      >
        {label}
      </span>
      <span
        className="tabular"
        style={{
          fontSize: '10.5px',
          fontWeight: 600,
          color: 'var(--ink-primary)',
        }}
      >
        {formatValue(value)}
      </span>
    </div>
  )
}
