import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { canonicalizeNoteOverrides, clamp, midiToNoteName } from '../../shared/musicTheory'
import type {
  AssetMeta,
  Clip,
  DetectedNoteEvent,
  NoteTargetOverride,
  PitchContourOutput,
} from '../../shared/types'
import { useDawStore } from '../../store/dawStore'

export const PITCH_LEFT_GUTTER = 38
export const PITCH_LEFT_GUTTER_EXPANDED = 50
export const PITCH_RIGHT_PAD = 8

const TOP_PAD = 6
const BOTTOM_PAD = 6
const BOUNDARY_EPS = 1e-4
const DRAG_DEADZONE_PX = 4
const EDGE_SCROLL_ZONE_PX = 28
const MIN_VOCAL_MIDI = 36 // C2
const MAX_VOCAL_MIDI = 84 // C6
const MAX_LINEAR_SHIFT_ST = 15
const MIN_TIME_ZOOM = 1
const MAX_TIME_ZOOM = 8
const MIN_PITCH_ZOOM = 1
const MAX_PITCH_ZOOM = 3
const BLACK_KEY_CLASSES = new Set([1, 3, 6, 8, 10])

export interface PitchViewportState {
  timeZoom: number
  timeOffsetSec: number
  pitchZoom: number
  pitchCenterMidi: number | null
}

export interface ContourPlayheadMeta {
  timelineStart: number
  duration: number
  viewTimelineStart: number
  viewDuration: number
  leftGutter: number
  rightPad: number
}

export interface PitchContourCanvasProps {
  trackId: string
  clip: Clip | null
  asset: AssetMeta | undefined
  assetNoteOverrides?: NoteTargetOverride[]
  effectiveNoteMask: boolean[]
  isProcessingActive: boolean
  isExpanded: boolean
  isLockedForDrag: boolean
  isLrCompareActive?: boolean
  viewport: PitchViewportState
  onViewportChange: React.Dispatch<React.SetStateAction<PitchViewportState>>
  pitchPlayheadRef: React.MutableRefObject<HTMLDivElement | null>
  contourMetaRef: React.MutableRefObject<ContourPlayheadMeta | null>
  onScrubFrame?: () => void
}

interface ContourPalette {
  bgSurface: string
  outLane: string
  gridIn: string
  gridOut: string
  inkPrimary: string
  inkSecondary: string
  inkMuted: string
  borderHairline: string
  rawLine: string
  accentRed: string
}

interface NoteGeometry {
  index: number
  key: string
  note: DetectedNoteEvent
  displayMidi: number
  isOverridden: boolean
  x0: number
  x1: number
  yTop: number
  yBottom: number
  yCenter: number
  hitX0: number
  hitX1: number
  hitY0: number
  hitY1: number
}

interface ActiveNoteDrag {
  pointerId: number
  note: DetectedNoteEvent
  noteKey: string
  noteIndex: number
  startX: number
  startY: number
  lastClientY: number
  lastLocalY: number
  initialMidi: number
  snappedMidi: number
  rowHeight: number
  scrollAccumSt: number
  didDrag: boolean
}

function readContourPalette(): ContourPalette {
  const styles = getComputedStyle(document.documentElement)
  const get = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback
  return {
    bgSurface: get('--bg-surface', '#FFFFFF'),
    outLane: get('--contour-out-lane', '#F7F6F1'),
    gridIn: get('--contour-grid-in', '#E4E2DA'),
    gridOut: get('--contour-grid-out', '#EEECE5'),
    inkPrimary: get('--ink-primary', '#141413'),
    inkSecondary: get('--ink-secondary', '#52504A'),
    inkMuted: get('--ink-muted', '#66645C'),
    borderHairline: get('--border-hairline', '#D4D2C9'),
    rawLine: get('--pitch-raw-line', '#8E8B82'),
    accentRed: get('--accent-red', '#D92B2B'),
  }
}

function formatMiniTick(sec: number, decimals: 0 | 1 | 2): string {
  const safe = Math.max(0, sec)
  const mins = Math.floor(safe / 60)
  const rem = safe - mins * 60
  if (decimals === 2) {
    return `${mins}:${rem < 10 ? '0' : ''}${rem.toFixed(2)}`
  }
  if (decimals === 1) {
    return `${mins}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`
  }
  return `${mins}:${String(Math.round(rem)).padStart(2, '0')}`
}

function formatSungLabel(meanRawMidi: number): string {
  const rounded = Math.round(meanRawMidi)
  const cents = Math.round((meanRawMidi - rounded) * 100)
  const sign = cents > 0 ? '+' : cents < 0 ? '\u2212' : ''
  return `${midiToNoteName(rounded)} ${sign}${Math.abs(cents)}¢`
}

function getNoteKey(note: DetectedNoteEvent): string {
  return `${note.startFrame}:${note.endFrame}`
}

function getNoteDragBounds(note: DetectedNoteEvent): { min: number; max: number } {
  const center = Math.round(note.meanRawMidi)
  return {
    min: Math.max(MIN_VOCAL_MIDI, center - MAX_LINEAR_SHIFT_ST),
    max: Math.min(MAX_VOCAL_MIDI, center + MAX_LINEAR_SHIFT_ST),
  }
}

function findMatchingOverride(
  note: DetectedNoteEvent,
  overrides: readonly NoteTargetOverride[],
): NoteTargetOverride | null {
  if (overrides.length === 0) return null
  const qStart = Math.max(0, Math.round(note.startSec * 1000) / 1000)
  const qEnd = Math.max(qStart, Math.round(note.endSec * 1000) / 1000)
  const start = qEnd > qStart ? qStart : note.startSec
  const end = qEnd > qStart ? qEnd : note.endSec
  const midSec = 0.5 * (start + end)
  for (const ov of overrides) {
    if (midSec >= ov.startSec && midSec < ov.endSec) {
      return ov
    }
  }
  const noteDur = end - start
  if (noteDur <= 0) return null
  let bestOv: NoteTargetOverride | null = null
  let bestOverlap = 0
  for (const ov of overrides) {
    const overlap = Math.min(end, ov.endSec) - Math.max(start, ov.startSec)
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      bestOv = ov
    }
  }
  return bestOv && bestOverlap >= 0.5 * noteDur ? bestOv : null
}

function overlayNoteWithOverrides(
  note: DetectedNoteEvent,
  canonicalOverrides: readonly NoteTargetOverride[],
): DetectedNoteEvent {
  const matched = findMatchingOverride(note, canonicalOverrides)
  const overrideMidi = matched ? matched.targetMidi : null
  const effectiveTargetMidi = overrideMidi ?? note.autoTargetMidi
  if (overrideMidi === note.overrideMidi && effectiveTargetMidi === note.effectiveTargetMidi) {
    return note
  }
  return {
    ...note,
    overrideMidi,
    effectiveTargetMidi,
  }
}

function resolveNoteFromStore(
  note: DetectedNoteEvent,
  trackId: string,
  assetId: string | undefined,
): DetectedNoteEvent {
  if (!assetId) return note
  const track = useDawStore.getState().project.tracks.find((t) => t.id === trackId)
  const canonical = canonicalizeNoteOverrides(track?.noteOverrides?.[assetId])
  return overlayNoteWithOverrides(note, canonical)
}

export const PitchContourCanvas: React.FC<PitchContourCanvasProps> = React.memo(
  ({
    trackId,
    clip,
    asset,
    assetNoteOverrides,
    effectiveNoteMask,
    isProcessingActive,
    isExpanded,
    isLockedForDrag,
    isLrCompareActive = false,
    viewport,
    onViewportChange,
    pitchPlayheadRef,
    contourMetaRef,
    onScrubFrame,
  }) => {
    const outerRef = useRef<HTMLDivElement | null>(null)
    const plotContainerRef = useRef<HTMLDivElement | null>(null)
    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const hudRef = useRef<HTMLDivElement | null>(null)
    const liveRegionRef = useRef<HTMLSpanElement | null>(null)
    const miniRulerRef = useRef<HTMLDivElement | null>(null)
    const hScrollTrackRef = useRef<HTMLDivElement | null>(null)

    // Cached palette & offscreen static layer (grid + piano ticks + waveform)
    const paletteRef = useRef<ContourPalette | null>(null)
    const staticCanvasRef = useRef<HTMLCanvasElement | null>(null)
    const staticKeyRef = useRef<string>('')

    // Mutable interaction refs (zero 60fps React re-renders during hover/drag!)
    const hoveredNoteKeyRef = useRef<string | null>(null)
    const focusedNoteIdxRef = useRef<number | null>(null)
    const dragRef = useRef<ActiveNoteDrag | null>(null)
    const frozenRangeRef = useRef<{ minMidi: number; maxMidi: number } | null>(null)
    const noteGeomRef = useRef<NoteGeometry[]>([])
    const rangeRef = useRef<{ minMidi: number; maxMidi: number; rowHeight: number }>({
      minMidi: 60,
      maxMidi: 67,
      rowHeight: 12,
    })
    const redrawRafRef = useRef<number | null>(null)
    const edgeScrollRafRef = useRef<number | null>(null)
    const edgeScrollLastTsRef = useRef<number>(0)
    const miniScrubRef = useRef<{
      active: boolean
      pointerId: number
      lastSec: number
    }>({ active: false, pointerId: -1, lastSec: 0 })
    const hScrollDragRef = useRef<{
      active: boolean
      pointerId: number
      grabOffsetFrac: number
    }>({ active: false, pointerId: -1, grabOffsetFrac: 0 })
    const touchPointsRef = useRef<Map<number, { x: number; y: number }>>(new Map())
    const pinchPrevRef = useRef<{ dist: number; midX: number; midY: number } | null>(null)

    const [pitchRev, setPitchRev] = useState(0)
    const [size, setSize] = useState<{ w: number; h: number }>({ w: 540, h: 84 })

    const isRecording = useDawStore((s) => s.isRecording)
    const isCountingIn = useDawStore((s) => s.isCountingIn)
    const isBusyRecording = isRecording || isCountingIn

    const leftGutter = isExpanded ? PITCH_LEFT_GUTTER_EXPANDED : PITCH_LEFT_GUTTER

    // Cache CSS tokens once on mount
    useEffect(() => {
      paletteRef.current = readContourPalette()
    }, [])

    useEffect(() => {
      const unsub = audioEngine.subscribePitchUpdates(() => {
        setPitchRev((r) => r + 1)
      })
      return unsub
    }, [])

    useEffect(() => {
      const el = plotContainerRef.current
      if (!el) return
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (!entry) return
        const w = Math.max(120, Math.floor(entry.contentRect.width))
        const h = Math.max(54, Math.floor(entry.contentRect.height))
        setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      })
      ro.observe(el)
      return () => ro.disconnect()
    }, [])

    const contour: PitchContourOutput | null = clip
      ? audioEngine.getTrackPitchContour(trackId, clip.assetId)
      : null
    const isRendering = clip ? audioEngine.isAssetRendering(trackId, clip.assetId) : false

    const winStart = clip ? clip.trimStart : 0
    const winDur = clip ? Math.max(0.05, clip.duration) : 1
    const winEnd = winStart + winDur

    const timeZoom = clamp(viewport.timeZoom, MIN_TIME_ZOOM, MAX_TIME_ZOOM)
    const pitchZoom = clamp(viewport.pitchZoom, MIN_PITCH_ZOOM, MAX_PITCH_ZOOM)
    const viewDur = winDur / timeZoom
    const maxTimeOffset = Math.max(0, winDur - viewDur)
    const timeOffsetSec = clamp(viewport.timeOffsetSec, 0, maxTimeOffset)
    const viewWinStart = winStart + timeOffsetSec
    const viewWinEnd = viewWinStart + viewDur
    const viewTimelineStart = clip ? clip.timelineStart + timeOffsetSec : 0

    // Keep contourMetaRef synced and immediately position pitchPlayheadRef on geometry/clip/zoom changes
    useEffect(() => {
      if (clip) {
        contourMetaRef.current = {
          timelineStart: clip.timelineStart,
          duration: clip.duration,
          viewTimelineStart,
          viewDuration: viewDur,
          leftGutter,
          rightPad: PITCH_RIGHT_PAD,
        }
      } else {
        contourMetaRef.current = null
      }

      const playheadEl = pitchPlayheadRef.current
      if (playheadEl) {
        const t = audioEngine.telemetry
        const store = useDawStore.getState()
        const activeSec =
          t.isScrubbing || t.isAudioActive || store.isPlaying || store.isRecording
            ? t.playheadSec
            : store.playheadSec
        const parentW = playheadEl.parentElement?.clientWidth ?? size.w
        const plotW = parentW - leftGutter - PITCH_RIGHT_PAD
        if (
          clip &&
          plotW > 10 &&
          activeSec >= viewTimelineStart - BOUNDARY_EPS &&
          activeSec <= viewTimelineStart + viewDur + BOUNDARY_EPS
        ) {
          const frac = clamp((activeSec - viewTimelineStart) / Math.max(0.02, viewDur), 0, 1)
          const x = leftGutter + frac * plotW
          playheadEl.style.opacity = '1'
          playheadEl.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`
        } else {
          playheadEl.style.opacity = '0'
        }
      }
    }, [
      clip,
      clip?.timelineStart,
      clip?.duration,
      viewTimelineStart,
      viewDur,
      leftGutter,
      size.w,
      contourMetaRef,
      pitchPlayheadRef,
    ])

    useEffect(() => {
      return () => {
        contourMetaRef.current = null
      }
    }, [contourMetaRef])

    const canonicalOverrides = useMemo(
      () => canonicalizeNoteOverrides(assetNoteOverrides),
      [assetNoteOverrides],
    )

    const visibleNotes = useMemo<DetectedNoteEvent[]>(() => {
      if (!contour?.detectedNotes || contour.detectedNotes.length === 0) return []
      const filtered: DetectedNoteEvent[] = []
      for (const n of contour.detectedNotes) {
        if (n.endSec > winStart && n.startSec < winEnd) {
          filtered.push(overlayNoteWithOverrides(n, canonicalOverrides))
        }
      }
      return filtered
    }, [contour, winStart, winEnd, canonicalOverrides])

    const maskKey = useMemo(() => {
      const m = contour?.effectiveNoteMask ?? effectiveNoteMask
      return m.map((b) => (b ? '1' : '0')).join('')
    }, [contour, effectiveNoteMask])

    // Compute adaptive mini scrub ruler ticks across the zoomed view window
    const miniTicks = useMemo(() => {
      if (!clip) return []
      const plotW = Math.max(10, size.w - leftGutter - PITCH_RIGHT_PAD)
      const dur = Math.max(0.02, viewDur)
      const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60]
      let step = steps[steps.length - 1]
      for (const candidate of steps) {
        if ((candidate / dur) * plotW >= 58) {
          step = candidate
          break
        }
      }
      const decimals: 0 | 1 | 2 = step < 0.25 ? 2 : step < 1 ? 1 : 0
      const firstTick = Math.ceil((viewTimelineStart - 1e-6) / step) * step
      const ticks: { sec: number; leftPct: number; label: string }[] = []
      const endSec = viewTimelineStart + dur
      for (let t = firstTick; t <= endSec + 1e-6; t += step) {
        const frac = (t - viewTimelineStart) / dur
        if (frac < 0 || frac > 1) continue
        const pxFromRight = (1 - frac) * plotW
        if (pxFromRight < 30) continue
        ticks.push({
          sec: t,
          leftPct: frac * 100,
          label: formatMiniTick(t, decimals),
        })
      }
      return ticks
    }, [clip, size.w, leftGutter, viewTimelineStart, viewDur])

    // Keep latest props/data in a ref so rAF redraws and imperative handlers never capture stale values
    const latestRef = useRef({
      trackId,
      clip,
      asset,
      contour,
      visibleNotes,
      effectiveNoteMask,
      maskKey,
      isProcessingActive,
      isExpanded,
      isLockedForDrag,
      isBusyRecording,
      size,
      leftGutter,
      winStart,
      winDur,
      winEnd,
      viewWinStart,
      viewDur,
      viewWinEnd,
      viewTimelineStart,
      timeZoom,
      timeOffsetSec,
      pitchZoom,
      pitchCenterMidi: viewport.pitchCenterMidi,
      onViewportChange,
      onScrubFrame,
    })
    latestRef.current = {
      trackId,
      clip,
      asset,
      contour,
      visibleNotes,
      effectiveNoteMask,
      maskKey,
      isProcessingActive,
      isExpanded,
      isLockedForDrag,
      isBusyRecording,
      size,
      leftGutter,
      winStart,
      winDur,
      winEnd,
      viewWinStart,
      viewDur,
      viewWinEnd,
      viewTimelineStart,
      timeZoom,
      timeOffsetSec,
      pitchZoom,
      pitchCenterMidi: viewport.pitchCenterMidi,
      onViewportChange,
      onScrubFrame,
    }

    const updateHudDom = useCallback(
      (
        note: DetectedNoteEvent | null,
        anchorX: number,
        anchorTopY: number,
        anchorBottomY: number,
        activeDrag: ActiveNoteDrag | null,
      ) => {
        const hud = hudRef.current
        if (!hud) return
        if (!note) {
          hud.style.opacity = '0'
          return
        }
        const {
          size: curSize,
          leftGutter: curGutter,
          isLockedForDrag: locked,
          isBusyRecording: busy,
        } = latestRef.current
        const sungText = formatSungLabel(note.meanRawMidi)
        let text: string
        if (locked) {
          text = busy
            ? `SUNG: ${sungText} · RECORDING`
            : `SUNG: ${sungText} · ENABLE PITCH TO EDIT NOTES`
        } else if (activeDrag && activeDrag.didDrag) {
          const targetName = midiToNoteName(activeDrag.snappedMidi)
          const diffSt = Math.round(activeDrag.snappedMidi - Math.round(note.meanRawMidi))
          const diffStr = diffSt === 0 ? '0 st' : `${diffSt > 0 ? '+' : '\u2212'}${Math.abs(diffSt)} st`
          const suffix =
            activeDrag.snappedMidi === note.autoTargetMidi ? ' · AUTO' : ` (${diffStr})`
          text = `SUNG: ${sungText} → AIM: ${targetName}${suffix}`
        } else if (note.overrideMidi !== null) {
          text = `SUNG: ${sungText} → AIM: ${midiToNoteName(note.effectiveTargetMidi)} · CUSTOM`
        } else {
          text = `SUNG: ${sungText} → AIM: ${midiToNoteName(note.effectiveTargetMidi)}`
        }

        hud.textContent = text
        hud.style.opacity = '1'
        const hudW = Math.max(hud.offsetWidth, 120)
        const hudH = Math.max(hud.offsetHeight, 18)
        const clampedX = clamp(
          anchorX - hudW * 0.5,
          curGutter + 4,
          Math.max(curGutter + 4, curSize.w - hudW - 4),
        )
        const preferAbove = anchorTopY - hudH - 5
        const topY =
          preferAbove >= 3
            ? preferAbove
            : clamp(anchorBottomY + 5, 3, Math.max(3, curSize.h - hudH - 3))
        hud.style.transform = `translate3d(${clampedX.toFixed(1)}px, ${topY.toFixed(1)}px, 0)`
      },
      [],
    )

    const announceLive = useCallback((msg: string) => {
      if (liveRegionRef.current) {
        liveRegionRef.current.textContent = msg
      }
    }, [])

    const drawCanvas = useCallback(() => {
      const canvas = canvasRef.current
      if (!canvas) return
      const {
        clip: curClip,
        asset: curAsset,
        contour: curContour,
        visibleNotes: curNotes,
        effectiveNoteMask: curMask,
        maskKey: curMaskKey,
        isProcessingActive: curActive,
        isExpanded: curExpanded,
        size: curSize,
        leftGutter: curGutter,
        winStart: curWinStart,
        winEnd: curWinEnd,
        viewWinStart: curViewStart,
        viewDur: curViewDur,
        viewWinEnd: curViewEnd,
        pitchZoom: curPitchZoom,
        pitchCenterMidi: curPitchCenter,
      } = latestRef.current

      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const targetW = Math.round(curSize.w * dpr)
      const targetH = Math.round(curSize.h * dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      const palette = paletteRef.current ?? readContourPalette()
      paletteRef.current = palette

      const W = curSize.w
      const H = curSize.h
      const plotX = curGutter
      const plotW = Math.max(10, W - curGutter - PITCH_RIGHT_PAD)
      const plotY = TOP_PAD
      const plotH = Math.max(10, H - TOP_PAD - BOTTOM_PAD)

      // Determine semitone range (frozen/auto-scrolled during active vertical drag)
      let minMidi = 60
      let maxMidi = 67
      if (frozenRangeRef.current) {
        minMidi = frozenRangeRef.current.minMidi
        maxMidi = frozenRangeRef.current.maxMidi
      } else {
        let lo = Number.POSITIVE_INFINITY
        let hi = Number.NEGATIVE_INFINITY

        if (curContour && curContour.frameCentersSec.length > 0) {
          const { frameCentersSec, rawMidi, correctedMidi, voiced } = curContour
          for (let i = 0; i < frameCentersSec.length; i++) {
            const t = frameCentersSec[i]
            if (t < curWinStart || t > curWinEnd) continue
            if (!voiced[i]) continue
            const r = rawMidi[i]
            const c = correctedMidi[i]
            if (Number.isFinite(r)) {
              if (r < lo) lo = r
              if (r > hi) hi = r
            }
            if (Number.isFinite(c)) {
              if (c < lo) lo = c
              if (c > hi) hi = c
            }
          }
        }

        for (const n of curNotes) {
          if (Number.isFinite(n.effectiveTargetMidi)) {
            if (n.effectiveTargetMidi < lo) lo = n.effectiveTargetMidi
            if (n.effectiveTargetMidi > hi) hi = n.effectiveTargetMidi
          }
          if (Number.isFinite(n.meanRawMidi)) {
            if (n.meanRawMidi < lo) lo = n.meanRawMidi
            if (n.meanRawMidi > hi) hi = n.meanRawMidi
          }
        }

        const drag = dragRef.current
        if (drag && drag.didDrag) {
          if (drag.snappedMidi < lo) lo = drag.snappedMidi
          if (drag.snappedMidi > hi) hi = drag.snappedMidi
        }

        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          const pad = curExpanded ? 2 : 1
          minMidi = Math.floor(lo) - pad
          maxMidi = Math.ceil(hi) + pad
          const minSpan = curExpanded ? 11 : 6
          if (maxMidi - minMidi < minSpan) {
            const mid = Math.round((minMidi + maxMidi) / 2)
            const half = Math.ceil(minSpan / 2)
            minMidi = mid - half
            maxMidi = mid + half
          }
        }

        if (curPitchZoom > 1.001) {
          const autoSpan = Math.max(4, maxMidi - minMidi)
          const zoomedSpan = Math.max(4, Math.round(autoSpan / curPitchZoom))
          const center = curPitchCenter ?? 0.5 * (minMidi + maxMidi)
          minMidi = Math.round(clamp(center - zoomedSpan * 0.5, 34, 86 - zoomedSpan))
          maxMidi = minMidi + zoomedSpan
        }
      }

      const semitoneSpan = Math.max(1, maxMidi - minMidi)
      const rowHeight = plotH / semitoneSpan
      rangeRef.current = { minMidi, maxMidi, rowHeight }

      const midiToY = (midi: number): number => {
        const frac = (maxMidi - midi) / semitoneSpan
        return plotY + frac * plotH
      }
      const timeToX = (t: number): number => plotX + ((t - curViewStart) / curViewDur) * plotW

      // 1. Offscreen cached static grid + piano-roll gutter + high-res 600-bin waveform silhouette
      const peaks =
        curClip && curAsset && curAsset.duration > 0
          ? audioEngine.getWaveformPeaks(curClip.assetId, 600)
          : null
      const staticKey = `${W}x${H}@${dpr}|${curGutter}|${minMidi.toFixed(2)}:${maxMidi.toFixed(2)}|${curMaskKey}|${curClip?.assetId ?? ''}|${curViewStart.toFixed(4)}:${curViewDur.toFixed(4)}|${curAsset?.duration ?? 0}|${peaks ? peaks.length : 0}`
      if (!staticCanvasRef.current || staticKeyRef.current !== staticKey) {
        const off = staticCanvasRef.current ?? document.createElement('canvas')
        off.width = targetW
        off.height = targetH
        staticCanvasRef.current = off
        staticKeyRef.current = staticKey

        const sctx = off.getContext('2d')
        if (sctx) {
          sctx.setTransform(dpr, 0, 0, dpr, 0, 0)
          sctx.fillStyle = palette.bgSurface
          sctx.fillRect(0, 0, W, H)

          const mask = curContour?.effectiveNoteMask ?? curMask
          const labelStep = Math.max(1, Math.ceil(13 / rowHeight))

          sctx.textBaseline = 'middle'
          sctx.textAlign = 'right'
          let lastLabelY = Number.POSITIVE_INFINITY

          const mStart = Math.floor(minMidi)
          const mEnd = Math.ceil(maxMidi)

          for (let m = mStart; m <= mEnd; m++) {
            const y = midiToY(m)
            const pc = ((m % 12) + 12) % 12
            const allowed = Boolean(mask[pc])
            const isBlackKey = BLACK_KEY_CLASSES.has(pc)

            const laneTop = Math.max(plotY, y - rowHeight * 0.5)
            const laneBottom = Math.min(plotY + plotH, y + rowHeight * 0.5)
            const laneH = Math.max(0, laneBottom - laneTop)

            // Out-of-scale warm grey row tint
            if (!allowed && laneH > 0) {
              sctx.fillStyle = palette.outLane
              sctx.fillRect(plotX, laneTop, plotW, laneH)
            }

            // Crisp piano-key micro-bars on left edge of gutter
            if (laneH > 0) {
              const keyBarW = curExpanded ? 8 : 4.5
              if (isBlackKey) {
                sctx.fillStyle = curExpanded
                  ? 'rgba(20, 20, 19, 0.58)'
                  : 'rgba(20, 20, 19, 0.34)'
                sctx.fillRect(0, laneTop + 0.5, keyBarW, Math.max(1, laneH - 1))
              } else {
                sctx.fillStyle =
                  pc === 0
                    ? 'rgba(217, 43, 43, 0.24)'
                    : 'rgba(20, 20, 19, 0.06)'
                sctx.fillRect(0, laneTop + 0.5, curExpanded ? 5 : 3, Math.max(1, laneH - 1))
              }
            }

            // Horizontal semitone hairline (subtle octave emphasis on C)
            if (y >= plotY - 1 && y <= plotY + plotH + 1) {
              sctx.strokeStyle =
                pc === 0 && allowed
                  ? palette.borderHairline
                  : allowed
                    ? palette.gridIn
                    : palette.gridOut
              sctx.lineWidth = 1
              sctx.beginPath()
              sctx.moveTo(plotX, Math.round(y) + 0.5)
              sctx.lineTo(plotX + plotW, Math.round(y) + 0.5)
              sctx.stroke()
            }

            const isStepLabel = (m - mStart) % labelStep === 0
            const isTopLabel = m === mEnd
            if (
              y >= plotY - 2 &&
              y <= plotY + plotH + 2 &&
              (isStepLabel || (isTopLabel && Math.abs(lastLabelY - y) >= 11))
            ) {
              const fontSize = curExpanded ? 9 : 8.5
              sctx.font = `${allowed ? 600 : 400} ${fontSize}px 'SF Mono', 'JetBrains Mono', ui-monospace, monospace`
              sctx.fillStyle = allowed ? palette.inkSecondary : palette.inkMuted
              sctx.fillText(midiToNoteName(m), curGutter - 5, y)
              lastLabelY = y
            }
          }

          // Left vertical axis hairline
          sctx.strokeStyle = palette.borderHairline
          sctx.lineWidth = 1
          sctx.beginPath()
          sctx.moveTo(curGutter + 0.5, 0)
          sctx.lineTo(curGutter + 0.5, H)
          sctx.stroke()

          // Subtle background waveform silhouette synced to zoomed view window
          if (curAsset && curAsset.duration > 0 && peaks && peaks.length > 0) {
            const startRatio = clamp(curViewStart / curAsset.duration, 0, 1)
            const endRatio = clamp(curViewEnd / curAsset.duration, startRatio, 1)
            const midY = plotY + plotH * 0.5
            const maxAmp = plotH * 0.38
            sctx.fillStyle = 'rgba(20, 20, 19, 0.055)'
            const barCount = Math.min(280, Math.max(24, Math.floor(plotW / 3)))
            const barW = plotW / barCount
            for (let b = 0; b < barCount; b++) {
              const frac = startRatio + ((b + 0.5) / barCount) * (endRatio - startRatio)
              const idx = Math.min(peaks.length - 1, Math.floor(frac * peaks.length))
              const amp = peaks[idx] * maxAmp
              if (amp > 0.5) {
                sctx.fillRect(
                  plotX + b * barW,
                  midY - amp,
                  Math.max(1, barW - 0.5),
                  amp * 2,
                )
              }
            }
          }
        }
      }

      // Blit static offscreen layer
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, targetW, targetH)
      if (staticCanvasRef.current) {
        ctx.drawImage(staticCanvasRef.current, 0, 0)
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      // 2. Build & render visible Note Target Blocks (off-screen notes culled before hit-box push)
      const geoms: NoteGeometry[] = []
      const activeDrag = dragRef.current
      const hoveredKey = hoveredNoteKeyRef.current
      const focusedIdx = focusedNoteIdxRef.current
      const blockHalfH = Math.max(3.5, Math.min(rowHeight * 0.4, 14))
      const minHitW = curExpanded ? 22 : 12
      const minHitH = curExpanded ? 28 : 14

      ctx.save()
      ctx.beginPath()
      ctx.rect(plotX, plotY, plotW, plotH)
      ctx.clip()

      for (let i = 0; i < curNotes.length; i++) {
        const note = curNotes[i]
        // Cull notes completely outside the zoomed horizontal viewport
        if (note.endSec <= curViewStart || note.startSec >= curViewEnd) continue

        const key = getNoteKey(note)
        const rawX0 = timeToX(Math.max(curViewStart, note.startSec))
        const rawX1 = timeToX(Math.min(curViewEnd, note.endSec))
        const x0 = clamp(rawX0, plotX, plotX + plotW)
        const x1 = clamp(Math.max(rawX0 + 4, rawX1), plotX, plotX + plotW)
        const blockW = x1 - x0
        if (blockW <= 0.5) continue

        const isBeingDragged = Boolean(activeDrag && activeDrag.didDrag && activeDrag.noteKey === key)
        const displayMidi =
          isBeingDragged && activeDrag ? activeDrag.snappedMidi : note.effectiveTargetMidi
        const isOverridden =
          isBeingDragged && activeDrag
            ? activeDrag.snappedMidi !== note.autoTargetMidi
            : note.overrideMidi !== null
        const yCenter = midiToY(displayMidi)
        const yTop = yCenter - blockHalfH
        const yBottom = yCenter + blockHalfH

        // Also cull blocks completely off-screen vertically (unless actively dragged)
        if (!isBeingDragged && (yBottom < plotY - 20 || yTop > plotY + plotH + 20)) continue

        const padX = Math.max(0, (minHitW - blockW) * 0.5)
        const padY = Math.max(0, (minHitH - blockHalfH * 2) * 0.5)
        geoms.push({
          index: i,
          key,
          note,
          displayMidi,
          isOverridden,
          x0,
          x1,
          yTop,
          yBottom,
          yCenter,
          hitX0: Math.max(plotX, x0 - padX),
          hitX1: Math.min(plotX + plotW, x1 + padX),
          hitY0: Math.max(plotY, yTop - padY),
          hitY1: Math.min(plotY + plotH, yBottom + padY),
        })

        // Ghost original position if actively dragging to a different semitone
        if (isBeingDragged && activeDrag && activeDrag.snappedMidi !== activeDrag.initialMidi) {
          const origY = midiToY(activeDrag.initialMidi)
          ctx.save()
          ctx.setLineDash([2, 2])
          ctx.fillStyle = 'rgba(20, 20, 19, 0.04)'
          ctx.strokeStyle = 'rgba(20, 20, 19, 0.25)'
          ctx.lineWidth = 1
          ctx.fillRect(x0, origY - blockHalfH, blockW, blockHalfH * 2)
          ctx.strokeRect(
            x0 + 0.5,
            origY - blockHalfH + 0.5,
            Math.max(1, blockW - 1),
            Math.max(1, blockHalfH * 2 - 1),
          )
          ctx.restore()
        }

        const isHighlighted = hoveredKey === key || focusedIdx === i

        // Fill & border
        ctx.fillStyle = isOverridden ? 'rgba(217, 43, 43, 0.14)' : 'rgba(20, 20, 19, 0.08)'
        ctx.fillRect(x0, yTop, blockW, blockHalfH * 2)

        ctx.strokeStyle = isOverridden ? palette.accentRed : 'rgba(20, 20, 19, 0.28)'
        ctx.lineWidth = isOverridden ? 1.5 : 1
        ctx.strokeRect(
          x0 + 0.5,
          yTop + 0.5,
          Math.max(1, blockW - 1),
          Math.max(1, blockHalfH * 2 - 1),
        )

        // Hover / keyboard-focus crisp highlight ring
        if (isHighlighted) {
          ctx.strokeStyle = palette.inkPrimary
          ctx.lineWidth = 1.5
          ctx.strokeRect(x0 - 0.5, yTop - 0.5, blockW + 1, blockHalfH * 2 + 1)
        }
      }

      noteGeomRef.current = geoms

      // 3. Draw raw pitch curve (dashed warm grey) & corrected pitch curve (solid Swiss Red)
      if (curContour && curContour.frameCentersSec.length > 0) {
        const { frameCentersSec, rawMidi, correctedMidi, voiced } = curContour

        const drawCurve = (
          values: Float32Array,
          strokeStyle: string,
          lineWidth: number,
          dash: number[],
        ) => {
          ctx.strokeStyle = strokeStyle
          ctx.lineWidth = lineWidth
          ctx.lineJoin = 'round'
          ctx.lineCap = 'round'
          ctx.setLineDash(dash)

          let inStroke = false
          let prevTime = -1

          for (let i = 0; i < frameCentersSec.length; i++) {
            const t = frameCentersSec[i]
            if (t < curViewStart - 0.03 || t > curViewEnd + 0.03) {
              if (inStroke) {
                ctx.stroke()
                inStroke = false
              }
              continue
            }
            const v = values[i]
            const isValid = voiced[i] === 1 && Number.isFinite(v)
            const timeGap = prevTime >= 0 && t - prevTime > 0.06
            if (!isValid || timeGap) {
              if (inStroke) {
                ctx.stroke()
                inStroke = false
              }
              if (!isValid) {
                prevTime = -1
                continue
              }
            }

            const x = timeToX(t)
            const y = midiToY(v)
            if (!inStroke) {
              ctx.beginPath()
              ctx.moveTo(x, y)
              inStroke = true
            } else {
              ctx.lineTo(x, y)
            }
            prevTime = t
          }
          if (inStroke) {
            ctx.stroke()
          }
        }

        drawCurve(rawMidi, palette.rawLine, curExpanded ? 1.4 : 1.25, [3, 3])
        const correctedColor = curActive ? palette.accentRed : palette.inkMuted
        drawCurve(correctedMidi, correctedColor, curExpanded ? 2.1 : 1.85, [])
        ctx.setLineDash([])
      }

      // 3.5. Render note labels IN FRONT of curves inside crisp translucent pills
      if (rowHeight >= 11) {
        ctx.save()
        ctx.font = `700 ${curExpanded ? 9 : 8.5}px 'SF Mono', 'JetBrains Mono', ui-monospace, monospace`
        ctx.textBaseline = 'middle'
        ctx.textAlign = 'left'
        const pillH = curExpanded ? 13 : 11
        const pillPadX = 3
        for (const g of geoms) {
          const blockW = g.x1 - g.x0
          if (blockW < 24) continue
          const label = midiToNoteName(g.displayMidi)
          const measuredW = ctx.measureText(label).width
          const pillW = Math.min(blockW - 2, measuredW + pillPadX * 2)
          if (pillW < 14) continue

          const pillX = clamp(g.x0 + 2, plotX + 1, plotX + plotW - pillW - 1)
          const preferAboveCenterY = g.yTop - pillH * 0.5 - 2
          const centerY =
            preferAboveCenterY - pillH * 0.5 >= plotY + 1
              ? preferAboveCenterY
              : clamp(
                  g.yTop + pillH * 0.5 + 1,
                  plotY + pillH * 0.5 + 1,
                  plotY + plotH - pillH * 0.5 - 1,
                )
          const pillY = centerY - pillH * 0.5

          ctx.fillStyle = 'rgba(255, 255, 255, 0.92)'
          ctx.fillRect(pillX, pillY, pillW, pillH)
          ctx.strokeStyle = g.isOverridden
            ? 'rgba(217, 43, 43, 0.35)'
            : 'rgba(20, 20, 19, 0.14)'
          ctx.lineWidth = 0.75
          ctx.strokeRect(pillX + 0.375, pillY + 0.375, pillW - 0.75, pillH - 0.75)

          ctx.fillStyle = g.isOverridden ? palette.accentRed : palette.inkPrimary
          ctx.fillText(label, pillX + pillPadX, centerY + 0.5, pillW - pillPadX * 2)
        }
        ctx.restore()
      }

      // 4. Crisp dashed preview line at snappedMidi during active vertical drag
      if (activeDrag && activeDrag.didDrag) {
        const g = geoms.find((item) => item.key === activeDrag.noteKey)
        if (g) {
          const previewY = Math.round(midiToY(activeDrag.snappedMidi)) + 0.5
          ctx.save()
          ctx.strokeStyle = palette.accentRed
          ctx.lineWidth = 1.5
          ctx.setLineDash([4, 2])
          ctx.beginPath()
          ctx.moveTo(g.x0, previewY)
          ctx.lineTo(g.x1, previewY)
          ctx.stroke()
          ctx.restore()
        }
      }

      ctx.restore()

      // 5. Keep floating HUD synced immediately with latest note geometry & override state
      if (activeDrag) {
        const g = geoms.find((item) => item.key === activeDrag.noteKey)
        if (g) {
          updateHudDom(g.note, (g.x0 + g.x1) * 0.5, g.yTop, g.yBottom, activeDrag)
        } else {
          updateHudDom(null, 0, 0, 0, null)
        }
      } else if (hoveredKey !== null) {
        const g = geoms.find((item) => item.key === hoveredKey)
        if (g) {
          updateHudDom(g.note, (g.x0 + g.x1) * 0.5, g.yTop, g.yBottom, null)
        } else {
          updateHudDom(null, 0, 0, 0, null)
        }
      } else if (focusedIdx !== null) {
        const g = geoms.find((item) => item.index === focusedIdx)
        if (g) {
          updateHudDom(g.note, (g.x0 + g.x1) * 0.5, g.yTop, g.yBottom, null)
        } else {
          updateHudDom(null, 0, 0, 0, null)
        }
      } else {
        updateHudDom(null, 0, 0, 0, null)
      }
    }, [updateHudDom])

    const scheduleRedraw = useCallback(() => {
      if (redrawRafRef.current !== null) return
      redrawRafRef.current = requestAnimationFrame(() => {
        redrawRafRef.current = null
        drawCanvas()
      })
    }, [drawCanvas])

    const stopEdgeAutoScroll = useCallback(() => {
      if (edgeScrollRafRef.current !== null) {
        cancelAnimationFrame(edgeScrollRafRef.current)
        edgeScrollRafRef.current = null
      }
      edgeScrollLastTsRef.current = 0
    }, [])

    const startEdgeAutoScrollIfNeeded = useCallback(() => {
      if (edgeScrollRafRef.current !== null) return
      const tick = (now: number) => {
        edgeScrollRafRef.current = null
        const drag = dragRef.current
        const frozen = frozenRangeRef.current
        if (!drag || !drag.didDrag || !frozen) {
          edgeScrollLastTsRef.current = 0
          return
        }

        const plotH = Math.max(10, latestRef.current.size.h - TOP_PAD - BOTTOM_PAD)
        const topEdgeDist = drag.lastLocalY - TOP_PAD
        const bottomEdgeDist = TOP_PAD + plotH - drag.lastLocalY

        let dir = 0
        let intensity = 0
        if (topEdgeDist < EDGE_SCROLL_ZONE_PX) {
          dir = 1 // scroll upward in MIDI
          intensity = clamp(1 - Math.max(0, topEdgeDist) / EDGE_SCROLL_ZONE_PX, 0.15, 1)
        } else if (bottomEdgeDist < EDGE_SCROLL_ZONE_PX) {
          dir = -1 // scroll downward in MIDI
          intensity = clamp(1 - Math.max(0, bottomEdgeDist) / EDGE_SCROLL_ZONE_PX, 0.15, 1)
        }

        if (dir === 0) {
          edgeScrollLastTsRef.current = 0
          return
        }

        const prevTs = edgeScrollLastTsRef.current || now
        edgeScrollLastTsRef.current = now
        const dtSec = Math.min(0.05, Math.max(0.004, (now - prevTs) / 1000))
        const speedStPerSec = 3 + 15 * intensity
        const span = frozen.maxMidi - frozen.minMidi
        const bounds = getNoteDragBounds(drag.note)
        const minAllowedFloor = Math.max(34, bounds.min - 2)
        const maxAllowedCeil = Math.min(86, bounds.max + 2)

        const rawShift = dir * speedStPerSec * dtSec
        const nextMin = clamp(frozen.minMidi + rawShift, minAllowedFloor, Math.max(minAllowedFloor, maxAllowedCeil - span))
        const actualShift = nextMin - frozen.minMidi
        if (Math.abs(actualShift) > 1e-5) {
          frozen.minMidi = nextMin
          frozen.maxMidi = nextMin + span
          drag.scrollAccumSt += actualShift

          const dyPx = drag.lastClientY - drag.startY
          const deltaSt = -dyPx / drag.rowHeight + drag.scrollAccumSt
          const nextMidi = clamp(Math.round(drag.initialMidi + deltaSt), bounds.min, bounds.max)
          if (nextMidi !== drag.snappedMidi) {
            drag.snappedMidi = nextMidi
            audioEngine.auditionPitchMidi(nextMidi)
          }
          scheduleRedraw()
        }

        edgeScrollRafRef.current = requestAnimationFrame(tick)
      }

      edgeScrollRafRef.current = requestAnimationFrame(tick)
    }, [scheduleRedraw])

    useEffect(() => {
      drawCanvas()
    }, [
      drawCanvas,
      contour,
      visibleNotes,
      clip,
      asset,
      effectiveNoteMask,
      isProcessingActive,
      isExpanded,
      isLockedForDrag,
      isBusyRecording,
      size,
      pitchRev,
      timeZoom,
      timeOffsetSec,
      pitchZoom,
      viewport.pitchCenterMidi,
    ])

    useEffect(() => {
      return () => {
        if (redrawRafRef.current !== null) {
          cancelAnimationFrame(redrawRafRef.current)
          redrawRafRef.current = null
        }
        stopEdgeAutoScroll()
      }
    }, [stopEdgeAutoScroll])

    // Native non-passive wheel listener for trackpad pinch-to-zoom (Ctrl/Cmd+Wheel) & scroll panning
    useEffect(() => {
      const canvas = canvasRef.current
      if (!canvas) return

      const onWheel = (e: WheelEvent) => {
        const cur = latestRef.current
        if (!cur.clip) return

        const isZoomGesture = e.ctrlKey || e.metaKey
        const isHorizontalPan =
          !isZoomGesture &&
          cur.timeZoom > 1.001 &&
          (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey)
        const isVerticalPan = !isZoomGesture && !isHorizontalPan && cur.pitchZoom > 1.001

        if (!isZoomGesture && !isHorizontalPan && !isVerticalPan) return
        e.preventDefault()

        const rect = canvas.getBoundingClientRect()
        const plotW = Math.max(10, rect.width - cur.leftGutter - PITCH_RIGHT_PAD)
        const anchorFrac = clamp((e.clientX - rect.left - cur.leftGutter) / plotW, 0, 1)

        if (isZoomGesture) {
          const factor = Math.exp(-e.deltaY * 0.008)
          if (e.altKey) {
            cur.onViewportChange((prev) => {
              const nextPitchZoom = clamp(
                Number((prev.pitchZoom * factor).toFixed(3)),
                MIN_PITCH_ZOOM,
                MAX_PITCH_ZOOM,
              )
              const curRange = rangeRef.current
              const nextCenter =
                nextPitchZoom <= 1.01
                  ? null
                  : (prev.pitchCenterMidi ?? 0.5 * (curRange.minMidi + curRange.maxMidi))
              return { ...prev, pitchZoom: nextPitchZoom, pitchCenterMidi: nextCenter }
            })
          } else {
            cur.onViewportChange((prev) => {
              const oldZoom = clamp(prev.timeZoom, MIN_TIME_ZOOM, MAX_TIME_ZOOM)
              const nextZoom = clamp(
                Number((oldZoom * factor).toFixed(3)),
                MIN_TIME_ZOOM,
                MAX_TIME_ZOOM,
              )
              const oldViewDur = cur.winDur / oldZoom
              const nextViewDur = cur.winDur / nextZoom
              const anchorRelSec = prev.timeOffsetSec + anchorFrac * oldViewDur
              const nextOffset = clamp(
                anchorRelSec - anchorFrac * nextViewDur,
                0,
                Math.max(0, cur.winDur - nextViewDur),
              )
              return { ...prev, timeZoom: nextZoom, timeOffsetSec: nextOffset }
            })
          }
          return
        }

        if (isHorizontalPan) {
          const deltaPx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
          const secPerPx = cur.viewDur / plotW
          cur.onViewportChange((prev) => {
            const vDur = cur.winDur / clamp(prev.timeZoom, MIN_TIME_ZOOM, MAX_TIME_ZOOM)
            const nextOffset = clamp(
              prev.timeOffsetSec + deltaPx * secPerPx,
              0,
              Math.max(0, cur.winDur - vDur),
            )
            return { ...prev, timeOffsetSec: nextOffset }
          })
          return
        }

        if (isVerticalPan) {
          const curRange = rangeRef.current
          const deltaSt = -e.deltaY / Math.max(8, curRange.rowHeight * 2.2)
          cur.onViewportChange((prev) => {
            const baseCenter = prev.pitchCenterMidi ?? 0.5 * (curRange.minMidi + curRange.maxMidi)
            const nextCenter = clamp(baseCenter + deltaSt, MIN_VOCAL_MIDI, MAX_VOCAL_MIDI)
            return { ...prev, pitchCenterMidi: nextCenter }
          })
        }
      }

      canvas.addEventListener('wheel', onWheel, { passive: false })
      return () => canvas.removeEventListener('wheel', onWheel)
    }, [])

    // Hit-test note blocks (exact interior first, then padded hit-box)
    const hitTestNote = useCallback((localX: number, localY: number): NoteGeometry | null => {
      const geoms = noteGeomRef.current
      if (geoms.length === 0) return null

      let bestExact: NoteGeometry | null = null
      let bestExactDist = Number.POSITIVE_INFINITY
      let bestPadded: NoteGeometry | null = null
      let bestPaddedDist = Number.POSITIVE_INFINITY

      for (const g of geoms) {
        const cx = (g.x0 + g.x1) * 0.5
        const cy = g.yCenter
        const distSq = (localX - cx) * (localX - cx) + (localY - cy) * (localY - cy)

        if (localX >= g.x0 && localX <= g.x1 && localY >= g.yTop && localY <= g.yBottom) {
          if (distSq < bestExactDist) {
            bestExactDist = distSq
            bestExact = g
          }
        } else if (
          localX >= g.hitX0 &&
          localX <= g.hitX1 &&
          localY >= g.hitY0 &&
          localY <= g.hitY1
        ) {
          if (distSq < bestPaddedDist) {
            bestPaddedDist = distSq
            bestPadded = g
          }
        }
      }

      return bestExact ?? bestPadded
    }, [])

    const cancelActiveDrag = useCallback(() => {
      stopEdgeAutoScroll()
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      frozenRangeRef.current = null
      const canvas = canvasRef.current
      if (canvas) {
        if (canvas.hasPointerCapture(drag.pointerId)) {
          canvas.releasePointerCapture(drag.pointerId)
        }
        canvas.style.cursor = 'default'
      }
      if (hudRef.current) {
        hudRef.current.style.opacity = '0'
      }
      scheduleRedraw()
    }, [scheduleRedraw, stopEdgeAutoScroll])

    // Mini Scrub Ruler handlers (mapped to zoomed viewport)
    const songSecFromMiniRulerClientX = useCallback((clientX: number): number => {
      const el = miniRulerRef.current
      const cur = latestRef.current
      if (!el || !cur.clip) return 0
      const rect = el.getBoundingClientRect()
      const frac = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1)
      return cur.viewTimelineStart + frac * cur.viewDur
    }, [])

    const finishMiniScrub = useCallback(() => {
      if (!miniScrubRef.current.active) return
      const { pointerId, lastSec } = miniScrubRef.current
      miniScrubRef.current.active = false
      const el = miniRulerRef.current
      if (el && el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId)
      }
      audioEngine.endScrub(lastSec)
      latestRef.current.onScrubFrame?.()
    }, [])

    // Horizontal Overview Scrollbar drag handlers
    const finishHScrollDrag = useCallback(() => {
      if (!hScrollDragRef.current.active) return
      const { pointerId } = hScrollDragRef.current
      hScrollDragRef.current.active = false
      const el = hScrollTrackRef.current
      if (el && el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId)
      }
    }, [])

    const updateTimeOffsetFromScrollClientX = useCallback((clientX: number, grabOffsetFrac: number) => {
      const track = hScrollTrackRef.current
      const cur = latestRef.current
      if (!track || !cur.clip) return
      const rect = track.getBoundingClientRect()
      const trackW = Math.max(1, rect.width)
      const pointerFrac = clamp((clientX - rect.left) / trackW, 0, 1)
      const thumbFrac = clamp(cur.viewDur / cur.winDur, 0.05, 1)
      const maxStartFrac = Math.max(0, 1 - thumbFrac)
      const nextStartFrac = clamp(pointerFrac - grabOffsetFrac, 0, maxStartFrac)
      cur.onViewportChange((prev) => ({
        ...prev,
        timeOffsetSec: nextStartFrac * cur.winDur,
      }))
    }, [])

    const handleHScrollPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !clip) return
      e.stopPropagation()
      const track = hScrollTrackRef.current
      if (!track) return
      const rect = track.getBoundingClientRect()
      const pointerFrac = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1)
      const startFrac = clamp(timeOffsetSec / winDur, 0, 1)
      const thumbFrac = clamp(viewDur / winDur, 0.05, 1)
      const insideThumb = pointerFrac >= startFrac && pointerFrac <= startFrac + thumbFrac
      const grabOffsetFrac = insideThumb ? pointerFrac - startFrac : thumbFrac * 0.5
      track.setPointerCapture(e.pointerId)
      hScrollDragRef.current = { active: true, pointerId: e.pointerId, grabOffsetFrac }
      updateTimeOffsetFromScrollClientX(e.clientX, grabOffsetFrac)
    }

    const handleHScrollPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (!hScrollDragRef.current.active || hScrollDragRef.current.pointerId !== e.pointerId) {
        return
      }
      updateTimeOffsetFromScrollClientX(e.clientX, hScrollDragRef.current.grabOffsetFrac)
    }

    // Reset interaction & abort active drag/mini-scrub when clip or track changes
    useEffect(() => {
      cancelActiveDrag()
      finishMiniScrub()
      finishHScrollDrag()
      touchPointsRef.current.clear()
      pinchPrevRef.current = null
      hoveredNoteKeyRef.current = null
      focusedNoteIdxRef.current = null
      frozenRangeRef.current = null
      if (hudRef.current) {
        hudRef.current.style.opacity = '0'
      }
    }, [trackId, clip?.id, cancelActiveDrag, finishMiniScrub, finishHScrollDrag])

    // Abort active drag or mini-scrub immediately if recording/count-in starts
    useEffect(() => {
      if (isBusyRecording) {
        cancelActiveDrag()
        finishMiniScrub()
        finishHScrollDrag()
      }
    }, [isBusyRecording, cancelActiveDrag, finishMiniScrub, finishHScrollDrag])

    useEffect(() => {
      const handleBlur = () => {
        cancelActiveDrag()
        finishMiniScrub()
        finishHScrollDrag()
        touchPointsRef.current.clear()
        pinchPrevRef.current = null
      }
      window.addEventListener('blur', handleBlur)
      return () => {
        window.removeEventListener('blur', handleBlur)
        cancelActiveDrag()
        finishMiniScrub()
        finishHScrollDrag()
      }
    }, [cancelActiveDrag, finishMiniScrub, finishHScrollDrag])

    const handleMiniRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !clip || isBusyRecording) return
      e.stopPropagation()
      audioEngine.unlockAudioSync()
      e.currentTarget.setPointerCapture(e.pointerId)
      const sec = songSecFromMiniRulerClientX(e.clientX)
      miniScrubRef.current = { active: true, pointerId: e.pointerId, lastSec: sec }
      audioEngine.beginScrub()
      audioEngine.scrubTo(sec)
      latestRef.current.onScrubFrame?.()
    }

    const handleMiniRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      if (
        !miniScrubRef.current.active ||
        miniScrubRef.current.pointerId !== e.pointerId ||
        !audioEngine.telemetry.isScrubbing
      ) {
        return
      }
      const sec = songSecFromMiniRulerClientX(e.clientX)
      miniScrubRef.current.lastSec = sec
      audioEngine.scrubTo(sec)
      latestRef.current.onScrubFrame?.()
    }

    // Zoom button helpers
    const stepTimeZoom = useCallback((factor: number) => {
      const cur = latestRef.current
      if (!cur.clip) return
      cur.onViewportChange((prev) => {
        const oldZoom = clamp(prev.timeZoom, MIN_TIME_ZOOM, MAX_TIME_ZOOM)
        const nextZoom = clamp(Number((oldZoom * factor).toFixed(2)), MIN_TIME_ZOOM, MAX_TIME_ZOOM)
        const oldViewDur = cur.winDur / oldZoom
        const nextViewDur = cur.winDur / nextZoom
        const centerRelSec = prev.timeOffsetSec + 0.5 * oldViewDur
        const nextOffset = clamp(
          centerRelSec - 0.5 * nextViewDur,
          0,
          Math.max(0, cur.winDur - nextViewDur),
        )
        return { ...prev, timeZoom: nextZoom, timeOffsetSec: nextOffset }
      })
    }, [])

    const stepPitchZoom = useCallback((factor: number) => {
      const cur = latestRef.current
      if (!cur.clip) return
      cur.onViewportChange((prev) => {
        const nextZoom = clamp(
          Number((prev.pitchZoom * factor).toFixed(2)),
          MIN_PITCH_ZOOM,
          MAX_PITCH_ZOOM,
        )
        const curRange = rangeRef.current
        const nextCenter =
          nextZoom <= 1.01
            ? null
            : (prev.pitchCenterMidi ?? 0.5 * (curRange.minMidi + curRange.maxMidi))
        return { ...prev, pitchZoom: nextZoom, pitchCenterMidi: nextCenter }
      })
    }, [])

    const handleResetZoom = useCallback(() => {
      onViewportChange({
        timeZoom: 1,
        timeOffsetSec: 0,
        pitchZoom: 1,
        pitchCenterMidi: null,
      })
    }, [onViewportChange])

    // Canvas Note Interaction & iPad Two-Finger Pinch/Pan handlers
    const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType === 'touch') {
        touchPointsRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (touchPointsRef.current.size === 2) {
          cancelActiveDrag()
          const pts = Array.from(touchPointsRef.current.values())
          const dx = pts[1].x - pts[0].x
          const dy = pts[1].y - pts[0].y
          pinchPrevRef.current = {
            dist: Math.max(10, Math.hypot(dx, dy)),
            midX: 0.5 * (pts[0].x + pts[1].x),
            midY: 0.5 * (pts[0].y + pts[1].y),
          }
          return
        }
        if (touchPointsRef.current.size > 2) {
          return
        }
      }

      if (e.button !== 0) return
      const canvas = canvasRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      const localX = e.clientX - rect.left
      const localY = e.clientY - rect.top
      const hit = hitTestNote(localX, localY)

      if (!hit) {
        if (focusedNoteIdxRef.current !== null) {
          focusedNoteIdxRef.current = null
          updateHudDom(null, 0, 0, 0, null)
          scheduleRedraw()
        }
        return
      }

      const curClip = latestRef.current.clip
      const freshNote = resolveNoteFromStore(hit.note, latestRef.current.trackId, curClip?.assetId)

      canvas.focus({ preventScroll: true })
      focusedNoteIdxRef.current = hit.index
      hoveredNoteKeyRef.current = hit.key

      if (latestRef.current.isLockedForDrag) {
        updateHudDom(freshNote, (hit.x0 + hit.x1) * 0.5, hit.yTop, hit.yBottom, null)
        scheduleRedraw()
        return
      }

      audioEngine.unlockAudioSync()
      audioEngine.warmUpAudition()
      canvas.setPointerCapture(e.pointerId)

      // Freeze semitone Y range during drag so the axis never jumps under the pointer
      const { minMidi, maxMidi, rowHeight } = rangeRef.current
      frozenRangeRef.current = { minMidi, maxMidi }

      dragRef.current = {
        pointerId: e.pointerId,
        note: freshNote,
        noteKey: hit.key,
        noteIndex: hit.index,
        startX: e.clientX,
        startY: e.clientY,
        lastClientY: e.clientY,
        lastLocalY: localY,
        initialMidi: freshNote.effectiveTargetMidi,
        snappedMidi: freshNote.effectiveTargetMidi,
        rowHeight: Math.max(1e-3, rowHeight),
        scrollAccumSt: 0,
        didDrag: false,
      }
      scheduleRedraw()
    }

    const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas) return

      // Handle iPad two-finger pinch-zoom & pan
      if (e.pointerType === 'touch' && touchPointsRef.current.has(e.pointerId)) {
        touchPointsRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (touchPointsRef.current.size === 2 && pinchPrevRef.current) {
          const cur = latestRef.current
          if (!cur.clip) return
          const pts = Array.from(touchPointsRef.current.values())
          const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y))
          const midX = 0.5 * (pts[0].x + pts[1].x)
          const midY = 0.5 * (pts[0].y + pts[1].y)
          const prevPinch = pinchPrevRef.current
          const ratio = clamp(dist / prevPinch.dist, 0.85, 1.18)
          const dx = midX - prevPinch.midX
          const dy = midY - prevPinch.midY
          pinchPrevRef.current = { dist, midX, midY }

          const rect = canvas.getBoundingClientRect()
          const plotW = Math.max(10, rect.width - cur.leftGutter - PITCH_RIGHT_PAD)
          const anchorFrac = clamp((midX - rect.left - cur.leftGutter) / plotW, 0, 1)

          cur.onViewportChange((prev) => {
            const oldZoom = clamp(prev.timeZoom, MIN_TIME_ZOOM, MAX_TIME_ZOOM)
            const nextZoom = clamp(Number((oldZoom * ratio).toFixed(3)), MIN_TIME_ZOOM, MAX_TIME_ZOOM)
            const oldViewDur = cur.winDur / oldZoom
            const nextViewDur = cur.winDur / nextZoom
            const anchorRelSec = prev.timeOffsetSec + anchorFrac * oldViewDur
            const panSec = -(dx / plotW) * nextViewDur
            const nextOffset = clamp(
              anchorRelSec - anchorFrac * nextViewDur + panSec,
              0,
              Math.max(0, cur.winDur - nextViewDur),
            )
            let nextPitchCenter = prev.pitchCenterMidi
            if (prev.pitchZoom > 1.001) {
              const curRange = rangeRef.current
              const baseCenter = prev.pitchCenterMidi ?? 0.5 * (curRange.minMidi + curRange.maxMidi)
              nextPitchCenter = clamp(
                baseCenter + dy / Math.max(8, curRange.rowHeight),
                MIN_VOCAL_MIDI,
                MAX_VOCAL_MIDI,
              )
            }
            return {
              ...prev,
              timeZoom: nextZoom,
              timeOffsetSec: nextOffset,
              pitchCenterMidi: nextPitchCenter,
            }
          })
          return
        }
      }

      const drag = dragRef.current
      if (drag && drag.pointerId === e.pointerId) {
        const rect = canvas.getBoundingClientRect()
        drag.lastClientY = e.clientY
        drag.lastLocalY = e.clientY - rect.top
        const dyPx = e.clientY - drag.startY
        if (!drag.didDrag && Math.abs(dyPx) >= DRAG_DEADZONE_PX) {
          drag.didDrag = true
          canvas.style.cursor = 'ns-resize'
        }
        if (drag.didDrag) {
          const deltaSt = -dyPx / drag.rowHeight + drag.scrollAccumSt
          const bounds = getNoteDragBounds(drag.note)
          const nextMidi = clamp(Math.round(drag.initialMidi + deltaSt), bounds.min, bounds.max)
          if (nextMidi !== drag.snappedMidi) {
            drag.snappedMidi = nextMidi
            audioEngine.auditionPitchMidi(nextMidi)
          }
          startEdgeAutoScrollIfNeeded()
          scheduleRedraw()
        }
        return
      }

      const rect = canvas.getBoundingClientRect()
      const localX = e.clientX - rect.left
      const localY = e.clientY - rect.top
      const hit = hitTestNote(localX, localY)
      const nextKey = hit?.key ?? null

      if (nextKey !== hoveredNoteKeyRef.current) {
        hoveredNoteKeyRef.current = nextKey
        canvas.style.cursor = hit
          ? latestRef.current.isLockedForDrag
            ? 'not-allowed'
            : 'ns-resize'
          : 'default'
        scheduleRedraw()
      } else if (hit) {
        updateHudDom(hit.note, (hit.x0 + hit.x1) * 0.5, hit.yTop, hit.yBottom, null)
      }
    }

    const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType === 'touch') {
        touchPointsRef.current.delete(e.pointerId)
        if (touchPointsRef.current.size < 2) {
          pinchPrevRef.current = null
        }
      }

      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      stopEdgeAutoScroll()
      const canvas = canvasRef.current
      if (canvas && canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId)
      }

      const scrolledRange = frozenRangeRef.current
      const hadEdgeScroll = Math.abs(drag.scrollAccumSt) > 0.1
      dragRef.current = null
      frozenRangeRef.current = null

      if (hadEdgeScroll && scrolledRange && latestRef.current.pitchZoom > 1.001) {
        const nextMid = clamp(
          0.5 * (scrolledRange.minMidi + scrolledRange.maxMidi),
          MIN_VOCAL_MIDI,
          MAX_VOCAL_MIDI,
        )
        latestRef.current.onViewportChange((prev) => ({
          ...prev,
          pitchCenterMidi: nextMid,
        }))
      }

      const curClip = latestRef.current.clip
      if (drag.didDrag && drag.snappedMidi !== drag.initialMidi && curClip) {
        if (drag.snappedMidi === drag.note.autoTargetMidi) {
          if (drag.note.overrideMidi !== null) {
            useDawStore
              .getState()
              .clearTrackNoteOverride(
                latestRef.current.trackId,
                curClip.assetId,
                drag.note.startSec,
                drag.note.endSec,
              )
          }
          announceLive(`Reset note target to ${midiToNoteName(drag.note.autoTargetMidi)}`)
        } else {
          useDawStore.getState().setTrackNoteOverride(latestRef.current.trackId, curClip.assetId, {
            startSec: drag.note.startSec,
            endSec: drag.note.endSec,
            targetMidi: drag.snappedMidi,
          })
          announceLive(`Set note target to ${midiToNoteName(drag.snappedMidi)}`)
        }
      }

      scheduleRedraw()
    }

    const handleCanvasPointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType === 'touch') {
        touchPointsRef.current.delete(e.pointerId)
        if (touchPointsRef.current.size < 2) {
          pinchPrevRef.current = null
        }
      }
      cancelActiveDrag()
    }

    const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const { clip: curClip, isLockedForDrag: locked, trackId: curTrackId } = latestRef.current
      if (locked || !curClip) return
      const canvas = canvasRef.current
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      const hit = hitTestNote(e.clientX - rect.left, e.clientY - rect.top)
      if (!hit) return
      const freshNote = resolveNoteFromStore(hit.note, curTrackId, curClip.assetId)
      if (freshNote.overrideMidi !== null) {
        useDawStore
          .getState()
          .clearTrackNoteOverride(
            curTrackId,
            curClip.assetId,
            freshNote.startSec,
            freshNote.endSec,
          )
        announceLive(`Reset note target to ${midiToNoteName(freshNote.autoTargetMidi)}`)
      }
    }

    const handleCanvasPointerLeave = () => {
      if (dragRef.current) return
      if (hoveredNoteKeyRef.current !== null) {
        hoveredNoteKeyRef.current = null
        if (canvasRef.current) {
          canvasRef.current.style.cursor = 'default'
        }
        scheduleRedraw()
      }
    }

    const handleCanvasBlur = () => {
      if (dragRef.current) {
        cancelActiveDrag()
      }
      if (focusedNoteIdxRef.current !== null) {
        focusedNoteIdxRef.current = null
      }
      if (hoveredNoteKeyRef.current === null && hudRef.current) {
        hudRef.current.style.opacity = '0'
      }
      scheduleRedraw()
    }

    const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
      const {
        visibleNotes: curNotes,
        clip: curClip,
        trackId: curTrackId,
        isLockedForDrag: locked,
      } = latestRef.current

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopPropagation()
        if (dragRef.current) {
          cancelActiveDrag()
        }
        focusedNoteIdxRef.current = null
        updateHudDom(null, 0, 0, 0, null)
        scheduleRedraw()
        return
      }

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (curNotes.length === 0) return
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopPropagation()
        const curIdx = focusedNoteIdxRef.current
        const nextIdx =
          curIdx === null
            ? 0
            : clamp(curIdx + (e.key === 'ArrowRight' ? 1 : -1), 0, curNotes.length - 1)
        focusedNoteIdxRef.current = nextIdx
        const note = resolveNoteFromStore(curNotes[nextIdx], curTrackId, curClip?.assetId)
        announceLive(
          `Note ${nextIdx + 1} of ${curNotes.length}: sung ${formatSungLabel(note.meanRawMidi)}, target ${midiToNoteName(note.effectiveTargetMidi)}`,
        )
        scheduleRedraw()
        return
      }

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (curNotes.length === 0) return
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopPropagation()
        if (locked || !curClip) return
        const idx = focusedNoteIdxRef.current ?? 0
        focusedNoteIdxRef.current = clamp(idx, 0, curNotes.length - 1)
        const note = resolveNoteFromStore(
          curNotes[focusedNoteIdxRef.current],
          curTrackId,
          curClip.assetId,
        )
        const bounds = getNoteDragBounds(note)
        const nextMidi = clamp(
          note.effectiveTargetMidi + (e.key === 'ArrowUp' ? 1 : -1),
          bounds.min,
          bounds.max,
        )
        if (nextMidi !== note.effectiveTargetMidi) {
          audioEngine.unlockAudioSync()
          audioEngine.warmUpAudition()
          audioEngine.auditionPitchMidi(nextMidi)
          if (nextMidi === note.autoTargetMidi) {
            if (note.overrideMidi !== null) {
              useDawStore
                .getState()
                .clearTrackNoteOverride(curTrackId, curClip.assetId, note.startSec, note.endSec)
            }
            announceLive(`Reset note target to ${midiToNoteName(note.autoTargetMidi)}`)
          } else {
            useDawStore.getState().setTrackNoteOverride(curTrackId, curClip.assetId, {
              startSec: note.startSec,
              endSec: note.endSec,
              targetMidi: nextMidi,
            })
            announceLive(`Set note target to ${midiToNoteName(nextMidi)}`)
          }
        }
        return
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        // Always prevent Backspace/Delete inside Pitch Editor from deleting the timeline clip
        e.preventDefault()
        e.stopPropagation()
        e.nativeEvent.stopPropagation()
        if (locked || !curClip || focusedNoteIdxRef.current === null) return
        const baseNote = curNotes[focusedNoteIdxRef.current]
        if (!baseNote) return
        const note = resolveNoteFromStore(baseNote, curTrackId, curClip.assetId)
        if (note.overrideMidi !== null) {
          useDawStore
            .getState()
            .clearTrackNoteOverride(curTrackId, curClip.assetId, note.startSec, note.endSec)
          announceLive(`Reset note target to ${midiToNoteName(note.autoTargetMidi)}`)
        }
      }
    }

    const miniRulerH = isExpanded ? 18 : 16
    const isZoomed = timeZoom > 1.01 || pitchZoom > 1.01
    const showHScrollbar = Boolean(clip && timeZoom > 1.01)
    const thumbLeftPct = (timeOffsetSec / winDur) * 100
    const thumbWidthPct = clamp((viewDur / winDur) * 100, 6, 100)
    const lrBadgeText = isProcessingActive ? 'L: RAW · R: TUNED' : 'L: RAW · R: BYPASSED'

    return (
      <div
        ref={outerRef}
        data-testid="pitch-contour-canvas"
        className="relative flex flex-col flex-1 min-h-[84px] w-full overflow-hidden rounded-[2px] border"
        style={{
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        {/* Expanded Swiss Zoom & Compare Toolbar */}
        {isExpanded && (
          <div
            data-testid="pitch-zoom-bar"
            className="flex items-center justify-between gap-2 px-2 shrink-0 border-b select-none"
            style={{
              height: 24,
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            <div className="flex items-center gap-2 shrink-0">
              <div className="flex items-center gap-1 shrink-0">
                <span
                  className="whitespace-nowrap shrink-0"
                  style={{
                    fontSize: '8px',
                    fontWeight: 700,
                    letterSpacing: '0.07em',
                    color: 'var(--ink-muted)',
                  }}
                >
                  H-ZOOM
                </span>
                <button
                  type="button"
                  data-testid="btn-pitch-hzoom-out"
                  disabled={!clip || timeZoom <= MIN_TIME_ZOOM + 0.01}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    stepTimeZoom(1 / 1.5)
                  }}
                  className="sw-btn sw-btn--compact"
                  style={{ width: 18, height: 18, padding: 0, fontSize: '10px' }}
                  aria-label="Zoom out horizontally"
                >
                  −
                </button>
                <span
                  data-testid="pitch-hzoom-value"
                  className="tabular text-center"
                  style={{
                    minWidth: 28,
                    fontSize: '9px',
                    fontWeight: 700,
                    color: 'var(--ink-primary)',
                  }}
                >
                  {timeZoom.toFixed(1)}×
                </span>
                <button
                  type="button"
                  data-testid="btn-pitch-hzoom-in"
                  disabled={!clip || timeZoom >= MAX_TIME_ZOOM - 0.01}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    stepTimeZoom(1.5)
                  }}
                  className="sw-btn sw-btn--compact"
                  style={{ width: 18, height: 18, padding: 0, fontSize: '10px' }}
                  aria-label="Zoom in horizontally"
                >
                  +
                </button>
              </div>

              <div
                aria-hidden="true"
                className="shrink-0"
                style={{ width: 1, height: 12, backgroundColor: 'var(--border-hairline)' }}
              />

              <div className="flex items-center gap-1 shrink-0">
                <span
                  className="whitespace-nowrap shrink-0"
                  style={{
                    fontSize: '8px',
                    fontWeight: 700,
                    letterSpacing: '0.07em',
                    color: 'var(--ink-muted)',
                  }}
                >
                  V-ZOOM
                </span>
                <button
                  type="button"
                  data-testid="btn-pitch-vzoom-out"
                  disabled={!clip || pitchZoom <= MIN_PITCH_ZOOM + 0.01}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    stepPitchZoom(1 / 1.35)
                  }}
                  className="sw-btn sw-btn--compact"
                  style={{ width: 18, height: 18, padding: 0, fontSize: '10px' }}
                  aria-label="Zoom out vertically"
                >
                  −
                </button>
                <span
                  data-testid="pitch-vzoom-value"
                  className="tabular text-center"
                  style={{
                    minWidth: 28,
                    fontSize: '9px',
                    fontWeight: 700,
                    color: 'var(--ink-primary)',
                  }}
                >
                  {pitchZoom.toFixed(1)}×
                </span>
                <button
                  type="button"
                  data-testid="btn-pitch-vzoom-in"
                  disabled={!clip || pitchZoom >= MAX_PITCH_ZOOM - 0.01}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    stepPitchZoom(1.35)
                  }}
                  className="sw-btn sw-btn--compact"
                  style={{ width: 18, height: 18, padding: 0, fontSize: '10px' }}
                  aria-label="Zoom in vertically"
                >
                  +
                </button>
              </div>

              <button
                type="button"
                data-testid="btn-pitch-zoom-fit"
                disabled={!clip || !isZoomed}
                onClick={(e) => {
                  e.currentTarget.blur()
                  handleResetZoom()
                }}
                className="sw-btn sw-btn--compact shrink-0"
                style={{ height: 18, padding: '0 6px', fontSize: '8.5px' }}
              >
                FIT
              </button>
            </div>

            <div className="flex items-center gap-2 min-w-0">
              {isLrCompareActive && (
                <span
                  data-testid="lr-compare-badge"
                  className="px-1.5 py-0.5 rounded-[2px] tabular shrink-0"
                  style={{
                    backgroundColor: 'var(--accent-red)',
                    color: 'var(--bg-surface)',
                    fontSize: '8.5px',
                    fontWeight: 700,
                    letterSpacing: '0.07em',
                  }}
                >
                  {lrBadgeText}
                </span>
              )}
              <span
                className="hidden sm:inline truncate"
                style={{
                  fontSize: '8px',
                  fontWeight: 600,
                  letterSpacing: '0.06em',
                  color: 'var(--ink-muted)',
                }}
              >
                DRAG NOTES ±15 ST · PINCH / ⌘+SCROLL TO ZOOM
              </span>
            </div>
          </div>
        )}

        {/* Plot + Mini-Ruler Wrapper (Playhead hairline spans mini-ruler + plot cleanly) */}
        <div className="relative flex flex-col flex-1 min-h-0 w-full">
          {/* Top Mini Scrub Ruler Bar (aligned 1:1 with canvas plot [leftGutter .. W - PITCH_RIGHT_PAD]) */}
          <div
            className="relative flex items-center shrink-0 border-b select-none"
            style={{
              height: miniRulerH,
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            {/* Left gutter header cell */}
            <div
              className="flex items-center justify-end pr-1.5 h-full shrink-0 border-r"
              style={{
                width: leftGutter,
                borderColor: 'var(--border-hairline)',
                fontSize: '7.5px',
                fontWeight: 700,
                letterSpacing: '0.07em',
                color: 'var(--ink-muted)',
              }}
            >
              TIME
            </div>

            {/* Interactive Mini Scrub Ruler */}
            <div
              ref={miniRulerRef}
              data-testid="pitch-mini-ruler"
              title={clip ? 'Click or drag to scrub clip playhead' : undefined}
              onPointerDown={handleMiniRulerPointerDown}
              onPointerMove={handleMiniRulerPointerMove}
              onPointerUp={finishMiniScrub}
              onPointerCancel={finishMiniScrub}
              onLostPointerCapture={finishMiniScrub}
              className="absolute top-0 bottom-0 overflow-hidden"
              style={{
                left: leftGutter,
                right: PITCH_RIGHT_PAD,
                cursor: clip && !isBusyRecording ? 'ew-resize' : 'default',
                touchAction: 'none',
              }}
            >
              {miniTicks.map((tick) => (
                <div
                  key={tick.sec.toFixed(3)}
                  className="pointer-events-none absolute top-0 bottom-0 flex items-center border-l pl-1 tabular"
                  style={{
                    left: `${tick.leftPct}%`,
                    borderColor: 'var(--border-hairline)',
                    fontSize: '8px',
                    fontWeight: 600,
                    color: 'var(--ink-muted)',
                    lineHeight: 1,
                  }}
                >
                  {tick.label}
                </div>
              ))}
            </div>
          </div>

          {/* Interactive Semitone Plot Area */}
          <div ref={plotContainerRef} className="relative flex-1 min-h-0 w-full">
            <canvas
              ref={canvasRef}
              tabIndex={0}
              aria-label="Interactive Pitch Note Editor"
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={handleCanvasPointerUp}
              onPointerCancel={handleCanvasPointerCancel}
              onLostPointerCapture={cancelActiveDrag}
              onPointerLeave={handleCanvasPointerLeave}
              onBlur={handleCanvasBlur}
              onDoubleClick={handleCanvasDoubleClick}
              onKeyDown={handleCanvasKeyDown}
              className="pitch-editor-canvas block w-full h-full outline-none"
              style={{ touchAction: 'none' }}
            />

            {/* Floating DOM-ref Hover / Drag Note HUD Pill (zero React re-renders) */}
            <div
              ref={hudRef}
              data-testid="pitch-note-hud"
              aria-hidden="true"
              className="pointer-events-none absolute top-0 left-0 z-20 px-1.5 py-0.5 rounded-[2px] tabular whitespace-nowrap"
              style={{
                backgroundColor: 'var(--ink-primary)',
                color: 'var(--bg-surface)',
                fontSize: '9px',
                fontWeight: 600,
                letterSpacing: '0.03em',
                opacity: 0,
                transition: 'opacity 70ms ease',
                willChange: 'transform',
              }}
            />

            {/* Screen-reader live region for keyboard note adjustments */}
            <span ref={liveRegionRef} className="sr-only" aria-live="polite" />

            {/* Compact-mode L/R Compare Badge */}
            {!isExpanded && isLrCompareActive && (
              <div
                data-testid="lr-compare-badge"
                className="pointer-events-none absolute top-1.5 right-2 z-10 px-1.5 py-0.5 rounded-[2px] tabular"
                style={{
                  backgroundColor: 'var(--accent-red)',
                  color: 'var(--bg-surface)',
                  fontSize: '8px',
                  fontWeight: 700,
                  letterSpacing: '0.07em',
                }}
              >
                {lrBadgeText}
              </div>
            )}

            {/* Subtle status overlay when empty or rendering */}
            {!clip && (
              <div
                className="pointer-events-none absolute inset-0 flex items-center justify-center pl-9"
                style={{
                  fontSize: '9.5px',
                  letterSpacing: '0.09em',
                  color: 'var(--ink-muted)',
                  fontWeight: 600,
                }}
              >
                RECORD VOCALS OR CLICK DEMO TO INSPECT PITCH CONTOUR
              </div>
            )}

            {clip && isRendering && (
              <div
                className="pointer-events-none absolute top-1.5 right-2 flex items-center gap-1.5 px-1.5 py-0.5 rounded-[2px] border"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-hairline)',
                  fontSize: '8.5px',
                  fontWeight: 700,
                  letterSpacing: '0.08em',
                  color: 'var(--ink-secondary)',
                }}
              >
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full animate-inton-pulse"
                  style={{ backgroundColor: 'var(--accent-red)' }}
                />
                ANALYZING
              </div>
            )}

            {clip && !isRendering && contour && (
              <div
                className="pointer-events-none absolute bottom-1 right-2 flex items-center gap-2.5"
                style={{
                  fontSize: '8px',
                  fontWeight: 600,
                  letterSpacing: '0.07em',
                  color: 'var(--ink-muted)',
                }}
              >
                <span className="flex items-center gap-1">
                  <span
                    className="inline-block w-3"
                    style={{ borderTop: '1.25px dashed var(--pitch-raw-line)' }}
                  />
                  RAW
                </span>
                <span className="flex items-center gap-1">
                  <span
                    className="inline-block w-3"
                    style={{
                      borderTop: `1.75px solid ${isProcessingActive ? 'var(--accent-red)' : 'var(--ink-muted)'}`,
                    }}
                  />
                  CORRECTED
                </span>
              </div>
            )}
          </div>

          {/* 60fps Synced Playhead Hairline + Mini-Ruler Marker (driven by App single rAF loop) */}
          <div
            ref={pitchPlayheadRef}
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 left-0 z-[15]"
            style={{
              width: 1,
              backgroundColor: 'var(--accent-red)',
              opacity: 0,
              willChange: 'transform',
            }}
          >
            <svg
              width="7"
              height="5"
              viewBox="0 0 7 5"
              className="block"
              style={{ marginLeft: -3 }}
            >
              <polygon points="0,0 7,0 3.5,5" fill="var(--accent-red)" />
            </svg>
          </div>
        </div>

        {/* Horizontal Overview Scrollbar when zoomed in horizontally */}
        {showHScrollbar && (
          <div
            data-testid="pitch-h-scrollbar"
            className="relative flex items-center shrink-0 border-t select-none"
            style={{
              height: 12,
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            <div
              className="h-full shrink-0 border-r"
              style={{ width: leftGutter, borderColor: 'var(--border-hairline)' }}
            />
            <div
              ref={hScrollTrackRef}
              onPointerDown={handleHScrollPointerDown}
              onPointerMove={handleHScrollPointerMove}
              onPointerUp={finishHScrollDrag}
              onPointerCancel={finishHScrollDrag}
              onLostPointerCapture={finishHScrollDrag}
              className="relative flex-1 h-full cursor-pointer"
              style={{ marginRight: PITCH_RIGHT_PAD, touchAction: 'none' }}
            >
              <div
                data-testid="pitch-h-scrollbar-thumb"
                className="absolute top-[2px] bottom-[2px] rounded-[1px]"
                style={{
                  left: `${thumbLeftPct}%`,
                  width: `${thumbWidthPct}%`,
                  backgroundColor: 'var(--ink-secondary)',
                }}
              />
            </div>
          </div>
        )}
      </div>
    )
  },
)
PitchContourCanvas.displayName = 'PitchContourCanvas'
