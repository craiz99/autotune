import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { audioEngine, LIVE_TUNER_TRACE_CAPACITY } from '../../audio/audioEngine'
import {
  buildScaleMask,
  evaluateTunerPitch,
  hzToMidiWithRef,
  NOTE_NAMES,
  resolveTunerTargetMidi,
  TUNER_DEFAULT_REF_A4_HZ,
  TUNER_IN_TUNE_CENTS,
  TUNER_REF_A4_MAX_HZ,
  TUNER_REF_A4_MIN_HZ,
} from '../../shared/musicTheory'
import type { MicDiagnosticsState, NoteClass, ScaleId, TunerScaleMode } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'

export type TunerFrameUpdater = (nowMs: number, forceText: boolean) => void

export interface LiveTunerPanelProps {
  tunerFrameRef: React.MutableRefObject<TunerFrameUpdater | null>
  isMobile?: boolean
}

const PANEL_WIDTH_DESKTOP = 316
const VIEWPORT_MARGIN = 12
const TOP_SAFE_OFFSET = 60
const BREATH_HOLD_MS = 600
const TRACE_WINDOW_MS = 3000
const TRACE_HEIGHT_PX = 66
const GAUGE_RANGE_CENTS = 50
const AMBER_THRESHOLD_CENTS = 22

function getCentsColorToken(absCents: number): string {
  if (absCents <= TUNER_IN_TUNE_CENTS) return 'var(--accent-green)'
  if (absCents <= AMBER_THRESHOLD_CENTS) return 'var(--accent-amber)'
  return 'var(--accent-red)'
}

function getCentsSoftBgToken(absCents: number): string {
  if (absCents <= TUNER_IN_TUNE_CENTS) return 'var(--accent-green-soft)'
  if (absCents <= AMBER_THRESHOLD_CENTS) return 'var(--accent-amber-soft)'
  return 'var(--accent-red-soft)'
}

function formatSignedCents(cents: number): string {
  const rounded = Math.round(cents)
  if (rounded === 0) return '0¢'
  const sign = rounded > 0 ? '+' : '\u2212'
  return `${sign}${Math.abs(rounded)}¢`
}

const GAUGE_TICKS = [-50, -40, -30, -25, -20, -10, 0, 10, 20, 25, 30, 40, 50] as const

export const LiveTunerPanel: React.FC<LiveTunerPanelProps> = ({
  tunerFrameRef,
  isMobile = false,
}) => {
  const isOpen = useDawStore((s) => s.isTunerOpen)
  const setTunerOpen = useDawStore((s) => s.setTunerOpen)
  const setMicPopoverOpen = useDawStore((s) => s.setMicPopoverOpen)
  const scaleMode = useDawStore((s) => s.tunerScaleMode)
  const feel = useDawStore((s) => s.tunerFeel)
  const refA4Hz = useDawStore((s) => s.tunerRefA4Hz)
  const setTunerScaleMode = useDawStore((s) => s.setTunerScaleMode)
  const setTunerFeel = useDawStore((s) => s.setTunerFeel)
  const setTunerRefA4Hz = useDawStore((s) => s.setTunerRefA4Hz)
  const projectKey = useDawStore((s) => s.project.projectKey)
  const projectScale = useDawStore((s) => s.project.projectScale)

  const [micDiag, setMicDiag] = useState<MicDiagnosticsState>(() => audioEngine.getMicDiagnostics())
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null)
  const [isDragging, setIsDragging] = useState(false)

  const panelRef = useRef<HTMLDivElement | null>(null)
  const dragStateRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    originX: number
    originY: number
  } | null>(null)

  // Imperative DOM & Canvas refs driven exclusively by App.tsx's single 60 Hz rAF loop
  const readoutWrapRef = useRef<HTMLDivElement | null>(null)
  const noteRef = useRef<HTMLSpanElement | null>(null)
  const keyBadgeRef = useRef<HTMLSpanElement | null>(null)
  const centsRef = useRef<HTMLSpanElement | null>(null)
  const statusPillRef = useRef<HTMLSpanElement | null>(null)
  const hzRef = useRef<HTMLSpanElement | null>(null)
  const gaugeFillRef = useRef<HTMLDivElement | null>(null)
  const gaugeNeedleRef = useRef<HTMLDivElement | null>(null)
  const traceCanvasRef = useRef<HTMLCanvasElement | null>(null)

  // Imperative visual smoothing state (never triggers React renders)
  const smoothStateRef = useRef({
    displayCents: 0,
    textCents: 0,
    hasGaugeSample: false,
    prevTargetMidi: null as number | null,
    lastTargetMidi: null as number | null,
  })

  // Cached resolved CSS color tokens for Canvas rendering
  const colorsRef = useRef({
    green: '#1E7A46',
    greenSoft: 'rgba(30, 122, 70, 0.11)',
    amber: '#B26A00',
    red: '#D92B2B',
    hairline: '#D4D2C9',
    grid: 'rgba(212, 210, 201, 0.55)',
    muted: '#66645C',
  })

  useEffect(() => {
    const cs = getComputedStyle(document.documentElement)
    const get = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback
    colorsRef.current = {
      green: get('--accent-green', '#1E7A46'),
      greenSoft: get('--accent-green-soft', 'rgba(30, 122, 70, 0.11)'),
      amber: get('--accent-amber', '#B26A00'),
      red: get('--accent-red', '#D92B2B'),
      hairline: get('--border-hairline', '#D4D2C9'),
      grid: get('--border-grid', 'rgba(212, 210, 201, 0.55)'),
      muted: get('--ink-muted', '#66645C'),
    }
  }, [])

  // Acquire & release ref-counted 'tuner' mic lease cleanly with open state
  useEffect(() => {
    if (!isOpen) return

    smoothStateRef.current = {
      displayCents: 0,
      textCents: 0,
      hasGaugeSample: false,
      prevTargetMidi: null,
      lastTargetMidi: null,
    }

    const unsub = audioEngine.subscribeDiagnostics(setMicDiag)
    setMicDiag(audioEngine.getMicDiagnostics())
    void audioEngine.acquireMicTuner()

    return () => {
      unsub()
      audioEngine.releaseMicTuner()
    }
  }, [isOpen])

  // Clamp floating position inside viewport on mount & window resize (desktop)
  useLayoutEffect(() => {
    if (!isOpen || isMobile) return
    const clampToViewport = () => {
      const panelW = panelRef.current?.offsetWidth || PANEL_WIDTH_DESKTOP
      const panelH = panelRef.current?.offsetHeight || 274
      const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - panelW - VIEWPORT_MARGIN)
      const maxY = Math.max(TOP_SAFE_OFFSET, window.innerHeight - panelH - VIEWPORT_MARGIN)
      setPosition((prev) => {
        if (!prev) {
          return { x: maxX, y: TOP_SAFE_OFFSET }
        }
        const nx = Math.max(VIEWPORT_MARGIN, Math.min(prev.x, maxX))
        const ny = Math.max(TOP_SAFE_OFFSET, Math.min(prev.y, maxY))
        return nx === prev.x && ny === prev.y ? prev : { x: nx, y: ny }
      })
    }
    clampToViewport()
    window.addEventListener('resize', clampToViewport)
    return () => window.removeEventListener('resize', clampToViewport)
  }, [isOpen, isMobile])

  // Register imperative 60 Hz rAF frame updater with App.tsx
  useEffect(() => {
    if (!isOpen) {
      tunerFrameRef.current = null
      return
    }

    const drawTrace = (
      nowMs: number,
      refA4: number,
      activeScaleMode: TunerScaleMode,
      activeProjectKey: NoteClass,
      activeProjectScale: ScaleId,
    ) => {
      const canvas = traceCanvasRef.current
      if (!canvas) return
      const cssW = Math.max(120, canvas.clientWidth || 284)
      const cssH = Math.max(48, canvas.clientHeight || TRACE_HEIGHT_PX)
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const targetW = Math.round(cssW * dpr)
      const targetH = Math.round(cssH * dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      ctx.save()
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, cssW, cssH)

      const colors = colorsRef.current
      const midY = cssH * 0.5
      const centsToY = (c: number) => {
        const clamped = Math.max(-GAUGE_RANGE_CENTS, Math.min(GAUGE_RANGE_CENTS, c))
        return midY - (clamped / GAUGE_RANGE_CENTS) * (cssH * 0.44)
      }

      // Pale green ±8¢ in-tune horizontal ribbon
      const bandTop = centsToY(TUNER_IN_TUNE_CENTS)
      const bandBot = centsToY(-TUNER_IN_TUNE_CENTS)
      ctx.fillStyle = colors.greenSoft
      ctx.fillRect(0, bandTop, cssW, bandBot - bandTop)

      // Subtle vertical 1-second gridlines
      ctx.strokeStyle = colors.grid
      ctx.lineWidth = 1
      for (let sec = 1; sec <= 2; sec++) {
        const gx = Math.round((sec / 3) * cssW) + 0.5
        ctx.beginPath()
        ctx.moveTo(gx, 0)
        ctx.lineTo(gx, cssH)
        ctx.stroke()
      }

      // Horizontal 0¢ centerline
      ctx.strokeStyle = colors.hairline
      ctx.beginPath()
      ctx.moveTo(0, Math.round(midY) + 0.5)
      ctx.lineTo(cssW, Math.round(midY) + 0.5)
      ctx.stroke()

      // Plot last 3.0 seconds chronologically from preallocated circular ring buffer,
      // resolving each sample's target note independently with scale hysteresis so earlier
      // note segments remain centered relative to their own targets across note changes & breaths.
      const lt = audioEngine.telemetry.liveTuner
      const count = lt.traceCount
      if (count > 0) {
        const startTs = nowMs - TRACE_WINDOW_MS
        const oldestIdx =
          (lt.traceWriteIdx - count + LIVE_TUNER_TRACE_CAPACITY) % LIVE_TUNER_TRACE_CAPACITY
        const scaleMask = buildScaleMask(activeProjectKey, activeProjectScale)

        let prevX = 0
        let prevY = 0
        let prevMidi = Number.NaN
        let prevTargetMidi: number | null = null
        let hasPrev = false

        ctx.lineWidth = 1.75
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'

        for (let i = 0; i < count; i++) {
          const idx = (oldestIdx + i) % LIVE_TUNER_TRACE_CAPACITY
          const ts = lt.traceTimestamps[idx]
          if (ts < startTs) continue

          const voiced = lt.traceVoiced[idx] === 1
          const hz = lt.traceHz[idx]
          if (!voiced || !(hz > 0)) {
            hasPrev = false
            prevMidi = Number.NaN
            prevTargetMidi = null
            continue
          }

          const midi = hzToMidiWithRef(hz, refA4)
          if (!Number.isFinite(midi)) {
            hasPrev = false
            prevMidi = Number.NaN
            prevTargetMidi = null
            continue
          }

          const sampleTargetMidi = resolveTunerTargetMidi(
            midi,
            activeScaleMode,
            scaleMask,
            prevTargetMidi,
          )
          const cents = (midi - sampleTargetMidi) * 100
          const x = ((ts - startTs) / TRACE_WINDOW_MS) * cssW
          const y = centsToY(cents)

          if (
            hasPrev &&
            prevTargetMidi === sampleTargetMidi &&
            Number.isFinite(prevMidi) &&
            Math.abs(midi - prevMidi) < 0.75
          ) {
            const absC = Math.abs(cents)
            ctx.strokeStyle =
              absC <= TUNER_IN_TUNE_CENTS
                ? colors.green
                : absC <= AMBER_THRESHOLD_CENTS
                  ? colors.amber
                  : colors.red
            ctx.beginPath()
            ctx.moveTo(prevX, prevY)
            ctx.lineTo(x, y)
            ctx.stroke()
          }

          prevX = x
          prevY = y
          prevMidi = midi
          prevTargetMidi = sampleTargetMidi
          hasPrev = true
        }
      }

      ctx.restore()
    }

    const updateFrame: TunerFrameUpdater = (nowMs: number, forceText: boolean) => {
      const store = useDawStore.getState()
      const lt = audioEngine.telemetry.liveTuner
      const st = smoothStateRef.current

      const isLiveVoiced = lt.active && lt.voiced && lt.hz > 0
      const holdAgeMs = lt.lastVoicedAtMs > 0 ? nowMs - lt.lastVoicedAtMs : Number.POSITIVE_INFINITY
      const isHolding = !isLiveVoiced && lt.active && lt.lastVoicedHz > 0 && holdAgeMs <= BREATH_HOLD_MS
      const activeHz = isLiveVoiced ? lt.hz : isHolding ? lt.lastVoicedHz : 0

      const evaluation =
        activeHz > 0
          ? evaluateTunerPitch(activeHz, {
              refA4Hz: store.tunerRefA4Hz,
              scaleMode: store.tunerScaleMode,
              projectKey: store.project.projectKey,
              projectScale: store.project.projectScale,
              prevTargetMidi: st.prevTargetMidi,
              inTuneThresholdCents: TUNER_IN_TUNE_CENTS,
            })
          : null

      if (evaluation) {
        const noteChanged =
          st.lastTargetMidi !== null && st.lastTargetMidi !== evaluation.targetMidi
        st.prevTargetMidi = evaluation.targetMidi
        st.lastTargetMidi = evaluation.targetMidi

        // Gauge needle smoothing: FAST tracks instantaneously (0 perceived lag), SMOOTH gently damps vibrato
        const gaugeAlpha = store.tunerFeel === 'smooth' ? 0.22 : 0.68
        const textAlpha = store.tunerFeel === 'smooth' ? 0.18 : 0.34

        const isFirstSample = !st.hasGaugeSample
        if (isFirstSample || noteChanged) {
          st.displayCents = evaluation.cents
          st.textCents = evaluation.cents
          st.hasGaugeSample = true
        } else if (isLiveVoiced) {
          st.displayCents += (evaluation.cents - st.displayCents) * gaugeAlpha
          st.textCents += (evaluation.cents - st.textCents) * textAlpha
        }

        const clampedGauge = Math.max(
          -GAUGE_RANGE_CENTS,
          Math.min(GAUGE_RANGE_CENTS, st.displayCents),
        )
        const normPos = clampedGauge / GAUGE_RANGE_CENTS // -1 .. +1
        const pctFromCenter = normPos * 50 // -50% .. +50%
        const absGauge = Math.abs(st.displayCents)
        const gaugeColor = getCentsColorToken(absGauge)

        if (readoutWrapRef.current) {
          readoutWrapRef.current.style.opacity = isHolding ? '0.45' : '1'
        }

        if (gaugeNeedleRef.current) {
          gaugeNeedleRef.current.style.opacity = isHolding ? '0.45' : '1'
          gaugeNeedleRef.current.style.left = `${(50 + pctFromCenter).toFixed(2)}%`
          gaugeNeedleRef.current.style.backgroundColor = gaugeColor
        }

        if (gaugeFillRef.current) {
          const widthPct = Math.abs(pctFromCenter)
          const leftPct = pctFromCenter >= 0 ? 50 : 50 + pctFromCenter
          gaugeFillRef.current.style.opacity = isHolding ? '0.28' : '0.45'
          gaugeFillRef.current.style.left = `${leftPct.toFixed(2)}%`
          gaugeFillRef.current.style.width = `${widthPct.toFixed(2)}%`
          gaugeFillRef.current.style.backgroundColor = gaugeColor
        }

        if (forceText || noteChanged || isFirstSample) {
          const absText = Math.abs(st.textCents)
          const textColor = getCentsColorToken(absText)
          const softBg = getCentsSoftBgToken(absText)

          if (noteRef.current) {
            noteRef.current.textContent = evaluation.targetNoteName
            noteRef.current.style.color = 'var(--ink-primary)'
          }
          if (keyBadgeRef.current) {
            if (evaluation.inProjectKey) {
              keyBadgeRef.current.textContent = 'IN KEY'
              keyBadgeRef.current.style.backgroundColor = 'var(--accent-green-soft)'
              keyBadgeRef.current.style.color = 'var(--accent-green)'
            } else {
              keyBadgeRef.current.textContent = 'OUT OF KEY'
              keyBadgeRef.current.style.backgroundColor = 'var(--accent-amber-soft)'
              keyBadgeRef.current.style.color = 'var(--accent-amber)'
            }
            keyBadgeRef.current.style.opacity = '1'
          }
          if (centsRef.current) {
            centsRef.current.textContent = formatSignedCents(st.textCents)
            centsRef.current.style.color = textColor
          }
          if (statusPillRef.current) {
            const label =
              absText <= TUNER_IN_TUNE_CENTS
                ? 'IN TUNE'
                : st.textCents < 0
                  ? 'FLAT'
                  : 'SHARP'
            statusPillRef.current.textContent = label
            statusPillRef.current.style.backgroundColor = softBg
            statusPillRef.current.style.color = textColor
          }
          if (hzRef.current) {
            hzRef.current.textContent = `${evaluation.hz.toFixed(1)} Hz`
            hzRef.current.style.color = 'var(--ink-secondary)'
          }
        }
      } else {
        st.hasGaugeSample = false
        st.prevTargetMidi = null
        st.lastTargetMidi = null

        if (readoutWrapRef.current) {
          readoutWrapRef.current.style.opacity = '1'
        }
        if (gaugeNeedleRef.current) {
          gaugeNeedleRef.current.style.opacity = '0.35'
          gaugeNeedleRef.current.style.left = '50%'
          gaugeNeedleRef.current.style.backgroundColor = 'var(--ink-muted)'
        }
        if (gaugeFillRef.current) {
          gaugeFillRef.current.style.opacity = '0'
          gaugeFillRef.current.style.width = '0%'
        }
        if (noteRef.current) {
          noteRef.current.textContent = '--'
          noteRef.current.style.color = 'var(--ink-muted)'
        }
        if (keyBadgeRef.current) {
          keyBadgeRef.current.textContent = `${NOTE_NAMES[store.project.projectKey]} ${store.tunerScaleMode === 'key' ? 'KEY' : 'CHR'}`
          keyBadgeRef.current.style.backgroundColor = 'var(--bg-subtle)'
          keyBadgeRef.current.style.color = 'var(--ink-muted)'
          keyBadgeRef.current.style.opacity = '0.85'
        }
        if (centsRef.current) {
          centsRef.current.textContent = '0¢'
          centsRef.current.style.color = 'var(--ink-muted)'
        }
        if (statusPillRef.current) {
          statusPillRef.current.textContent = 'LISTENING'
          statusPillRef.current.style.backgroundColor = 'var(--bg-subtle)'
          statusPillRef.current.style.color = 'var(--ink-muted)'
        }
        if (hzRef.current) {
          hzRef.current.textContent = '-- Hz'
          hzRef.current.style.color = 'var(--ink-muted)'
        }
      }

      drawTrace(
        nowMs,
        store.tunerRefA4Hz,
        store.tunerScaleMode,
        store.project.projectKey,
        store.project.projectScale,
      )
    }

    tunerFrameRef.current = updateFrame
    updateFrame(performance.now(), true)

    return () => {
      if (tunerFrameRef.current === updateFrame) {
        tunerFrameRef.current = null
      }
    }
  }, [isOpen, tunerFrameRef, scaleMode, feel, refA4Hz, projectKey, projectScale])

  if (!isOpen) return null

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isMobile) return
    if ((e.target as HTMLElement).closest('button')) return
    const rect = panelRef.current?.getBoundingClientRect()
    if (!rect) return
    e.currentTarget.setPointerCapture(e.pointerId)
    dragStateRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      originX: rect.left,
      originY: rect.top,
    }
    setIsDragging(true)
  }

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const panelW = panelRef.current?.offsetWidth || PANEL_WIDTH_DESKTOP
    const panelH = panelRef.current?.offsetHeight || 274
    const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - panelW - VIEWPORT_MARGIN)
    const maxY = Math.max(TOP_SAFE_OFFSET, window.innerHeight - panelH - VIEWPORT_MARGIN)
    const nextX = Math.max(
      VIEWPORT_MARGIN,
      Math.min(drag.originX + (e.clientX - drag.startClientX), maxX),
    )
    const nextY = Math.max(
      TOP_SAFE_OFFSET,
      Math.min(drag.originY + (e.clientY - drag.startClientY), maxY),
    )
    setPosition({ x: Math.round(nextX), y: Math.round(nextY) })
  }

  const handleHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId === e.pointerId) {
      dragStateRef.current = null
      setIsDragging(false)
    }
  }

  const micIssueMessage = (() => {
    if (micDiag.permissionStatus === 'denied' || micDiag.permissionStatus === 'restricted') {
      return 'Microphone access denied.'
    }
    if (micDiag.isTrackMuted) {
      return 'Microphone track is muted.'
    }
    if (micDiag.silentZeroWarning === 'other-channel') {
      return 'Signal detected on another input channel.'
    }
    if (micDiag.silentZeroWarning === 'all-zero') {
      return 'No mic signal detected (digital zero).'
    }
    if (micDiag.errorMessage) {
      return micDiag.errorMessage
    }
    return null
  })()

  const liveDotColor = micIssueMessage
    ? 'var(--accent-red)'
    : micDiag.permissionStatus === 'granted'
      ? 'var(--accent-green)'
      : 'var(--ink-muted)'

  const desktopStyle: React.CSSProperties = position
    ? {
        top: position.y,
        left: position.x,
        width: PANEL_WIDTH_DESKTOP,
        maxWidth: 'calc(100vw - 24px)',
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-strong)',
      }
    : {
        top: TOP_SAFE_OFFSET,
        right: 14,
        width: PANEL_WIDTH_DESKTOP,
        maxWidth: 'calc(100vw - 24px)',
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-strong)',
      }

  const mobileStyle: React.CSSProperties = {
    top: 'calc(var(--topbar-height) + 8px)',
    left: '50%',
    transform: 'translateX(-50%)',
    width: 'min(340px, calc(100vw - 20px))',
    backgroundColor: 'var(--bg-surface)',
    borderColor: 'var(--border-strong)',
  }

  const inTuneWidthPct = (TUNER_IN_TUNE_CENTS / GAUGE_RANGE_CENTS) * 100 // 16% (±8¢ of ±50¢)

  return (
    <section
      ref={panelRef}
      role="region"
      aria-label="Live Pitch Tuner"
      data-testid="live-tuner-panel"
      className="fixed z-30 rounded-[4px] border overflow-hidden"
      style={isMobile ? mobileStyle : desktopStyle}
    >
      {/* Draggable Swiss Header */}
      <div
        data-testid="tuner-drag-handle"
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
        className="flex items-center justify-between gap-2 px-3 py-2 border-b"
        style={{
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-canvas)',
          cursor: isMobile ? 'default' : isDragging ? 'grabbing' : 'grab',
          touchAction: 'none',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {!isMobile && (
            <svg
              width="8"
              height="12"
              viewBox="0 0 8 12"
              fill="currentColor"
              aria-hidden="true"
              style={{ color: 'var(--border-strong)', flexShrink: 0 }}
            >
              <circle cx="2" cy="2.5" r="1" />
              <circle cx="6" cy="2.5" r="1" />
              <circle cx="2" cy="6" r="1" />
              <circle cx="6" cy="6" r="1" />
              <circle cx="2" cy="9.5" r="1" />
              <circle cx="6" cy="9.5" r="1" />
            </svg>
          )}
          <span className="sw-section-label">LIVE TUNER</span>
          <span
            aria-hidden="true"
            className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
            style={{ backgroundColor: liveDotColor }}
          />
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!isMobile && (
            <kbd
              className="tabular inline-flex items-center justify-center rounded-[2px] border"
              title="Toggle Live Tuner (T)"
              style={{
                minWidth: 18,
                height: 18,
                padding: '0 4px',
                fontSize: '9px',
                fontWeight: 600,
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
                color: 'var(--ink-muted)',
              }}
            >
              T
            </kbd>
          )}
          <button
            type="button"
            data-testid="btn-tuner-close"
            aria-label="Close live pitch tuner"
            title="Close Live Tuner (T)"
            onClick={(e) => {
              e.currentTarget.blur()
              setTunerOpen(false)
            }}
            className="sw-btn sw-btn--compact"
            style={{ width: 20, height: 20, padding: 0, fontSize: '13px', lineHeight: 1 }}
          >
            ×
          </button>
        </div>
      </div>

      {/* Inline Mic Diagnostic Banner when input needs attention */}
      {micIssueMessage && (
        <div
          data-testid="tuner-mic-warning"
          className="flex items-center justify-between gap-2 px-3 py-1.5 border-b"
          style={{
            backgroundColor: 'var(--accent-red-soft)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <span
            className="truncate"
            style={{ fontSize: '9.5px', fontWeight: 600, color: 'var(--accent-red)' }}
          >
            {micIssueMessage}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.currentTarget.blur()
              setMicPopoverOpen(true)
            }}
            className="sw-btn sw-btn--compact shrink-0"
            style={{ height: 20, padding: '0 6px', fontSize: '8.5px' }}
          >
            MIC
          </button>
        </div>
      )}

      {/* Body: Note + Cents + Gauge + Live Trace + Footer */}
      <div className="px-3.5 pt-3 pb-2.5 flex flex-col gap-2.5">
        {/* Primary Readout Row */}
        <div
          ref={readoutWrapRef}
          className="flex items-start justify-between gap-2"
          style={{ transition: 'opacity 120ms ease' }}
        >
          {/* Left: Note + Octave & In-Key Badge */}
          <div className="flex flex-col items-start gap-1 min-w-0">
            <span
              ref={noteRef}
              data-testid="tuner-note"
              className="tabular"
              style={{
                fontSize: '36px',
                fontWeight: 800,
                lineHeight: 0.96,
                letterSpacing: '-0.02em',
                color: 'var(--ink-muted)',
                minWidth: 74,
              }}
            >
              --
            </span>
            <span
              ref={keyBadgeRef}
              data-testid="tuner-key-badge"
              className="px-1.5 py-0.5 rounded-[2px]"
              style={{
                fontSize: '8px',
                fontWeight: 700,
                letterSpacing: '0.07em',
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--ink-muted)',
              }}
            >
              {NOTE_NAMES[projectKey]} {scaleMode === 'key' ? 'KEY' : 'CHR'}
            </span>
          </div>

          {/* Right: Cents + Directional Pill + Hz */}
          <div className="flex flex-col items-end gap-1 shrink-0">
            <div className="flex items-center gap-1.5">
              <span
                ref={centsRef}
                data-testid="tuner-cents"
                className="tabular"
                style={{
                  fontSize: '21px',
                  fontWeight: 700,
                  lineHeight: 1,
                  letterSpacing: '-0.01em',
                  color: 'var(--ink-muted)',
                  minWidth: 58,
                  textAlign: 'right',
                }}
              >
                0¢
              </span>
              <span
                ref={statusPillRef}
                data-testid="tuner-status"
                className="px-1.5 py-0.5 rounded-[2px]"
                style={{
                  fontSize: '8px',
                  fontWeight: 700,
                  letterSpacing: '0.07em',
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--ink-muted)',
                  minWidth: 52,
                  textAlign: 'center',
                }}
              >
                LISTENING
              </span>
            </div>

            <span
              ref={hzRef}
              data-testid="tuner-hz"
              className="tabular"
              style={{
                fontSize: '10.5px',
                fontWeight: 600,
                color: 'var(--ink-muted)',
              }}
            >
              -- Hz
            </span>
          </div>
        </div>

        {/* Precision Swiss Horizontal ±50¢ Deviation Gauge */}
        <div className="flex flex-col gap-1" aria-hidden="true">
          <div
            className="relative w-full rounded-[2px] border overflow-hidden"
            style={{
              height: 24,
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
          >
            {/* Soft green ±8¢ in-tune center band */}
            <div
              className="absolute top-0 bottom-0"
              style={{
                left: `${(50 - inTuneWidthPct / 2).toFixed(2)}%`,
                width: `${inTuneWidthPct.toFixed(2)}%`,
                backgroundColor: 'var(--accent-green-soft)',
              }}
            />

            {/* Directional fill bar from center to current cents */}
            <div
              ref={gaugeFillRef}
              className="absolute top-1.5 bottom-1.5"
              style={{
                left: '50%',
                width: '0%',
                opacity: 0,
                backgroundColor: 'var(--accent-green)',
              }}
            />

            {/* Architectural tick marks */}
            {GAUGE_TICKS.map((tick) => {
              const leftPct = 50 + (tick / GAUGE_RANGE_CENTS) * 50
              const isMajor = tick === 0 || Math.abs(tick) === 25 || Math.abs(tick) === 50
              return (
                <div
                  key={tick}
                  className="absolute"
                  style={{
                    left: `${leftPct}%`,
                    top: isMajor ? 2 : 6,
                    bottom: isMajor ? 2 : 6,
                    width: 1,
                    backgroundColor:
                      tick === 0 ? 'var(--border-strong)' : 'var(--border-hairline)',
                    transform: 'translateX(-0.5px)',
                  }}
                />
              )
            })}

            {/* Crisp GPU-composited needle */}
            <div
              ref={gaugeNeedleRef}
              className="absolute top-0 bottom-0"
              style={{
                left: '50%',
                width: 2.5,
                transform: 'translateX(-1.25px)',
                backgroundColor: 'var(--ink-muted)',
                opacity: 0.35,
              }}
            />
          </div>

          <div
            className="flex items-center justify-between tabular"
            style={{ fontSize: '8.5px', fontWeight: 600, color: 'var(--ink-muted)' }}
          >
            <span>−50</span>
            <span>−25</span>
            <span style={{ color: 'var(--ink-secondary)' }}>0</span>
            <span>+25</span>
            <span>+50</span>
          </div>
        </div>

        {/* Compact 3-Second Live Scrolling Pitch Trace Canvas */}
        <div
          className="relative w-full rounded-[2px] border overflow-hidden"
          style={{
            height: TRACE_HEIGHT_PX,
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <canvas
            ref={traceCanvasRef}
            data-testid="tuner-trace-canvas"
            className="block w-full h-full"
          />
        </div>

        {/* Compact Control Footer: CHR/KEY · FAST/SMOOTH · A4 Calibration */}
        <div className="flex items-center justify-between gap-1.5 pt-0.5">
          <div className="sw-segmented" role="group" aria-label="Tuner scale mode">
            <button
              type="button"
              data-testid="tuner-mode-chr"
              aria-pressed={scaleMode === 'chromatic'}
              title="Chromatic (nearest semitone, ±50¢)"
              onClick={(e) => {
                e.currentTarget.blur()
                setTunerScaleMode('chromatic')
              }}
              className={`sw-segmented__item ${scaleMode === 'chromatic' ? 'is-active' : ''}`}
              style={{ height: 22, padding: '0 6px', fontSize: '8.5px' }}
            >
              CHR
            </button>
            <button
              type="button"
              data-testid="tuner-mode-key"
              aria-pressed={scaleMode === 'key'}
              title="Target nearest note in current Project Key & Scale"
              onClick={(e) => {
                e.currentTarget.blur()
                setTunerScaleMode('key')
              }}
              className={`sw-segmented__item ${scaleMode === 'key' ? 'is-active' : ''}`}
              style={{ height: 22, padding: '0 6px', fontSize: '8.5px' }}
            >
              KEY
            </button>
          </div>

          <div className="sw-segmented" role="group" aria-label="Tuner tracking feel">
            <button
              type="button"
              data-testid="tuner-feel-fast"
              aria-pressed={feel === 'fast'}
              title="Instantaneous tracking (shows live vibrato)"
              onClick={(e) => {
                e.currentTarget.blur()
                setTunerFeel('fast')
              }}
              className={`sw-segmented__item ${feel === 'fast' ? 'is-active' : ''}`}
              style={{ height: 22, padding: '0 6px', fontSize: '8.5px' }}
            >
              FAST
            </button>
            <button
              type="button"
              data-testid="tuner-feel-smooth"
              aria-pressed={feel === 'smooth'}
              title="Lightly damped tracking (steadier readout)"
              onClick={(e) => {
                e.currentTarget.blur()
                setTunerFeel('smooth')
              }}
              className={`sw-segmented__item ${feel === 'smooth' ? 'is-active' : ''}`}
              style={{ height: 22, padding: '0 6px', fontSize: '8.5px' }}
            >
              SMOOTH
            </button>
          </div>

          <div
            className="flex items-center rounded-[2px] border overflow-hidden shrink-0"
            style={{
              height: 22,
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-hairline)',
            }}
            role="group"
            aria-label="A4 reference pitch calibration"
          >
            <button
              type="button"
              data-testid="tuner-ref-a4-dec"
              aria-label="Decrease A4 reference frequency"
              disabled={refA4Hz <= TUNER_REF_A4_MIN_HZ}
              onClick={(e) => {
                e.currentTarget.blur()
                setTunerRefA4Hz(refA4Hz - 1)
              }}
              className="flex items-center justify-center bg-transparent border-0 cursor-pointer disabled:opacity-35"
              style={{ width: 18, height: 20, fontSize: '11px', color: 'var(--ink-secondary)' }}
            >
              −
            </button>
            <span
              data-testid="tuner-ref-a4"
              title="A4 reference frequency (double-click to reset to 440 Hz)"
              onDoubleClick={() => setTunerRefA4Hz(TUNER_DEFAULT_REF_A4_HZ)}
              className="tabular px-1 cursor-pointer"
              style={{
                fontSize: '8.5px',
                fontWeight: 700,
                color:
                  refA4Hz !== TUNER_DEFAULT_REF_A4_HZ
                    ? 'var(--ink-primary)'
                    : 'var(--ink-secondary)',
              }}
            >
              A4 {refA4Hz}
            </span>
            <button
              type="button"
              data-testid="tuner-ref-a4-inc"
              aria-label="Increase A4 reference frequency"
              disabled={refA4Hz >= TUNER_REF_A4_MAX_HZ}
              onClick={(e) => {
                e.currentTarget.blur()
                setTunerRefA4Hz(refA4Hz + 1)
              }}
              className="flex items-center justify-center bg-transparent border-0 cursor-pointer disabled:opacity-35"
              style={{ width: 18, height: 20, fontSize: '11px', color: 'var(--ink-secondary)' }}
            >
              +
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
