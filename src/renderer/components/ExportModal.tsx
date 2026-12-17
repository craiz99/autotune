import React, { useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import type { ExportAudioOptions, ExportFormat, Mp3BitrateKbps } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'

function stripAudioExt(name: string): string {
  return name.replace(/\.(wav|mp3)$/i, '').trim()
}

function withFormatExt(name: string, format: ExportFormat): string {
  const ext = format === 'mp3' ? '.mp3' : '.wav'
  const base = stripAudioExt(name) || 'Inton Mix'
  return `${base}${ext}`
}

export const ExportModal: React.FC = () => {
  const isOpen = useDawStore((s) => s.isExportModalOpen)
  const setExportModalOpen = useDawStore((s) => s.setExportModalOpen)
  const projectName = useDawStore((s) => s.project.name)
  const setActiveBanner = useDawStore((s) => s.setActiveBanner)

  const dialogRef = useRef<HTMLDivElement | null>(null)
  const filenameInputRef = useRef<HTMLInputElement | null>(null)

  const [format, setFormat] = useState<ExportFormat>('wav')
  const [sampleRate, setSampleRate] = useState<44100 | 48000>(48000)
  const [bitDepth, setBitDepth] = useState<16 | 24>(24)
  const [mp3BitrateKbps, setMp3BitrateKbps] = useState<Mp3BitrateKbps>(320)
  const [normalize, setNormalize] = useState<boolean>(true)
  const [filename, setFilename] = useState<string>(`${projectName}.wav`)
  const [isExporting, setIsExporting] = useState<boolean>(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  useEffect(() => {
    if (isOpen) {
      setFilename(withFormatExt(projectName, format))
      setErrorText(null)
      requestAnimationFrame(() => {
        filenameInputRef.current?.focus()
        filenameInputRef.current?.select()
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, projectName])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isExporting) {
        setExportModalOpen(false)
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault()
            last.focus()
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, isExporting, setExportModalOpen])

  if (!isOpen) return null

  const handleSelectFormat = (nextFormat: ExportFormat) => {
    setFormat(nextFormat)
    setFilename((prev) => withFormatExt(prev, nextFormat))
  }

  const handleConfirm = async () => {
    if (isExporting) return
    setIsExporting(true)
    setErrorText(null)
    try {
      const safeName = withFormatExt(filename, format)
      const options: ExportAudioOptions = {
        format,
        sampleRate,
        bitDepth,
        mp3BitrateKbps,
        normalize,
        targetPeakDbfs: -1.0,
        filename: safeName,
      }
      await audioEngine.exportStereoAudio(options)
      setExportModalOpen(false)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorText(msg)
      setActiveBanner({ type: 'error', message: `Export failed: ${msg}` })
    } finally {
      setIsExporting(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
      data-testid="export-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-3"
      style={{ backgroundColor: 'var(--bg-scrim)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isExporting) {
          setExportModalOpen(false)
        }
      }}
    >
      <div
        ref={dialogRef}
        className="w-full max-w-[440px] max-h-[92dvh] overflow-y-auto rounded-[4px] border p-4 sm:p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-strong)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between pb-3 mb-3 border-b"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <h2 id="export-modal-title" className="sw-section-label m-0">
            03 / EXPORT STEREO AUDIO
          </h2>
          <button
            type="button"
            disabled={isExporting}
            aria-label="Close export dialog"
            className="sw-btn sw-btn--compact"
            onClick={() => setExportModalOpen(false)}
          >
            ×
          </button>
        </div>

        {/* Spec Table */}
        <div className="flex flex-col">
          {/* Filename */}
          <div
            className="flex items-center justify-between gap-3 py-2.5 border-b"
            style={{ borderColor: 'var(--bg-subtle)' }}
          >
            <label
              htmlFor="export-filename-input"
              className="shrink-0"
              style={{
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
                color: 'var(--ink-secondary)',
              }}
            >
              FILENAME
            </label>
            <input
              ref={filenameInputRef}
              id="export-filename-input"
              data-testid="export-filename"
              type="text"
              value={filename}
              disabled={isExporting}
              onChange={(e) => setFilename(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleConfirm()
                }
              }}
              className="tabular text-right px-2 py-1 rounded-[2px] border flex-1 min-w-0 max-w-[220px]"
              style={{
                fontSize: '11px',
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-canvas)',
              }}
            />
          </div>

          {/* Format */}
          <div
            className="flex items-center justify-between py-2.5 border-b"
            style={{ borderColor: 'var(--bg-subtle)' }}
          >
            <span
              style={{
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
                color: 'var(--ink-secondary)',
              }}
            >
              FORMAT
            </span>
            <div className="sw-segmented" role="group" aria-label="Export format">
              <button
                type="button"
                disabled={isExporting}
                aria-pressed={format === 'wav'}
                data-testid="export-format-wav"
                className={`sw-segmented__item ${format === 'wav' ? 'is-active' : ''}`}
                onClick={() => handleSelectFormat('wav')}
              >
                WAV
              </button>
              <button
                type="button"
                disabled={isExporting}
                aria-pressed={format === 'mp3'}
                data-testid="export-format-mp3"
                className={`sw-segmented__item ${format === 'mp3' ? 'is-active' : ''}`}
                onClick={() => handleSelectFormat('mp3')}
              >
                MP3
              </button>
            </div>
          </div>

          {/* Sample Rate */}
          <div
            className="flex items-center justify-between py-2.5 border-b"
            style={{ borderColor: 'var(--bg-subtle)' }}
          >
            <span
              style={{
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
                color: 'var(--ink-secondary)',
              }}
            >
              SAMPLE RATE
            </span>
            <div className="sw-segmented" role="group" aria-label="Sample rate">
              <button
                type="button"
                disabled={isExporting}
                aria-pressed={sampleRate === 44100}
                data-testid="export-sr-44100"
                className={`sw-segmented__item sw-segmented__item--preserve-case tabular ${sampleRate === 44100 ? 'is-active' : ''}`}
                onClick={() => setSampleRate(44100)}
              >
                44.1 kHz
              </button>
              <button
                type="button"
                disabled={isExporting}
                aria-pressed={sampleRate === 48000}
                data-testid="export-sr-48000"
                className={`sw-segmented__item sw-segmented__item--preserve-case tabular ${sampleRate === 48000 ? 'is-active' : ''}`}
                onClick={() => setSampleRate(48000)}
              >
                48 kHz
              </button>
            </div>
          </div>

          {/* Bit Depth (WAV) or Bitrate (MP3) */}
          {format === 'wav' ? (
            <div
              className="flex items-center justify-between py-2.5 border-b"
              style={{ borderColor: 'var(--bg-subtle)' }}
            >
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 600,
                  letterSpacing: '0.08em',
                  color: 'var(--ink-secondary)',
                }}
              >
                BIT DEPTH
              </span>
              <div className="sw-segmented" role="group" aria-label="Bit depth">
                <button
                  type="button"
                  disabled={isExporting}
                  aria-pressed={bitDepth === 16}
                  data-testid="export-bd-16"
                  className={`sw-segmented__item sw-segmented__item--preserve-case tabular ${bitDepth === 16 ? 'is-active' : ''}`}
                  onClick={() => setBitDepth(16)}
                >
                  16-bit
                </button>
                <button
                  type="button"
                  disabled={isExporting}
                  aria-pressed={bitDepth === 24}
                  data-testid="export-bd-24"
                  className={`sw-segmented__item sw-segmented__item--preserve-case tabular ${bitDepth === 24 ? 'is-active' : ''}`}
                  onClick={() => setBitDepth(24)}
                >
                  24-bit
                </button>
              </div>
            </div>
          ) : (
            <div
              className="flex items-center justify-between py-2.5 border-b"
              style={{ borderColor: 'var(--bg-subtle)' }}
            >
              <span
                style={{
                  fontSize: '10px',
                  fontWeight: 600,
                  letterSpacing: '0.08em',
                  color: 'var(--ink-secondary)',
                }}
              >
                BITRATE (CBR)
              </span>
              <div className="sw-segmented" role="group" aria-label="MP3 bitrate">
                {([192, 256, 320] as const).map((kbps) => (
                  <button
                    key={kbps}
                    type="button"
                    disabled={isExporting}
                    aria-pressed={mp3BitrateKbps === kbps}
                    data-testid={`export-mp3-${kbps}`}
                    className={`sw-segmented__item sw-segmented__item--preserve-case tabular ${mp3BitrateKbps === kbps ? 'is-active' : ''}`}
                    onClick={() => setMp3BitrateKbps(kbps)}
                  >
                    {kbps} kbps
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Normalize */}
          <div
            className="flex items-center justify-between py-2.5 border-b"
            style={{ borderColor: 'var(--bg-subtle)' }}
          >
            <span
              style={{
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
                color: 'var(--ink-secondary)',
              }}
            >
              NORMALIZE
            </span>
            <div className="flex items-center gap-2.5">
              <span
                className="tabular"
                style={{
                  fontSize: '11px',
                  color: normalize ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  fontWeight: 600,
                }}
              >
                −1.0 dBFS
              </span>
              <button
                type="button"
                role="switch"
                aria-label="Normalize peak to minus 1 dBFS"
                aria-checked={normalize}
                disabled={isExporting}
                data-testid="export-normalize"
                onClick={() => setNormalize((n) => !n)}
                className="relative inline-flex items-center rounded-full border transition-colors"
                style={{
                  width: 34,
                  height: 18,
                  padding: 2,
                  backgroundColor: normalize ? 'var(--accent-red)' : 'var(--bg-subtle)',
                  borderColor: normalize ? 'var(--accent-red)' : 'var(--border-strong)',
                  cursor: isExporting ? 'not-allowed' : 'pointer',
                }}
              >
                <span
                  className="block rounded-full transition-transform"
                  style={{
                    width: 12,
                    height: 12,
                    backgroundColor: 'var(--bg-surface)',
                    transform: normalize ? 'translateX(16px)' : 'translateX(0)',
                  }}
                />
              </button>
            </div>
          </div>

          {/* Channels */}
          <div className="flex items-center justify-between py-2.5">
            <span
              style={{
                fontSize: '10px',
                fontWeight: 600,
                letterSpacing: '0.08em',
                color: 'var(--ink-secondary)',
              }}
            >
              CHANNELS
            </span>
            <span className="tabular" style={{ fontSize: '11px', fontWeight: 600 }}>
              {format === 'mp3' ? 'STEREO (MPEG-1 L3)' : 'STEREO INTERLEAVED'}
            </span>
          </div>
        </div>

        {errorText && (
          <div
            className="mt-2 px-2.5 py-2 rounded-[2px] border"
            style={{
              backgroundColor: 'var(--accent-red-soft)',
              borderColor: 'var(--accent-red)',
              color: 'var(--ink-primary)',
              fontSize: '11px',
            }}
          >
            {errorText}
          </div>
        )}

        {/* Footer Actions */}
        <div
          className="flex items-center justify-end gap-2 mt-4 pt-3 border-t"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <button
            type="button"
            disabled={isExporting}
            data-testid="export-cancel"
            className="sw-btn"
            onClick={() => setExportModalOpen(false)}
          >
            CANCEL
          </button>
          <button
            type="button"
            disabled={isExporting}
            data-testid="export-confirm"
            className="sw-btn sw-btn--primary"
            onClick={handleConfirm}
          >
            {isExporting ? (format === 'mp3' ? 'ENCODING MP3…' : 'RENDERING…') : 'EXPORT →'}
          </button>
        </div>
      </div>
    </div>
  )
}
