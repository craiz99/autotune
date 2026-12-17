import React from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { useDawStore } from '../../store/dawStore'
import type { MobileWorkspaceTab } from '../hooks/useViewportMode'

export interface MobileTransportDockProps {
  activeTab: MobileWorkspaceTab
  onSelectTab: (tab: MobileWorkspaceTab) => void
  masterMeterLRef: React.MutableRefObject<HTMLDivElement | null>
  masterMeterRRef: React.MutableRefObject<HTMLDivElement | null>
}

export const MobileTransportDock: React.FC<MobileTransportDockProps> = ({
  activeTab,
  onSelectTab,
  masterMeterLRef,
  masterMeterRRef,
}) => {
  const isPlaying = useDawStore((s) => s.isPlaying)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const canUndo = useDawStore((s) => s.past.length > 0)
  const canRedo = useDawStore((s) => s.future.length > 0)
  const undo = useDawStore((s) => s.undo)
  const redo = useDawStore((s) => s.redo)

  const isBusyRecording = isRecording || isCountingIn

  const handleRtz = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    if (isBusyRecording) return
    audioEngine.seek(0)
  }

  const handlePlayPause = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    audioEngine.unlockAudioSync()
    if (isBusyRecording) {
      await audioEngine.stopRecording()
      return
    }
    if (isPlaying) {
      audioEngine.pause()
    } else {
      await audioEngine.play()
    }
  }

  const handleRecord = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    audioEngine.unlockAudioSync(isBusyRecording ? 'playback' : 'play-and-record')
    if (isBusyRecording) {
      await audioEngine.stopRecording()
    } else {
      await audioEngine.startRecording()
    }
  }

  const tabs: { id: MobileWorkspaceTab; num: string; label: string }[] = [
    { id: 'tracks', num: '01', label: 'TRACKS' },
    { id: 'pitch', num: '02', label: 'PITCH' },
    { id: 'tone', num: '03', label: 'TONE' },
  ]

  return (
    <footer
      data-testid="mobile-transport-dock"
      className="shrink-0 flex flex-col border-t"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Row 1: Thumb-Zone Transport + Undo/Redo + Master Mini Meters */}
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        {/* Left: Undo / Redo */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="mobile-btn-undo"
            aria-label="Undo"
            disabled={!canUndo || isBusyRecording}
            onClick={(e) => {
              e.currentTarget.blur()
              undo()
            }}
            className="sw-btn"
            style={{ width: 34, height: 34, padding: 0, fontSize: '13px' }}
          >
            ↶
          </button>
          <button
            type="button"
            data-testid="mobile-btn-redo"
            aria-label="Redo"
            disabled={!canRedo || isBusyRecording}
            onClick={(e) => {
              e.currentTarget.blur()
              redo()
            }}
            className="sw-btn"
            style={{ width: 34, height: 34, padding: 0, fontSize: '13px' }}
          >
            ↷
          </button>
        </div>

        {/* Center: Primary Transport */}
        <div className="flex items-center gap-2 shrink-0" role="group" aria-label="Transport">
          <button
            type="button"
            data-testid="btn-rtz"
            aria-label="Return to zero"
            disabled={isBusyRecording}
            onClick={handleRtz}
            className="sw-btn"
            style={{ width: 38, height: 38, padding: 0 }}
          >
            <svg width="13" height="13" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="1.5" y="2" width="1.6" height="8" />
              <path d="M10.5 2L4.2 6l6.3 4V2z" />
            </svg>
          </button>

          <button
            type="button"
            data-testid="btn-play"
            aria-label={isPlaying ? 'Pause' : 'Play'}
            aria-pressed={isPlaying}
            onClick={(e) => void handlePlayPause(e)}
            className={`sw-btn ${isPlaying && !isRecording ? 'sw-btn--active' : ''}`}
            style={{ width: 46, height: 38, padding: 0 }}
          >
            {isPlaying && !isRecording ? (
              <svg width="12" height="13" viewBox="0 0 11 12" fill="currentColor" aria-hidden="true">
                <rect x="1.5" y="1.5" width="3" height="9" />
                <rect x="6.5" y="1.5" width="3" height="9" />
              </svg>
            ) : (
              <svg width="12" height="13" viewBox="0 0 11 12" fill="currentColor" aria-hidden="true">
                <path d="M2 1.5l8 4.5-8 4.5v-9z" />
              </svg>
            )}
          </button>

          <button
            type="button"
            data-testid="btn-record"
            aria-label={isRecording ? 'Stop recording' : 'Record'}
            aria-pressed={isBusyRecording}
            onClick={(e) => void handleRecord(e)}
            className="relative flex items-center justify-center rounded-full border transition-colors"
            style={{
              width: 42,
              height: 42,
              padding: 0,
              cursor: 'pointer',
              backgroundColor: isBusyRecording ? 'var(--accent-red-soft)' : 'transparent',
              borderColor: 'var(--accent-red)',
              borderWidth: '1.5px',
            }}
          >
            <span
              className={`block rounded-full ${isBusyRecording ? 'animate-inton-pulse' : ''}`}
              style={{
                width: 20,
                height: 20,
                backgroundColor: 'var(--accent-red)',
              }}
            />
          </button>
        </div>

        {/* Right: Master Out Stereo Meter (driven by App rAF loop) */}
        <div
          className="flex flex-col items-end gap-1 shrink-0"
          style={{ width: 58 }}
          aria-label="Master output meter"
        >
          <span
            style={{
              fontSize: '8px',
              fontWeight: 700,
              letterSpacing: '0.08em',
              color: 'var(--ink-muted)',
            }}
          >
            OUT L/R
          </span>
          <div
            className="w-full h-1 rounded-[1px] overflow-hidden"
            style={{ backgroundColor: 'var(--border-hairline)' }}
          >
            <div
              ref={masterMeterLRef}
              className="h-full w-full"
              style={{
                backgroundColor: 'var(--ink-primary)',
                transformOrigin: 'left center',
                transform: 'scaleX(0)',
                willChange: 'transform',
              }}
            />
          </div>
          <div
            className="w-full h-1 rounded-[1px] overflow-hidden"
            style={{ backgroundColor: 'var(--border-hairline)' }}
          >
            <div
              ref={masterMeterRRef}
              className="h-full w-full"
              style={{
                backgroundColor: 'var(--ink-primary)',
                transformOrigin: 'left center',
                transform: 'scaleX(0)',
                willChange: 'transform',
              }}
            />
          </div>
        </div>
      </div>

      {/* Row 2: 3-Workspace Swiss Tab Bar */}
      <nav
        role="tablist"
        aria-label="Workspace tabs"
        className="grid grid-cols-3 border-t shrink-0"
        style={{
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        {tabs.map((tab, idx) => {
          const isActive = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              data-testid={`mobile-tab-${tab.id}`}
              aria-selected={isActive}
              onClick={(e) => {
                e.currentTarget.blur()
                onSelectTab(tab.id)
              }}
              className="flex flex-col items-center justify-center gap-0.5 py-2 border-0 cursor-pointer transition-colors"
              style={{
                borderRight: idx < tabs.length - 1 ? '1px solid var(--border-hairline)' : undefined,
                backgroundColor: isActive ? 'var(--ink-primary)' : 'var(--bg-surface)',
                color: isActive ? 'var(--bg-surface)' : 'var(--ink-secondary)',
              }}
            >
              <span className="tabular" style={{ fontSize: '8px', fontWeight: 700, opacity: 0.72 }}>
                {tab.num}
              </span>
              <span style={{ fontSize: '10px', fontWeight: 800, letterSpacing: '0.1em' }}>
                {tab.label}
              </span>
            </button>
          )
        })}
      </nav>
    </footer>
  )
}
