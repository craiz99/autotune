import React, { useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { NOTE_NAMES, SCALE_DEFINITIONS } from '../../shared/musicTheory'
import type { MicDiagnosticsState, NoteClass, ScaleId, TimeSignature } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import { MicPopover } from './MicPopover'
import { ToolsMenu, useHasActiveLiveTool } from './ToolsMenu'

export interface TopBarProps {
  timecodeRef: React.MutableRefObject<HTMLSpanElement | null>
  micMeterElsRef: React.MutableRefObject<Map<number, HTMLDivElement>>
}

export const TopBar: React.FC<TopBarProps> = ({ timecodeRef, micMeterElsRef }) => {
  const bpm = useDawStore((s) => s.project.bpm)
  const timeSignature = useDawStore((s) => s.project.timeSignature)
  const projectKey = useDawStore((s) => s.project.projectKey)
  const projectScale = useDawStore((s) => s.project.projectScale)
  const metronomeEnabled = useDawStore((s) => s.project.metronomeEnabled)
  const countInEnabled = useDawStore((s) => s.project.countInEnabled)
  const isPlaying = useDawStore((s) => s.isPlaying)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const isDirty = useDawStore((s) => s.isDirty)
  const isMicPopoverOpen = useDawStore((s) => s.isMicPopoverOpen)
  const isToolsMenuOpen = useDawStore((s) => s.isToolsMenuOpen)
  const hasActiveLiveTool = useHasActiveLiveTool()

  const setBpm = useDawStore((s) => s.setBpm)
  const setTimeSignature = useDawStore((s) => s.setTimeSignature)
  const setProjectKey = useDawStore((s) => s.setProjectKey)
  const setProjectScale = useDawStore((s) => s.setProjectScale)
  const setMetronomeEnabled = useDawStore((s) => s.setMetronomeEnabled)
  const setCountInEnabled = useDawStore((s) => s.setCountInEnabled)
  const setImportModalOpen = useDawStore((s) => s.setImportModalOpen)
  const setExportModalOpen = useDawStore((s) => s.setExportModalOpen)
  const setMicPopoverOpen = useDawStore((s) => s.setMicPopoverOpen)
  const setToolsMenuOpen = useDawStore((s) => s.setToolsMenuOpen)

  const [bpmDraft, setBpmDraft] = useState(String(bpm))
  const [micDiag, setMicDiag] = useState<MicDiagnosticsState>(() => audioEngine.getMicDiagnostics())
  const micBtnRef = useRef<HTMLButtonElement | null>(null)
  const toolsBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    setBpmDraft(String(bpm))
  }, [bpm])

  useEffect(() => {
    return audioEngine.subscribeDiagnostics(setMicDiag)
  }, [])

  const commitBpm = () => {
    const parsed = Number(bpmDraft)
    if (Number.isFinite(parsed) && parsed >= 40 && parsed <= 240) {
      setBpm(parsed)
    } else {
      setBpmDraft(String(bpm))
    }
  }

  const handlePlayPause = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    audioEngine.unlockAudioSync()
    if (isRecording || isCountingIn) {
      await audioEngine.stopRecording()
      return
    }
    if (isPlaying) {
      audioEngine.pause()
    } else {
      await audioEngine.play()
    }
  }

  const handleStop = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    if (isRecording || isCountingIn) {
      await audioEngine.stopRecording()
    } else {
      audioEngine.stop()
    }
  }

  const handleRtz = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    if (isRecording || isCountingIn) return
    audioEngine.seek(0)
  }

  const handleRecord = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    const stopping = isRecording || isCountingIn
    audioEngine.unlockAudioSync(stopping ? 'playback' : 'play-and-record')
    if (stopping) {
      await audioEngine.stopRecording()
    } else {
      await audioEngine.startRecording()
    }
  }

  const handleImportClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur()
    if (isRecording || isCountingIn) return
    setImportModalOpen(true)
  }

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

  return (
    <header
      data-testid="topbar"
      className="relative flex items-center justify-between gap-2 px-2.5 shrink-0 border-b"
      style={{
        height: 'var(--topbar-height)',
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Left: Brand + Transport + Timecode */}
      <div className="flex items-center gap-2 min-w-0">
        {/* Swiss Wordmark */}
        <div className="flex items-start gap-0.5 shrink-0 pr-0.5">
          <span
            style={{
              fontSize: '16.5px',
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
              width: 5,
              height: 5,
              marginTop: 1,
              backgroundColor: 'var(--accent-red)',
            }}
          />
        </div>

        {/* Transport Controls */}
        <div className="flex items-center gap-1 shrink-0" role="group" aria-label="Transport">
          <button
            type="button"
            data-testid="btn-rtz"
            title="Return to zero"
            aria-label="Return to zero"
            disabled={isBusyRecording}
            onClick={handleRtz}
            className="sw-btn"
            style={{ width: 26, padding: 0 }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="1.5" y="2" width="1.6" height="8" />
              <path d="M10.5 2L4.2 6l6.3 4V2z" />
            </svg>
          </button>

          <button
            type="button"
            data-testid="btn-play"
            title="Play / Pause (Space)"
            aria-label={isPlaying ? 'Pause' : 'Play'}
            aria-pressed={isPlaying}
            onClick={(e) => void handlePlayPause(e)}
            className={`sw-btn ${isPlaying && !isRecording ? 'sw-btn--active' : ''}`}
            style={{ width: 28, padding: 0 }}
          >
            {isPlaying && !isRecording ? (
              <svg width="11" height="12" viewBox="0 0 11 12" fill="currentColor" aria-hidden="true">
                <rect x="1.5" y="1.5" width="3" height="9" />
                <rect x="6.5" y="1.5" width="3" height="9" />
              </svg>
            ) : (
              <svg width="11" height="12" viewBox="0 0 11 12" fill="currentColor" aria-hidden="true">
                <path d="M2 1.5l8 4.5-8 4.5v-9z" />
              </svg>
            )}
          </button>

          <button
            type="button"
            data-testid="btn-stop"
            title="Stop"
            aria-label="Stop"
            onClick={(e) => void handleStop(e)}
            className="sw-btn"
            style={{ width: 26, padding: 0 }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true">
              <rect x="1" y="1" width="8" height="8" />
            </svg>
          </button>

          <button
            type="button"
            data-testid="btn-record"
            title="Record (R)"
            aria-label={isRecording ? 'Stop recording' : 'Record'}
            aria-pressed={isBusyRecording}
            onClick={(e) => void handleRecord(e)}
            className="relative flex items-center justify-center rounded-full border transition-colors"
            style={{
              width: 26,
              height: 26,
              padding: 0,
              cursor: 'pointer',
              backgroundColor: isBusyRecording ? 'var(--accent-red-soft)' : 'transparent',
              borderColor: isBusyRecording ? 'var(--accent-red)' : 'transparent',
            }}
          >
            <span
              className={`block rounded-full ${isBusyRecording ? 'animate-inton-pulse' : ''}`}
              style={{
                width: 16,
                height: 16,
                backgroundColor: 'var(--accent-red)',
              }}
            />
          </button>
        </div>

        {/* Hairline Divider */}
        <div
          aria-hidden="true"
          className="shrink-0"
          style={{ width: 1, height: 24, backgroundColor: 'var(--border-hairline)' }}
        />

        {/* Tabular Timecode (updated via App rAF loop) */}
        <span
          ref={timecodeRef}
          data-testid="timecode-display"
          className="tabular shrink-0"
          style={{
            fontSize: '16.5px',
            fontWeight: 600,
            letterSpacing: '0.02em',
            color: isBusyRecording ? 'var(--accent-red)' : 'var(--ink-primary)',
            minWidth: 78,
          }}
        >
          00:00.00
        </span>

        {/* BPM & Time Signature */}
        <div className="flex items-center gap-1 shrink-0">
          <div
            className="flex items-center rounded-[2px] border px-1"
            style={{
              height: 26,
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
              className="tabular bg-transparent border-0 text-right outline-none"
              style={{ width: 32, fontSize: '11.5px', fontWeight: 700 }}
            />
            <span
              style={{
                fontSize: '8px',
                fontWeight: 700,
                letterSpacing: '0.06em',
                color: 'var(--ink-muted)',
                marginLeft: 2,
              }}
            >
              BPM
            </span>
          </div>

          <select
            aria-label="Time signature"
            data-testid="select-timesig"
            className="sw-select tabular"
            style={{ height: 26, fontSize: '10px', padding: '0 18px 0 6px' }}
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

        {/* Metronome & Count-In Toggles */}
        <div className="flex flex-col gap-0.5 shrink-0">
          <button
            type="button"
            data-testid="btn-metronome"
            aria-pressed={metronomeEnabled}
            onClick={(e) => {
              e.currentTarget.blur()
              setMetronomeEnabled(!metronomeEnabled)
            }}
            className="flex items-center gap-1 bg-transparent border-0 p-0 cursor-pointer text-left"
            style={{
              fontSize: '8.5px',
              fontWeight: 700,
              letterSpacing: '0.07em',
              color: metronomeEnabled ? 'var(--ink-primary)' : 'var(--ink-muted)',
            }}
          >
            <span
              className="inline-block w-2 h-2 rounded-full border shrink-0"
              style={{
                borderColor: metronomeEnabled ? 'var(--ink-primary)' : 'var(--border-strong)',
                backgroundColor: metronomeEnabled ? 'var(--ink-primary)' : 'transparent',
              }}
            />
            METRONOME
          </button>

          <button
            type="button"
            data-testid="btn-countin"
            title="1-bar count-in before recording"
            aria-pressed={countInEnabled}
            onClick={(e) => {
              e.currentTarget.blur()
              setCountInEnabled(!countInEnabled)
            }}
            className="flex items-center gap-1 bg-transparent border-0 p-0 cursor-pointer text-left"
            style={{
              fontSize: '8.5px',
              fontWeight: 700,
              letterSpacing: '0.07em',
              color: countInEnabled ? 'var(--ink-primary)' : 'var(--ink-muted)',
            }}
          >
            <span
              className="inline-block w-2 h-2 rounded-full border shrink-0"
              style={{
                borderColor: countInEnabled ? 'var(--ink-primary)' : 'var(--border-strong)',
                backgroundColor: countInEnabled ? 'var(--ink-primary)' : 'transparent',
              }}
            />
            COUNT-IN
          </button>
        </div>

        {/* Project Key & Scale */}
        <div className="flex items-center gap-1 shrink-0">
          <span
            style={{
              fontSize: '8.5px',
              fontWeight: 700,
              letterSpacing: '0.08em',
              color: 'var(--ink-muted)',
            }}
          >
            KEY
          </span>
          <select
            aria-label="Project musical key"
            data-testid="select-project-key"
            disabled={isBusyRecording}
            title="Selecting a key automatically snaps vocal tracks to this scale"
            className="sw-select"
            style={{ height: 26, fontSize: '10px', padding: '0 17px 0 6px' }}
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
            title="Selecting a scale automatically snaps vocal tracks to this scale"
            className="sw-select"
            style={{ height: 26, fontSize: '10px', padding: '0 17px 0 6px', maxWidth: 92 }}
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

      {/* Right: Mic, Tools, Demo, File & Export Actions */}
      <div className="flex items-center gap-1 shrink-0">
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
          style={{ padding: '0 7px' }}
        >
          <span
            aria-hidden="true"
            className="inline-block w-1.5 h-1.5 rounded-full"
            style={{ backgroundColor: isMicPopoverOpen ? 'var(--bg-surface)' : micDotColor }}
          />
          MIC
        </button>

        <button
          ref={toolsBtnRef}
          type="button"
          data-testid="btn-tools"
          aria-haspopup="menu"
          aria-expanded={isToolsMenuOpen}
          title="Vocal & studio tools (Live Pitch Tuner: T)"
          onClick={(e) => {
            e.currentTarget.blur()
            audioEngine.unlockAudioSync()
            setToolsMenuOpen(!isToolsMenuOpen)
          }}
          className={`sw-btn ${isToolsMenuOpen ? 'sw-btn--active' : ''}`}
          style={{ padding: '0 7px' }}
        >
          {hasActiveLiveTool && (
            <span
              aria-hidden="true"
              className="inline-block w-1.5 h-1.5 rounded-full"
              style={{
                backgroundColor: isToolsMenuOpen ? 'var(--accent-green)' : 'var(--accent-green)',
              }}
            />
          )}
          TOOLS
          <span aria-hidden="true" style={{ fontSize: '8px', opacity: 0.72, marginLeft: -1 }}>
            ▾
          </span>
        </button>

        <button
          type="button"
          data-testid="btn-load-demo"
          disabled={isBusyRecording}
          title="Load built-in synthetic vocal + backing pad demo session"
          onClick={(e) => {
            e.currentTarget.blur()
            audioEngine.unlockAudioSync()
            void audioEngine.loadDemoSession()
          }}
          className="sw-btn"
          style={{ padding: '0 7px' }}
        >
          DEMO
        </button>

        <button
          type="button"
          data-testid="btn-import"
          disabled={isBusyRecording}
          title="Import audio or stems (MP3, WAV, M4A, AIFF, FLAC)"
          onClick={handleImportClick}
          className="sw-btn"
          style={{ padding: '0 7px' }}
        >
          IMPORT
        </button>

        <button
          type="button"
          data-testid="btn-open"
          disabled={isBusyRecording}
          title="Open .inton project"
          onClick={(e) => {
            e.currentTarget.blur()
            void audioEngine.openProject()
          }}
          className="sw-btn"
          style={{ padding: '0 7px' }}
        >
          OPEN
        </button>

        <button
          type="button"
          data-testid="btn-save"
          disabled={isBusyRecording}
          title="Save .inton project (Cmd/Ctrl+S)"
          onClick={(e) => {
            e.currentTarget.blur()
            void audioEngine.saveProject(false)
          }}
          className="sw-btn"
          style={{ padding: '0 7px' }}
        >
          SAVE
          {isDirty && (
            <span
              aria-label="Unsaved changes"
              className="inline-block w-1.5 h-1.5 rounded-full"
              style={{ backgroundColor: 'var(--accent-red)' }}
            />
          )}
        </button>

        <button
          type="button"
          data-testid="btn-export"
          disabled={isBusyRecording}
          title="Export stereo WAV or MP3 (Cmd/Ctrl+E)"
          onClick={(e) => {
            e.currentTarget.blur()
            setExportModalOpen(true)
          }}
          className="sw-btn sw-btn--primary"
          style={{ padding: '0 7px' }}
        >
          EXPORT
        </button>
      </div>

      <MicPopover micMeterElsRef={micMeterElsRef} anchorRef={micBtnRef} />
      <ToolsMenu anchorRef={toolsBtnRef} />
    </header>
  )
}
