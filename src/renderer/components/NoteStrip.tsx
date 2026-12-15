import React from 'react'
import { NOTE_NAMES } from '../../shared/musicTheory'
import type { NoteClass } from '../../shared/types'

export interface NoteStripProps {
  noteMask: boolean[]
  disabled?: boolean
  compactGrid?: boolean
  onToggleNote: (noteClass: NoteClass) => void
}

export const NoteStrip: React.FC<NoteStripProps> = ({
  noteMask,
  disabled = false,
  compactGrid = false,
  onToggleNote,
}) => {
  return (
    <div
      role="group"
      aria-label="Allowed pitch classes"
      className={`grid gap-1 flex-1 min-w-0 ${compactGrid ? 'grid-cols-6' : 'grid-cols-12'}`}
    >
      {NOTE_NAMES.map((name, idx) => {
        const active = Boolean(noteMask[idx])
        const noteClass = idx as NoteClass
        return (
          <button
            key={name}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            data-testid={`note-tile-${name.replace('#', 's')}`}
            onClick={(e) => {
              e.currentTarget.blur()
              onToggleNote(noteClass)
            }}
            className={`${compactGrid ? 'h-7' : 'h-6'} rounded-[2px] border text-center transition-colors`}
            style={{
              backgroundColor: active ? 'var(--ink-primary)' : 'var(--bg-subtle)',
              borderColor: active ? 'var(--ink-primary)' : 'var(--border-hairline)',
              color: active ? 'var(--bg-surface)' : 'var(--ink-muted)',
              fontSize: compactGrid ? '10px' : '9.5px',
              fontWeight: 700,
              letterSpacing: '0.02em',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.5 : 1,
              padding: 0,
            }}
          >
            {name}
          </button>
        )
      })}
    </div>
  )
}
