import { confirmReplacement } from './utils/confirmReplacement'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { audioEngine } from '../audio/audioEngine'
import type { MenuAction } from '../shared/types'
import { useDawStore } from '../store/dawStore'
import { ExportModal } from './components/ExportModal'
import { ImportStemsModal } from './components/ImportStemsModal'
import { InspectorPanel } from './components/InspectorPanel'
import { LiveTunerPanel, type TunerFrameUpdater } from './components/LiveTunerPanel'
import { MobileProjectSheet } from './components/MobileProjectSheet'
import { MobileTopBar } from './components/MobileTopBar'
import { MobileTransportDock } from './components/MobileTransportDock'
import {
  PITCH_LEFT_GUTTER,
  PITCH_RIGHT_PAD,
  type ContourPlayheadMeta,
  type PitchViewportState,
} from './components/PitchContourCanvas'
import { PitchInspector } from './components/PitchInspector'
import { StatusBanner } from './components/StatusBanner'
import { Timeline, TIMELINE_LEAD_IN_PX } from './components/Timeline'
import { ToneStrip } from './components/ToneStrip'
import { TopBar } from './components/TopBar'
import { useViewportMode, type MobileWorkspaceTab } from './hooks/useViewportMode'
import { importAudioFromFiles } from './utils/importAudio'

const DEFAULT_MOBILE_PITCH_VIEWPORT: PitchViewportState = {
  timeZoom: 1,
  timeOffsetSec: 0,
  pitchZoom: 1,
  pitchCenterMidi: null,
}

const TEXT_READOUT_INTERVAL_MS = 66 // ~15 Hz throttle for DOM text updates
const BOUNDARY_EPS = 1e-4

function formatTimecode(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0)
  const mins = Math.floor(safe / 60)
  const secs = Math.floor(safe % 60)
  const centis = Math.floor((safe - Math.floor(safe)) * 100)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`
}

const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'button',
  'checkbox',
  'radio',
  'submit',
  'reset',
  'file',
])

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(target.type)
  }
  const tag = target.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  if (target.getAttribute('role') === 'textbox') return true
  return false
}

function shapeMeterPeak(linearPeak: number): number {
  if (!Number.isFinite(linearPeak) || linearPeak <= 0.0005) return 0
  return Math.min(1, Math.pow(Math.min(1.2, linearPeak), 0.65))
}

export const App: React.FC = () => {
  const isPlaying = useDawStore((s) => s.isPlaying)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const isMicPopoverOpen = useDawStore((s) => s.isMicPopoverOpen)
  const isTunerOpen = useDawStore((s) => s.isTunerOpen)
  const zoomPxPerSec = useDawStore((s) => s.zoomPxPerSec)
  const selectedTrackId = useDawStore((s) => s.selectedTrackId)
  const selectedClipId = useDawStore((s) => s.selectedClipId)
  const selectedTrack = useDawStore(
    (s) => s.project.tracks.find((t) => t.id === s.selectedTrackId) ?? s.project.tracks[0] ?? null,
  )

  const viewportMode = useViewportMode()
  const isMobile = viewportMode !== 'desktop'
  const isMobileLandscape = viewportMode === 'mobile-landscape'

  const [isDragOver, setIsDragOver] = useState(false)
  const [mobileTab, setMobileTab] = useState<MobileWorkspaceTab>('tracks')
  const [isProjectSheetOpen, setIsProjectSheetOpen] = useState(false)
  const [mobilePitchViewport, setMobilePitchViewport] = useState<PitchViewportState>(
    DEFAULT_MOBILE_PITCH_VIEWPORT,
  )

  const inspectedMobileClipId = selectedTrack
    ? (selectedTrack.clips.find((c) => c.id === selectedClipId)?.id ??
      selectedTrack.clips[0]?.id ??
      null)
    : null

  useEffect(() => {
    setMobilePitchViewport(DEFAULT_MOBILE_PITCH_VIEWPORT)
  }, [selectedTrack?.id, inspectedMobileClipId])

  useEffect(() => {
    if (!isMobile && isProjectSheetOpen) {
      setIsProjectSheetOpen(false)
    }
  }, [isMobile, isProjectSheetOpen])

  // Mutable DOM refs driven strictly by the single rAF loop + imperative store subscription outside React
  const timecodeRef = useRef<HTMLSpanElement | null>(null)
  const playheadRef = useRef<HTMLDivElement | null>(null)
  const playheadCapRef = useRef<HTMLDivElement | null>(null)
  const trackMeterElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const masterMeterLRef = useRef<HTMLDivElement | null>(null)
  const masterMeterRRef = useRef<HTMLDivElement | null>(null)
  const micMeterElsRef = useRef<Map<number, HTMLDivElement>>(new Map())
  const liveRecClipRef = useRef<HTMLDivElement | null>(null)
  const liveRecCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const liveNoteRef = useRef<HTMLSpanElement | null>(null)
  const liveCentsRef = useRef<HTMLSpanElement | null>(null)
  const pitchPlayheadRef = useRef<HTMLDivElement | null>(null)
  const contourMetaRef = useRef<ContourPlayheadMeta | null>(null)
  const grReadoutRef = useRef<HTMLSpanElement | null>(null)
  const grBarRef = useRef<HTMLDivElement | null>(null)
  const tunerFrameRef = useRef<TunerFrameUpdater | null>(null)

  const rafIdRef = useRef<number | null>(null)
  const lastTextTsRef = useRef<number>(0)
  const accentRedRef = useRef<string>('#D92B2B')

  // Imperative frame applicator shared by rAF loop, store subscription, and scrub callbacks
  const applyFrameRef = useRef<(now: number, forceText: boolean) => void>(() => {})

  useEffect(() => {
    accentRedRef.current =
      getComputedStyle(document.documentElement).getPropertyValue('--accent-red').trim() ||
      '#D92B2B'
  }, [])

  applyFrameRef.current = (now: number, forceText: boolean) => {
    const t = audioEngine.telemetry
    const store = useDawStore.getState()
    const zoom = store.zoomPxPerSec
    const activeSec =
      t.isScrubbing || t.isAudioActive || store.isPlaying || store.isRecording
        ? t.playheadSec
        : store.playheadSec

    // 1. Timeline Playhead Hairline + Sticky Grabbable Playhead Cap (translate3d)
    const px = TIMELINE_LEAD_IN_PX + Math.max(0, activeSec * zoom)
    const playheadTransform = `translate3d(${px.toFixed(2)}px, 0, 0)`
    if (playheadRef.current) {
      playheadRef.current.style.transform = playheadTransform
    }
    if (playheadCapRef.current) {
      playheadCapRef.current.style.transform = playheadTransform
    }

    // 2. Pitch Contour Playhead overlay (aligned with zoomed viewport & dynamic gutter)
    if (pitchPlayheadRef.current) {
      const meta = contourMetaRef.current
      const parentW = pitchPlayheadRef.current.parentElement?.clientWidth ?? 0
      const leftGutter = meta?.leftGutter ?? PITCH_LEFT_GUTTER
      const rightPad = meta?.rightPad ?? PITCH_RIGHT_PAD
      const plotW = parentW - leftGutter - rightPad
      const viewStart = meta?.viewTimelineStart ?? meta?.timelineStart ?? 0
      const viewDur = meta?.viewDuration ?? meta?.duration ?? 0
      if (
        meta &&
        plotW > 10 &&
        viewDur > 0 &&
        activeSec >= viewStart - BOUNDARY_EPS &&
        activeSec <= viewStart + viewDur + BOUNDARY_EPS
      ) {
        const frac = Math.max(0, Math.min(1, (activeSec - viewStart) / Math.max(0.02, viewDur)))
        const x = leftGutter + frac * plotW
        pitchPlayheadRef.current.style.opacity = '1'
        pitchPlayheadRef.current.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`
      } else {
        pitchPlayheadRef.current.style.opacity = '0'
      }
    }

    // 3. Per-track vertical peak meters
    for (const [trackId, el] of trackMeterElsRef.current.entries()) {
      const peak = t.isAudioActive ? (t.trackPeaks.get(trackId) ?? 0) : 0
      const shaped = shapeMeterPeak(peak)
      el.style.transform = `scaleY(${shaped.toFixed(3)})`
      el.style.backgroundColor = peak >= 0.98 ? 'var(--accent-red)' : 'var(--ink-primary)'
    }

    // 4. Master stereo peak meters
    const peakL = t.isAudioActive ? t.masterPeakL : 0
    const peakR = t.isAudioActive ? t.masterPeakR : 0
    if (masterMeterLRef.current) {
      masterMeterLRef.current.style.transform = `scaleX(${shapeMeterPeak(peakL).toFixed(3)})`
      masterMeterLRef.current.style.backgroundColor =
        peakL >= 0.98 ? 'var(--accent-red)' : 'var(--ink-primary)'
    }
    if (masterMeterRRef.current) {
      masterMeterRRef.current.style.transform = `scaleX(${shapeMeterPeak(peakR).toFixed(3)})`
      masterMeterRRef.current.style.backgroundColor =
        peakR >= 0.98 ? 'var(--accent-red)' : 'var(--ink-primary)'
    }

    // 5. Mic Popover live input meters
    if (store.isMicPopoverOpen) {
      for (const [chIdx, el] of micMeterElsRef.current.entries()) {
        const peak = t.inputChannelPeaks[chIdx] ?? 0
        el.style.transform = `scaleX(${shapeMeterPeak(peak).toFixed(3)})`
        el.style.backgroundColor = peak >= 0.98 ? 'var(--accent-red)' : 'var(--ink-primary)'
      }
    }

    // 6. Live recording clip preview geometry & waveform
    if (liveRecClipRef.current) {
      if (t.liveRecordingTrackId && t.liveRecordingDurationSec > 0) {
        const leftPx = Math.max(0, t.liveRecordingStartSec * zoom)
        const widthPx = Math.max(10, t.liveRecordingDurationSec * zoom)
        liveRecClipRef.current.style.opacity = '1'
        liveRecClipRef.current.style.left = `${leftPx.toFixed(1)}px`
        liveRecClipRef.current.style.width = `${widthPx.toFixed(1)}px`

        const recCanvas = liveRecCanvasRef.current
        if (recCanvas && t.liveRecordingPeaks.length > 0) {
          const w = Math.max(10, Math.floor(widthPx))
          const h = Math.max(20, recCanvas.clientHeight || 50)
          if (recCanvas.width !== w || recCanvas.height !== h) {
            recCanvas.width = w
            recCanvas.height = h
          }
          const rctx = recCanvas.getContext('2d')
          if (rctx) {
            rctx.clearRect(0, 0, w, h)
            rctx.fillStyle = accentRedRef.current
            const peaks = t.liveRecordingPeaks
            const midY = h * 0.5
            const maxAmp = h * 0.42
            const count = Math.min(peaks.length, Math.max(1, Math.floor(w / 2)))
            for (let i = 0; i < count; i++) {
              const pIdx = Math.floor((i / count) * peaks.length)
              const amp = Math.max(1, Math.min(1, peaks[pIdx]) * maxAmp)
              const x = (i / count) * w
              rctx.fillRect(x, midY - amp, 1.3, amp * 2)
            }
          }
        }
      } else {
        liveRecClipRef.current.style.opacity = store.isCountingIn ? '1' : '0'
        if (store.isCountingIn) {
          const leftPx = Math.max(0, store.playheadSec * zoom)
          liveRecClipRef.current.style.left = `${leftPx.toFixed(1)}px`
          liveRecClipRef.current.style.width = '76px'
        }
      }
    }

    // 7. Throttled ~15Hz DOM text readouts (forced immediately during scrub/seek)
    const shouldUpdateText = forceText || now - lastTextTsRef.current >= TEXT_READOUT_INTERVAL_MS
    if (shouldUpdateText) {
      lastTextTsRef.current = now

      const formattedTc = formatTimecode(activeSec)
      if (timecodeRef.current) {
        timecodeRef.current.textContent = formattedTc
      }
      if (playheadCapRef.current) {
        playheadCapRef.current.setAttribute('aria-valuenow', activeSec.toFixed(2))
        playheadCapRef.current.setAttribute('aria-valuetext', formattedTc)
      }

      const selTrackId = store.selectedTrackId
      const grDb =
        t.isAudioActive && selTrackId ? (t.trackGainReductionDb.get(selTrackId) ?? 0) : 0
      const absGr = Math.abs(grDb)
      if (grReadoutRef.current) {
        grReadoutRef.current.textContent = `GR \u2212${absGr.toFixed(1)} dB`
      }
      if (grBarRef.current) {
        const normGr = Math.min(1, absGr / 18)
        grBarRef.current.style.transform = `scaleX(${normGr.toFixed(3)})`
      }

      if (liveNoteRef.current) {
        liveNoteRef.current.textContent =
          t.isAudioActive && t.liveDetectedNote ? t.liveDetectedNote : '--'
      }
      if (liveCentsRef.current) {
        if (
          t.isAudioActive &&
          t.liveCentsDeviation !== null &&
          Number.isFinite(t.liveCentsDeviation)
        ) {
          const rounded = Math.round(t.liveCentsDeviation)
          const sign = rounded > 0 ? '+' : rounded < 0 ? '\u2212' : ''
          liveCentsRef.current.textContent = `${sign}${Math.abs(rounded)}¢`
          liveCentsRef.current.style.color =
            liveCentsRef.current.dataset.processingActive === 'true'
              ? 'var(--accent-red)'
              : 'var(--ink-secondary)'
        } else {
          liveCentsRef.current.textContent = '0¢'
          liveCentsRef.current.style.color = 'var(--ink-muted)'
        }
      }
    }

    // 8. Live Pitch Tuner gauge, trace canvas (60 Hz), and stabilized text readouts
    if (store.isTunerOpen) {
      tunerFrameRef.current?.(now, shouldUpdateText)
    }
  }

  // Synchronous zero-render visual sync hook called by Timeline / Pitch Editor during scrubs
  const handleScrubFrame = useCallback(() => {
    applyFrameRef.current(performance.now(), true)
  }, [])

  // Initialize & dispose AudioEngine once on mount/unmount, then wire Finder .inton open handshake
  useEffect(() => {
    let cancelled = false
    audioEngine.confirmReplacement = confirmReplacement
    audioEngine.init()

    const api = window.intonApi
    const unsubExternalOpen = api?.onExternalOpenRequest((req) => {
      void audioEngine.handleExternalOpenRequest(req)
    })
    if (api?.consumePendingOpenFile) {
      void api.consumePendingOpenFile().then((pending) => {
        if (!cancelled && pending) {
          void audioEngine.handleExternalOpenRequest(pending)
        }
      })
    }

    return () => {
      cancelled = true
      unsubExternalOpen?.()
      audioEngine.dispose()
    }
  }, [])

  // Imperatively sync paused/seeked playheadSec without subscribing React to playheadSec
  useEffect(() => {
    const unsub = useDawStore.subscribe((state, prevState) => {
      if (
        state.playheadSec !== prevState.playheadSec ||
        state.zoomPxPerSec !== prevState.zoomPxPerSec ||
        state.selectedTrackId !== prevState.selectedTrackId
      ) {
        applyFrameRef.current(performance.now(), true)
      }
    })
    return unsub
  }, [])

  // Native macOS menu actions via preload IPC
  useEffect(() => {
    const unsub = window.intonApi?.onMenuAction((action: MenuAction) => {
      if (action === 'save-before-close') {
        void audioEngine.saveBeforeClose().catch(() => false).then((saved) =>
          window.intonApi?.finishCloseSave(saved),
        )
        return
      }
      if (document.querySelector('dialog.replace-session[open]')) return
      const store = useDawStore.getState()
      const modalOpen = store.isExportModalOpen || store.isImportModalOpen
      switch (action) {
        case 'new-project':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          void audioEngine.newProjectAndClearWebSession()
          break
        case 'new-vocal-layer':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          store.addTrack('vocal', undefined, { autoArm: true })
          break
        case 'open-project':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          void audioEngine.openProject()
          break
        case 'save-project':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          void audioEngine.saveProject(false)
          break
        case 'save-project-as':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          void audioEngine.saveProject(true)
          break
        case 'import-audio':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          store.setImportModalOpen(true)
          break
        case 'export-wav':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          store.setExportModalOpen(true)
          break
        case 'load-demo':
          if (store.isRecording || store.isCountingIn || modalOpen) return
          void audioEngine.loadDemoSession()
          break
        case 'toggle-tuner':
          if (modalOpen) return
          audioEngine.unlockAudioSync(!store.isTunerOpen ? 'play-and-record' : 'playback')
          store.toggleTunerOpen()
          break
        case 'undo':
          if (isEditableTarget(document.activeElement)) {
            document.execCommand('undo')
            return
          }
          if (modalOpen || store.isCountingIn || store.isRecording) return
          store.undo()
          break
        case 'redo':
          if (isEditableTarget(document.activeElement)) {
            document.execCommand('redo')
            return
          }
          if (modalOpen || store.isCountingIn || store.isRecording) return
          store.redo()
          break
      }
    })
    return () => {
      unsub?.()
    }
  }, [])

  // Global keyboard shortcuts gated by isEditableTarget
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()
      const store = useDawStore.getState()
      const modalOpen = store.isExportModalOpen || store.isImportModalOpen

      // Cmd/Ctrl+S works anywhere
      if (mod && key === 's') {
        e.preventDefault()
        if (!store.isRecording && !store.isCountingIn && !modalOpen) {
          void audioEngine.saveProject(e.shiftKey)
        }
        return
      }

      if (isEditableTarget(e.target)) return

      // Skip transport, clip & undo shortcuts while modal dialog is open
      if (modalOpen) return

      // Browser-only fallback for Cmd/Ctrl+I (Electron uses native menu IPC)
      if (!window.intonApi && mod && !e.shiftKey && key === 'i') {
        e.preventDefault()
        if (!store.isRecording && !store.isCountingIn) {
          store.setImportModalOpen(true)
        }
        return
      }

      // Browser-only fallback for Shift+Cmd/Ctrl+N (Electron uses native menu IPC)
      if (!window.intonApi && mod && e.shiftKey && key === 'n') {
        e.preventDefault()
        if (!store.isRecording && !store.isCountingIn) {
          store.addTrack('vocal', undefined, { autoArm: true })
        }
        return
      }

      // Browser-only fallback for Shift+Cmd/Ctrl+T (Electron uses native Tools menu IPC)
      if (!window.intonApi && mod && e.shiftKey && key === 't') {
        e.preventDefault()
        audioEngine.unlockAudioSync(!store.isTunerOpen ? 'play-and-record' : 'playback')
        store.toggleTunerOpen()
        return
      }

      // Undo / Redo
      if (mod && key === 'z') {
        e.preventDefault()
        if (store.isRecording || store.isCountingIn) return
        if (e.shiftKey) {
          store.redo()
        } else {
          store.undo()
        }
        return
      }

      if (e.code === 'Space' && !mod && !e.altKey) {
        e.preventDefault()
        if (audioEngine.telemetry.isScrubbing) return
        audioEngine.unlockAudioSync()
        if (store.isRecording || store.isCountingIn) {
          void audioEngine.stopRecording()
        } else if (store.isPlaying) {
          audioEngine.pause()
        } else {
          void audioEngine.play()
        }
        return
      }

      if (key === 'r' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault()
        if (audioEngine.telemetry.isScrubbing) return
        const stopping = store.isRecording || store.isCountingIn
        audioEngine.unlockAudioSync(stopping ? 'playback' : 'play-and-record')
        if (stopping) {
          void audioEngine.stopRecording()
        } else {
          void audioEngine.startRecording()
        }
        return
      }

      if (key === 't' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault()
        audioEngine.unlockAudioSync(!store.isTunerOpen ? 'play-and-record' : 'playback')
        store.toggleTunerOpen()
        return
      }

      if (key === 's' && !mod && !e.altKey && !e.shiftKey) {
        if (store.isRecording || store.isCountingIn) return
        if (store.selectedTrackId && store.selectedClipId) {
          e.preventDefault()
          const currentSec = audioEngine.telemetry.isAudioActive
            ? audioEngine.telemetry.playheadSec
            : store.playheadSec
          store.splitClipAt(store.selectedTrackId, store.selectedClipId, currentSec)
        }
        return
      }

      if (key === 'm' && !mod && !e.altKey && !e.shiftKey) {
        if (store.selectedTrackId) {
          e.preventDefault()
          store.toggleTrackMute(store.selectedTrackId)
        }
        return
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && !mod && !e.altKey) {
        if (store.isRecording || store.isCountingIn) return
        // Never delete a timeline clip when the user is resetting a note inside the Pitch Editor
        if (
          e.target instanceof HTMLElement &&
          e.target.closest('[data-testid="pitch-contour-canvas"]')
        ) {
          return
        }
        if (store.selectedTrackId && store.selectedClipId) {
          e.preventDefault()
          store.deleteClip(store.selectedTrackId, store.selectedClipId)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // Window-level drag-and-drop audio import (prevents browser navigation)
  useEffect(() => {
    let dragDepth = 0

    const onDragEnter = (e: DragEvent) => {
      e.preventDefault()
      dragDepth++
      if (e.dataTransfer?.types.includes('Files') && !useDawStore.getState().isImportModalOpen) {
        setIsDragOver(true)
      }
    }

    const onDragOver = (e: DragEvent) => {
      e.preventDefault()
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy'
      }
    }

    const onDragLeave = (e: DragEvent) => {
      e.preventDefault()
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) {
        setIsDragOver(false)
      }
    }

    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      dragDepth = 0
      setIsDragOver(false)

      const store = useDawStore.getState()
      if (store.isRecording || store.isCountingIn || store.isImportModalOpen) return
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (files.length === 0) return

      void importAudioFromFiles(files)
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [])

  // Single rAF telemetry loop driving 60fps DOM refs outside React state
  useEffect(() => {
    let cancelled = false

    const shouldRun =
      isPlaying ||
      isRecording ||
      isCountingIn ||
      isMicPopoverOpen ||
      isTunerOpen ||
      audioEngine.telemetry.isAudioActive ||
      audioEngine.telemetry.isScrubbing

    // Always sync immediately on state/zoom/track updates
    applyFrameRef.current(performance.now(), true)

    if (!shouldRun) {
      return
    }

    const tick = (now: number) => {
      if (cancelled) return
      applyFrameRef.current(now, false)
      const s = useDawStore.getState()
      if (
        audioEngine.telemetry.isAudioActive ||
        audioEngine.telemetry.isScrubbing ||
        s.isPlaying ||
        s.isRecording ||
        s.isCountingIn ||
        s.isMicPopoverOpen ||
        s.isTunerOpen
      ) {
        rafIdRef.current = requestAnimationFrame(tick)
      } else {
        // Final settle pass so meters zero cleanly, then idle
        applyFrameRef.current(now, true)
        rafIdRef.current = null
      }
    }

    rafIdRef.current = requestAnimationFrame(tick)

    return () => {
      cancelled = true
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = null
      }
    }
  }, [
    isPlaying,
    isRecording,
    isCountingIn,
    isMicPopoverOpen,
    isTunerOpen,
    zoomPxPerSec,
    selectedTrackId,
    viewportMode,
    mobileTab,
  ])

  const handleNoopToggleExpand = useCallback(() => undefined, [])

  return (
    <div
      data-testid="inton-app"
      data-viewport-mode={viewportMode}
      className="inton-app-shell flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {isMobile ? (
        <>
          <MobileTopBar
            isLandscape={isMobileLandscape}
            activeTab={mobileTab}
            onSelectTab={setMobileTab}
            onOpenProjectSheet={() => setIsProjectSheetOpen(true)}
            timecodeRef={timecodeRef}
            micMeterElsRef={micMeterElsRef}
          />

          <StatusBanner />

          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {mobileTab === 'tracks' ? (
              <Timeline
                playheadRef={playheadRef}
                playheadCapRef={playheadCapRef}
                trackMeterElsRef={trackMeterElsRef}
                masterMeterLRef={masterMeterLRef}
                masterMeterRRef={masterMeterRRef}
                liveRecClipRef={liveRecClipRef}
                liveRecCanvasRef={liveRecCanvasRef}
                isMobile={true}
                isMobileLandscape={isMobileLandscape}
                onScrubFrame={handleScrubFrame}
              />
            ) : mobileTab === 'pitch' ? (
              selectedTrack ? (
                <PitchInspector
                  track={selectedTrack}
                  isExpanded={true}
                  isMobile={true}
                  isMobileLandscape={isMobileLandscape}
                  onToggleExpand={handleNoopToggleExpand}
                  viewport={mobilePitchViewport}
                  onViewportChange={setMobilePitchViewport}
                  liveNoteRef={liveNoteRef}
                  liveCentsRef={liveCentsRef}
                  pitchPlayheadRef={pitchPlayheadRef}
                  contourMetaRef={contourMetaRef}
                  onScrubFrame={handleScrubFrame}
                />
              ) : (
                <div
                  className="flex-1 flex items-center justify-center p-6 text-center"
                  style={{
                    fontSize: '10px',
                    fontWeight: 600,
                    letterSpacing: '0.1em',
                    color: 'var(--ink-muted)',
                  }}
                >
                  ADD A LAYER IN 01 TRACKS TO INSPECT PITCH CORRECTION
                </div>
              )
            ) : selectedTrack ? (
              <div
                data-testid="mobile-tone-workspace"
                className="flex-1 min-h-0 p-2.5 overflow-hidden"
                style={{ backgroundColor: 'var(--bg-canvas)' }}
              >
                <div
                  className="w-full h-full rounded-[4px] border p-3.5 overflow-hidden"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                  }}
                >
                  <ToneStrip
                    track={selectedTrack}
                    isMobile={true}
                    grReadoutRef={grReadoutRef}
                    grBarRef={grBarRef}
                  />
                </div>
              </div>
            ) : (
              <div
                className="flex-1 flex items-center justify-center p-6 text-center"
                style={{
                  fontSize: '10px',
                  fontWeight: 600,
                  letterSpacing: '0.1em',
                  color: 'var(--ink-muted)',
                }}
              >
                ADD A LAYER IN 01 TRACKS TO SHAPE VOCAL TONE
              </div>
            )}
          </div>

          {!isMobileLandscape && (
            <MobileTransportDock
              activeTab={mobileTab}
              onSelectTab={setMobileTab}
              masterMeterLRef={masterMeterLRef}
              masterMeterRRef={masterMeterRRef}
            />
          )}

          <MobileProjectSheet
            isOpen={isProjectSheetOpen}
            onClose={() => setIsProjectSheetOpen(false)}
          />
        </>
      ) : (
        <>
          <TopBar timecodeRef={timecodeRef} micMeterElsRef={micMeterElsRef} />

          <StatusBanner />

          <Timeline
            playheadRef={playheadRef}
            playheadCapRef={playheadCapRef}
            trackMeterElsRef={trackMeterElsRef}
            masterMeterLRef={masterMeterLRef}
            masterMeterRRef={masterMeterRRef}
            liveRecClipRef={liveRecClipRef}
            liveRecCanvasRef={liveRecCanvasRef}
            onScrubFrame={handleScrubFrame}
          />

          <InspectorPanel
            liveNoteRef={liveNoteRef}
            liveCentsRef={liveCentsRef}
            pitchPlayheadRef={pitchPlayheadRef}
            contourMetaRef={contourMetaRef}
            grReadoutRef={grReadoutRef}
            grBarRef={grBarRef}
            onScrubFrame={handleScrubFrame}
          />
        </>
      )}

      <LiveTunerPanel tunerFrameRef={tunerFrameRef} isMobile={isMobile} />
      <ImportStemsModal />
      <ExportModal />

      {isDragOver && (
        <div className="drop-overlay" aria-live="polite">
          <div
            className="px-6 py-4 rounded-[4px] border text-center"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--ink-primary)',
            }}
          >
            <div className="sw-section-label mb-1">DROP AUDIO OR STEMS TO IMPORT</div>
            <div style={{ fontSize: '11px', color: 'var(--ink-secondary)' }}>
              MP3 · WAV · M4A · AIFF · FLAC — auto-detects vocal &amp; backing tracks
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
