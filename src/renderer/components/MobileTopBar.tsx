import React, { useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { NOTE_NAMES, SCALE_DEFINITIONS } from '../../shared/musicTheory'
import type { MicDiagnosticsState } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import type { MobileWorkspaceTab } from '../hooks/useViewportMode'
import { MicPopover } from './MicPopover'
import { useHasActiveLiveTool } from './ToolsMenu'

export interface MobileTopBarProps {
  isLandscape: boolean
  activeTab: MobileWorkspaceTab
  onSelectTab: (tab: MobileWorkspaceTab) => void
  onOpenProjectSheet: () => void
  timecodeRef: React.MutableRefObject<HTMLSpanElement | null>
  micMeterElsRef: React.MutableRefObject<Map<number, HTMLDivElement>>
}

function formatShortScaleLabel(scaleId: string): string {
  const def = SCALE_DEFINITIONS.find((s) => s.id === scaleId)
  if (!def) return scaleId.slice(0, 3).toUpperCase()
  const label = def.label.toUpperCase()
  if (label.startsWith('MAJOR')) return 'MAJ'
  if (label.startsWith('NATURAL MINOR') || label === 'MINOR') return 'MIN'
  return label.slice(0, 4)
}

export const MobileTopBar: React.FC<MobileTopBarProps> = ({
  isLandscape,
  activeTab,
  onSelectTab,
  onOpenProjectSheet,
  timecodeRef,
  micMeterElsRef,
}) => {
  const bpm = useDawStore((s) => s.project.bpm)
  const projectKey = useDawStore((s) => s.project.projectKey)
  const projectScale = useDawStore((s) => s.project.projectScale)
  const isPlaying = useDawStore((s) => s.isPlaying)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const isDirty = useDawStore((s) => s.isDirty)
  const isMicPopoverOpen = useDawStore((s) => s.isMicPopoverOpen)
  const setMicPopoverOpen = useDawStore((s) => s.setMicPopoverOpen)
  const hasActiveLiveTool = useHasActiveLiveTool()

  const [micDiag, setMicDiag] = useState<MicDiagnosticsState>(() => audioEngine.getMicDiagnostics())
  const micBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    return audioEngine.subscribeDiagnostics(setMicDiag)
  }, [])

  const isBusyRecording = isRecording || isCountingIn

  const micHasWarning =
    micDiag.permissionStatus === 'denied' ||
    micDiag.permissionStatus === 'restricted' ||
    micDiag.silentZeroWarning !== 'none' ||
    micDiag.isBluetoothWarning ||
    micDiag.isTrackMuted

  const micDotColor = micHasWarning
    ? 'var(--accent-red)'
    : micDiag.permissionStatus === 'granted'
      ? 'var(--accent-green)'
      : 'var(--ink-muted)'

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

  const handleRtz = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    if (isBusyRecording) return
    audioEngine.seek(0)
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

  const keyChipLabel = `${NOTE_NAMES[projectKey]} ${formatShortScaleLabel(projectScale)} · ${Math.round(bpm)}`

  return (
    <header
      data-testid="mobile-topbar"
      className="relative flex items-center justify-between gap-1.5 px-2.5 shrink-0 border-b"
      style={{
        height: 'var(--topbar-height)',
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Left: Swiss Wordmark + Timecode (+ inline Transport & Tabs in Landscape) */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="flex items-start gap-0.5 shrink-0">
          <span
            style={{
              fontSize: '14.5px',
              fontWeight: 800,
              letterSpacing: '0.09em',
              lineHeight: 1,
              color: 'var(--ink-primary)',
            }}
          >
            INTON
          </span>
          <span
            aria-hidden="true"
            className="inline-block rounded-full"
            style={{
              width: 4.5,
              height: 4.5,
              marginTop: 1,
              backgroundColor: 'var(--accent-red)',
            }}
          />
        </div>

        <div
          aria-hidden="true"
          className="shrink-0"
          style={{ width: 1, height: 18, backgroundColor: 'var(--border-hairline)' }}
        />

        <span
          ref={timecodeRef}
          data-testid="timecode-display"
          className="tabular shrink-0"
          style={{
            fontSize: '14px',
            fontWeight: 700,
            letterSpacing: '0.02em',
            color: isBusyRecording ? 'var(--accent-red)' : 'var(--ink-primary)',
            minWidth: 68,
          }}
        >
          00:00.00
        </span>

        {isLandscape && (
          <div className="flex items-center gap-2 shrink-0">
            <div className="flex items-center gap-1" role="group" aria-label="Transport">
              <button
                type="button"
                data-testid="btn-rtz"
                aria-label="Return to zero"
                disabled={isBusyRecording}
                onClick={handleRtz}
                className="sw-btn"
                style={{ width: 28, height: 28, padding: 0 }}
              >
                <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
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
                style={{ width: 30, height: 28, padding: 0 }}
              >
                {isPlaying && !isRecording ? (
                  <svg width="10" height="11" viewBox="0 0 11 12" fill="currentColor" aria-hidden="true">
                    <rect x="1.5" y="1.5" width="3" height="9" />
                    <rect x="6.5" y="1.5" width="3" height="9" />
                  </svg>
                ) : (
                  <svg width="10" height="11" viewBox="0 0 11 12" fill="currentColor" aria-hidden="true">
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
                  width: 28,
                  height: 28,
                  padding: 0,
                  cursor: 'pointer',
                  backgroundColor: isBusyRecording ? 'var(--accent-red-soft)' : 'transparent',
                  borderColor: 'var(--accent-red)',
                }}
              >
                <span
                  className={`block rounded-full ${isBusyRecording ? 'animate-inton-pulse' : ''}`}
                  style={{
                    width: 13,
                    height: 13,
                    backgroundColor: 'var(--accent-red)',
                  }}
                />
              </button>
            </div>

            <div className="sw-segmented" role="tablist" aria-label="Workspace tabs">
              {(
                [
                  ['tracks', '01 TRACKS'],
                  ['pitch', '02 PITCH'],
                  ['tone', '03 TONE'],
                ] as const
              ).map(([tabId, label]) => (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  data-testid={`mobile-tab-${tabId}`}
                  aria-selected={activeTab === tabId}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    onSelectTab(tabId)
                  }}
                  className={`sw-segmented__item ${activeTab === tabId ? 'is-active' : ''}`}
                  style={{ height: 28, padding: '0 8px', fontSize: '9px' }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Right: Key/BPM Chip (portrait), MIC Pill, Overflow Project Menu */}
      <div className="flex items-center gap-1.5 shrink-0">
        {!isLandscape && (
          <button
            type="button"
            data-testid="mobile-btn-key-chip"
            aria-label="Project key, scale, and tempo settings"
            onClick={(e) => {
              e.currentTarget.blur()
              onOpenProjectSheet()
            }}
            className="sw-btn tabular"
            style={{ height: 28, padding: '0 7px', fontSize: '9px', letterSpacing: '0.04em' }}
          >
            {keyChipLabel}
          </button>
        )}

        <button
          ref={micBtnRef}
          type="button"
          data-testid="btn-mic"
          aria-expanded={isMicPopoverOpen}
          onClick={(e) => {
            e.currentTarget.blur()
            audioEngine.unlockAudioSync(!isMicPopoverOpen ? 'play-and-record' : 'playback')
            setMicPopoverOpen(!isMicPopoverOpen)
          }}
          className={`sw-btn ${isMicPopoverOpen ? 'sw-btn--active' : ''}`}
          style={{ height: 28, padding: '0 8px', fontSize: '9.5px' }}
        >
          <span
            aria-hidden="true"
            className="inline-block w-1.5 h-1.5 rounded-full"
            style={{ backgroundColor: isMicPopoverOpen ? 'var(--bg-surface)' : micDotColor }}
          />
          MIC
        </button>

        <button
          type="button"
          data-testid="mobile-btn-project-menu"
          aria-label="Open project, tools, and file menu"
          onClick={(e) => {
            e.currentTarget.blur()
            onOpenProjectSheet()
          }}
          className="sw-btn relative"
          style={{ width: 32, height: 28, padding: 0, fontSize: '15px', letterSpacing: 0 }}
        >
          ⋯
          {hasActiveLiveTool && (
            <span
              aria-label="Live tool active"
              className="absolute top-1 left-1 inline-block w-1.5 h-1.5 rounded-full"
              style={{ backgroundColor: 'var(--accent-green)' }}
            />
          )}
          {isDirty && (
            <span
              aria-label="Unsaved changes"
              className="absolute top-1 right-1 inline-block w-1.5 h-1.5 rounded-full"
              style={{ backgroundColor: 'var(--accent-red)' }}
            />
          )}
        </button>
      </div>

      <MicPopover micMeterElsRef={micMeterElsRef} anchorRef={micBtnRef} isMobile={true} />
    </header>
  )
}
