import React, { useCallback, useMemo, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import {
  getActivePitchPreset,
  getEffectiveNoteMask,
  getEffectivePitchParams,
  isPitchProcessingActive,
  NOTE_NAMES,
  PITCH_PRESETS,
  SCALE_DEFINITIONS,
} from '../../shared/musicTheory'
import type { PitchPresetDefinition } from '../../shared/musicTheory'
import type { NoteClass, PitchMode, ScaleId, Track } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import { Dial, ScrubReadout } from './Dial'
import { NoteStrip } from './NoteStrip'
import { PitchContourCanvas } from './PitchContourCanvas'
import type { ContourPlayheadMeta, PitchViewportState } from './PitchContourCanvas'

export interface PitchInspectorProps {
  track: Track
  isExpanded: boolean
  isMobile?: boolean
  isMobileLandscape?: boolean
  onToggleExpand: () => void
  viewport: PitchViewportState
  onViewportChange: React.Dispatch<React.SetStateAction<PitchViewportState>>
  liveNoteRef: React.MutableRefObject<HTMLSpanElement | null>
  liveCentsRef: React.MutableRefObject<HTMLSpanElement | null>
  pitchPlayheadRef: React.MutableRefObject<HTMLDivElement | null>
  contourMetaRef: React.MutableRefObject<ContourPlayheadMeta | null>
  onScrubFrame?: () => void
}

export const PitchInspector: React.FC<PitchInspectorProps> = ({
  track,
  isExpanded,
  isMobile = false,
  isMobileLandscape = false,
  onToggleExpand,
  viewport,
  onViewportChange,
  liveNoteRef,
  liveCentsRef,
  pitchPlayheadRef,
  contourMetaRef,
  onScrubFrame,
}) => {
  const [mobileSubPanel, setMobileSubPanel] = useState<'tuning' | 'scale'>('tuning')
  const projectKey = useDawStore((s) => s.project.projectKey)
  const projectScale = useDawStore((s) => s.project.projectScale)
  const assets = useDawStore((s) => s.project.assets)
  const selectedClipId = useDawStore((s) => s.selectedClipId)
  const lrCompareTrackId = useDawStore((s) => s.lrCompareTrackId)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const updateTrackPitch = useDawStore((s) => s.updateTrackPitch)
  const toggleTrackPitchCustomNote = useDawStore((s) => s.toggleTrackPitchCustomNote)
  const resetClipNoteOverrides = useDawStore((s) => s.resetClipNoteOverrides)
  const toggleLrCompare = useDawStore((s) => s.toggleLrCompare)
  const beginTransaction = useDawStore((s) => s.beginTransaction)
  const commitTransaction = useDawStore((s) => s.commitTransaction)

  const { pitch } = track
  const isBusyRecording = isRecording || isCountingIn
  const isLrCompareActive = lrCompareTrackId === track.id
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

  // Sync pitch editor with selected clip if on this track, otherwise track's first clip
  const inspectedClip =
    track.clips.find((c) => c.id === selectedClipId) ?? track.clips[0] ?? null
  const inspectedAsset = inspectedClip ? assets[inspectedClip.assetId] : undefined

  const effectiveParams = getEffectivePitchParams(
    { projectKey, projectScale },
    track,
    inspectedClip?.assetId,
  )
  const processingActive = isPitchProcessingActive(effectiveParams)
  const controlsDimmed = !pitch.enabled || pitch.bypassed
  const isLockedForDrag = controlsDimmed || isBusyRecording

  // Count note overrides overlapping the currently inspected clip's asset window
  const clipOverrideCount = useMemo(() => {
    if (!inspectedClip) return 0
    const overrides = track.noteOverrides?.[inspectedClip.assetId]
    if (!overrides || overrides.length === 0) return 0
    const clipStart = inspectedClip.trimStart
    const clipEnd = inspectedClip.trimStart + inspectedClip.duration
    let count = 0
    for (const ov of overrides) {
      if (ov.endSec > clipStart && ov.startSec < clipEnd) {
        count++
      }
    }
    return count
  }, [inspectedClip, track.noteOverrides])

  const handleResetClipOverrides = useCallback(() => {
    if (!inspectedClip || isBusyRecording) return
    resetClipNoteOverrides(
      track.id,
      inspectedClip.assetId,
      inspectedClip.trimStart,
      inspectedClip.trimStart + inspectedClip.duration,
    )
  }, [inspectedClip, isBusyRecording, resetClipNoteOverrides, track.id])

  const activePreset = getActivePitchPreset(pitch)

  const handleApplyPreset = useCallback(
    (preset: PitchPresetDefinition) => {
      if (isBusyRecording) return
      updateTrackPitch(track.id, {
        enabled: true,
        bypassed: false,
        ...preset.patch,
      })
    },
    [isBusyRecording, track.id, updateTrackPitch],
  )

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

  if (isMobile) {
    const mobileControlCard = (
      <div
        data-testid="mobile-pitch-control-card"
        className={`rounded-[3px] border p-2 flex flex-col gap-2 shrink-0 ${isMobileLandscape ? 'w-[248px] h-full overflow-y-auto' : ''}`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex items-center justify-between gap-2 shrink-0">
          <div className="sw-segmented" role="tablist" aria-label="Pitch control sections">
            <button
              type="button"
              role="tab"
              data-testid="mobile-pitch-sub-tuning"
              aria-selected={mobileSubPanel === 'tuning'}
              onClick={(e) => {
                e.currentTarget.blur()
                setMobileSubPanel('tuning')
              }}
              className={`sw-segmented__item ${mobileSubPanel === 'tuning' ? 'is-active' : ''}`}
              style={{ height: 24, padding: '0 10px', fontSize: '9px' }}
            >
              TUNING
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mobile-pitch-sub-scale"
              aria-selected={mobileSubPanel === 'scale'}
              onClick={(e) => {
                e.currentTarget.blur()
                setMobileSubPanel('scale')
              }}
              className={`sw-segmented__item ${mobileSubPanel === 'scale' ? 'is-active' : ''}`}
              style={{ height: 24, padding: '0 10px', fontSize: '9px' }}
            >
              SCALE &amp; KEY
            </button>
          </div>
          <span
            className="truncate tabular"
            style={{ fontSize: '9px', fontWeight: 600, color: 'var(--ink-muted)' }}
          >
            {track.name}
          </span>
        </div>

        {mobileSubPanel === 'tuning' ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span
                style={{
                  fontSize: '8.5px',
                  fontWeight: 700,
                  letterSpacing: '0.09em',
                  color: 'var(--ink-muted)',
                }}
              >
                STYLE
              </span>
              <div
                className="sw-segmented"
                role="group"
                aria-label="Pitch tuning presets"
                style={{ opacity: controlsDimmed ? 0.5 : 1 }}
              >
                {PITCH_PRESETS.map((preset) => {
                  const isActive = !controlsDimmed && activePreset === preset.id
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`pitch-preset-${preset.id}`}
                      aria-pressed={isActive}
                      disabled={isBusyRecording}
                      onClick={(e) => {
                        e.currentTarget.blur()
                        handleApplyPreset(preset)
                      }}
                      className={`sw-segmented__item ${isActive ? 'is-active' : ''}`}
                      style={{ height: 22, padding: '0 8px', fontSize: '8.5px' }}
                    >
                      {preset.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className={`grid ${isMobileLandscape ? 'grid-cols-2 gap-y-2.5 gap-x-2' : 'grid-cols-4 gap-1'} items-center pt-0.5`}>
              <Dial
                label="STRENGTH"
                value={pitch.strength}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.55}
                size={42}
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
                min={0}
                max={300}
                step={1}
                defaultValue={80}
                size={42}
                dimmed={controlsDimmed || (pitch.strength === 0 && clipOverrideCount === 0)}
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
                size={42}
                dimmed={controlsDimmed || pitch.strength === 0}
                formatValue={(v) => `${Math.round(v * 100)}%`}
                onChange={(v) => updateTrackPitch(track.id, { vibratoPreserve: v })}
                onDragStart={beginTransaction}
                onDragEnd={commitTransaction}
                testId="pitch-preserve"
                ariaLabel="Natural vibrato preservation"
              />

              <Dial
                label="ADD VIB"
                value={pitch.addVibratoDepthCents}
                min={0}
                max={80}
                step={1}
                defaultValue={0}
                size={42}
                dimmed={controlsDimmed}
                formatValue={(v) => `${Math.round(v)}¢`}
                onChange={(v) => updateTrackPitch(track.id, { addVibratoDepthCents: v })}
                onDragStart={beginTransaction}
                onDragEnd={commitTransaction}
                testId="pitch-add-vib-depth"
                ariaLabel="Added vibrato depth in cents"
              />
            </div>

            <div
              className="grid grid-cols-2 gap-2 pt-1.5 border-t"
              style={{ borderColor: 'var(--bg-subtle)' }}
            >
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
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="sw-segmented shrink-0" role="group" aria-label="Pitch correction mode">
                <button
                  type="button"
                  data-testid="pitch-mode-chromatic"
                  aria-pressed={pitch.mode === 'chromatic'}
                  className={`sw-segmented__item ${pitch.mode === 'chromatic' ? 'is-active' : ''}`}
                  style={{ height: 24, padding: '0 7px', fontSize: '8.5px' }}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    handleModeChange('chromatic')
                  }}
                >
                  CHROM
                </button>
                <button
                  type="button"
                  data-testid="pitch-mode-scale"
                  aria-pressed={pitch.mode === 'scale'}
                  className={`sw-segmented__item ${pitch.mode === 'scale' ? 'is-active' : ''}`}
                  style={{ height: 24, padding: '0 7px', fontSize: '8.5px' }}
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
                  style={{ height: 24, padding: '0 7px', fontSize: '8.5px' }}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    handleModeChange('custom')
                  }}
                >
                  CUSTOM
                </button>
              </div>

              {pitch.mode === 'scale' && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="pitch-use-project-key"
                    aria-pressed={pitch.useProjectKey}
                    disabled={isBusyRecording}
                    onClick={(e) => {
                      e.currentTarget.blur()
                      if (pitch.useProjectKey) {
                        updateTrackPitch(track.id, {
                          useProjectKey: false,
                          overrideKey: projectKey,
                          overrideScale: projectScale,
                        })
                      } else {
                        updateTrackPitch(track.id, { useProjectKey: true })
                      }
                    }}
                    className={`sw-btn sw-btn--compact ${pitch.useProjectKey ? '' : 'sw-btn--active'}`}
                    style={{ height: 24, padding: '0 6px', fontSize: '8.5px' }}
                  >
                    {pitch.useProjectKey ? 'PROJ KEY' : 'OVERRIDE'}
                  </button>

                  {!pitch.useProjectKey && (
                    <>
                      <select
                        aria-label="Track pitch key override"
                        data-testid="pitch-override-key"
                        disabled={isBusyRecording}
                        className="sw-select"
                        style={{ height: 24, fontSize: '9.5px', padding: '0 14px 0 5px' }}
                        value={pitch.overrideKey}
                        onChange={(e) => {
                          updateTrackPitch(track.id, {
                            overrideKey: Number(e.target.value) as NoteClass,
                            mode: 'scale',
                            bypassed: false,
                            ...(pitch.strength === 0 ? { strength: 0.65 } : {}),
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
                        disabled={isBusyRecording}
                        className="sw-select"
                        style={{ height: 24, fontSize: '9.5px', padding: '0 14px 0 5px', maxWidth: 88 }}
                        value={pitch.overrideScale}
                        onChange={(e) => {
                          updateTrackPitch(track.id, {
                            overrideScale: e.target.value as ScaleId,
                            mode: 'scale',
                            bypassed: false,
                            ...(pitch.strength === 0 ? { strength: 0.65 } : {}),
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
            </div>

            <NoteStrip
              noteMask={effectiveMask}
              disabled={!pitch.enabled}
              compactGrid={true}
              onToggleNote={handleNoteToggle}
            />
          </div>
        )}
      </div>
    )

    return (
      <section
        aria-label="Pitch Correction"
        data-testid="mobile-pitch-workspace"
        className="flex flex-col gap-2 min-w-0 h-full overflow-hidden p-2"
        style={{ backgroundColor: 'var(--bg-canvas)' }}
      >
        {/* Compact Single-Row Mobile Pitch Header */}
        <div className="flex items-center justify-between gap-1.5 min-w-0 shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              data-testid="pitch-enabled-toggle"
              aria-pressed={pitch.enabled}
              onClick={(e) => {
                e.currentTarget.blur()
                updateTrackPitch(track.id, { enabled: !pitch.enabled })
              }}
              className={`sw-btn shrink-0 ${pitch.enabled ? 'sw-btn--active' : ''}`}
              style={{ height: 26, minWidth: 34, padding: '0 7px', fontSize: '9px' }}
            >
              {pitch.enabled ? 'ON' : 'OFF'}
            </button>

            <div
              className="flex items-center gap-1 px-1.5 h-[26px] rounded-[2px] border tabular shrink-0"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-surface)',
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
                  minWidth: 28,
                  textAlign: 'right',
                }}
              >
                0¢
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid="btn-lr-compare"
              aria-pressed={isLrCompareActive}
              disabled={isBusyRecording}
              onClick={(e) => {
                e.currentTarget.blur()
                audioEngine.unlockAudioSync()
                toggleLrCompare(track.id)
              }}
              className={`sw-btn ${isLrCompareActive ? 'sw-btn--danger-active' : ''}`}
              style={{ height: 26, padding: '0 7px', fontSize: '9px' }}
            >
              L/R
            </button>

            <button
              type="button"
              data-testid="pitch-bypass-btn"
              aria-pressed={pitch.bypassed}
              onClick={(e) => {
                e.currentTarget.blur()
                updateTrackPitch(track.id, { bypassed: !pitch.bypassed })
              }}
              className={`sw-btn ${pitch.bypassed ? 'sw-btn--active' : ''}`}
              style={{ height: 26, padding: '0 7px', fontSize: '9px' }}
            >
              BYPASS
            </button>

            {clipOverrideCount > 0 && (
              <button
                type="button"
                data-testid="btn-reset-notes"
                disabled={isBusyRecording}
                onClick={(e) => {
                  e.currentTarget.blur()
                  handleResetClipOverrides()
                }}
                className="sw-btn tabular"
                style={{
                  height: 26,
                  padding: '0 7px',
                  fontSize: '9px',
                  color: 'var(--accent-red)',
                  borderColor: 'rgba(217, 43, 43, 0.35)',
                }}
              >
                RESET ({clipOverrideCount})
              </button>
            )}
          </div>
        </div>

        {/* Main Canvas + Control Card (Stacked in Portrait, Side-by-Side in Landscape) */}
        <div
          className={`flex-1 min-h-0 min-w-0 flex gap-2 overflow-hidden ${isMobileLandscape ? 'flex-row' : 'flex-col'}`}
        >
          <div className="flex-1 min-h-0 min-w-0 flex flex-col">
            <PitchContourCanvas
              trackId={track.id}
              clip={inspectedClip}
              asset={inspectedAsset}
              assetNoteOverrides={
                inspectedClip ? track.noteOverrides?.[inspectedClip.assetId] : undefined
              }
              effectiveNoteMask={effectiveMask}
              isProcessingActive={processingActive}
              isExpanded={true}
              isLockedForDrag={isLockedForDrag}
              isLrCompareActive={isLrCompareActive}
              viewport={viewport}
              onViewportChange={onViewportChange}
              pitchPlayheadRef={pitchPlayheadRef}
              contourMetaRef={contourMetaRef}
              onScrubFrame={onScrubFrame}
            />
          </div>

          {mobileControlCard}
        </div>
      </section>
    )
  }

  return (
    <section
      aria-label="Pitch Correction"
      className="flex flex-col gap-2 min-w-0 h-full overflow-hidden"
    >
      {/* Top Header Row — compact layout fits 1080px with OVERRIDE + L/R + RESET (N) + EXPAND */}
      <div className="flex items-center justify-between gap-1 min-w-0 shrink-0">
        <div className="flex items-center gap-1 min-w-0">
          {!isExpanded && (
            <span className="sw-section-label shrink-0" style={{ letterSpacing: '0.07em' }}>
              01 / PITCH
            </span>
          )}

          <button
            type="button"
            data-testid="pitch-enabled-toggle"
            aria-pressed={pitch.enabled}
            onClick={(e) => {
              e.currentTarget.blur()
              updateTrackPitch(track.id, { enabled: !pitch.enabled })
            }}
            className={`sw-btn sw-btn--compact shrink-0 ${pitch.enabled ? 'sw-btn--active' : ''}`}
            style={{ minWidth: 28, padding: '0 5px', fontSize: '9px' }}
          >
            {pitch.enabled ? 'ON' : 'OFF'}
          </button>

          {/* Live Note & Cents Deviation Readout (driven by App rAF loop) */}
          <div
            className="flex items-center gap-1 px-1 h-[22px] rounded-[2px] border tabular shrink-0"
            style={{
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
              fontSize: '9.5px',
            }}
          >
            <span
              ref={liveNoteRef}
              data-testid="live-detected-note"
              style={{ fontWeight: 700, color: 'var(--ink-primary)', minWidth: 16 }}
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
                minWidth: 26,
                textAlign: 'right',
              }}
            >
              0¢
            </span>
          </div>
        </div>

        {/* Right Controls: Per-track Scale Override + L/R Compare + A/B Bypass + Reset + Expand */}
        <div className="flex items-center gap-1 shrink-0">
          {pitch.mode === 'scale' && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="pitch-use-project-key"
                aria-pressed={pitch.useProjectKey}
                disabled={isBusyRecording}
                title="Toggle between Project Key and per-track Key override"
                onClick={(e) => {
                  e.currentTarget.blur()
                  if (pitch.useProjectKey) {
                    updateTrackPitch(track.id, {
                      useProjectKey: false,
                      overrideKey: projectKey,
                      overrideScale: projectScale,
                    })
                  } else {
                    updateTrackPitch(track.id, { useProjectKey: true })
                  }
                }}
                className={`sw-btn sw-btn--compact ${pitch.useProjectKey ? '' : 'sw-btn--active'}`}
                style={{ padding: '0 5px', fontSize: '9px', letterSpacing: '0.05em' }}
              >
                {pitch.useProjectKey ? 'PROJ KEY' : 'OVERRIDE'}
              </button>

              {!pitch.useProjectKey && (
                <>
                  <select
                    aria-label="Track pitch key override"
                    data-testid="pitch-override-key"
                    disabled={isBusyRecording}
                    className="sw-select"
                    style={{
                      height: 22,
                      fontSize: '9px',
                      padding: '0 13px 0 4px',
                      backgroundPosition: 'right 3px center',
                    }}
                    value={pitch.overrideKey}
                    onChange={(e) => {
                      updateTrackPitch(track.id, {
                        overrideKey: Number(e.target.value) as NoteClass,
                        mode: 'scale',
                        bypassed: false,
                        ...(pitch.strength === 0 ? { strength: 0.65 } : {}),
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
                    disabled={isBusyRecording}
                    className="sw-select"
                    style={{
                      height: 22,
                      fontSize: '9px',
                      padding: '0 13px 0 4px',
                      backgroundPosition: 'right 3px center',
                      maxWidth: isExpanded ? 96 : 64,
                    }}
                    value={pitch.overrideScale}
                    onChange={(e) => {
                      updateTrackPitch(track.id, {
                        overrideScale: e.target.value as ScaleId,
                        mode: 'scale',
                        bypassed: false,
                        ...(pitch.strength === 0 ? { strength: 0.65 } : {}),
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
            data-testid="btn-lr-compare"
            aria-pressed={isLrCompareActive}
            disabled={isBusyRecording}
            title="Live stereo comparison: Original vocal in Left speaker, Pitch-Corrected in Right speaker (live monitoring only)"
            onClick={(e) => {
              e.currentTarget.blur()
              audioEngine.unlockAudioSync()
              toggleLrCompare(track.id)
            }}
            className={`sw-btn sw-btn--compact ${isLrCompareActive ? 'sw-btn--danger-active' : ''}`}
            style={{ padding: '0 5px', fontSize: '9px', letterSpacing: '0.05em' }}
          >
            {isExpanded ? 'L/R COMPARE' : 'L/R'}
          </button>

          <button
            type="button"
            data-testid="pitch-bypass-btn"
            aria-pressed={pitch.bypassed}
            onClick={(e) => {
              e.currentTarget.blur()
              updateTrackPitch(track.id, { bypassed: !pitch.bypassed })
            }}
            className={`sw-btn sw-btn--compact ${pitch.bypassed ? 'sw-btn--active' : ''}`}
            style={{ padding: '0 5px', fontSize: '9px', letterSpacing: '0.05em' }}
          >
            {isExpanded ? 'A/B BYPASS' : 'BYPASS'}
          </button>

          {clipOverrideCount > 0 && (
            <button
              type="button"
              data-testid="btn-reset-notes"
              disabled={isBusyRecording}
              title="Reset manual note targets for this clip"
              onClick={(e) => {
                e.currentTarget.blur()
                handleResetClipOverrides()
              }}
              className="sw-btn sw-btn--compact tabular"
              style={{
                padding: '0 5px',
                fontSize: '9px',
                letterSpacing: '0.05em',
                color: 'var(--accent-red)',
                borderColor: 'rgba(217, 43, 43, 0.35)',
              }}
            >
              RESET ({clipOverrideCount})
            </button>
          )}

          <button
            type="button"
            data-testid="btn-pitch-expand"
            aria-expanded={isExpanded}
            title={
              isExpanded ? 'Compact pitch editor' : 'Expand pitch editor to full width with zoom'
            }
            onClick={(e) => {
              e.currentTarget.blur()
              onToggleExpand()
            }}
            className={`sw-btn sw-btn--compact ${isExpanded ? 'sw-btn--active' : ''}`}
            style={{ padding: '0 5px', fontSize: '9px', letterSpacing: '0.05em' }}
          >
            {isExpanded ? 'COMPACT' : 'EXPAND'}
          </button>
        </div>
      </div>

      {/* Mode Segmented Control + 12-Note Matrix */}
      <div className="flex items-center gap-2.5 min-w-0 shrink-0">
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

      {/* Interactive Expandable Zoomable Note-Target Pitch Editor */}
      <PitchContourCanvas
        trackId={track.id}
        clip={inspectedClip}
        asset={inspectedAsset}
        assetNoteOverrides={inspectedClip ? track.noteOverrides?.[inspectedClip.assetId] : undefined}
        effectiveNoteMask={effectiveMask}
        isProcessingActive={processingActive}
        isExpanded={isExpanded}
        isLockedForDrag={isLockedForDrag}
        isLrCompareActive={isLrCompareActive}
        viewport={viewport}
        onViewportChange={onViewportChange}
        pitchPlayheadRef={pitchPlayheadRef}
        contourMetaRef={contourMetaRef}
        onScrubFrame={onScrubFrame}
      />

      {/* Single Balanced Bottom Dial Row: Presets + Correction | Add Vibrato */}
      <div className="flex items-center justify-evenly gap-3 pt-0.5 shrink-0">
        {/* Left Group: Tuning Presets + Correction Dials */}
        <div className="flex items-center gap-3.5">
          <div
            className="sw-segmented sw-segmented--vertical shrink-0"
            role="group"
            aria-label="Pitch tuning presets"
            style={{ opacity: controlsDimmed ? 0.5 : 1 }}
          >
            {PITCH_PRESETS.map((preset) => {
              const isActive = !controlsDimmed && activePreset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`pitch-preset-${preset.id}`}
                  aria-pressed={isActive}
                  disabled={isBusyRecording}
                  title={`Apply ${preset.label} tuning preset`}
                  onClick={(e) => {
                    e.currentTarget.blur()
                    handleApplyPreset(preset)
                  }}
                  className={`sw-segmented__item ${isActive ? 'is-active' : ''}`}
                >
                  {preset.label}
                </button>
              )
            })}
          </div>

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
            min={0}
            max={300}
            step={1}
            defaultValue={80}
            size={44}
            dimmed={controlsDimmed || (pitch.strength === 0 && clipOverrideCount === 0)}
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
