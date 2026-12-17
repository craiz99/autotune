import React, { useEffect, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import type { WebAutosaveStatus } from '../../audio/webSessionStore'
import { NOTE_NAMES, SCALE_DEFINITIONS } from '../../shared/musicTheory'
import type { NoteClass, ScaleId, TimeSignature } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import { TOOL_REGISTRY } from './ToolsMenu'

export interface MobileProjectSheetProps {
  isOpen: boolean
  onClose: () => void
}

export const MobileProjectSheet: React.FC<MobileProjectSheetProps> = ({ isOpen, onClose }) => {
  const bpm = useDawStore((s) => s.project.bpm)
  const timeSignature = useDawStore((s) => s.project.timeSignature)
  const projectKey = useDawStore((s) => s.project.projectKey)
  const projectScale = useDawStore((s) => s.project.projectScale)
  const metronomeEnabled = useDawStore((s) => s.project.metronomeEnabled)
  const countInEnabled = useDawStore((s) => s.project.countInEnabled)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const isTunerOpen = useDawStore((s) => s.isTunerOpen)

  const setBpm = useDawStore((s) => s.setBpm)
  const setTimeSignature = useDawStore((s) => s.setTimeSignature)
  const setProjectKey = useDawStore((s) => s.setProjectKey)
  const setProjectScale = useDawStore((s) => s.setProjectScale)
  const setMetronomeEnabled = useDawStore((s) => s.setMetronomeEnabled)
  const setCountInEnabled = useDawStore((s) => s.setCountInEnabled)
  const setImportModalOpen = useDawStore((s) => s.setImportModalOpen)
  const setExportModalOpen = useDawStore((s) => s.setExportModalOpen)

  const [bpmDraft, setBpmDraft] = useState(String(bpm))
  const [autosaveStatus, setAutosaveStatus] = useState<WebAutosaveStatus>(() =>
    audioEngine.getWebAutosaveStatus(),
  )
  const isWebMode = typeof window !== 'undefined' && !window.intonApi
  const isBusyRecording = isRecording || isCountingIn

  useEffect(() => {
    setBpmDraft(String(bpm))
  }, [bpm])

  useEffect(() => {
    if (!isOpen) return
    return audioEngine.subscribeWebAutosaveStatus(setAutosaveStatus)
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose])

  if (!isOpen) return null

  const commitBpm = () => {
    const parsed = Number(bpmDraft)
    if (Number.isFinite(parsed) && parsed >= 40 && parsed <= 240) {
      setBpm(parsed)
    } else {
      setBpmDraft(String(bpm))
    }
  }

  const autosaveMeta = (() => {
    switch (autosaveStatus) {
      case 'saving':
        return { label: 'SAVING LOCALLY…', color: 'var(--accent-amber)' }
      case 'saved':
        return { label: '● AUTO-SAVED IN BROWSER', color: 'var(--accent-green)' }
      case 'error':
        return { label: 'LOCAL STORAGE FULL — SAVE .INTON', color: 'var(--accent-red)' }
      default:
        return { label: 'BROWSER SESSION READY', color: 'var(--ink-muted)' }
    }
  })()

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Project settings and session actions"
      data-testid="mobile-project-sheet"
      className="sw-sheet-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose()
        }
      }}
    >
      <div className="sw-sheet px-4 pt-3.5 flex flex-col gap-3">
        {/* Sheet Header */}
        <div
          className="flex items-center justify-between pb-2.5 border-b"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="sw-section-label">PROJECT &amp; SESSION</span>
            {isWebMode && (
              <span
                data-testid="web-autosave-badge"
                className="tabular"
                style={{ fontSize: '9px', fontWeight: 700, letterSpacing: '0.06em', color: autosaveMeta.color }}
              >
                {autosaveMeta.label}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="Close project menu"
            data-testid="mobile-close-project-sheet"
            onClick={onClose}
            className="sw-btn"
            style={{ width: 30, height: 30, padding: 0, fontSize: '15px' }}
          >
            ×
          </button>
        </div>

        {/* Musical Settings Grid: Key/Scale + BPM/Meter */}
        <div className="grid grid-cols-2 gap-2">
          <div
            className="p-2 rounded-[2px] border flex flex-col gap-1.5"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
          >
            <span
              style={{
                fontSize: '8.5px',
                fontWeight: 700,
                letterSpacing: '0.08em',
                color: 'var(--ink-muted)',
              }}
            >
              KEY &amp; SCALE
            </span>
            <div className="flex items-center gap-1">
              <select
                aria-label="Project musical key"
                data-testid="select-project-key"
                disabled={isBusyRecording}
                className="sw-select flex-1 min-w-0"
                style={{ height: 30, fontSize: '11px' }}
                value={projectKey}
                onChange={(e) => {
                  setProjectKey(Number(e.target.value) as NoteClass)
                  e.currentTarget.blur()
                }}
              >
                {NOTE_NAMES.map((note, idx) => (
                  <option key={note} value={idx}>
                    {note}
                  </option>
                ))}
              </select>

              <select
                aria-label="Project musical scale"
                data-testid="select-project-scale"
                disabled={isBusyRecording}
                className="sw-select flex-[1.6] min-w-0"
                style={{ height: 30, fontSize: '11px' }}
                value={projectScale}
                onChange={(e) => {
                  setProjectScale(e.target.value as ScaleId)
                  e.currentTarget.blur()
                }}
              >
                {SCALE_DEFINITIONS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div
            className="p-2 rounded-[2px] border flex flex-col gap-1.5"
            style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-hairline)' }}
          >
            <span
              style={{
                fontSize: '8.5px',
                fontWeight: 700,
                letterSpacing: '0.08em',
                color: 'var(--ink-muted)',
              }}
            >
              TEMPO &amp; METER
            </span>
            <div className="flex items-center gap-1">
              <div
                className="flex items-center rounded-[2px] border px-1.5 flex-[1.3] min-w-0"
                style={{
                  height: 30,
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                }}
              >
                <input
                  type="number"
                  aria-label="Tempo BPM"
                  data-testid="input-bpm"
                  min={40}
                  max={240}
                  value={bpmDraft}
                  onChange={(e) => setBpmDraft(e.target.value)}
                  onBlur={commitBpm}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      commitBpm()
                      e.currentTarget.blur()
                    }
                  }}
                  className="tabular bg-transparent border-0 text-right outline-none w-full min-w-0"
                  style={{ fontSize: '11.5px', fontWeight: 700 }}
                />
                <span
                  style={{
                    fontSize: '8px',
                    fontWeight: 700,
                    color: 'var(--ink-muted)',
                    marginLeft: 3,
                  }}
                >
                  BPM
                </span>
              </div>

              <select
                aria-label="Time signature"
                data-testid="select-timesig"
                className="sw-select tabular flex-1 min-w-0"
                style={{ height: 30, fontSize: '11px' }}
                value={timeSignature}
                onChange={(e) => {
                  setTimeSignature(e.target.value as TimeSignature)
                  e.currentTarget.blur()
                }}
              >
                <option value="4/4">4/4</option>
                <option value="3/4">3/4</option>
                <option value="6/8">6/8</option>
              </select>
            </div>
          </div>
        </div>

        {/* Metronome & Count-In Toggles */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="btn-metronome"
            aria-pressed={metronomeEnabled}
            onClick={() => setMetronomeEnabled(!metronomeEnabled)}
            className={`sw-btn ${metronomeEnabled ? 'sw-btn--active' : ''}`}
            style={{ height: 34, fontSize: '9.5px' }}
          >
            {metronomeEnabled ? '● METRONOME ON' : '○ METRONOME OFF'}
          </button>

          <button
            type="button"
            data-testid="btn-countin"
            aria-pressed={countInEnabled}
            onClick={() => setCountInEnabled(!countInEnabled)}
            className={`sw-btn ${countInEnabled ? 'sw-btn--active' : ''}`}
            style={{ height: 34, fontSize: '9.5px' }}
          >
            {countInEnabled ? '● COUNT-IN ON' : '○ COUNT-IN OFF'}
          </button>
        </div>

        {/* Live Vocal & Studio Tools */}
        <div
          className="flex flex-col gap-1.5 pt-2.5 border-t"
          style={{ borderColor: 'var(--bg-subtle)' }}
        >
          <span
            style={{
              fontSize: '8.5px',
              fontWeight: 700,
              letterSpacing: '0.09em',
              color: 'var(--ink-muted)',
            }}
          >
            TOOLS
          </span>
          {(() => {
            const snapshot = useDawStore.getState()
            void isTunerOpen
            return TOOL_REGISTRY.map((entry) => {
              const active = entry.isActive(snapshot)
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-testid={entry.mobileTestId}
                  aria-pressed={active}
                  onClick={() => {
                    entry.onToggle()
                    onClose()
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-[2px] border text-left cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-subtle)' : 'var(--bg-canvas)',
                    borderColor: active ? 'var(--border-strong)' : 'var(--border-hairline)',
                  }}
                >
                  <div className="min-w-0 flex flex-col gap-0.5">
                    <span
                      style={{
                        fontSize: '10.5px',
                        fontWeight: 700,
                        letterSpacing: '0.04em',
                        color: 'var(--ink-primary)',
                      }}
                    >
                      {entry.label.toUpperCase()}
                    </span>
                    <span
                      className="truncate"
                      style={{ fontSize: '9.5px', color: 'var(--ink-muted)' }}
                    >
                      {entry.description}
                    </span>
                  </div>
                  <span
                    className="px-1.5 py-0.5 rounded-[2px] shrink-0"
                    style={{
                      fontSize: '8.5px',
                      fontWeight: 700,
                      letterSpacing: '0.07em',
                      backgroundColor: active ? 'var(--accent-green)' : 'var(--bg-surface)',
                      color: active ? 'var(--bg-surface)' : 'var(--ink-muted)',
                      border: active ? '1px solid var(--accent-green)' : '1px solid var(--border-hairline)',
                    }}
                  >
                    {active ? 'ON' : 'OFF'}
                  </span>
                </button>
              )
            })
          })()}
        </div>

        {/* File & Session Actions */}
        <div
          className="grid grid-cols-2 gap-2 pt-2.5 border-t"
          style={{ borderColor: 'var(--bg-subtle)' }}
        >
          <button
            type="button"
            data-testid="btn-load-demo"
            disabled={isBusyRecording}
            onClick={() => {
              audioEngine.unlockAudioSync()
              void audioEngine.loadDemoSession()
              onClose()
            }}
            className="sw-btn"
            style={{ height: 36, fontSize: '9.5px' }}
          >
            LOAD DEMO
          </button>

          <button
            type="button"
            data-testid="btn-import"
            disabled={isBusyRecording}
            onClick={() => {
              onClose()
              setImportModalOpen(true)
            }}
            className="sw-btn"
            style={{ height: 36, fontSize: '9.5px' }}
          >
            IMPORT STEMS
          </button>

          <button
            type="button"
            data-testid="btn-open"
            disabled={isBusyRecording}
            onClick={() => {
              void audioEngine.openProject().then(() => onClose())
            }}
            className="sw-btn"
            style={{ height: 36, fontSize: '9.5px' }}
          >
            OPEN .INTON
          </button>

          <button
            type="button"
            data-testid="btn-save"
            disabled={isBusyRecording}
            onClick={() => {
              void audioEngine.saveProject(false)
              onClose()
            }}
            className="sw-btn"
            style={{ height: 36, fontSize: '9.5px' }}
          >
            SAVE .INTON
          </button>
        </div>

        {/* Bottom Primary Row: New/Clear + Export Stereo Audio */}
        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            data-testid="btn-new-session"
            disabled={isBusyRecording}
            onClick={() => {
              void audioEngine.newProjectAndClearWebSession()
              onClose()
            }}
            className="sw-btn flex-1"
            style={{
              height: 38,
              fontSize: '9.5px',
              color: 'var(--accent-red)',
              borderColor: 'rgba(217, 43, 43, 0.35)',
            }}
          >
            NEW / CLEAR
          </button>

          <button
            type="button"
            data-testid="btn-export"
            disabled={isBusyRecording}
            onClick={() => {
              onClose()
              setExportModalOpen(true)
            }}
            className="sw-btn sw-btn--primary flex-[1.5]"
            style={{ height: 38, fontSize: '10px' }}
          >
            EXPORT AUDIO →
          </button>
        </div>
      </div>
    </div>
  )
}
