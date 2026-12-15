import React from 'react'
import type { HpfMode, Track } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import { Dial } from './Dial'

export interface ToneStripProps {
  track: Track
  isMobile?: boolean
  grReadoutRef: React.MutableRefObject<HTMLSpanElement | null>
  grBarRef: React.MutableRefObject<HTMLDivElement | null>
}

function formatDb(v: number): string {
  const rounded = Math.round(v * 10) / 10
  if (Math.abs(rounded) < 0.05) return '0.0 dB'
  return `${rounded > 0 ? '+' : '\u2212'}${Math.abs(rounded).toFixed(1)} dB`
}

export const ToneStrip: React.FC<ToneStripProps> = ({
  track,
  isMobile = false,
  grReadoutRef,
  grBarRef,
}) => {
  const updateTrackTone = useDawStore((s) => s.updateTrackTone)
  const beginTransaction = useDawStore((s) => s.beginTransaction)
  const commitTransaction = useDawStore((s) => s.commitTransaction)

  const { tone } = track
  const dimmed = tone.bypassed
  const dialSize = isMobile ? 52 : 44

  const hpfOptions: { value: HpfMode; label: string; testId: string; preserveCase?: boolean }[] = [
    { value: 'off', label: 'OFF', testId: 'tone-hpf-off' },
    { value: '80', label: '80 Hz', testId: 'tone-hpf-80', preserveCase: true },
    { value: '120', label: '120 Hz', testId: 'tone-hpf-120', preserveCase: true },
  ]

  const eqDials = (
    <>
      <Dial
        label="WARMTH"
        value={tone.warmthDb}
        min={-6}
        max={6}
        step={0.1}
        defaultValue={0}
        bipolar
        size={dialSize}
        dimmed={dimmed}
        formatValue={formatDb}
        onChange={(v) => updateTrackTone(track.id, { warmthDb: v })}
        onDragStart={beginTransaction}
        onDragEnd={commitTransaction}
        testId="tone-warmth"
        ariaLabel="Warmth low-shelf EQ in dB"
      />

      <Dial
        label="PRESENCE"
        value={tone.presenceDb}
        min={-6}
        max={6}
        step={0.1}
        defaultValue={0}
        bipolar
        size={dialSize}
        dimmed={dimmed}
        formatValue={formatDb}
        onChange={(v) => updateTrackTone(track.id, { presenceDb: v })}
        onDragStart={beginTransaction}
        onDragEnd={commitTransaction}
        testId="tone-presence"
        ariaLabel="Presence mid-band EQ in dB"
      />

      <Dial
        label="AIR"
        value={tone.airDb}
        min={-6}
        max={6}
        step={0.1}
        defaultValue={0}
        bipolar
        size={dialSize}
        dimmed={dimmed}
        formatValue={formatDb}
        onChange={(v) => updateTrackTone(track.id, { airDb: v })}
        onDragStart={beginTransaction}
        onDragEnd={commitTransaction}
        testId="tone-air"
        ariaLabel="Air high-shelf EQ in dB"
      />
    </>
  )

  const dynDials = (
    <>
      <Dial
        label="COMPRESS"
        value={tone.compress}
        min={0}
        max={1}
        step={0.01}
        defaultValue={0}
        size={dialSize}
        dimmed={dimmed}
        formatValue={(v) => `${Math.round(v * 100)}%`}
        onChange={(v) => updateTrackTone(track.id, { compress: v })}
        onDragStart={beginTransaction}
        onDragEnd={commitTransaction}
        testId="tone-compress"
        ariaLabel="Vocal compressor amount"
      />

      <Dial
        label="ROOM"
        value={tone.room}
        min={0}
        max={1}
        step={0.01}
        defaultValue={0}
        size={dialSize}
        dimmed={dimmed}
        formatValue={(v) => `${Math.round(v * 100)}%`}
        onChange={(v) => updateTrackTone(track.id, { room: v })}
        onDragStart={beginTransaction}
        onDragEnd={commitTransaction}
        testId="tone-room"
        ariaLabel="Room reverb send amount"
      />
    </>
  )

  return (
    <section
      aria-label="Tone Strip"
      className={`flex flex-col justify-start gap-3 min-w-0 h-full ${isMobile ? 'overflow-y-auto' : 'overflow-hidden'}`}
    >
      {/* Top Header Row */}
      <div className="flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="sw-section-label shrink-0">
            {isMobile ? '03 / TONE STRIP' : '02 / TONE STRIP'}
          </span>
          <span
            className="truncate tabular"
            style={{
              fontSize: '9.5px',
              color: 'var(--ink-muted)',
              letterSpacing: '0.04em',
            }}
          >
            {track.name}
          </span>
        </div>

        <button
          type="button"
          data-testid="tone-bypass-btn"
          aria-pressed={tone.bypassed}
          onClick={(e) => {
            e.currentTarget.blur()
            updateTrackTone(track.id, { bypassed: !tone.bypassed })
          }}
          className={`sw-btn sw-btn--compact shrink-0 ${tone.bypassed ? 'sw-btn--active' : ''}`}
          style={isMobile ? { height: 26, padding: '0 9px' } : undefined}
        >
          A/B BYPASS
        </button>
      </div>

      {/* HPF Segmented Control + Live Compressor Gain Reduction Meter */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-[2px] border shrink-0"
        style={{
          borderColor: 'var(--border-hairline)',
          backgroundColor: 'var(--bg-canvas)',
          opacity: dimmed ? 0.52 : 1,
        }}
      >
        <div className="flex items-center gap-2">
          <span
            style={{
              fontSize: '9px',
              fontWeight: 700,
              letterSpacing: '0.09em',
              color: 'var(--ink-secondary)',
            }}
          >
            HPF
          </span>
          <div className="sw-segmented" role="group" aria-label="High-pass filter">
            {hpfOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-testid={opt.testId}
                aria-pressed={tone.hpf === opt.value}
                className={`sw-segmented__item ${opt.preserveCase ? 'sw-segmented__item--preserve-case' : ''} ${tone.hpf === opt.value ? 'is-active' : ''}`}
                style={{ height: isMobile ? 26 : 22, padding: isMobile ? '0 10px' : '0 8px' }}
                onClick={(e) => {
                  e.currentTarget.blur()
                  updateTrackTone(track.id, { hpf: opt.value })
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Live Compressor GR Bar + Tabular Readout (driven by App rAF loop) */}
        <div className="flex items-center gap-2 shrink-0">
          <div
            className="relative overflow-hidden rounded-[1px]"
            style={{
              width: isMobile ? 48 : 56,
              height: 4,
              backgroundColor: 'var(--border-hairline)',
            }}
          >
            <div
              ref={grBarRef}
              className="absolute top-0 bottom-0 right-0"
              style={{
                width: '100%',
                backgroundColor: 'var(--ink-primary)',
                transformOrigin: 'right center',
                transform: 'scaleX(0)',
                willChange: 'transform',
              }}
            />
          </div>

          <span
            ref={grReadoutRef}
            data-testid="tone-gr-readout"
            className="tabular"
            style={{
              fontSize: '10px',
              fontWeight: 600,
              color: 'var(--ink-secondary)',
              minWidth: 66,
              textAlign: 'right',
            }}
          >
            GR −0.0 dB
          </span>
        </div>
      </div>

      {/* Five Braun Dials: 2-row spacious grid on mobile, 5-column strip on desktop */}
      {isMobile ? (
        <div className="flex-1 flex flex-col justify-center gap-5 py-2">
          <div className="grid grid-cols-3 gap-2 items-center">{eqDials}</div>
          <div
            aria-hidden="true"
            className="w-full"
            style={{ height: 1, backgroundColor: 'var(--bg-subtle)' }}
          />
          <div className="grid grid-cols-2 gap-4 items-center max-w-[260px] mx-auto w-full">
            {dynDials}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-5 gap-2 items-center pt-1 pb-0.5">
          {eqDials}
          {dynDials}
        </div>
      )}

      {/* Subtle architectural footer legend */}
      <div
        className="mt-auto flex items-center justify-between pt-1 border-t tabular shrink-0"
        style={{
          borderColor: 'var(--bg-subtle)',
          fontSize: '8.5px',
          color: 'var(--ink-muted)',
          letterSpacing: '0.06em',
        }}
      >
        <span>220 Hz · 3.0 kHz · 10 kHz</span>
        <span>FORMANT-PRESERVING CHAIN</span>
      </div>
    </section>
  )
}
