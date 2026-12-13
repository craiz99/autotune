import React from 'react'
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
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  liveNoteRef,
  liveCentsRef,
  pitchPlayheadRef,
  contourMetaRef,
  grReadoutRef,
  grBarRef,
}) => {
  const selectedTrack = useDawStore(
    (s) => s.project.tracks.find((t) => t.id === s.selectedTrackId) ?? s.project.tracks[0] ?? null,
  )

  return (
    <footer
      data-testid="inspector-panel"
      className="shrink-0 px-3.5 py-2.5 border-t"
      style={{
        height: 'var(--inspector-height)',
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div
        className="w-full h-full rounded-[4px] border px-4 py-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        {selectedTrack ? (
          <div className="grid h-full min-w-0" style={{ gridTemplateColumns: 'minmax(0, 1.32fr) 1px minmax(0, 1fr)', gap: '16px' }}>
            <PitchInspector
              track={selectedTrack}
              liveNoteRef={liveNoteRef}
              liveCentsRef={liveCentsRef}
              pitchPlayheadRef={pitchPlayheadRef}
              contourMetaRef={contourMetaRef}
            />

            <div
              aria-hidden="true"
              className="h-full"
              style={{ backgroundColor: 'var(--border-hairline)' }}
            />

            <ToneStrip
              track={selectedTrack}
              grReadoutRef={grReadoutRef}
              grBarRef={grBarRef}
            />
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
            ADD A TRACK TO INSPECT PITCH CORRECTION &amp; TONE STRIP
          </div>
        )}
      </div>
    </footer>
  )
}
