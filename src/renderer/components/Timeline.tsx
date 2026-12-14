import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { useDawStore } from '../../store/dawStore'
import { importAudioFromDialog, importAudioFromFile } from '../utils/importAudio'
import { ClipView } from './ClipView'
import { TrackHeader } from './TrackHeader'

export const TIMELINE_LEAD_IN_PX = 12

export interface TimelineProps {
  playheadRef: React.MutableRefObject<HTMLDivElement | null>
  playheadCapRef: React.MutableRefObject<HTMLDivElement | null>
  trackMeterElsRef: React.MutableRefObject<Map<string, HTMLDivElement>>
  masterMeterLRef: React.MutableRefObject<HTMLDivElement | null>
  masterMeterRRef: React.MutableRefObject<HTMLDivElement | null>
  liveRecClipRef: React.MutableRefObject<HTMLDivElement | null>
  liveRecCanvasRef: React.MutableRefObject<HTMLCanvasElement | null>
  onScrubFrame?: () => void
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

function formatScrubTimecode(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0)
  const mins = Math.floor(safe / 60)
  const secs = Math.floor(safe % 60)
  const centis = Math.floor((safe - Math.floor(safe)) * 100)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(centis).padStart(2, '0')}`
}

export const Timeline: React.FC<TimelineProps> = ({
  playheadRef,
  playheadCapRef,
  trackMeterElsRef,
  masterMeterLRef,
  masterMeterRRef,
  liveRecClipRef,
  liveRecCanvasRef,
  onScrubFrame,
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
  const scrubPillRef = useRef<HTMLDivElement | null>(null)
  const audioFileInputRef = useRef<HTMLInputElement | null>(null)
  const syncingTargetRef = useRef<'headers' | 'lanes' | null>(null)
  const syncResetRafRef = useRef<number | null>(null)
  const prevTrackCountRef = useRef<number>(tracks.length)

  const scrubRef = useRef<{
    active: boolean
    pointerId: number
    targetEl: HTMLElement | null
    grabOffsetPx: number
    lastSec: number
  }>({
    active: false,
    pointerId: -1,
    targetEl: null,
    grabOffsetPx: 0,
    lastSec: 0,
  })

  const [lanesScrollbarH, setLanesScrollbarH] = useState(0)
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
  const contentWidthPx = totalWidthPx + TIMELINE_LEAD_IN_PX
  const barCount = Math.ceil(totalSeconds / barSec)

  // Dynamically match left sidebar bottom padding to the lanes horizontal scrollbar height
  useEffect(() => {
    const lanes = lanesScrollRef.current
    if (!lanes) return
    const syncScrollbarPad = () => {
      const h = Math.max(0, lanes.offsetHeight - lanes.clientHeight)
      setLanesScrollbarH((prev) => (prev === h ? prev : h))
    }
    syncScrollbarPad()
    const ro = new ResizeObserver(syncScrollbarPad)
    ro.observe(lanes)
    return () => ro.disconnect()
  }, [tracks.length, zoomPxPerSec, totalWidthPx])

  // Auto-scroll left headers and right lanes to bottom whenever a new layer is added
  useEffect(() => {
    const prev = prevTrackCountRef.current
    prevTrackCountRef.current = tracks.length
    if (tracks.length > prev) {
      const rafId = requestAnimationFrame(() => {
        if (headerScrollRef.current) {
          headerScrollRef.current.scrollTop = headerScrollRef.current.scrollHeight
        }
        if (lanesScrollRef.current) {
          lanesScrollRef.current.scrollTop = lanesScrollRef.current.scrollHeight
        }
      })
      return () => cancelAnimationFrame(rafId)
    }
    return undefined
  }, [tracks.length])

  // Single authoritative coordinate conversion anchored exclusively to lanesScrollRef
  const secFromClientX = useCallback(
    (clientX: number, grabOffsetPx = 0): number => {
      const lanesEl = lanesScrollRef.current
      if (!lanesEl) return 0
      const lanesRect = lanesEl.getBoundingClientRect()
      const x = Math.max(
        0,
        Math.min(
          totalWidthPx,
          clientX - grabOffsetPx - lanesRect.left + lanesEl.scrollLeft - TIMELINE_LEAD_IN_PX,
        ),
      )
      return Math.max(0, x / zoomPxPerSec)
    },
    [totalWidthPx, zoomPxPerSec],
  )

  const updateScrubPill = useCallback(
    (sec: number, visible: boolean) => {
      const pill = scrubPillRef.current
      if (!pill) return
      if (!visible) {
        pill.style.opacity = '0'
        return
      }
      pill.textContent = formatScrubTimecode(sec)
      pill.style.opacity = '1'
      const x = TIMELINE_LEAD_IN_PX + Math.max(0, sec * zoomPxPerSec)
      const lanesEl = lanesScrollRef.current
      const pillW = Math.max(pill.offsetWidth, 58)
      const viewLeft = lanesEl ? lanesEl.scrollLeft : 0
      const viewRight = lanesEl ? lanesEl.scrollLeft + lanesEl.clientWidth : contentWidthPx
      let pillX = x + 12
      if (pillX + pillW > viewRight - 4) {
        pillX = x - pillW - 12
      }
      pillX = Math.max(viewLeft + 4, Math.min(viewRight - pillW - 4, pillX))
      pill.style.transform = `translate3d(${pillX.toFixed(1)}px, 0, 0)`
    },
    [zoomPxPerSec, contentWidthPx],
  )

  // Keep scrub callbacks in a ref so finishScrub stays identity-stable across zoom/resize changes
  const scrubCallbacksRef = useRef({
    updateScrubPill,
    isBusyRecording,
    onScrubFrame,
  })
  scrubCallbacksRef.current = {
    updateScrubPill,
    isBusyRecording,
    onScrubFrame,
  }

  const finishScrub = useCallback(() => {
    const s = scrubRef.current
    if (!s.active) return
    s.active = false
    if (s.targetEl && s.targetEl.hasPointerCapture(s.pointerId)) {
      s.targetEl.releasePointerCapture(s.pointerId)
    }
    s.targetEl = null
    if (playheadCapRef.current) {
      playheadCapRef.current.style.cursor = scrubCallbacksRef.current.isBusyRecording
        ? 'default'
        : 'grab'
    }
    scrubCallbacksRef.current.updateScrubPill(s.lastSec, false)
    audioEngine.endScrub(s.lastSec)
    scrubCallbacksRef.current.onScrubFrame?.()
  }, [playheadCapRef])

  useEffect(() => {
    window.addEventListener('blur', finishScrub)
    return () => {
      window.removeEventListener('blur', finishScrub)
      finishScrub()
      if (syncResetRafRef.current !== null) {
        cancelAnimationFrame(syncResetRafRef.current)
        syncResetRafRef.current = null
      }
    }
  }, [finishScrub])

  useEffect(() => {
    if (isBusyRecording) {
      finishScrub()
    }
  }, [isBusyRecording, finishScrub])

  const startScrub = (
    e: React.PointerEvent<HTMLDivElement>,
    grabOffsetPx: number,
  ) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    const sec = secFromClientX(e.clientX, grabOffsetPx)
    scrubRef.current = {
      active: true,
      pointerId: e.pointerId,
      targetEl: e.currentTarget,
      grabOffsetPx,
      lastSec: sec,
    }
    audioEngine.beginScrub()
    audioEngine.scrubTo(sec)
    updateScrubPill(sec, true)
    onScrubFrame?.()
  }

  const handleCapPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isBusyRecording) return
    e.stopPropagation()
    const capRect = e.currentTarget.getBoundingClientRect()
    const capCenterX = capRect.left + capRect.width * 0.5
    const grabOffsetPx = e.clientX - capCenterX
    e.currentTarget.style.cursor = 'grabbing'
    startScrub(e, grabOffsetPx)
  }

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isBusyRecording) return
    startScrub(e, 0)
  }

  const handleScrubPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = scrubRef.current
    if (!s.active || s.pointerId !== e.pointerId || !audioEngine.telemetry.isScrubbing) return
    const sec = secFromClientX(e.clientX, s.grabOffsetPx)
    s.lastSec = sec
    audioEngine.scrubTo(sec)
    updateScrubPill(sec, true)
    onScrubFrame?.()
  }

  const handleCapKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isBusyRecording) return
    const curSec = audioEngine.telemetry.isAudioActive
      ? audioEngine.telemetry.playheadSec
      : useDawStore.getState().playheadSec
    const step = e.shiftKey ? 2 : 0.5
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      audioEngine.seek(Math.max(0, curSec - step))
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      audioEngine.seek(Math.min(totalSeconds, curSec + step))
    } else if (e.key === 'Home') {
      e.preventDefault()
      audioEngine.seek(0)
    }
  }

  const scheduleSyncReset = () => {
    if (syncResetRafRef.current !== null) {
      cancelAnimationFrame(syncResetRafRef.current)
    }
    syncResetRafRef.current = requestAnimationFrame(() => {
      syncResetRafRef.current = null
      syncingTargetRef.current = null
    })
  }

  const handleLanesScroll = () => {
    if (syncingTargetRef.current === 'lanes') {
      syncingTargetRef.current = null
      return
    }
    const lanes = lanesScrollRef.current
    const headers = headerScrollRef.current
    if (!lanes || !headers) return
    const prevTop = headers.scrollTop
    if (Math.abs(prevTop - lanes.scrollTop) < 0.5) return
    syncingTargetRef.current = 'headers'
    headers.scrollTop = lanes.scrollTop
    if (headers.scrollTop === prevTop) {
      syncingTargetRef.current = null
    } else {
      scheduleSyncReset()
    }
  }

  const handleHeadersScroll = () => {
    if (syncingTargetRef.current === 'headers') {
      syncingTargetRef.current = null
      return
    }
    const lanes = lanesScrollRef.current
    const headers = headerScrollRef.current
    if (!lanes || !headers) return
    const prevTop = lanes.scrollTop
    if (Math.abs(prevTop - headers.scrollTop) < 0.5) return
    syncingTargetRef.current = 'lanes'
    lanes.scrollTop = headers.scrollTop
    if (lanes.scrollTop === prevTop) {
      syncingTargetRef.current = null
    } else {
      scheduleSyncReset()
    }
  }

  const handleAddVocalLayer = useCallback(() => {
    if (isBusyRecording) return
    addTrack('vocal', undefined, { autoArm: true })
  }, [addTrack, isBusyRecording])

  const handleAddAudioLayer = useCallback(async () => {
    await importAudioFromDialog(audioFileInputRef)
  }, [])

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? null
  const selectedClip = selectedTrack?.clips.find((c) => c.id === selectedClipId) ?? null
  const armedTrack = tracks.find((t) => t.recordArmed) ?? null

  return (
    <main
      data-testid="timeline"
      className="flex-1 flex flex-col min-h-0 overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      {/* Main Split Area: Layer Headers (left) + Scrollable Lanes & Ruler (right) */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Column: Corner Cell + Layer Headers + Inline Add Layer Row */}
        <div
          className="flex flex-col shrink-0 border-r"
          style={{
            width: 'var(--track-header-width)',
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-canvas)',
          }}
        >
          {/* Ruler Corner Header: LAYERS + count + persistent '+' */}
          <div
            className="flex items-center justify-between px-3 shrink-0 border-b"
            style={{
              height: 'var(--ruler-height)',
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          >
            <div className="flex items-center gap-1.5">
              <span
                style={{
                  fontSize: '9px',
                  fontWeight: 700,
                  letterSpacing: '0.1em',
                  color: 'var(--ink-secondary)',
                }}
              >
                LAYERS
              </span>
              <span className="tabular" style={{ fontSize: '9px', color: 'var(--ink-muted)' }}>
                {tracks.length}
              </span>
            </div>

            <button
              type="button"
              data-testid="btn-add-layer-header"
              title="Add vocal layer (⇧⌘N)"
              aria-label="Add vocal layer"
              disabled={isBusyRecording}
              onClick={(e) => {
                e.currentTarget.blur()
                handleAddVocalLayer()
              }}
              className="sw-btn"
              style={{
                width: 20,
                height: 20,
                padding: 0,
                fontSize: '13px',
                lineHeight: 1,
                fontWeight: 600,
              }}
            >
              +
            </button>
          </div>

          {/* Scrollable Track Headers + Inline "+ Add Layer" Row */}
          <div
            ref={headerScrollRef}
            onScroll={handleHeadersScroll}
            className="flex-1 overflow-y-auto overflow-x-hidden sw-no-scrollbar"
            style={{ paddingBottom: lanesScrollbarH }}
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

            {/* Inline "+ Add Layer" Row directly below the last track */}
            <div
              data-testid="add-layer-row"
              className="flex items-center justify-between gap-2 px-3"
              style={{
                height: 54,
                boxSizing: 'border-box',
                backgroundColor: 'var(--bg-lane-alt)',
                borderBottom: '1px dashed var(--border-strong)',
              }}
            >
              <button
                type="button"
                data-testid="btn-add-track"
                disabled={isBusyRecording}
                title="Add and auto-arm a new vocal layer (⇧⌘N)"
                onClick={(e) => {
                  e.currentTarget.blur()
                  handleAddVocalLayer()
                }}
                className="sw-btn flex-1"
                style={{ height: 28, padding: '0 8px' }}
              >
                + VOCAL
              </button>

              <button
                type="button"
                data-testid="btn-add-audio-layer"
                disabled={isBusyRecording}
                title="Import an audio file onto a new backing layer (⌘I)"
                onClick={(e) => {
                  e.currentTarget.blur()
                  void handleAddAudioLayer()
                }}
                className="sw-btn flex-1"
                style={{ height: 28, padding: '0 8px' }}
              >
                + AUDIO
              </button>

              <input
                ref={audioFileInputRef}
                type="file"
                accept="audio/*,.wav,.mp3,.m4a,.aif,.aiff,.flac,.ogg"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  void importAudioFromFile(file)
                }}
              />
            </div>
          </div>
        </div>

        {/* Right Column: Sticky Bar Ruler + Track Lanes + Playhead */}
        <div
          ref={lanesScrollRef}
          data-testid="timeline-lanes-scroll"
          onScroll={handleLanesScroll}
          className="flex-1 overflow-auto relative"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          <div className="relative min-h-full" style={{ width: contentWidthPx }}>
            {/* Sticky Ruler with Grabbable Swiss Red Playhead Cap & Floating Scrub Timecode Pill */}
            <div
              data-testid="timeline-ruler"
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleScrubPointerMove}
              onPointerUp={finishScrub}
              onPointerCancel={finishScrub}
              onLostPointerCapture={finishScrub}
              className="sticky top-0 z-[25] border-b select-none"
              style={{
                height: 'var(--ruler-height)',
                width: contentWidthPx,
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
                cursor: isBusyRecording ? 'default' : 'ew-resize',
                touchAction: 'none',
              }}
            >
              {Array.from({ length: barCount }, (_, barIdx) => {
                const barLeft = TIMELINE_LEAD_IN_PX + barIdx * barSec * zoomPxPerSec
                return (
                  <React.Fragment key={barIdx}>
                    <div
                      className="pointer-events-none absolute top-0 bottom-0 border-l pl-1.5 pt-1 tabular"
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
                        const beatLeft =
                          TIMELINE_LEAD_IN_PX + (barIdx * barSec + (bIdx + 1) * beatSec) * zoomPxPerSec
                        return (
                          <div
                            key={`${barIdx}-${bIdx}`}
                            className="pointer-events-none absolute bottom-0 border-l"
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

              {/* Directly Grabbable Swiss Red Playhead Cap (driven by App rAF loop) */}
              <div
                ref={playheadCapRef}
                data-testid="timeline-playhead-cap"
                role="slider"
                aria-label="Playhead scrub handle"
                aria-valuemin={0}
                aria-valuemax={Math.round(totalSeconds)}
                aria-valuenow={0}
                aria-valuetext="00:00.00"
                tabIndex={0}
                title="Drag to scrub playhead"
                onPointerDown={handleCapPointerDown}
                onPointerMove={handleScrubPointerMove}
                onPointerUp={finishScrub}
                onPointerCancel={finishScrub}
                onLostPointerCapture={finishScrub}
                onKeyDown={handleCapKeyDown}
                className="playhead-cap absolute bottom-0 left-0 z-30 flex items-end justify-center select-none"
                style={{
                  width: 22,
                  height: 24,
                  marginLeft: -11,
                  transform: `translate3d(${TIMELINE_LEAD_IN_PX}px, 0, 0)`,
                  willChange: 'transform',
                  cursor: isBusyRecording ? 'default' : 'grab',
                  touchAction: 'none',
                }}
              >
                <svg
                  width="16"
                  height="14"
                  viewBox="0 0 16 14"
                  className="block playhead-cap__svg"
                  aria-hidden="true"
                >
                  <path
                    d="M1.5 0.5 H14.5 A1 1 0 0 1 15.5 1.5 V8.2 L8 13.8 L0.5 8.2 V1.5 A1 1 0 0 1 1.5 0.5 Z"
                    fill="var(--accent-red)"
                  />
                  <rect
                    x="7.4"
                    y="2.6"
                    width="1.2"
                    height="5.4"
                    rx="0.6"
                    fill="#FFFFFF"
                    opacity="0.88"
                  />
                </svg>
              </div>

              {/* Floating Charcoal Scrub Timecode Pill (clamped inside 30px ruler during drag) */}
              <div
                ref={scrubPillRef}
                data-testid="scrub-timecode-pill"
                aria-hidden="true"
                className="pointer-events-none absolute top-[5px] left-0 z-40 flex items-center px-1.5 rounded-[2px] tabular"
                style={{
                  height: 18,
                  backgroundColor: 'var(--ink-primary)',
                  color: 'var(--bg-surface)',
                  fontSize: '9.5px',
                  fontWeight: 700,
                  letterSpacing: '0.03em',
                  opacity: 0,
                  transition: 'opacity 60ms ease',
                  willChange: 'transform',
                }}
              >
                00:00.00
              </div>
            </div>

            {/* Track Lanes + Vertical Bar Gridlines + Companion Guide Row */}
            <div className="relative" style={{ width: contentWidthPx }}>
              {/* Vertical Bar Hairlines */}
              <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                {Array.from({ length: barCount }, (_, barIdx) => (
                  <div
                    key={barIdx}
                    className="absolute top-0 bottom-0 border-l"
                    style={{
                      left: TIMELINE_LEAD_IN_PX + barIdx * barSec * zoomPxPerSec,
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
                    onPointerDown={(e) => {
                      if (e.button !== 0) return
                      if ((e.target as HTMLElement).closest('[data-testid="timeline-clip"]')) return
                      selectTrack(track.id)
                      if (isBusyRecording) return
                      const sec = secFromClientX(e.clientX, 0)
                      audioEngine.seek(sec)
                    }}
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
                    {/* Coordinate-aligned clip track origin shifted by TIMELINE_LEAD_IN_PX */}
                    <div
                      className="absolute top-0 bottom-0"
                      style={{ left: TIMELINE_LEAD_IN_PX, right: 0 }}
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
                  </div>
                )
              })}

              {/* Matching 54px Companion Guide Row (keeps left/right scroll heights locked 1:1) */}
              <div
                aria-hidden="true"
                className="relative flex items-center pr-4 select-none"
                style={{
                  height: 54,
                  paddingLeft: TIMELINE_LEAD_IN_PX + 12,
                  boxSizing: 'border-box',
                  backgroundColor: 'var(--bg-lane-alt)',
                  borderBottom: '1px dashed var(--border-hairline)',
                }}
              >
                <span
                  style={{
                    fontSize: '9px',
                    fontWeight: 600,
                    letterSpacing: '0.08em',
                    color: 'var(--ink-muted)',
                    opacity: 0.72,
                  }}
                >
                  CLICK + VOCAL TO STACK A HARMONY LAYER · + AUDIO OR DROP A FILE TO IMPORT
                </span>
              </div>
            </div>

            {/* 60fps Swiss Red Playhead Hairline spanning lanes below ruler (driven by App rAF loop) */}
            <div
              ref={playheadRef}
              data-testid="timeline-playhead"
              aria-hidden="true"
              className="pointer-events-none absolute bottom-0 left-0 z-30"
              style={{
                top: 'var(--ruler-height)',
                width: 1,
                backgroundColor: 'var(--accent-red)',
                transform: `translate3d(${TIMELINE_LEAD_IN_PX}px, 0, 0)`,
                willChange: 'transform',
              }}
            />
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
        {/* Left: Clip Quick Actions (or subtle workflow hint) */}
        <div className="flex items-center gap-2 min-w-0">
          {selectedTrack && selectedClip ? (
            <div className="flex items-center gap-1.5">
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
          ) : (
            <span
              className="truncate"
              style={{
                fontSize: '8.5px',
                fontWeight: 600,
                letterSpacing: '0.08em',
                color: 'var(--ink-muted)',
              }}
            >
              DRAG RED HANDLE OR CLICK RULER TO SCRUB · ⇧⌘N NEW LAYER
            </span>
          )}
        </div>

        {/* Right: Compact Master L/R Meters + Zoom Slider */}
        <div className="flex items-center gap-4 shrink-0">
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
