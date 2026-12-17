import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { useDawStore, type DawStoreState } from '../../store/dawStore'

export interface ToolMenuEntry {
  id: string
  section: string
  label: string
  description: string
  shortcut?: string
  testId: string
  mobileTestId: string
  isActive: (state: DawStoreState) => boolean
  onToggle: () => void
}

/**
 * Extensible registry of live vocal & studio tools accessible from the desktop TopBar `TOOLS`
 * menu and mobile `MobileProjectSheet`. Adding future tools (e.g. pitch drone, warmup, key
 * detector) only requires appending an entry here with zero TopBar layout impact.
 */
export const TOOL_REGISTRY: readonly ToolMenuEntry[] = [
  {
    id: 'live-tuner',
    section: 'VOCAL TOOLS',
    label: 'Live Pitch Tuner',
    description: 'Real-time note, cents & pitch trace',
    shortcut: 'T',
    testId: 'tool-item-tuner',
    mobileTestId: 'mobile-tool-item-tuner',
    isActive: (state) => state.isTunerOpen,
    onToggle: () => {
      const opening = !useDawStore.getState().isTunerOpen
      audioEngine.unlockAudioSync(opening ? 'play-and-record' : 'playback')
      useDawStore.getState().toggleTunerOpen()
    },
  },
] as const

export function useHasActiveLiveTool(): boolean {
  return useDawStore((s) => TOOL_REGISTRY.some((tool) => tool.isActive(s)))
}

export interface ToolsMenuProps {
  anchorRef: React.RefObject<HTMLButtonElement | null>
}

export const ToolsMenu: React.FC<ToolsMenuProps> = ({ anchorRef }) => {
  const isOpen = useDawStore((s) => s.isToolsMenuOpen)
  const setToolsMenuOpen = useDawStore((s) => s.setToolsMenuOpen)
  const isTunerOpen = useDawStore((s) => s.isTunerOpen)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 56, left: 14 })

  useLayoutEffect(() => {
    if (!isOpen) return
    const updatePosition = () => {
      const anchor = anchorRef.current
      const menuW = 264
      const margin = 12
      if (!anchor) {
        setCoords({ top: 56, left: Math.max(margin, window.innerWidth - menuW - margin) })
        return
      }
      const rect = anchor.getBoundingClientRect()
      const maxLeft = Math.max(margin, window.innerWidth - menuW - margin)
      const left = Math.max(margin, Math.min(rect.left, maxLeft))
      setCoords({ top: Math.round(rect.bottom + 6), left: Math.round(left) })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => window.removeEventListener('resize', updatePosition)
  }, [isOpen, anchorRef])

  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (
        menuRef.current &&
        target &&
        !menuRef.current.contains(target) &&
        !(anchorRef.current && anchorRef.current.contains(target))
      ) {
        setToolsMenuOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setToolsMenuOpen(false)
      }
    }
    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, anchorRef, setToolsMenuOpen])

  if (!isOpen) return null

  const storeSnapshot = useDawStore.getState()
  // Read subscribed slice so active badge re-renders immediately when toggled
  void isTunerOpen

  const sections = new Map<string, ToolMenuEntry[]>()
  for (const entry of TOOL_REGISTRY) {
    const existing = sections.get(entry.section)
    if (existing) {
      existing.push(entry)
    } else {
      sections.set(entry.section, [entry])
    }
  }

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Vocal and Studio Tools"
      data-testid="tools-menu"
      className="fixed z-40 rounded-[4px] border p-2.5"
      style={{
        top: coords.top,
        left: coords.left,
        width: 264,
        maxWidth: 'calc(100vw - 24px)',
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-strong)',
      }}
    >
      {Array.from(sections.entries()).map(([sectionTitle, entries], sectionIdx) => (
        <div key={sectionTitle} className={sectionIdx > 0 ? 'mt-2 pt-2 border-t' : ''} style={{ borderColor: 'var(--border-hairline)' }}>
          <div
            className="px-1.5 pb-1.5"
            style={{
              fontSize: '8.5px',
              fontWeight: 700,
              letterSpacing: '0.1em',
              color: 'var(--ink-muted)',
            }}
          >
            {sectionTitle}
          </div>

          <div className="flex flex-col gap-1">
            {entries.map((entry) => {
              const active = entry.isActive(storeSnapshot)
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={active}
                  data-testid={entry.testId}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    entry.onToggle()
                    setToolsMenuOpen(false)
                  }}
                  className="w-full flex items-center justify-between gap-2 px-2 py-2 rounded-[2px] border text-left cursor-pointer transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--bg-subtle)' : 'var(--bg-surface)',
                    borderColor: active ? 'var(--border-strong)' : 'transparent',
                  }}
                >
                  <div className="min-w-0 flex flex-col gap-0.5">
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        color: 'var(--ink-primary)',
                        lineHeight: 1.2,
                      }}
                    >
                      {entry.label}
                    </span>
                    <span
                      className="truncate"
                      style={{
                        fontSize: '9.5px',
                        color: 'var(--ink-muted)',
                        lineHeight: 1.2,
                      }}
                    >
                      {entry.description}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {active && (
                      <span
                        className="px-1.5 py-0.5 rounded-[2px]"
                        style={{
                          fontSize: '8px',
                          fontWeight: 700,
                          letterSpacing: '0.07em',
                          backgroundColor: 'var(--accent-green)',
                          color: 'var(--bg-surface)',
                        }}
                      >
                        ON
                      </span>
                    )}
                    {entry.shortcut && (
                      <kbd
                        className="tabular inline-flex items-center justify-center rounded-[2px] border"
                        style={{
                          minWidth: 20,
                          height: 20,
                          padding: '0 4px',
                          fontSize: '9.5px',
                          fontWeight: 600,
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border-hairline)',
                          color: 'var(--ink-secondary)',
                        }}
                      >
                        {entry.shortcut}
                      </kbd>
                    )}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
