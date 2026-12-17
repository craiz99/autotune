import type { Clip, Project, Track } from './types'

export const DESKTOP_ARCHIVE_BYTES = 1536 * 1024 * 1024
export const WEB_ARCHIVE_BYTES = 512 * 1024 * 1024
export const MAX_AUDIO_IMPORT_BYTES = 500 * 1024 * 1024 // 500 MB per file
export const MAX_AUDIO_IMPORT_BATCH_FILES = 16
export const MAX_AUDIO_IMPORT_BATCH_BYTES = 1024 * 1024 * 1024 // 1 GB total batch

export function validateClipAudio(track: Track, clip: Clip, duration: number | undefined): void {
  const label = `Track "${track.name}", clip "${clip.name}"`
  if (duration === undefined) throw new Error(`${label} is missing audio (${clip.assetId}).`)
  if (
    !Number.isFinite(clip.timelineStart) || clip.timelineStart < 0 ||
    !Number.isFinite(clip.trimStart) || clip.trimStart < 0 ||
    !Number.isFinite(clip.duration) || clip.duration <= 0 ||
    !Number.isFinite(duration) || clip.trimStart >= duration ||
    clip.trimStart + clip.duration > duration + 1e-6
  ) {
    throw new Error(`${label} has an invalid start, trim or duration.`)
  }
}

/** Check the actual decoded audio before replacing the current session. */
export function validateProjectAudio(
  project: Project,
  buffers: ReadonlyMap<string, { duration: number }>,
): void {
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      const declared = Object.hasOwn(project.assets, clip.assetId)
      validateClipAudio(track, clip, declared ? buffers.get(clip.assetId)?.duration : undefined)
    }
  }
  for (const id of Object.keys(project.assets)) {
    if (!buffers.has(id)) throw new Error(`Missing audio for asset ${id}.`)
  }
}
