import React from 'react'
import { useDawStore } from '../../store/dawStore'

export interface StatusBannerProps {
  onAction?: () => void
}

export const StatusBanner: React.FC<StatusBannerProps> = ({ onAction }) => {
  const activeBanner = useDawStore((s) => s.activeBanner)
  const setActiveBanner = useDawStore((s) => s.setActiveBanner)
  const setMicPopoverOpen = useDawStore((s) => s.setMicPopoverOpen)

  if (!activeBanner) return null

  const palette =
    activeBanner.type === 'error'
      ? {
          bg: 'var(--accent-red-soft)',
          tagBg: 'var(--accent-red)',
          tagFg: 'var(--bg-surface)',
          border: 'var(--accent-red)',
          label: 'ERROR',
        }
      : activeBanner.type === 'warning'
        ? {
            bg: 'var(--accent-amber-soft)',
            tagBg: 'var(--accent-amber)',
            tagFg: 'var(--bg-surface)',
            border: 'var(--border-strong)',
            label: 'NOTICE',
          }
        : {
            bg: 'var(--bg-subtle)',
            tagBg: 'var(--ink-primary)',
            tagFg: 'var(--bg-surface)',
            border: 'var(--border-hairline)',
            label: 'STATUS',
          }

  const handleActionClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    if (onAction) {
      onAction()
    } else if (activeBanner.actionLabel?.toLowerCase().includes('mic')) {
      setMicPopoverOpen(true)
    }
    setActiveBanner(null)
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="status-banner"
      className="flex items-center justify-between gap-3 px-4 py-1.5 shrink-0"
      style={{
        backgroundColor: palette.bg,
        borderBottom: `1px solid ${palette.border}`,
      }}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <span
          className="tabular shrink-0 px-1.5 py-0.5 rounded-[2px]"
          style={{
            backgroundColor: palette.tagBg,
            color: palette.tagFg,
            fontSize: '9px',
            fontWeight: 700,
            letterSpacing: '0.09em',
          }}
        >
          {palette.label}
        </span>
        <span
          className="truncate"
          style={{
            fontSize: '11.5px',
            color: 'var(--ink-primary)',
            fontWeight: 500,
          }}
        >
          {activeBanner.message}
        </span>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {activeBanner.actionLabel && (
          <button
            type="button"
            className="sw-btn sw-btn--compact"
            onClick={handleActionClick}
          >
            {activeBanner.actionLabel}
          </button>
        )}
        <button
          type="button"
          aria-label="Dismiss notification"
          className="sw-btn sw-btn--compact"
          onClick={(e) => {
            e.currentTarget.blur()
            setActiveBanner(null)
          }}
        >
          ×
        </button>
      </div>
    </div>
  )
}
