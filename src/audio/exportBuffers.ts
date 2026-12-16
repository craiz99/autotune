import { getEffectivePitchParams, hashPitchSettings, isDryPitchHash } from '../shared/musicTheory'
import { validateClipAudio } from '../shared/projectAudio'
import type { Clip, Project } from '../shared/types'
import { isTrackAudible } from '../store/dawStore'
import type { AudioBufferPool } from './audioBufferPool'

/** Keep strong references for this bounce, independent of the playback LRU. */
export class ExportBuffers {
  private readonly buffers = new Map<Clip, AudioBuffer>()
  private readonly waiting = new Map<string, { clips: Clip[]; label: string }>()
  private failure?: Error

  constructor(project: Project, private readonly pool: AudioBufferPool) {
    for (const track of project.tracks) {
      if (!isTrackAudible(project.tracks, track)) continue
      for (const clip of track.clips) {
        const dry = pool.getDryBuffer(clip.assetId)
        validateClipAudio(track, clip, dry?.duration)
        if (!dry) throw new Error('Missing source audio.')
        const hash = hashPitchSettings(getEffectivePitchParams(project, track, clip.assetId))
        const buffer = isDryPitchHash(hash)
          ? dry
          : pool.getRenderedBuffer(clip.assetId, dry.sampleRate, hash)
        if (buffer) {
          this.buffers.set(clip, buffer)
        } else {
          const key = pool.getRenderedKey(clip.assetId, dry.sampleRate, hash)
          const entry = this.waiting.get(key) ?? {
            clips: [],
            label: `track "${track.name}", clip "${clip.name}"`,
          }
          entry.clips.push(clip)
          this.waiting.set(key, entry)
        }
      }
    }
  }

  capture(assetId: string, hash: string, buffer: AudioBuffer): void {
    const key = this.pool.getRenderedKey(assetId, buffer.sampleRate, hash)
    const entry = this.waiting.get(key)
    if (!entry) return
    for (const clip of entry.clips) this.buffers.set(clip, buffer)
    this.waiting.delete(key)
  }

  fail(message: string, assetId?: string): void {
    for (const { clips, label } of this.waiting.values()) {
      if (!assetId || clips[0].assetId === assetId) {
        this.failure = new Error(`Pitch render failed for ${label}. ${message}`)
        return
      }
    }
  }

  async wait(hasJobs: () => boolean, timeoutMs = 60_000): Promise<void> {
    const deadline = performance.now() + timeoutMs
    while (this.waiting.size) {
      if (this.failure) throw this.failure
      if (!hasJobs()) this.fail('Corrected audio is unavailable. Retry export.')
      else if (performance.now() >= deadline) this.fail('Timed out. Retry export.')
      else await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  resolve(clip: Clip): AudioBuffer {
    const buffer = this.buffers.get(clip)
    if (!buffer) throw new Error(`Missing export audio for "${clip.name}".`)
    return buffer
  }
}
