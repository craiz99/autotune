import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { Track } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'
import { Dial } from './Dial'

export interface TrackHeaderProps {
  track: Track
  index: number
  isSelected: boolean
  isMobile?: boolean
  trackMeterElsRef: React.MutableRefObject<Map<string, HTMLDivElement>>
}

function formatPan(pan: number): string {
  if (Math.abs(pan) < 0.03) return 'C'
  const pct = Math.round(Math.abs(pan) * 100)
  return pan < 0 ? `L${pct}` : `R${pct}`
}

export const TrackHeader: React.FC<TrackHeaderProps> = ({
  track,
  index,
  isSelected,
  isMobile = false,
  trackMeterElsRef,
}) => {
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)
  const selectTrack = useDawStore((s) => s.selectTrack)
  const renameTrack = useDawStore((s) => s.renameTrack)
  const setTrackKind = useDawStore((s) => s.setTrackKind)
  const deleteTrack = useDawStore((s) => s.deleteTrack)
  const setTrackVolume = useDawStore((s) => s.setTrackVolume)
  const setTrackPan = useDawStore((s) => s.setTrackPan)
  const toggleTrackMute = useDawStore((s) => s.toggleTrackMute)
  const toggleTrackSolo = useDawStore((s) => s.toggleTrackSolo)
  const setTrackRecordArmed = useDawStore((s) => s.setTrackRecordArmed)
  const beginTransaction = useDawStore((s) => s.beginTransaction)
  const commitTransaction = useDawStore((s) => s.commitTransaction)

  const [isEditingName, setIsEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState(track.name)
  const isVolumeDraggingRef = useRef(false)
  const isBusyRecording = isRecording || isCountingIn

  const endVolumeDrag = useCallback(() => {
    if (!isVolumeDraggingRef.current) return
    isVolumeDraggingRef.current = false
    commitTransaction()
  }, [commitTransaction])

  useEffect(() => {
    window.addEventListener('blur', endVolumeDrag)
    return () => {
      window.removeEventListener('blur', endVolumeDrag)
      endVolumeDrag()
    }
  }, [endVolumeDrag])

  const commitName = () => {
    setIsEditingName(false)
    if (nameDraft.trim() && nameDraft.trim() !== track.name) {
      renameTrack(track.id, nameDraft.trim())
    } else {
      setNameDraft(track.name)
    }
  }

  return (
    <div
      data-testid={`track-header-${index}`}
      onClick={() => selectTrack(track.id)}
      className={`relative flex items-stretch justify-between border-b transition-colors ${isMobile ? 'px-2 py-1.5' : 'px-3 py-2'}`}
      style={{
        height: 'var(--track-row-height)',
        backgroundColor: isSelected ? 'var(--bg-surface)' : 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
        borderLeft: isSelected ? '2.5px solid var(--ink-primary)' : '2.5px solid transparent',
        cursor: 'pointer',
      }}
    >
      {/* Left: Track Name + Controls */}
      <div className={`flex flex-col justify-between min-w-0 flex-1 ${isMobile ? 'pr-1.5' : 'pr-2.5'}`}>
        {/* Top Row: Name + Track Kind Toggle + Armed Dot (+ Delete on desktop) */}
        <div className="flex items-center justify-between gap-1 min-w-0">
          {isEditingName ? (
            <input
              type="text"
              autoFocus
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitName()
                if (e.key === 'Escape') {
                  setNameDraft(track.name)
                  setIsEditingName(false)
                }
              }}
              onClick={(e) => e.stopPropagation()}
              className="w-full px-1 py-0.5 rounded-[2px] border"
              style={{
                fontSize: isMobile ? '10px' : '11px',
                fontWeight: 700,
                letterSpacing: '0.05em',
                borderColor: 'var(--ink-primary)',
                backgroundColor: 'var(--bg-surface)',
              }}
            />
          ) : (
            <span
              title="Double-click to rename track"
              onDoubleClick={(e) => {
                e.stopPropagation()
                setNameDraft(track.name)
                setIsEditingName(true)
              }}
              className="truncate"
              style={{
                fontSize: isMobile ? '10px' : '11px',
                fontWeight: 700,
                letterSpacing: '0.04em',
                color: 'var(--ink-primary)',
              }}
            >
              {track.name}
            </span>
          )}

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={isBusyRecording}
              data-testid={`track-kind-${index}`}
              aria-label={`Track type ${track.kind === 'vocal' ? 'Vocal' : 'Backing'} for ${track.name} — click to switch`}
              title={
                track.kind === 'vocal'
                  ? 'Vocal track (pitch contour analyzed) — click to switch to Backing'
                  : 'Backing track (pitch analysis skipped) — click to switch to Vocal'
              }
              onClick={(e) => {
                e.stopPropagation()
                e.currentTarget.blur()
                if (isBusyRecording) return
                setTrackKind(track.id, track.kind === 'vocal' ? 'backing' : 'vocal')
              }}
              className="px-1 rounded-[2px] border cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              style={{
                height: 15,
                lineHeight: '13px',
                fontSize: '8px',
                fontWeight: 700,
                letterSpacing: '0.06em',
                color: track.kind === 'vocal' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                borderColor:
                  track.kind === 'vocal' ? 'var(--border-strong)' : 'var(--border-hairline)',
                backgroundColor:
                  track.kind === 'vocal' ? 'var(--bg-surface)' : 'transparent',
              }}
            >
              {track.kind === 'vocal' ? 'VOX' : 'BG'}
            </button>

            {track.recordArmed && (
              <span
                title="Record armed"
                aria-label="Record armed"
                className="inline-block rounded-full"
                style={{
                  width: 6.5,
                  height: 6.5,
                  backgroundColor: 'var(--accent-red)',
                }}
              />
            )}

            {!isMobile && (
              <button
                type="button"
                disabled={isBusyRecording}
                title="Delete track"
                aria-label={`Delete track ${track.name}`}
                data-testid={`track-delete-${index}`}
                onClick={(e) => {
                  e.stopPropagation()
                  e.currentTarget.blur()
                  if (isBusyRecording) return
                  deleteTrack(track.id)
                }}
                className="flex items-center justify-center rounded-[2px] border-0 bg-transparent cursor-pointer opacity-40 hover:opacity-100 disabled:opacity-25 disabled:cursor-not-allowed"
                style={{
                  width: 16,
                  height: 16,
                  fontSize: '13px',
                  lineHeight: 1,
                  color: 'var(--ink-secondary)',
                }}
              >
                ×
              </button>
            )}
          </div>
        </div>

        {/* Bottom Row: M / S / R (+ Volume Slider + Pan Dial on desktop) */}
        <div className={`flex items-center ${isMobile ? 'gap-1' : 'gap-2'}`}>
          <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              aria-label={`Mute ${track.name}`}
              aria-pressed={track.muted}
              data-testid={`track-mute-${index}`}
              onClick={(e) => {
                e.currentTarget.blur()
                toggleTrackMute(track.id)
              }}
              className={`sw-btn ${track.muted ? 'sw-btn--active' : ''}`}
              style={{ width: isMobile ? 24 : 22, height: isMobile ? 24 : 22, padding: 0, fontSize: '9.5px' }}
            >
              M
            </button>

            <button
              type="button"
              aria-label={`Solo ${track.name}`}
              aria-pressed={track.solo}
              data-testid={`track-solo-${index}`}
              onClick={(e) => {
                e.currentTarget.blur()
                toggleTrackSolo(track.id)
              }}
              className={`sw-btn ${track.solo ? 'sw-btn--active' : ''}`}
              style={{ width: isMobile ? 24 : 22, height: isMobile ? 24 : 22, padding: 0, fontSize: '9.5px' }}
            >
              S
            </button>

            <button
              type="button"
              disabled={isBusyRecording}
              aria-label={`Arm recording on ${track.name}`}
              aria-pressed={track.recordArmed}
              data-testid={`track-arm-${index}`}
              onClick={(e) => {
                e.currentTarget.blur()
                if (isBusyRecording) return
                setTrackRecordArmed(track.id, !track.recordArmed)
              }}
              className={`sw-btn ${track.recordArmed ? 'sw-btn--danger-active' : ''}`}
              style={{ width: isMobile ? 24 : 22, height: isMobile ? 24 : 22, padding: 0, fontSize: '9.5px' }}
            >
              R
            </button>
          </div>

          {!isMobile && (
            <>
              {/* Horizontal Swiss Volume Fader */}
              <div
                className="flex-1 flex items-center min-w-0"
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation()
                  beginTransaction()
                  setTrackVolume(track.id, 1.0)
                  commitTransaction()
                }}
                title={`Volume: ${Math.round(track.volume * 100)}% (Double-click for 0 dB)`}
              >
                <input
                  type="range"
                  aria-label={`Volume for ${track.name}`}
                  data-testid={`track-volume-${index}`}
                  min={0}
                  max={1.5}
                  step={0.01}
                  value={track.volume}
                  onPointerDown={() => {
                    if (!isVolumeDraggingRef.current) {
                      isVolumeDraggingRef.current = true
                      beginTransaction()
                    }
                  }}
                  onPointerUp={endVolumeDrag}
                  onPointerCancel={endVolumeDrag}
                  onLostPointerCapture={endVolumeDrag}
                  onChange={(e) => setTrackVolume(track.id, Number(e.target.value))}
                  className="sw-range w-full"
                />
              </div>

              {/* Compact Braun Pan Dial */}
              <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                <Dial
                  label="PAN"
                  ariaLabel={`Pan for ${track.name}`}
                  value={track.pan}
                  min={-1}
                  max={1}
                  step={0.02}
                  defaultValue={0}
                  bipolar
                  size={26}
                  hideLabel
                  hideValue
                  formatValue={formatPan}
                  onChange={(v) => setTrackPan(track.id, v)}
                  onDragStart={beginTransaction}
                  onDragEnd={commitTransaction}
                  testId={`track-pan-${index}`}
                />
              </div>
            </>
          )}
        </div>
      </div>

      {/* Right: Slim Vertical Peak Meter (driven by App rAF loop) */}
      <div
        className="relative flex flex-col justify-end rounded-[1px] overflow-hidden shrink-0 my-0.5"
        style={{
          width: 6,
          backgroundColor: 'var(--bg-subtle)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div
          ref={(el) => {
            if (el) {
              trackMeterElsRef.current.set(track.id, el)
            } else {
              trackMeterElsRef.current.delete(track.id)
            }
          }}
          className="w-full h-full"
          style={{
            backgroundColor: 'var(--ink-primary)',
            transformOrigin: 'bottom center',
            transform: 'scaleY(0)',
            willChange: 'transform',
          }}
        />
      </div>
    </div>
  )
}
