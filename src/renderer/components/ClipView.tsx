import React, { useCallback, useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import type { AssetMeta, Clip, Track } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'

export interface ClipViewProps {
  track: Track
  trackIndex: number
  tracks: Track[]
  clip: Clip
  asset: AssetMeta | undefined
  zoomPxPerSec: number
  isSelected: boolean
  isRecording: boolean
  onDragTrackChange?: (sourceTrackId: string | null, targetTrackId: string | null) => void
}

const TRACK_ROW_HEIGHT = 86
const WAVEFORM_HEIGHT = 54
const MAX_CACHE_ENTRIES = 64

// Offscreen Retina waveform canvas cache for fast timeline drags/scrolls
const offscreenWaveCache = new Map<string, HTMLCanvasElement>()

function readWaveformPalette(): { baseline: string; ink: string; hairline: string } {
  const styles = getComputedStyle(document.documentElement)
  return {
    baseline: styles.getPropertyValue('--waveform-baseline').trim() || '#E4E2DA',
    ink: styles.getPropertyValue('--waveform-ink').trim() || '#232321',
    hairline: styles.getPropertyValue('--border-hairline').trim() || '#D4D2C9',
  }
}

function getOrRenderOffscreenWaveform(
  assetId: string,
  peaks: Float32Array,
  assetDuration: number,
  trimStart: number,
  duration: number,
  cssWidth: number,
  cssHeight: number,
  dpr: number,
  baselineColor: string,
  inkColor: string,
): HTMLCanvasElement {
  const key = `${assetId}:${cssWidth}:${cssHeight}:${dpr}:${trimStart.toFixed(3)}:${duration.toFixed(3)}`
  const cached = offscreenWaveCache.get(key)
  if (cached) return cached

  const offscreen = document.createElement('canvas')
  offscreen.width = Math.max(1, Math.round(cssWidth * dpr))
  offscreen.height = Math.max(1, Math.round(cssHeight * dpr))
  const ctx = offscreen.getContext('2d')
  if (ctx) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const midY = cssHeight * 0.5
    const maxAmp = cssHeight * 0.43

    // Baseline hairline
    ctx.strokeStyle = baselineColor
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, Math.round(midY) + 0.5)
    ctx.lineTo(cssWidth, Math.round(midY) + 0.5)
    ctx.stroke()

    const safeAssetDur = Math.max(0.05, assetDuration)
    const startRatio = Math.max(0, Math.min(1, trimStart / safeAssetDur))
    const endRatio = Math.max(startRatio, Math.min(1, (trimStart + duration) / safeAssetDur))
    const spanRatio = Math.max(1e-6, endRatio - startRatio)

    const barStep = 2
    const barCount = Math.max(1, Math.floor(cssWidth / barStep))
    ctx.fillStyle = inkColor

    for (let i = 0; i < barCount; i++) {
      const f0 = startRatio + (i / barCount) * spanRatio
      const f1 = startRatio + ((i + 1) / barCount) * spanRatio
      const p0 = Math.min(peaks.length - 1, Math.floor(f0 * peaks.length))
      const p1 = Math.min(peaks.length - 1, Math.max(p0, Math.floor(f1 * peaks.length)))
      let peak = 0
      for (let p = p0; p <= p1; p++) {
        if (peaks[p] > peak) peak = peaks[p]
      }
      const amp = Math.max(0.75, Math.min(1, peak) * maxAmp)
      ctx.fillRect(i * barStep, midY - amp, 1.3, amp * 2)
    }
  }

  if (offscreenWaveCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = offscreenWaveCache.keys().next().value
    if (oldestKey !== undefined) {
      offscreenWaveCache.delete(oldestKey)
    }
  }
  offscreenWaveCache.set(key, offscreen)
  return offscreen
}

export const ClipView: React.FC<ClipViewProps> = ({
  track,
  trackIndex,
  tracks,
  clip,
  asset,
  zoomPxPerSec,
  isSelected,
  isRecording,
  onDragTrackChange,
}) => {
  const selectClip = useDawStore((s) => s.selectClip)
  const moveClip = useDawStore((s) => s.moveClip)
  const trimClipLeft = useDawStore((s) => s.trimClipLeft)
  const trimClipRight = useDawStore((s) => s.trimClipRight)
  const beginTransaction = useDawStore((s) => s.beginTransaction)
  const commitTransaction = useDawStore((s) => s.commitTransaction)
  const cancelTransaction = useDawStore((s) => s.cancelTransaction)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [dragPreview, setDragPreview] = useState<{ dxPx: number; dyPx: number } | null>(null)
  const onDragTrackChangeRef = useRef(onDragTrackChange)
  onDragTrackChangeRef.current = onDragTrackChange

  const dragRef = useRef<{
    mode: 'move' | 'trim-left' | 'trim-right'
    pointerId: number
    startX: number
    startY: number
    origTimelineStart: number
    origDuration: number
    origTrackIndex: number
    origTrackId: string
    pendingStart: number
    pendingTargetTrackId: string
    hasTransaction: boolean
  } | null>(null)

  const abortActiveDrag = useCallback(
    (commitIfTrim: boolean) => {
      const d = dragRef.current
      if (!d) return
      dragRef.current = null
      setDragPreview(null)
      onDragTrackChangeRef.current?.(null, null)
      if (d.hasTransaction) {
        if (commitIfTrim) {
          commitTransaction()
        } else {
          cancelTransaction()
        }
      }
    },
    [commitTransaction, cancelTransaction],
  )

  useEffect(() => {
    const onWindowBlur = () => abortActiveDrag(true)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      abortActiveDrag(false)
    }
  }, [abortActiveDrag])

  const leftPx = clip.timelineStart * zoomPxPerSec
  const widthPx = Math.max(16, Math.round(clip.duration * zoomPxPerSec))

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, Math.round(widthPx * dpr))
    canvas.height = Math.max(1, Math.round(WAVEFORM_HEIGHT * dpr))
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const palette = readWaveformPalette()
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const peaks = audioEngine.getWaveformPeaks(clip.assetId, 600)
    if (!peaks || peaks.length === 0) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.strokeStyle = palette.hairline
      ctx.beginPath()
      ctx.moveTo(0, WAVEFORM_HEIGHT / 2 + 0.5)
      ctx.lineTo(widthPx, WAVEFORM_HEIGHT / 2 + 0.5)
      ctx.stroke()
      return
    }

    const assetDuration = asset?.duration ?? clip.trimStart + clip.duration
    const offscreen = getOrRenderOffscreenWaveform(
      clip.assetId,
      peaks,
      assetDuration,
      clip.trimStart,
      clip.duration,
      widthPx,
      WAVEFORM_HEIGHT,
      dpr,
      palette.baseline,
      palette.ink,
    )
    ctx.drawImage(offscreen, 0, 0)
  }, [clip.assetId, clip.trimStart, clip.duration, asset?.duration, widthPx])

  const startDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    mode: 'move' | 'trim-left' | 'trim-right',
  ) => {
    e.stopPropagation()
    if (e.button !== 0 || isRecording) return
    selectClip(track.id, clip.id)
    e.currentTarget.setPointerCapture(e.pointerId)

    const hasTransaction = mode !== 'move'
    if (hasTransaction) {
      beginTransaction()
    }

    dragRef.current = {
      mode,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origTimelineStart: clip.timelineStart,
      origDuration: clip.duration,
      origTrackIndex: trackIndex,
      origTrackId: track.id,
      pendingStart: clip.timelineStart,
      pendingTargetTrackId: track.id,
      hasTransaction,
    }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    const dxSec = (e.clientX - d.startX) / zoomPxPerSec

    if (d.mode === 'move') {
      const nextStart = Math.max(0, d.origTimelineStart + dxSec)
      const dxPx = (nextStart - d.origTimelineStart) * zoomPxPerSec
      const trackDelta = Math.round((e.clientY - d.startY) / TRACK_ROW_HEIGHT)
      const targetIdx = Math.max(0, Math.min(tracks.length - 1, d.origTrackIndex + trackDelta))
      const targetTrackId = tracks[targetIdx]?.id ?? d.origTrackId
      const dyPx = (targetIdx - d.origTrackIndex) * TRACK_ROW_HEIGHT

      d.pendingStart = nextStart
      d.pendingTargetTrackId = targetTrackId
      setDragPreview({ dxPx, dyPx })
      onDragTrackChangeRef.current?.(
        d.origTrackId,
        targetTrackId !== d.origTrackId ? targetTrackId : null,
      )
    } else if (d.mode === 'trim-left') {
      trimClipLeft(d.origTrackId, clip.id, d.origTimelineStart + dxSec)
    } else if (d.mode === 'trim-right') {
      trimClipRight(d.origTrackId, clip.id, d.origDuration + dxSec)
    }
  }

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    dragRef.current = null
    setDragPreview(null)
    onDragTrackChangeRef.current?.(null, null)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }

    if (d.mode === 'move') {
      const movedTime = Math.abs(d.pendingStart - d.origTimelineStart) > 1e-4
      const movedTrack = d.pendingTargetTrackId !== d.origTrackId
      if (movedTime || movedTrack) {
        moveClip(d.origTrackId, clip.id, d.pendingStart, d.pendingTargetTrackId)
      }
    } else if (d.hasTransaction) {
      commitTransaction()
    }
  }

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    e.stopPropagation()
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    abortActiveDrag(false)
  }

  const isDraggingMove = dragPreview !== null

  return (
    <div
      data-testid="timeline-clip"
      data-clip-id={clip.id}
      data-selected={isSelected ? 'true' : 'false'}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => startDrag(e, 'move')}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={() => abortActiveDrag(true)}
      className="absolute top-1.5 bottom-1.5 rounded-[3px] overflow-hidden flex flex-col select-none"
      style={{
        left: leftPx,
        width: widthPx,
        transform: dragPreview
          ? `translate3d(${dragPreview.dxPx.toFixed(1)}px, ${dragPreview.dyPx.toFixed(1)}px, 0)`
          : undefined,
        zIndex: isDraggingMove ? 25 : undefined,
        opacity: isDraggingMove ? 0.92 : 1,
        backgroundColor: 'var(--bg-surface)',
        border: isSelected ? '1.5px solid var(--ink-primary)' : '1px solid var(--border-strong)',
        cursor: isRecording ? 'default' : isDraggingMove ? 'grabbing' : 'grab',
        touchAction: 'none',
      }}
    >
      {/* Clip Micro-Header */}
      <div
        className="flex items-center justify-between gap-1.5 px-1.5 shrink-0 border-b"
        style={{
          height: 17,
          backgroundColor: isSelected ? 'var(--bg-subtle)' : 'var(--bg-surface)',
          borderColor: 'var(--bg-subtle)',
        }}
      >
        <span
          className="truncate uppercase"
          style={{
            fontSize: '8.5px',
            fontWeight: 700,
            letterSpacing: '0.07em',
            color: 'var(--ink-primary)',
          }}
        >
          {clip.name}
        </span>
        {widthPx > 68 && (
          <span
            className="tabular shrink-0"
            style={{ fontSize: '8px', color: 'var(--ink-muted)' }}
          >
            {clip.duration.toFixed(1)}s
          </span>
        )}
      </div>

      {/* Cached Retina Waveform Canvas */}
      <div className="relative flex-1 min-h-0">
        <canvas ref={canvasRef} className="block w-full h-full" />
      </div>

      {/* Left Trim Handle */}
      {!isRecording && (
        <div
          aria-label="Trim clip start"
          data-testid="clip-trim-left"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => startDrag(e, 'trim-left')}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={() => abortActiveDrag(true)}
          className="absolute top-0 bottom-0 left-0 hover:bg-black/10"
          style={{ width: 8, cursor: 'ew-resize', touchAction: 'none' }}
        />
      )}

      {/* Right Trim Handle */}
      {!isRecording && (
        <div
          aria-label="Trim clip end"
          data-testid="clip-trim-right"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => startDrag(e, 'trim-right')}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={() => abortActiveDrag(true)}
          className="absolute top-0 bottom-0 right-0 hover:bg-black/10"
          style={{ width: 8, cursor: 'ew-resize', touchAction: 'none' }}
        />
      )}
    </div>
  )
}
