import type React from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { useDawStore } from '../../store/dawStore'

export const MAX_IMPORT_BYTES = 500 * 1024 * 1024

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
    try {
      const res = await window.intonApi.openAudioFileDialog()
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
        )
      }
      if (res.warning) {
        useDawStore.getState().setActiveBanner({ type: 'warning', message: res.warning })
      }
    } catch (err) {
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
 * Batch browser file-input / drag-and-drop import handler with size and recording guards.
 */
export async function importAudioFromFiles(files: readonly File[]): Promise<void> {
  if (files.length === 0) return
  const pre = useDawStore.getState()
  if (pre.isRecording || pre.isCountingIn) return

  const items: { name: string; arrayBuffer: ArrayBuffer }[] = []
  const skipped: string[] = []

  for (const file of files) {
    if (file.size > MAX_IMPORT_BYTES) {
      skipped.push(`${file.name} exceeds 500 MB limit`)
      continue
    }
    try {
      const buf = await file.arrayBuffer()
      items.push({ name: file.name, arrayBuffer: buf })
    } catch (err) {
      skipped.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const post = useDawStore.getState()
  if (post.isRecording || post.isCountingIn) return

  if (items.length === 0) {
    if (skipped.length > 0) {
      post.setActiveBanner({ type: 'error', message: `Import failed: ${skipped.join('; ')}` })
    }
    return
  }

  try {
    await audioEngine.importAudioBuffers(items)
    if (skipped.length > 0) {
      useDawStore.getState().setActiveBanner({
        type: 'warning',
        message: `Imported ${items.length} file(s). Skipped: ${skipped.join('; ')}`,
      })
    }
  } catch (err) {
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
