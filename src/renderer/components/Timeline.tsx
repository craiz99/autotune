import React, { useCallback, useMemo, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { useDawStore } from '../../store/dawStore'
import { ClipView } from './ClipView'
import { TrackHeader } from './TrackHeader'

export interface TimelineProps {
  playheadRef: React.MutableRefObject<HTMLDivElement | null>
  trackMeterElsRef: React.MutableRefObject<Map<string, HTMLDivElement>>
  masterMeterLRef: React.MutableRefObject<HTMLDivElement | null>
  masterMeterRRef: React.MutableRefObject<HTMLDivElement | null>
  liveRecClipRef: React.MutableRefObject<HTMLDivElement | null>
  liveRecCanvasRef: React.MutableRefObject<HTMLCanvasElement | null>
}

function getBarTiming(bpm: number, timeSignature: string): {
  barSec: number
  beatsPerBar: number
  beatSec: number
} {
  const quarterSec = 60 / Math.max(40, bpm)
  if (timeSignature === '3/4') {
    return { barSec: quarterSec * 3, beatsPerBar: 3, beatSec: quarterSec }
  }
  if (timeSignature === '6/8') {
    const eighthSec = quarterSec * 0.5
    return { barSec: eighthSec * 6, beatsPerBar: 6, beatSec: eighthSec }
  }
  return { barSec: quarterSec * 4, beatsPerBar: 4, beatSec: quarterSec }
}

export const Timeline: React.FC<TimelineProps> = ({
  playheadRef,
  trackMeterElsRef,
  masterMeterLRef,
  masterMeterRRef,
  liveRecClipRef,
  liveRecCanvasRef,
}) => {
  const tracks = useDawStore((s) => s.project.tracks)
  const assets = useDawStore((s) => s.project.assets)
  const bpm = useDawStore((s) => s.project.bpm)
  const timeSignature = useDawStore((s) => s.project.timeSignature)
  const selectedTrackId = useDawStore((s) => s.selectedTrackId)
  const selectedClipId = useDawStore((s) => s.selectedClipId)
  const zoomPxPerSec = useDawStore((s) => s.zoomPxPerSec)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)

  const addTrack = useDawStore((s) => s.addTrack)
  const selectTrack = useDawStore((s) => s.selectTrack)
  const setZoomPxPerSec = useDawStore((s) => s.setZoomPxPerSec)
  const splitClipAt = useDawStore((s) => s.splitClipAt)
  const deleteClip = useDawStore((s) => s.deleteClip)

  const headerScrollRef = useRef<HTMLDivElement | null>(null)
  const lanesScrollRef = useRef<HTMLDivElement | null>(null)
  const rulerScrubbingRef = useRef<boolean>(false)
  const [draggingSourceTrackId, setDraggingSourceTrackId] = useState<string | null>(null)
  const [dragTargetTrackId, setDragTargetTrackId] = useState<string | null>(null)

  const isBusyRecording = isRecording || isCountingIn

  const handleDragTrackChange = useCallback(
    (sourceTrackId: string | null, targetTrackId: string | null) => {
      setDraggingSourceTrackId(sourceTrackId)
      setDragTargetTrackId(targetTrackId)
    },
    [],
  )

  const { barSec, beatsPerBar, beatSec } = useMemo(
    () => getBarTiming(bpm, timeSignature),
    [bpm, timeSignature],
  )

  // Compute total timeline duration dynamically (at least 24 bars or max clip end + 12s)
  const totalSeconds = useMemo(() => {
    let maxEnd = barSec * 24
    for (const track of tracks) {
      for (const clip of track.clips) {
        maxEnd = Math.max(maxEnd, clip.timelineStart + clip.duration + 12)
      }
    }
    return Math.max(40, maxEnd)
  }, [tracks, barSec])

  const totalWidthPx = Math.ceil(totalSeconds * zoomPxPerSec)
  const barCount = Math.ceil(totalSeconds / barSec)

  const seekFromClientX = (clientX: number, containerEl: HTMLElement) => {
    if (isBusyRecording) return
    const rect = containerEl.getBoundingClientRect()
    const scrollLeft = lanesScrollRef.current?.scrollLeft ?? 0
    const x = clientX - rect.left + scrollLeft
    const sec = Math.max(0, x / zoomPxPerSec)
    audioEngine.seek(sec)
  }

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isBusyRecording) return
    e.currentTarget.setPointerCapture(e.pointerId)
    rulerScrubbingRef.current = true
    seekFromClientX(e.clientX, e.currentTarget)
  }

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!rulerScrubbingRef.current) return
    seekFromClientX(e.clientX, e.currentTarget)
  }

  const handleRulerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!rulerScrubbingRef.current) return
    rulerScrubbingRef.current = false
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  const handleLanesScroll = () => {
    if (lanesScrollRef.current && headerScrollRef.current) {
      headerScrollRef.current.scrollTop = lanesScrollRef.current.scrollTop
    }
  }

  const handleHeadersScroll = () => {
    if (lanesScrollRef.current && headerScrollRef.current) {
      lanesScrollRef.current.scrollTop = headerScrollRef.current.scrollTop
    }
  }

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? null
  const selectedClip = selectedTrack?.clips.find((c) => c.id === selectedClipId) ?? null
  const armedTrack = tracks.find((t) => t.recordArmed) ?? null

  return (
    <main
      data-testid="timeline"
      className="flex-1 flex flex-col min-h-0 overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {/* Main Split Area: Track Headers (left) + Scrollable Lanes & Ruler (right) */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Column: Corner Cell + Track Headers */}
        <div
          className="flex flex-col shrink-0 border-r"
          style={{
            width: 'var(--track-header-width)',
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-canvas)',
          }}
        >
          {/* Ruler Corner Header */}
          <div
            className="flex items-center justify-between px-3 shrink-0 border-b"
            style={{
              height: 'var(--ruler-height)',
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            <span
              style={{
                fontSize: '9px',
                fontWeight: 700,
                letterSpacing: '0.1em',
                color: 'var(--ink-secondary)',
              }}
            >
              TRACKS
            </span>
            <span className="tabular" style={{ fontSize: '9px', color: 'var(--ink-muted)' }}>
              {tracks.length} {tracks.length === 1 ? 'CH' : 'CHS'}
            </span>
          </div>

          {/* Scrollable Track Headers (pb-2 compensates for horizontal scrollbar height in lanes) */}
          <div
            ref={headerScrollRef}
            onScroll={handleHeadersScroll}
            className="flex-1 overflow-y-auto overflow-x-hidden pb-2"
          >
            {tracks.map((track, idx) => (
              <TrackHeader
                key={track.id}
                track={track}
                index={idx}
                isSelected={track.id === selectedTrackId}
                trackMeterElsRef={trackMeterElsRef}
              />
            ))}
          </div>
        </div>

        {/* Right Column: Sticky Bar Ruler + Track Lanes + Playhead */}
        <div
          ref={lanesScrollRef}
          onScroll={handleLanesScroll}
          className="flex-1 overflow-auto relative"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          <div className="relative min-h-full" style={{ width: totalWidthPx }}>
            {/* Sticky Ruler */}
            <div
              data-testid="timeline-ruler"
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onPointerUp={handleRulerPointerUp}
              onPointerCancel={handleRulerPointerUp}
              className="sticky top-0 z-20 border-b select-none"
              style={{
                height: 'var(--ruler-height)',
                width: totalWidthPx,
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                cursor: isBusyRecording ? 'default' : 'ew-resize',
              }}
            >
              {Array.from({ length: barCount }, (_, barIdx) => {
                const barLeft = barIdx * barSec * zoomPxPerSec
                return (
                  <React.Fragment key={barIdx}>
                    <div
                      className="absolute top-0 bottom-0 border-l pl-1.5 pt-1 tabular"
                      style={{
                        left: barLeft,
                        borderColor: 'var(--border-hairline)',
                        fontSize: '9.5px',
                        fontWeight: 600,
                        color: 'var(--ink-secondary)',
                      }}
                    >
                      {barIdx + 1}
                    </div>
                    {zoomPxPerSec >= 55 &&
                      Array.from({ length: beatsPerBar - 1 }, (_, bIdx) => {
                        const beatLeft = (barIdx * barSec + (bIdx + 1) * beatSec) * zoomPxPerSec
                        return (
                          <div
                            key={`${barIdx}-${bIdx}`}
                            className="absolute bottom-0 border-l"
                            style={{
                              left: beatLeft,
                              height: 6,
                              borderColor: 'var(--border-hairline)',
                            }}
                          />
                        )
                      })}
                  </React.Fragment>
                )
              })}
            </div>

            {/* Track Lanes + Vertical Bar Gridlines */}
            <div className="relative" style={{ width: totalWidthPx }}>
              {/* Vertical Bar Hairlines */}
              <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                {Array.from({ length: barCount }, (_, barIdx) => (
                  <div
                    key={barIdx}
                    className="absolute top-0 bottom-0 border-l"
                    style={{
                      left: barIdx * barSec * zoomPxPerSec,
                      borderColor: 'var(--border-grid)',
                    }}
                  />
                ))}
              </div>

              {tracks.map((track, idx) => {
                const isTrackSelected = track.id === selectedTrackId
                const isDropTarget = dragTargetTrackId === track.id
                const isDragSource = draggingSourceTrackId === track.id
                const showLiveRec = isBusyRecording && armedTrack?.id === track.id
                return (
                  <div
                    key={track.id}
                    data-testid={`track-row-${idx}`}
                    onClick={() => selectTrack(track.id)}
                    className="relative border-b"
                    style={{
                      height: 'var(--track-row-height)',
                      borderColor: 'var(--border-hairline)',
                      backgroundColor: isDropTarget
                        ? 'var(--bg-subtle)'
                        : isTrackSelected
                          ? 'var(--bg-lane-selected)'
                          : 'transparent',
                      outline: isDropTarget ? '1px solid var(--ink-primary)' : undefined,
                      outlineOffset: isDropTarget ? '-1px' : undefined,
                      zIndex: isDragSource ? 20 : undefined,
                    }}
                  >
                    {track.clips.map((clip) => (
                      <ClipView
                        key={clip.id}
                        track={track}
                        trackIndex={idx}
                        tracks={tracks}
                        clip={clip}
                        asset={assets[clip.assetId]}
                        zoomPxPerSec={zoomPxPerSec}
                        isSelected={clip.id === selectedClipId}
                        isRecording={isBusyRecording}
                        onDragTrackChange={handleDragTrackChange}
                      />
                    ))}

                    {/* Live Recording Preview Clip (geometry & waveform driven by App rAF loop) */}
                    {showLiveRec && (
                      <div
                        ref={liveRecClipRef}
                        data-testid="live-recording-clip"
                        className="pointer-events-none absolute top-1.5 bottom-1.5 rounded-[3px] overflow-hidden flex flex-col"
                        style={{
                          left: 0,
                          width: 0,
                          opacity: 0,
                          backgroundColor: 'var(--accent-red-soft)',
                          border: '1.5px solid var(--accent-red)',
                        }}
                      >
                        <div
                          className="flex items-center gap-1.5 px-1.5 shrink-0"
                          style={{
                            height: 17,
                            fontSize: '8.5px',
                            fontWeight: 700,
                            letterSpacing: '0.07em',
                            color: 'var(--accent-red)',
                          }}
                        >
                          <span
                            className="inline-block w-1.5 h-1.5 rounded-full animate-inton-pulse"
                            style={{ backgroundColor: 'var(--accent-red)' }}
                          />
                          {isCountingIn ? 'COUNT-IN…' : 'RECORDING…'}
                        </div>
                        <canvas ref={liveRecCanvasRef} className="block w-full flex-1 min-h-0" />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            {/* 60fps Swiss Red Playhead Overlay (transform: translate3d driven by App rAF loop) */}
            <div
              ref={playheadRef}
              data-testid="timeline-playhead"
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-0 z-30"
              style={{
                width: 1,
                backgroundColor: 'var(--accent-red)',
                transform: 'translate3d(0px, 0, 0)',
                willChange: 'transform',
              }}
            >
              <svg
                width="8"
                height="7"
                viewBox="0 0 8 7"
                className="block"
                style={{
                  position: 'sticky',
                  top: 0,
                  marginLeft: 0,
                }}
              >
                <polygon points="0,0 8,0 0,7" fill="var(--accent-red)" />
              </svg>
            </div>
          </div>
        </div>
      </div>

      {/* Timeline Footer Utility Bar */}
      <div
        className="flex items-center justify-between gap-3 px-3.5 shrink-0 border-t"
        style={{
          height: 30,
          backgroundColor: 'var(--bg-canvas)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        {/* Left: Add Track + Clip Quick Actions */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="btn-add-track"
            disabled={isBusyRecording}
            onClick={(e) => {
              e.currentTarget.blur()
              if (isBusyRecording) return
              addTrack('vocal')
            }}
            className="sw-btn sw-btn--compact"
          >
            + VOCAL TRACK
          </button>

          {selectedTrack && selectedClip && (
            <div className="flex items-center gap-1.5 pl-2 border-l" style={{ borderColor: 'var(--border-hairline)' }}>
              <button
                type="button"
                data-testid="btn-split-clip"
                disabled={isBusyRecording}
                title="Split selected clip at playhead (S)"
                onClick={(e) => {
                  e.currentTarget.blur()
                  if (isBusyRecording) return
                  const currentSec = audioEngine.telemetry.isAudioActive
                    ? audioEngine.telemetry.playheadSec
                    : useDawStore.getState().playheadSec
                  splitClipAt(selectedTrack.id, selectedClip.id, currentSec)
                }}
                className="sw-btn sw-btn--compact"
              >
                SPLIT (S)
              </button>
              <button
                type="button"
                data-testid="btn-delete-clip"
                disabled={isBusyRecording}
                title="Delete selected clip (Delete)"
                onClick={(e) => {
                  e.currentTarget.blur()
                  if (isBusyRecording) return
                  deleteClip(selectedTrack.id, selectedClip.id)
                }}
                className="sw-btn sw-btn--compact"
              >
                DELETE
              </button>
            </div>
          )}
        </div>

        {/* Right: Compact Master L/R Meters + Zoom Slider */}
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-1.5" aria-label="Master output meter">
            <span
              style={{
                fontSize: '8.5px',
                fontWeight: 700,
                letterSpacing: '0.08em',
                color: 'var(--ink-muted)',
              }}
            >
              OUT
            </span>
            <div className="flex flex-col gap-0.5" style={{ width: 64 }}>
              <div
                className="h-1 rounded-[1px] overflow-hidden"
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
                className="h-1 rounded-[1px] overflow-hidden"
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

          <div className="flex items-center gap-1.5">
            <span
              style={{
                fontSize: '8.5px',
                fontWeight: 700,
                letterSpacing: '0.08em',
                color: 'var(--ink-muted)',
              }}
            >
              ZOOM
            </span>
            <input
              type="range"
              aria-label="Timeline horizontal zoom"
              data-testid="zoom-slider"
              min={40}
              max={240}
              step={4}
              value={zoomPxPerSec}
              onChange={(e) => setZoomPxPerSec(Number(e.target.value))}
              className="sw-range"
              style={{ width: 88 }}
            />
            <span
              className="tabular"
              style={{ fontSize: '9px', color: 'var(--ink-secondary)', minWidth: 38, textAlign: 'right' }}
            >
              {Math.round(zoomPxPerSec)}px
            </span>
          </div>
        </div>
      </div>
    </main>
  )
}
