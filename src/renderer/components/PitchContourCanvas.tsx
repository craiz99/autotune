import React, { useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { midiToNoteName } from '../../shared/musicTheory'
import type { AssetMeta, Clip, PitchContourOutput } from '../../shared/types'

export interface ContourPlayheadMeta {
  timelineStart: number
  duration: number
}

export interface PitchContourCanvasProps {
  trackId: string
  clip: Clip | null
  asset: AssetMeta | undefined
  effectiveNoteMask: boolean[]
  isProcessingActive: boolean
  pitchPlayheadRef: React.MutableRefObject<HTMLDivElement | null>
  contourMetaRef: React.MutableRefObject<ContourPlayheadMeta | null>
}

const LEFT_GUTTER = 32
const RIGHT_PAD = 8
const TOP_PAD = 6
const BOTTOM_PAD = 6

function readContourPalette() {
  const styles = getComputedStyle(document.documentElement)
  const get = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback
  return {
    bgSurface: get('--bg-surface', '#FFFFFF'),
    outLane: get('--contour-out-lane', '#F7F6F1'),
    gridIn: get('--contour-grid-in', '#E4E2DA'),
    gridOut: get('--contour-grid-out', '#EEECE5'),
    inkSecondary: get('--ink-secondary', '#52504A'),
    inkMuted: get('--ink-muted', '#66645C'),
    borderHairline: get('--border-hairline', '#D4D2C9'),
    rawLine: get('--pitch-raw-line', '#8E8B82'),
    accentRed: get('--accent-red', '#D92B2B'),
  }
}

export const PitchContourCanvas: React.FC<PitchContourCanvasProps> = React.memo(
  ({
    trackId,
    clip,
    asset,
    effectiveNoteMask,
    isProcessingActive,
    pitchPlayheadRef,
    contourMetaRef,
  }) => {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const [pitchRev, setPitchRev] = useState(0)
    const [size, setSize] = useState<{ w: number; h: number }>({ w: 540, h: 86 })

    useEffect(() => {
      const unsub = audioEngine.subscribePitchUpdates(() => {
        setPitchRev((r) => r + 1)
      })
      return unsub
    }, [])

    useEffect(() => {
      const el = containerRef.current
      if (!el) return
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (!entry) return
        const w = Math.max(120, Math.floor(entry.contentRect.width))
        const h = Math.max(60, Math.floor(entry.contentRect.height))
        setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
      })
      ro.observe(el)
      return () => ro.disconnect()
    }, [])

    useEffect(() => {
      if (clip) {
        contourMetaRef.current = {
          timelineStart: clip.timelineStart,
          duration: clip.duration,
        }
      } else {
        contourMetaRef.current = null
      }
      return () => {
        contourMetaRef.current = null
      }
    }, [clip, contourMetaRef])

    const contour: PitchContourOutput | null = clip
      ? audioEngine.getTrackPitchContour(trackId, clip.assetId)
      : null
    const isRendering = clip ? audioEngine.isAssetRendering(trackId, clip.assetId) : false

    useEffect(() => {
      const canvas = canvasRef.current
      if (!canvas) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(size.w * dpr)
      canvas.height = Math.round(size.h * dpr)
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      const palette = readContourPalette()
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const W = size.w
      const H = size.h
      const plotX = LEFT_GUTTER
      const plotW = Math.max(10, W - LEFT_GUTTER - RIGHT_PAD)
      const plotY = TOP_PAD
      const plotH = Math.max(10, H - TOP_PAD - BOTTOM_PAD)

      // Base surface
      ctx.fillStyle = palette.bgSurface
      ctx.fillRect(0, 0, W, H)

      const winStart = clip ? clip.trimStart : 0
      const winDur = clip ? Math.max(0.05, clip.duration) : 1
      const winEnd = winStart + winDur

      // Determine semitone range from visible voiced points (default C4..G4 = 60..67)
      let minMidi = 60
      let maxMidi = 67
      if (contour && contour.frameCentersSec.length > 0) {
        let lo = Number.POSITIVE_INFINITY
        let hi = Number.NEGATIVE_INFINITY
        const { frameCentersSec, rawMidi, correctedMidi, voiced } = contour
        for (let i = 0; i < frameCentersSec.length; i++) {
          const t = frameCentersSec[i]
          if (t < winStart || t > winEnd) continue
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
        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          minMidi = Math.floor(lo) - 1
          maxMidi = Math.ceil(hi) + 1
          if (maxMidi - minMidi < 6) {
            const mid = Math.round((minMidi + maxMidi) / 2)
            minMidi = mid - 3
            maxMidi = mid + 3
          }
          // Keep semitone rows readable on compact canvas (max ~14 rows)
          if (maxMidi - minMidi > 14) {
            const mid = Math.round((minMidi + maxMidi) / 2)
            minMidi = mid - 7
            maxMidi = mid + 7
          }
        }
      }

      const semitoneSpan = Math.max(1, maxMidi - minMidi)
      const midiToY = (midi: number): number => {
        const frac = (maxMidi - midi) / semitoneSpan
        return plotY + frac * plotH
      }

      // Semitone lanes + grid lines + non-overlapping note labels
      const mask = contour?.effectiveNoteMask ?? effectiveNoteMask
      const rowHeight = plotH / semitoneSpan
      const labelStep = Math.max(1, Math.ceil(13 / rowHeight))

      ctx.textBaseline = 'middle'
      ctx.textAlign = 'right'

      let lastLabelY = Number.POSITIVE_INFINITY

      for (let m = minMidi; m <= maxMidi; m++) {
        const y = midiToY(m)
        const pc = ((m % 12) + 12) % 12
        const allowed = Boolean(mask[pc])

        // Subtle shading for out-of-scale semitone rows
        if (!allowed) {
          ctx.fillStyle = palette.outLane
          const laneTop = Math.max(plotY, y - rowHeight * 0.5)
          const laneBottom = Math.min(plotY + plotH, y + rowHeight * 0.5)
          ctx.fillRect(plotX, laneTop, plotW, Math.max(0, laneBottom - laneTop))
        }

        // Horizontal semitone hairline
        ctx.strokeStyle = allowed ? palette.gridIn : palette.gridOut
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(plotX, Math.round(y) + 0.5)
        ctx.lineTo(plotX + plotW, Math.round(y) + 0.5)
        ctx.stroke()

        const isStepLabel = (m - minMidi) % labelStep === 0
        const isTopLabel = m === maxMidi
        if (isStepLabel || (isTopLabel && Math.abs(lastLabelY - y) >= 11)) {
          ctx.font = `${allowed ? 600 : 400} 8.5px 'SF Mono', 'JetBrains Mono', ui-monospace, monospace`
          ctx.fillStyle = allowed ? palette.inkSecondary : palette.inkMuted
          ctx.fillText(midiToNoteName(m), LEFT_GUTTER - 5, y)
          lastLabelY = y
        }
      }

      // Left vertical axis hairline
      ctx.strokeStyle = palette.borderHairline
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(LEFT_GUTTER + 0.5, 0)
      ctx.lineTo(LEFT_GUTTER + 0.5, H)
      ctx.stroke()

      // Subtle background waveform silhouette (matching Mockup 2)
      if (clip && asset && asset.duration > 0) {
        const peaks = audioEngine.getWaveformPeaks(clip.assetId, 160)
        if (peaks && peaks.length > 0) {
          const startRatio = Math.max(0, Math.min(1, winStart / asset.duration))
          const endRatio = Math.max(startRatio, Math.min(1, winEnd / asset.duration))
          const midY = plotY + plotH * 0.5
          const maxAmp = plotH * 0.4
          ctx.fillStyle = 'rgba(20, 20, 19, 0.065)'
          const barCount = Math.min(140, Math.max(24, Math.floor(plotW / 3)))
          const barW = plotW / barCount
          for (let b = 0; b < barCount; b++) {
            const frac = startRatio + ((b + 0.5) / barCount) * (endRatio - startRatio)
            const idx = Math.min(peaks.length - 1, Math.floor(frac * peaks.length))
            const amp = peaks[idx] * maxAmp
            if (amp > 0.5) {
              ctx.fillRect(plotX + b * barW, midY - amp, Math.max(1, barW - 0.5), amp * 2)
            }
          }
        }
      }

      // Draw raw pitch curve (dashed warm grey) & corrected pitch curve (solid Swiss Red)
      if (contour && contour.frameCentersSec.length > 0) {
        const { frameCentersSec, rawMidi, correctedMidi, voiced } = contour
        const timeToX = (t: number) => plotX + ((t - winStart) / winDur) * plotW

        const drawCurve = (
          values: Float32Array,
          strokeStyle: string,
          lineWidth: number,
          dash: number[],
        ) => {
          ctx.save()
          ctx.beginPath()
          ctx.rect(plotX, plotY, plotW, plotH)
          ctx.clip()

          ctx.strokeStyle = strokeStyle
          ctx.lineWidth = lineWidth
          ctx.lineJoin = 'round'
          ctx.lineCap = 'round'
          ctx.setLineDash(dash)

          let inStroke = false
          let prevTime = -1

          for (let i = 0; i < frameCentersSec.length; i++) {
            const t = frameCentersSec[i]
            if (t < winStart - 0.03 || t > winEnd + 0.03) {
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
          ctx.restore()
        }

        // Raw pitch curve (dashed grey)
        drawCurve(rawMidi, palette.rawLine, 1.25, [3, 3])

        // Corrected pitch curve (solid Swiss Red when active, muted ink when bypassed/dry)
        const correctedColor = isProcessingActive ? palette.accentRed : palette.inkMuted
        drawCurve(correctedMidi, correctedColor, 1.85, [])
      }
    }, [contour, clip, asset, effectiveNoteMask, isProcessingActive, size, pitchRev])

    return (
      <div
        ref={containerRef}
        data-testid="pitch-contour-canvas"
        className="relative w-full overflow-hidden rounded-[2px] border"
        style={{
          height: 84,
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        <canvas ref={canvasRef} className="block w-full h-full" />

        {/* 60fps Playhead overlay driven by App's single rAF loop */}
        <div
          ref={pitchPlayheadRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 left-0"
          style={{
            width: 1,
            backgroundColor: 'var(--accent-red)',
            opacity: 0,
            willChange: 'transform',
          }}
        />

        {/* Subtle status overlay when empty or rendering */}
        {!clip && (
          <div
            className="pointer-events-none absolute inset-0 flex items-center justify-center pl-8"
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
    )
  },
)
PitchContourCanvas.displayName = 'PitchContourCanvas'
