import React, { useMemo } from 'react'
import {
  getEffectiveNoteMask,
  getEffectivePitchParams,
  isPitchProcessingActive,
  NOTE_NAMES,
  SCALE_DEFINITIONS,
} from '../../shared/musicTheory'
import type { NoteClass, PitchMode, ScaleId, Track } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import { Dial, ScrubReadout } from './Dial'
import { NoteStrip } from './NoteStrip'
import { PitchContourCanvas } from './PitchContourCanvas'
import type { ContourPlayheadMeta } from './PitchContourCanvas'

export interface PitchInspectorProps {
  track: Track
  liveNoteRef: React.MutableRefObject<HTMLSpanElement | null>
  liveCentsRef: React.MutableRefObject<HTMLSpanElement | null>
  pitchPlayheadRef: React.MutableRefObject<HTMLDivElement | null>
  contourMetaRef: React.MutableRefObject<ContourPlayheadMeta | null>
}

export const PitchInspector: React.FC<PitchInspectorProps> = ({
  track,
  liveNoteRef,
  liveCentsRef,
  pitchPlayheadRef,
  contourMetaRef,
}) => {
  const projectKey = useDawStore((s) => s.project.projectKey)
  const projectScale = useDawStore((s) => s.project.projectScale)
  const assets = useDawStore((s) => s.project.assets)
  const selectedClipId = useDawStore((s) => s.selectedClipId)
  const updateTrackPitch = useDawStore((s) => s.updateTrackPitch)
  const toggleTrackPitchCustomNote = useDawStore((s) => s.toggleTrackPitchCustomNote)
  const beginTransaction = useDawStore((s) => s.beginTransaction)
  const commitTransaction = useDawStore((s) => s.commitTransaction)

  const { pitch } = track
  const customNotesKey = pitch.customNotes.map((b) => (b ? '1' : '0')).join('')
  const effectiveMask = useMemo(
    () => getEffectiveNoteMask(projectKey, projectScale, pitch),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      projectKey,
      projectScale,
      pitch.mode,
      pitch.useProjectKey,
      pitch.overrideKey,
      pitch.overrideScale,
      customNotesKey,
    ],
  )
  const effectiveParams = getEffectivePitchParams({ projectKey, projectScale }, track)
  const processingActive = isPitchProcessingActive(effectiveParams)
  const controlsDimmed = !pitch.enabled || pitch.bypassed

  // Sync contour with selected clip if on this track, otherwise track's first clip
  const inspectedClip =
    track.clips.find((c) => c.id === selectedClipId) ?? track.clips[0] ?? null
  const inspectedAsset = inspectedClip ? assets[inspectedClip.assetId] : undefined

  const handleModeChange = (mode: PitchMode) => {
    if (mode === 'custom' && pitch.mode !== 'custom') {
      // Seed custom notes from current active scale/chromatic mask for smooth transition
      updateTrackPitch(track.id, { mode: 'custom', customNotes: effectiveMask })
    } else {
      updateTrackPitch(track.id, { mode })
    }
  }

  const handleNoteToggle = (noteClass: NoteClass) => {
    if (pitch.mode === 'custom') {
      toggleTrackPitchCustomNote(track.id, noteClass)
      return
    }
    const nextMask = [...effectiveMask]
    const activeCount = nextMask.filter(Boolean).length
    if (nextMask[noteClass] && activeCount <= 1) return
    nextMask[noteClass] = !nextMask[noteClass]
    updateTrackPitch(track.id, { mode: 'custom', customNotes: nextMask })
  }

  return (
    <section
      aria-label="Pitch Correction"
      className="flex flex-col justify-between gap-2 min-w-0 h-full"
    >
      {/* Top Header Row */}
      <div className="flex items-center justify-between gap-1.5 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="sw-section-label shrink-0" style={{ letterSpacing: '0.08em' }}>
            01 / PITCH CORRECTION
          </span>

          <button
            type="button"
            data-testid="pitch-enabled-toggle"
            aria-pressed={pitch.enabled}
            onClick={(e) => {
              e.currentTarget.blur()
              updateTrackPitch(track.id, { enabled: !pitch.enabled })
            }}
            className={`sw-btn sw-btn--compact shrink-0 ${pitch.enabled ? 'sw-btn--active' : ''}`}
            style={{ minWidth: 34, padding: '0 6px' }}
          >
            {pitch.enabled ? 'ON' : 'OFF'}
          </button>

          {/* Live Note & Cents Deviation Readout (driven by App rAF loop) */}
          <div
            className="flex items-center gap-1 px-1.5 h-[22px] rounded-[2px] border tabular shrink-0"
            style={{
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
              fontSize: '10px',
            }}
          >
            <span
              ref={liveNoteRef}
              data-testid="live-detected-note"
              style={{ fontWeight: 700, color: 'var(--ink-primary)', minWidth: 18 }}
            >
              --
            </span>
            <span
              ref={liveCentsRef}
              data-testid="live-cents-readout"
              data-processing-active={processingActive ? 'true' : 'false'}
              style={{
                fontWeight: 600,
                color: 'var(--ink-muted)',
                minWidth: 30,
                textAlign: 'right',
              }}
            >
              0¢
            </span>
          </div>
        </div>

        {/* Right Controls: Per-track Scale Override + A/B Bypass */}
        <div className="flex items-center gap-1 shrink-0">
          {pitch.mode === 'scale' && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="pitch-use-project-key"
                aria-pressed={pitch.useProjectKey}
                title="Toggle between Project Key and per-track Key override"
                onClick={(e) => {
                  e.currentTarget.blur()
                  updateTrackPitch(track.id, { useProjectKey: !pitch.useProjectKey })
                }}
                className={`sw-btn sw-btn--compact ${pitch.useProjectKey ? '' : 'sw-btn--active'}`}
                style={{ padding: '0 6px' }}
              >
                {pitch.useProjectKey ? 'PROJ KEY' : 'OVERRIDE'}
              </button>

              {!pitch.useProjectKey && (
                <>
                  <select
                    aria-label="Track pitch key override"
                    data-testid="pitch-override-key"
                    className="sw-select"
                    style={{ height: 22, fontSize: '9.5px', padding: '0 16px 0 5px' }}
                    value={pitch.overrideKey}
                    onChange={(e) => {
                      updateTrackPitch(track.id, {
                        overrideKey: Number(e.target.value) as NoteClass,
                      })
                      e.currentTarget.blur()
                    }}
                  >
                    {NOTE_NAMES.map((n, idx) => (
                      <option key={n} value={idx}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Track scale override"
                    data-testid="pitch-override-scale"
                    className="sw-select"
                    style={{ height: 22, fontSize: '9.5px', padding: '0 16px 0 5px', maxWidth: 82 }}
                    value={pitch.overrideScale}
                    onChange={(e) => {
                      updateTrackPitch(track.id, {
                        overrideScale: e.target.value as ScaleId,
                      })
                      e.currentTarget.blur()
                    }}
                  >
                    {SCALE_DEFINITIONS.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            data-testid="pitch-bypass-btn"
            aria-pressed={pitch.bypassed}
            onClick={(e) => {
              e.currentTarget.blur()
              updateTrackPitch(track.id, { bypassed: !pitch.bypassed })
            }}
            className={`sw-btn sw-btn--compact ${pitch.bypassed ? 'sw-btn--active' : ''}`}
            style={{ padding: '0 6px' }}
          >
            A/B BYPASS
          </button>
        </div>
      </div>

      {/* Mode Segmented Control + 12-Note Matrix */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="sw-segmented shrink-0" role="group" aria-label="Pitch correction mode">
          <button
            type="button"
            data-testid="pitch-mode-chromatic"
            aria-pressed={pitch.mode === 'chromatic'}
            className={`sw-segmented__item ${pitch.mode === 'chromatic' ? 'is-active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur()
              handleModeChange('chromatic')
            }}
          >
            CHROMATIC
          </button>
          <button
            type="button"
            data-testid="pitch-mode-scale"
            aria-pressed={pitch.mode === 'scale'}
            className={`sw-segmented__item ${pitch.mode === 'scale' ? 'is-active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur()
              handleModeChange('scale')
            }}
          >
            SCALE
          </button>
          <button
            type="button"
            data-testid="pitch-mode-custom"
            aria-pressed={pitch.mode === 'custom'}
            className={`sw-segmented__item ${pitch.mode === 'custom' ? 'is-active' : ''}`}
            onClick={(e) => {
              e.currentTarget.blur()
              handleModeChange('custom')
            }}
          >
            CUSTOM
          </button>
        </div>

        <NoteStrip
          noteMask={effectiveMask}
          disabled={!pitch.enabled}
          onToggleNote={handleNoteToggle}
        />
      </div>

      {/* Retina Semitone Pitch Contour Graph */}
      <PitchContourCanvas
        trackId={track.id}
        clip={inspectedClip}
        asset={inspectedAsset}
        effectiveNoteMask={effectiveMask}
        isProcessingActive={processingActive}
        pitchPlayheadRef={pitchPlayheadRef}
        contourMetaRef={contourMetaRef}
      />

      {/* Single Balanced Bottom Dial Row: Correction | Add Vibrato */}
      <div className="flex items-center justify-evenly gap-4 pt-0.5">
        {/* Left Group: Subtle Correction */}
        <div className="flex items-center gap-5">
          <Dial
            label="STRENGTH"
            value={pitch.strength}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.55}
            size={44}
            dimmed={controlsDimmed}
            formatValue={(v) => `${Math.round(v * 100)}%`}
            onChange={(v) => updateTrackPitch(track.id, { strength: v })}
            onDragStart={beginTransaction}
            onDragEnd={commitTransaction}
            testId="pitch-strength"
            ariaLabel="Pitch correction strength"
          />

          <Dial
            label="GLIDE"
            value={pitch.glideMs}
            min={10}
            max={300}
            step={1}
            defaultValue={80}
            size={44}
            dimmed={controlsDimmed || pitch.strength === 0}
            formatValue={(v) => `${Math.round(v)}ms`}
            onChange={(v) => updateTrackPitch(track.id, { glideMs: v })}
            onDragStart={beginTransaction}
            onDragEnd={commitTransaction}
            testId="pitch-glide"
            ariaLabel="Pitch glide time in milliseconds"
          />

          <Dial
            label="PRESERVE"
            value={pitch.vibratoPreserve}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.7}
            size={44}
            dimmed={controlsDimmed || pitch.strength === 0}
            formatValue={(v) => `${Math.round(v * 100)}%`}
            onChange={(v) => updateTrackPitch(track.id, { vibratoPreserve: v })}
            onDragStart={beginTransaction}
            onDragEnd={commitTransaction}
            testId="pitch-preserve"
            ariaLabel="Natural vibrato preservation"
          />
        </div>

        {/* Architectural 1px Vertical Divider */}
        <div
          aria-hidden="true"
          className="self-stretch my-1 shrink-0"
          style={{ width: 1, backgroundColor: 'var(--border-hairline)' }}
        />

        {/* Right Group: Add Vibrato */}
        <div className="flex items-center gap-3.5">
          <Dial
            label="ADD VIB"
            value={pitch.addVibratoDepthCents}
            min={0}
            max={80}
            step={1}
            defaultValue={0}
            size={44}
            dimmed={controlsDimmed}
            formatValue={(v) => `${Math.round(v)}¢`}
            onChange={(v) => updateTrackPitch(track.id, { addVibratoDepthCents: v })}
            onDragStart={beginTransaction}
            onDragEnd={commitTransaction}
            testId="pitch-add-vib-depth"
            ariaLabel="Added vibrato depth in cents"
          />

          <div className="flex flex-col gap-2">
            <ScrubReadout
              label="RATE"
              value={pitch.addVibratoRateHz}
              min={4.0}
              max={7.5}
              step={0.1}
              defaultValue={5.5}
              dimmed={controlsDimmed || pitch.addVibratoDepthCents === 0}
              formatValue={(v) => `${v.toFixed(1)} Hz`}
              onChange={(v) => updateTrackPitch(track.id, { addVibratoRateHz: v })}
              onDragStart={beginTransaction}
              onDragEnd={commitTransaction}
              testId="pitch-add-vib-rate"
              ariaLabel="Added vibrato rate in Hertz"
            />

            <ScrubReadout
              label="ONSET"
              value={pitch.addVibratoOnsetMs}
              min={0}
              max={500}
              step={10}
              defaultValue={220}
              dimmed={controlsDimmed || pitch.addVibratoDepthCents === 0}
              formatValue={(v) => `${Math.round(v)} ms`}
              onChange={(v) => updateTrackPitch(track.id, { addVibratoOnsetMs: v })}
              onDragStart={beginTransaction}
              onDragEnd={commitTransaction}
              testId="pitch-add-vib-onset"
              ariaLabel="Added vibrato onset delay in milliseconds"
            />
          </div>
        </div>
      </div>
    </section>
  )
}
