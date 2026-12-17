import React, { useCallback, useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import {
  MAX_AUDIO_IMPORT_BATCH_BYTES,
  MAX_AUDIO_IMPORT_BATCH_FILES,
  MAX_AUDIO_IMPORT_BYTES,
} from '../../shared/projectAudio'
import { classifyStemFilename } from '../../shared/stemClassifier'
import { isAllowedExternalUrl, RECOMMENDED_STEM_TOOLS } from '../../shared/stemTools'
import type { TrackKind } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'

interface StagedStemFile {
  id: string
  name: string
  sizeBytes: number
  kind: TrackKind
  arrayBuffer: ArrayBuffer
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export const ImportStemsModal: React.FC = () => {
  const isOpen = useDawStore((s) => s.isImportModalOpen)
  const setImportModalOpen = useDawStore((s) => s.setImportModalOpen)
  const setActiveBanner = useDawStore((s) => s.setActiveBanner)
  const isRecording = useDawStore((s) => s.isRecording)
  const isCountingIn = useDawStore((s) => s.isCountingIn)

  const dialogRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const chooseBtnRef = useRef<HTMLButtonElement | null>(null)
  const stageSeqRef = useRef(0)
  const stagingGenRef = useRef(0)
  const pendingReadsRef = useRef(0)
  const stagedFilesRef = useRef<StagedStemFile[]>([])

  const [stagedFiles, setStagedFiles] = useState<StagedStemFile[]>([])
  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const [isStaging, setIsStaging] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [showToolsGuide, setShowToolsGuide] = useState(true)

  const isBusy = isImporting || isRecording || isCountingIn

  const updateStagedFiles = useCallback(
    (updater: (prev: StagedStemFile[]) => StagedStemFile[]) => {
      setStagedFiles((prev) => {
        const next = updater(prev)
        stagedFilesRef.current = next
        return next
      })
    },
    [],
  )

  const invalidateStaging = useCallback(() => {
    stagingGenRef.current += 1
    pendingReadsRef.current = 0
    setIsStaging(false)
  }, [])

  const closeModal = useCallback(() => {
    if (isImporting) return
    invalidateStaging()
    stagedFilesRef.current = []
    setStagedFiles([])
    setErrorText(null)
    setIsDraggingOver(false)
    setImportModalOpen(false)
  }, [invalidateStaging, isImporting, setImportModalOpen])

  useEffect(() => {
    if (isOpen) {
      setErrorText(null)
      setIsDraggingOver(false)
      requestAnimationFrame(() => {
        chooseBtnRef.current?.focus()
      })
    } else {
      invalidateStaging()
      stagedFilesRef.current = []
      setStagedFiles([])
    }
  }, [isOpen, invalidateStaging])

  useEffect(() => {
    return () => {
      stagingGenRef.current += 1
      pendingReadsRef.current = 0
      stagedFilesRef.current = []
    }
  }, [])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImporting) {
        closeModal()
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !dialogRef.current.contains(document.activeElement)
          ) {
            e.preventDefault()
            last.focus()
          }
        } else if (
          document.activeElement === last ||
          !dialogRef.current.contains(document.activeElement)
        ) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, isImporting, closeModal])

  const appendStagedPayloads = useCallback(
    (incoming: readonly { name: string; data: ArrayBuffer }[], extraWarnings: string[] = []) => {
      if (incoming.length === 0) {
        if (extraWarnings.length > 0) {
          setErrorText(extraWarnings.join('; '))
        }
        return
      }

      const warnings = [...extraWarnings]
      updateStagedFiles((prev) => {
        let totalBytes = prev.reduce((sum, f) => sum + f.sizeBytes, 0)
        const next = [...prev]
        let hitFileCap = false

        for (const item of incoming) {
          if (next.length >= MAX_AUDIO_IMPORT_BATCH_FILES) {
            hitFileCap = true
            break
          }
          if (item.data.byteLength > MAX_AUDIO_IMPORT_BYTES) {
            warnings.push(`${item.name}: exceeds 500 MB limit`)
            continue
          }
          if (totalBytes + item.data.byteLength > MAX_AUDIO_IMPORT_BATCH_BYTES) {
            warnings.push(`${item.name}: batch exceeds 1 GB total limit`)
            continue
          }
          stageSeqRef.current += 1
          totalBytes += item.data.byteLength
          next.push({
            id: `staged-${stageSeqRef.current}`,
            name: item.name,
            sizeBytes: item.data.byteLength,
            kind: classifyStemFilename(item.name),
            arrayBuffer: item.data,
          })
        }

        if (hitFileCap) {
          warnings.push(`Maximum ${MAX_AUDIO_IMPORT_BATCH_FILES} files can be staged at once`)
        }
        return next
      })

      setErrorText(warnings.length > 0 ? warnings.join('; ') : null)
    },
    [updateStagedFiles],
  )

  const stageBrowserFiles = useCallback(
    async (fileList: readonly File[]) => {
      if (fileList.length === 0 || isBusy) return
      const gen = stagingGenRef.current
      pendingReadsRef.current += 1
      setIsStaging(true)

      try {
        // Subtract already-staged files and bytes before allocating any ArrayBuffers
        const current = stagedFilesRef.current
        let remainingFiles = Math.max(0, MAX_AUDIO_IMPORT_BATCH_FILES - current.length)
        let remainingBytes = Math.max(
          0,
          MAX_AUDIO_IMPORT_BATCH_BYTES - current.reduce((sum, f) => sum + f.sizeBytes, 0),
        )

        const valid: { name: string; data: ArrayBuffer }[] = []
        const warnings: string[] = []
        let skippedForCount = 0

        for (const file of fileList) {
          if (gen !== stagingGenRef.current) return
          if (remainingFiles <= 0) {
            skippedForCount += 1
            continue
          }
          if (file.size > MAX_AUDIO_IMPORT_BYTES) {
            warnings.push(`${file.name}: exceeds 500 MB limit`)
            continue
          }
          if (file.size > remainingBytes) {
            warnings.push(`${file.name}: batch exceeds 1 GB total limit`)
            continue
          }

          remainingFiles -= 1
          remainingBytes -= file.size

          try {
            const data = await file.arrayBuffer()
            if (gen !== stagingGenRef.current) return
            valid.push({ name: file.name, data })
          } catch {
            remainingFiles += 1
            remainingBytes += file.size
            if (gen !== stagingGenRef.current) return
            warnings.push(`Could not read ${file.name}`)
          }
        }

        if (gen !== stagingGenRef.current) return
        if (skippedForCount > 0) {
          warnings.push(
            `Skipped ${skippedForCount} file${skippedForCount === 1 ? '' : 's'} (max ${MAX_AUDIO_IMPORT_BATCH_FILES} per import)`,
          )
        }
        appendStagedPayloads(valid, warnings)
      } finally {
        if (gen === stagingGenRef.current) {
          pendingReadsRef.current = Math.max(0, pendingReadsRef.current - 1)
          setIsStaging(pendingReadsRef.current > 0)
        }
      }
    },
    [appendStagedPayloads, isBusy],
  )

  const handleChooseFiles = async () => {
    if (isBusy) return
    setErrorText(null)

    if (window.intonApi?.openAudioFileDialog) {
      const gen = stagingGenRef.current
      pendingReadsRef.current += 1
      setIsStaging(true)
      try {
        const res = await window.intonApi.openAudioFileDialog()
        if (gen !== stagingGenRef.current) return
        if (!res || res.canceled) return
        if (res.error) {
          setErrorText(res.error)
          return
        }
        const payloads =
          res.files && res.files.length > 0
            ? res.files
            : res.name && res.data
              ? [{ name: res.name, data: res.data }]
              : []
        const extraWarnings = res.warning ? [res.warning] : []
        appendStagedPayloads(payloads, extraWarnings)
      } catch (err) {
        if (gen !== stagingGenRef.current) return
        setErrorText(err instanceof Error ? err.message : 'Failed to open audio file dialog.')
      } finally {
        if (gen === stagingGenRef.current) {
          pendingReadsRef.current = Math.max(0, pendingReadsRef.current - 1)
          setIsStaging(pendingReadsRef.current > 0)
        }
      }
      return
    }

    fileInputRef.current?.click()
  }

  const handleClearStaged = () => {
    if (isImporting) return
    invalidateStaging()
    stagedFilesRef.current = []
    setStagedFiles([])
    setErrorText(null)
  }

  const handleConfirmImport = async () => {
    if (isBusy || isStaging || stagedFiles.length === 0) return
    setIsImporting(true)
    setErrorText(null)
    const expectedSessionGen = audioEngine.getSessionGeneration()
    try {
      audioEngine.unlockAudioSync()
      const res = await audioEngine.importAudioBuffers(
        stagedFiles.map((f) => ({
          name: f.name,
          arrayBuffer: f.arrayBuffer,
          kind: f.kind,
        })),
        { expectedSessionGen },
      )
      if (res.aborted) {
        invalidateStaging()
        stagedFilesRef.current = []
        setStagedFiles([])
        setImportModalOpen(false)
        return
      }
      if (res.importedCount > 0) {
        invalidateStaging()
        stagedFilesRef.current = []
        setStagedFiles([])
        setImportModalOpen(false)
      } else if (res.failed.length > 0) {
        setErrorText(`Could not import ${res.failed[0].name}: ${res.failed[0].reason}`)
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : 'Import failed.')
    } finally {
      setIsImporting(false)
    }
  }

  const handleOpenToolUrl = async (url: string) => {
    if (!isAllowedExternalUrl(url)) return
    if (window.intonApi?.openExternalUrl) {
      try {
        const res = await window.intonApi.openExternalUrl({ url })
        if (!res.ok) {
          setActiveBanner({
            type: 'error',
            message: res.error ?? 'Could not open external link.',
          })
        }
      } catch (err) {
        setActiveBanner({
          type: 'error',
          message: err instanceof Error ? err.message : 'Could not open external link.',
        })
      }
    }
  }

  if (!isOpen) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-stems-modal-title"
      data-testid="import-stems-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-3"
      style={{ backgroundColor: 'var(--bg-scrim)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isImporting) {
          closeModal()
        }
      }}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        setIsDraggingOver(false)
        if (isBusy) return
        const files = Array.from(e.dataTransfer?.files ?? [])
        void stageBrowserFiles(files)
      }}
    >
      <div
        ref={dialogRef}
        className="w-full max-w-[540px] max-h-[92dvh] overflow-y-auto rounded-[4px] border p-4 sm:p-5"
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
          <h2 id="import-stems-modal-title" className="sw-section-label m-0">
            04 / IMPORT AUDIO &amp; STEMS
          </h2>
          <button
            type="button"
            disabled={isImporting}
            aria-label="Close import dialog"
            data-testid="import-modal-close"
            className="sw-btn sw-btn--compact"
            onClick={closeModal}
          >
            ×
          </button>
        </div>

        {/* Multi-file Dropzone + Picker */}
        <div
          data-testid="import-stems-dropzone"
          onDragEnter={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setIsDraggingOver(true)
          }}
          onDragOver={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
            setIsDraggingOver(true)
          }}
          onDragLeave={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setIsDraggingOver(false)
          }}
          onDrop={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setIsDraggingOver(false)
            if (isBusy) return
            const files = Array.from(e.dataTransfer?.files ?? [])
            void stageBrowserFiles(files)
          }}
          className="rounded-[3px] border p-3.5 text-center transition-colors"
          style={{
            backgroundColor: isDraggingOver ? 'var(--accent-red-soft)' : 'var(--bg-canvas)',
            borderColor: isDraggingOver ? 'var(--accent-red)' : 'var(--border-strong)',
            borderStyle: 'dashed',
          }}
        >
          <div className="flex flex-col items-center gap-2">
            <button
              ref={chooseBtnRef}
              type="button"
              disabled={isBusy}
              data-testid="import-choose-files"
              className="sw-btn sw-btn--primary"
              onClick={() => void handleChooseFiles()}
            >
              CHOOSE MP3 / WAV FILES…
            </button>
            <p
              className="m-0"
              style={{
                fontSize: '10.5px',
                lineHeight: 1.4,
                color: 'var(--ink-secondary)',
              }}
            >
              Drop or select up to {MAX_AUDIO_IMPORT_BATCH_FILES} stems (MP3 · WAV · M4A · AIFF · FLAC · OGG).
              <br />
              Vocals &amp; backing tracks are auto-detected — Pitch Correction stays OFF until enabled.
            </p>
          </div>

          <input
            ref={fileInputRef}
            data-testid="import-file-input"
            type="file"
            multiple
            accept="audio/*,.wav,.mp3,.m4a,.aif,.aiff,.flac,.ogg"
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ''
              void stageBrowserFiles(files)
            }}
          />
        </div>

        {/* Staged Files List */}
        {stagedFiles.length > 0 && (
          <div className="mt-3">
            <div className="flex items-center justify-between mb-1.5">
              <span
                style={{
                  fontSize: '9.5px',
                  fontWeight: 700,
                  letterSpacing: '0.08em',
                  color: 'var(--ink-secondary)',
                }}
              >
                STAGED TRACKS ({stagedFiles.length})
              </span>
              <button
                type="button"
                disabled={isImporting}
                data-testid="import-staged-clear"
                className="sw-btn sw-btn--compact"
                style={{ fontSize: '9px', padding: '0 6px' }}
                onClick={handleClearStaged}
              >
                CLEAR
              </button>
            </div>

            <div
              data-testid="import-staged-list"
              className="rounded-[2px] border divide-y"
              style={{
                borderColor: 'var(--border-hairline)',
                backgroundColor: 'var(--bg-canvas)',
              }}
            >
              {stagedFiles.map((item, idx) => (
                <div
                  key={item.id}
                  data-testid={`import-staged-row-${idx}`}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                  style={{ borderColor: 'var(--border-hairline)' }}
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate"
                      title={item.name}
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        color: 'var(--ink-primary)',
                      }}
                    >
                      {item.name}
                    </div>
                    <div
                      className="tabular"
                      style={{ fontSize: '9.5px', color: 'var(--ink-muted)' }}
                    >
                      {formatFileSize(item.sizeBytes)}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <div className="sw-segmented" role="group" aria-label={`Track type for ${item.name}`}>
                      <button
                        type="button"
                        disabled={isImporting}
                        aria-pressed={item.kind === 'vocal'}
                        data-testid={`import-staged-vocal-${idx}`}
                        className={`sw-segmented__item ${item.kind === 'vocal' ? 'is-active' : ''}`}
                        style={{ padding: '0 6px', fontSize: '9px', height: 22 }}
                        onClick={() =>
                          updateStagedFiles((prev) =>
                            prev.map((f) => (f.id === item.id ? { ...f, kind: 'vocal' } : f)),
                          )
                        }
                      >
                        VOCAL
                      </button>
                      <button
                        type="button"
                        disabled={isImporting}
                        aria-pressed={item.kind === 'backing'}
                        data-testid={`import-staged-backing-${idx}`}
                        className={`sw-segmented__item ${item.kind === 'backing' ? 'is-active' : ''}`}
                        style={{ padding: '0 6px', fontSize: '9px', height: 22 }}
                        onClick={() =>
                          updateStagedFiles((prev) =>
                            prev.map((f) => (f.id === item.id ? { ...f, kind: 'backing' } : f)),
                          )
                        }
                      >
                        BACK
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={isImporting}
                      aria-label={`Remove ${item.name}`}
                      onClick={() =>
                        updateStagedFiles((prev) => prev.filter((f) => f.id !== item.id))
                      }
                      className="sw-btn sw-btn--compact"
                      style={{ width: 22, height: 22, padding: 0 }}
                    >
                      ×
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {errorText && (
          <div
            data-testid="import-modal-error"
            className="mt-2.5 px-2.5 py-2 rounded-[2px] border"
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

        {/* Recommended External AI Stem Splitters */}
        <div
          className="mt-3.5 pt-3 border-t"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span
              style={{
                fontSize: '9.5px',
                fontWeight: 700,
                letterSpacing: '0.08em',
                color: 'var(--ink-secondary)',
              }}
            >
              NEED STEMS? RECOMMENDED AI SPLITTERS
            </span>
            <button
              type="button"
              data-testid="import-toggle-guide"
              aria-expanded={showToolsGuide}
              className="sw-btn sw-btn--compact"
              style={{ fontSize: '9px', padding: '0 6px' }}
              onClick={() => setShowToolsGuide((v) => !v)}
            >
              {showToolsGuide ? 'HIDE' : 'SHOW'}
            </button>
          </div>

          {showToolsGuide && (
            <div data-testid="import-ai-tools-guide">
              <p
                className="m-0 mb-2"
                style={{ fontSize: '10.5px', color: 'var(--ink-muted)', lineHeight: 1.4 }}
              >
                1. Split your song into <strong style={{ color: 'var(--ink-primary)' }}>Vocals + Instrumental</strong> using an AI splitter below → 2. Import both files above → 3. Edit Vocals → 4. Export WAV or MP3.
              </p>

              <div
                className="rounded-[2px] border divide-y"
                style={{
                  borderColor: 'var(--border-hairline)',
                  backgroundColor: 'var(--bg-canvas)',
                }}
              >
                {RECOMMENDED_STEM_TOOLS.map((tool) => (
                  <div
                    key={tool.id}
                    data-testid={`stem-tool-${tool.id}`}
                    className="flex items-center justify-between gap-2.5 px-2.5 py-1.5"
                    style={{ borderColor: 'var(--border-hairline)' }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            color: 'var(--ink-primary)',
                          }}
                        >
                          {tool.name}
                        </span>
                        <span
                          className="px-1 py-0.5 rounded-[2px] border"
                          style={{
                            fontSize: '8.5px',
                            fontWeight: 700,
                            letterSpacing: '0.06em',
                            color: 'var(--ink-secondary)',
                            borderColor: 'var(--border-hairline)',
                            backgroundColor: 'var(--bg-surface)',
                          }}
                        >
                          {tool.badge}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: '10px',
                          color: 'var(--ink-muted)',
                          lineHeight: 1.35,
                        }}
                      >
                        {tool.summary}
                      </div>
                    </div>

                    {window.intonApi?.openExternalUrl ? (
                      <button
                        type="button"
                        data-testid={`stem-tool-open-${tool.id}`}
                        className="sw-btn sw-btn--compact shrink-0"
                        style={{ padding: '0 7px', fontSize: '9px' }}
                        onClick={() => void handleOpenToolUrl(tool.url)}
                      >
                        OPEN ↗
                      </button>
                    ) : (
                      <a
                        href={tool.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid={`stem-tool-open-${tool.id}`}
                        className="sw-btn sw-btn--compact shrink-0 no-underline"
                        style={{ padding: '0 7px', fontSize: '9px', textDecoration: 'none' }}
                      >
                        OPEN ↗
                      </a>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div
          className="flex items-center justify-end gap-2 mt-4 pt-3 border-t"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <button
            type="button"
            disabled={isImporting}
            data-testid="import-modal-cancel"
            className="sw-btn"
            onClick={closeModal}
          >
            CLOSE
          </button>
          <button
            type="button"
            disabled={isBusy || isStaging || stagedFiles.length === 0}
            data-testid="import-modal-confirm"
            className="sw-btn sw-btn--primary"
            onClick={() => void handleConfirmImport()}
          >
            {isImporting
              ? 'DECODING…'
              : isStaging
                ? 'READING…'
                : stagedFiles.length > 0
                  ? `IMPORT ${stagedFiles.length} TRACK${stagedFiles.length === 1 ? '' : 'S'} →`
                  : 'IMPORT →'}
          </button>
        </div>
      </div>
    </div>
  )
}
