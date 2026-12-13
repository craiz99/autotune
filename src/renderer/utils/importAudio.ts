import type React from 'react'
import { audioEngine } from '../../audio/audioEngine'
import { useDawStore } from '../../store/dawStore'

export const MAX_IMPORT_BYTES = 500 * 1024 * 1024

/**
 * Shared audio import dialog helper used by TopBar, Timeline "+ AUDIO", and menu IPC.
 * Guards against active recording/count-in both before and after awaiting the dialog.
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
      if (res.name && res.data) {
        await audioEngine.importAudioBuffer(res.name, res.data)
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
 * Browser fallback file-input import handler with size and recording guards.
 */
export async function importAudioFromFile(file: File | undefined): Promise<void> {
  if (!file) return
  const pre = useDawStore.getState()
  if (pre.isRecording || pre.isCountingIn) return

  if (file.size > MAX_IMPORT_BYTES) {
    pre.setActiveBanner({ type: 'error', message: 'Audio file exceeds 500 MB limit.' })
    return
  }

  try {
    const buf = await file.arrayBuffer()
    const post = useDawStore.getState()
    if (post.isRecording || post.isCountingIn) return
    await audioEngine.importAudioBuffer(file.name, buf)
  } catch (err) {
    useDawStore.getState().setActiveBanner({
      type: 'error',
      message: `Import failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
}
