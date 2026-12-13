import React, { useCallback, useState } from 'react'
import { useDawStore } from '../../store/dawStore'
import { PitchInspector } from './PitchInspector'
import type { ContourPlayheadMeta } from './PitchContourCanvas'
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
  const [isPitchExpanded, setIsPitchExpanded] = useState(false)

  const handleTogglePitchExpand = useCallback(() => {
    setIsPitchExpanded((prev) => !prev)
  }, [])

  return (
    <footer
      data-testid="inspector-panel"
      data-expanded={isPitchExpanded ? 'true' : 'false'}
      className="shrink-0 px-3.5 py-2.5 border-t"
      style={{
        height: isPitchExpanded ? 'min(420px, 52vh)' : 'var(--inspector-height)',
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
          <div
            className="grid h-full min-w-0"
            style={{ gridTemplateColumns: 'minmax(0, 1.32fr) 1px minmax(0, 1fr)', gap: '16px' }}
          >
            <div className="min-w-0 h-full overflow-hidden">
              <PitchInspector
                track={selectedTrack}
                isExpanded={isPitchExpanded}
                onToggleExpand={handleTogglePitchExpand}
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
