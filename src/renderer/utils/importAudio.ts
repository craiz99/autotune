import type React from 'react'
import { audioEngine } from '../../audio/audioEngine'
import {
  MAX_AUDIO_IMPORT_BATCH_BYTES,
  MAX_AUDIO_IMPORT_BATCH_FILES,
  MAX_AUDIO_IMPORT_BYTES,
} from '../../shared/projectAudio'
import { useDawStore } from '../../store/dawStore'

export const MAX_IMPORT_BYTES = MAX_AUDIO_IMPORT_BYTES

/**
 * Shared audio import dialog helper used by direct callers and tests.
 * Supports multi-file selection in Electron and browser fallback inputs.
 */
export async function importAudioFromDialog(
  fallbackFileInputRef?: React.RefObject<HTMLInputElement | null>,
): Promise<void> {
  const pre = useDawStore.getState()
  if (pre.isRecording || pre.isCountingIn) return

  if (window.intonApi?.openAudioFileDialog) {
    const expectedSessionGen = audioEngine.getSessionGeneration()
    try {
      const res = await window.intonApi.openAudioFileDialog()
      if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
      const post = useDawStore.getState()
      if (post.isRecording || post.isCountingIn) return
      if (!res || res.canceled) return
      if (res.error) {
        post.setActiveBanner({ type: 'error', message: res.error })
        return
      }
      const payloads =
        res.files && res.files.length > 0
          ? res.files
          : res.name && res.data
            ? [{ name: res.name, data: res.data }]
            : []
      if (payloads.length > 0) {
        await audioEngine.importAudioBuffers(
          payloads.map((f) => ({ name: f.name, arrayBuffer: f.data })),
          {
            expectedSessionGen,
            preSkipped: res.warning ? [res.warning] : undefined,
          },
        )
      } else if (res.warning) {
        useDawStore.getState().setActiveBanner({ type: 'error', message: res.warning })
      }
    } catch (err) {
      if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: `Import failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
    return
  }

  fallbackFileInputRef?.current?.click()
}

/**
 * Batch browser file-input / drag-and-drop import handler with shared count/byte caps
 * (applied before reading file contents), session-switch race guards, and merged failure reporting.
 */
export async function importAudioFromFiles(files: readonly File[]): Promise<void> {
  if (files.length === 0) return
  const pre = useDawStore.getState()
  if (pre.isRecording || pre.isCountingIn) return

  const expectedSessionGen = audioEngine.getSessionGeneration()
  const items: { name: string; arrayBuffer: ArrayBuffer }[] = []
  const skipped: string[] = []
  let totalBytes = 0
  let skippedForCount = 0

  for (const file of files) {
    if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
    if (items.length >= MAX_AUDIO_IMPORT_BATCH_FILES) {
      skippedForCount += 1
      continue
    }
    if (file.size > MAX_AUDIO_IMPORT_BYTES) {
      skipped.push(`${file.name}: exceeds 500 MB limit`)
      continue
    }
    if (totalBytes + file.size > MAX_AUDIO_IMPORT_BATCH_BYTES) {
      skipped.push(`${file.name}: batch exceeds 1 GB total limit`)
      continue
    }
    try {
      const buf = await file.arrayBuffer()
      if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
      totalBytes += Math.max(file.size, buf.byteLength)
      items.push({ name: file.name, arrayBuffer: buf })
    } catch (err) {
      if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
      skipped.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (skippedForCount > 0) {
    skipped.push(
      `${skippedForCount} extra file${skippedForCount === 1 ? '' : 's'} skipped (max ${MAX_AUDIO_IMPORT_BATCH_FILES} per import)`,
    )
  }

  if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
  const post = useDawStore.getState()
  if (post.isRecording || post.isCountingIn) return

  if (items.length === 0) {
    if (skipped.length > 0) {
      post.setActiveBanner({ type: 'error', message: `Import failed: ${skipped.join('; ')}` })
    }
    return
  }

  try {
    await audioEngine.importAudioBuffers(items, {
      expectedSessionGen,
      preSkipped: skipped,
    })
  } catch (err) {
    if (audioEngine.getSessionGeneration() !== expectedSessionGen) return
    useDawStore.getState().setActiveBanner({
      type: 'error',
      message: `Import failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
}

/**
 * Single-file browser fallback import helper delegating to `importAudioFromFiles`.
 */
export async function importAudioFromFile(file: File | undefined): Promise<void> {
  if (!file) return
  await importAudioFromFiles([file])
}
