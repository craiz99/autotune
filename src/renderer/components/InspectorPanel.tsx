import React, { useCallback, useEffect, useState } from 'react'
import { useDawStore } from '../../store/dawStore'
import { PitchInspector } from './PitchInspector'
import type { ContourPlayheadMeta, PitchViewportState } from './PitchContourCanvas'
import { ToneStrip } from './ToneStrip'

export interface InspectorPanelProps {
  liveNoteRef: React.MutableRefObject<HTMLSpanElement | null>
  liveCentsRef: React.MutableRefObject<HTMLSpanElement | null>
  pitchPlayheadRef: React.MutableRefObject<HTMLDivElement | null>
  contourMetaRef: React.MutableRefObject<ContourPlayheadMeta | null>
  grReadoutRef: React.MutableRefObject<HTMLSpanElement | null>
  grBarRef: React.MutableRefObject<HTMLDivElement | null>
  onScrubFrame?: () => void
}

const DEFAULT_PITCH_VIEWPORT: PitchViewportState = {
  timeZoom: 1,
  timeOffsetSec: 0,
  pitchZoom: 1,
  pitchCenterMidi: null,
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  liveNoteRef,
  liveCentsRef,
  pitchPlayheadRef,
  contourMetaRef,
  grReadoutRef,
  grBarRef,
  onScrubFrame,
}) => {
  const selectedTrack = useDawStore(
    (s) => s.project.tracks.find((t) => t.id === s.selectedTrackId) ?? s.project.tracks[0] ?? null,
  )
  const selectedClipId = useDawStore((s) => s.selectedClipId)
  const [isPitchExpanded, setIsPitchExpanded] = useState(false)
  const [expandedTab, setExpandedTab] = useState<'pitch' | 'tone'>('pitch')
  const [pitchViewport, setPitchViewport] = useState<PitchViewportState>(DEFAULT_PITCH_VIEWPORT)

  const inspectedClipId = selectedTrack
    ? (selectedTrack.clips.find((c) => c.id === selectedClipId)?.id ??
      selectedTrack.clips[0]?.id ??
      null)
    : null

  // Reset zoom/pan when switching tracks or clips, while preserving zoom across PITCH <-> TONE tabs
  useEffect(() => {
    setPitchViewport(DEFAULT_PITCH_VIEWPORT)
  }, [selectedTrack?.id, inspectedClipId])

  const handleTogglePitchExpand = useCallback(() => {
    setIsPitchExpanded((prev) => {
      const next = !prev
      if (next) {
        setExpandedTab('pitch')
      }
      return next
    })
  }, [])

  return (
    <footer
      data-testid="inspector-panel"
      data-expanded={isPitchExpanded ? 'true' : 'false'}
      className="shrink-0 px-3.5 py-2.5 border-t"
      style={{
        height: isPitchExpanded ? 'min(70dvh, calc(100dvh - 208px))' : 'var(--inspector-height)',
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
        transition: 'height 140ms cubic-bezier(0.2, 0, 0, 1)',
      }}
    >
      <div
        className="w-full h-full rounded-[4px] border px-4 py-3 overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        {selectedTrack ? (
          isPitchExpanded ? (
            <div className="flex flex-col h-full min-w-0 gap-2 overflow-hidden">
              {/* Full-Width Expanded Swiss Tab Bar */}
              <div
                data-testid="inspector-expanded-tabs"
                className="flex items-center justify-between gap-2 pb-1.5 border-b shrink-0"
                style={{ borderColor: 'var(--border-hairline)' }}
              >
                <div className="sw-segmented" role="tablist" aria-label="Expanded inspector tabs">
                  <button
                    type="button"
                    role="tab"
                    data-testid="tab-inspector-pitch"
                    aria-selected={expandedTab === 'pitch'}
                    className={`sw-segmented__item ${expandedTab === 'pitch' ? 'is-active' : ''}`}
                    onClick={(e) => {
                      e.currentTarget.blur()
                      setExpandedTab('pitch')
                    }}
                  >
                    01 / PITCH
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-testid="tab-inspector-tone"
                    aria-selected={expandedTab === 'tone'}
                    className={`sw-segmented__item ${expandedTab === 'tone' ? 'is-active' : ''}`}
                    onClick={(e) => {
                      e.currentTarget.blur()
                      setExpandedTab('tone')
                    }}
                  >
                    02 / TONE
                  </button>
                </div>

                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="truncate"
                    style={{
                      fontSize: '9.5px',
                      fontWeight: 700,
                      letterSpacing: '0.08em',
                      color: 'var(--ink-muted)',
                    }}
                  >
                    {selectedTrack.name}
                  </span>
                  {expandedTab === 'tone' && (
                    <button
                      type="button"
                      data-testid="btn-pitch-expand"
                      aria-expanded={true}
                      onClick={(e) => {
                        e.currentTarget.blur()
                        handleTogglePitchExpand()
                      }}
                      className="sw-btn sw-btn--compact sw-btn--active shrink-0"
                      style={{ padding: '0 6px', fontSize: '9px', letterSpacing: '0.05em' }}
                    >
                      COMPACT
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
                {expandedTab === 'pitch' ? (
                  <PitchInspector
                    track={selectedTrack}
                    isExpanded={true}
                    onToggleExpand={handleTogglePitchExpand}
                    viewport={pitchViewport}
                    onViewportChange={setPitchViewport}
                    liveNoteRef={liveNoteRef}
                    liveCentsRef={liveCentsRef}
                    pitchPlayheadRef={pitchPlayheadRef}
                    contourMetaRef={contourMetaRef}
                    onScrubFrame={onScrubFrame}
                  />
                ) : (
                  <ToneStrip
                    track={selectedTrack}
                    grReadoutRef={grReadoutRef}
                    grBarRef={grBarRef}
                  />
                )}
              </div>
            </div>
          ) : (
            <div
              className="grid h-full min-w-0"
              style={{ gridTemplateColumns: 'minmax(0, 1.32fr) 1px minmax(0, 1fr)', gap: '16px' }}
            >
              <div className="min-w-0 h-full overflow-hidden">
                <PitchInspector
                  track={selectedTrack}
                  isExpanded={false}
                  onToggleExpand={handleTogglePitchExpand}
                  viewport={pitchViewport}
                  onViewportChange={setPitchViewport}
                  liveNoteRef={liveNoteRef}
                  liveCentsRef={liveCentsRef}
                  pitchPlayheadRef={pitchPlayheadRef}
                  contourMetaRef={contourMetaRef}
                  onScrubFrame={onScrubFrame}
                />
              </div>

              <div
                aria-hidden="true"
                className="h-full"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />

              <div className="min-w-0 h-full overflow-hidden">
                <ToneStrip
                  track={selectedTrack}
                  grReadoutRef={grReadoutRef}
                  grBarRef={grBarRef}
                />
              </div>
            </div>
          )
        ) : (
          <div
            className="w-full h-full flex items-center justify-center"
            style={{
              fontSize: '10px',
              fontWeight: 600,
              letterSpacing: '0.1em',
              color: 'var(--ink-muted)',
            }}
          >
            ADD A LAYER TO INSPECT PITCH CORRECTION &amp; TONE STRIP
          </div>
        )}
      </div>
    </footer>
  )
}
