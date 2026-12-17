import { create } from 'zustand'
import {
  canonicalizeNoteOverrides,
  clamp,
  clampTunerRefA4Hz,
  ensureNonEmptyMask,
  TUNER_DEFAULT_REF_A4_HZ,
} from '../shared/musicTheory'
import { classifyStemFilename, formatStemTrackName } from '../shared/stemClassifier'
import {
  createDefaultPitchSettings,
  createDefaultToneSettings,
  MIN_CLIP_DURATION_SEC,
  PROJECT_SCHEMA_VERSION,
} from '../shared/types'
import type {
  AssetMeta,
  Clip,
  NoteClass,
  NoteTargetOverride,
  PitchSettings,
  Project,
  ScaleId,
  TimeSignature,
  ToneSettings,
  Track,
  TrackKind,
  TunerFeelMode,
  TunerScaleMode,
} from '../shared/types'

export const MAX_HISTORY = 60

const TUNER_PREFS_STORAGE_KEY = 'inton.tunerPrefs.v1'

interface PersistedTunerPrefs {
  scaleMode: TunerScaleMode
  feel: TunerFeelMode
  refA4Hz: number
}

function loadPersistedTunerPrefs(): PersistedTunerPrefs {
  const fallback: PersistedTunerPrefs = {
    scaleMode: 'chromatic',
    feel: 'fast',
    refA4Hz: TUNER_DEFAULT_REF_A4_HZ,
  }
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback
    const raw = window.localStorage.getItem(TUNER_PREFS_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<PersistedTunerPrefs>
    return {
      scaleMode: parsed.scaleMode === 'key' ? 'key' : 'chromatic',
      feel: parsed.feel === 'smooth' ? 'smooth' : 'fast',
      refA4Hz: clampTunerRefA4Hz(parsed.refA4Hz ?? TUNER_DEFAULT_REF_A4_HZ),
    }
  } catch {
    return fallback
  }
}

function savePersistedTunerPrefs(prefs: PersistedTunerPrefs): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(TUNER_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

export interface DawBanner {
  type: 'info' | 'warning' | 'error'
  message: string
  actionLabel?: string
}

export interface ImportedTrackEntry {
  asset: AssetMeta
  kind?: TrackKind
  timelineStart?: number
  name?: string
}

export interface DawStoreState {
  // Serializable project state & undo/redo history
  project: Project
  past: Project[]
  future: Project[]
  activeTransactionSnapshot: Project | null
  transactionDirty: boolean
  preTransactionDirty: boolean

  // Non-undoable UI / session state
  selectedTrackId: string | null
  selectedClipId: string | null
  lrCompareTrackId: string | null
  zoomPxPerSec: number
  playheadSec: number
  isDirty: boolean
  isPlaying: boolean
  isRecording: boolean
  isCountingIn: boolean
  persistedAssetIds: string[]
  activeBanner: DawBanner | null
  isImportModalOpen: boolean
  isExportModalOpen: boolean
  isMicPopoverOpen: boolean
  isToolsMenuOpen: boolean
  isTunerOpen: boolean
  tunerScaleMode: TunerScaleMode
  tunerFeel: TunerFeelMode
  tunerRefA4Hz: number
}

export interface DawStoreActions {
  // Project-level actions
  setProjectName: (name: string) => void
  setBpm: (bpm: number) => void
  setTimeSignature: (timeSignature: TimeSignature) => void
  setProjectKey: (key: NoteClass) => void
  setProjectScale: (scale: ScaleId) => void
  setMetronomeEnabled: (enabled: boolean) => void
  setCountInEnabled: (enabled: boolean) => void
  setLatencyOffsetMs: (ms: number) => void

  // Track-level actions
  addTrack: (kind?: TrackKind, name?: string, options?: { autoArm?: boolean }) => string | null
  addImportedTrack: (
    asset: AssetMeta,
    timelineStart?: number,
    name?: string,
    kind?: TrackKind,
  ) => { trackId: string; clipId: string } | null
  addImportedTracks: (
    entries: readonly ImportedTrackEntry[],
  ) => { trackId: string; clipId: string; kind: TrackKind }[]
  deleteTrack: (trackId: string) => boolean
  renameTrack: (trackId: string, name: string) => void
  setTrackKind: (trackId: string, kind: TrackKind) => void
  setTrackVolume: (trackId: string, volume: number) => void
  setTrackPan: (trackId: string, pan: number) => void
  toggleTrackMute: (trackId: string) => void
  setTrackMuted: (trackId: string, muted: boolean) => void
  toggleTrackSolo: (trackId: string) => void
  setTrackSolo: (trackId: string, solo: boolean) => void
  setTrackRecordArmed: (trackId: string, armed: boolean) => void
  updateTrackPitch: (trackId: string, patch: Partial<PitchSettings>) => void
  toggleTrackPitchCustomNote: (trackId: string, noteClass: NoteClass) => void
  setTrackNoteOverride: (trackId: string, assetId: string, override: NoteTargetOverride) => void
  clearTrackNoteOverride: (
    trackId: string,
    assetId: string,
    startSec: number,
    endSec: number,
  ) => void
  resetClipNoteOverrides: (
    trackId: string,
    assetId: string,
    clipStartSec: number,
    clipEndSec: number,
  ) => void
  updateTrackTone: (trackId: string, patch: Partial<ToneSettings>) => void

  // Clip-level actions
  addClip: (trackId: string, clip: Clip, asset?: AssetMeta) => boolean
  commitRecordedClip: (trackId: string, asset: AssetMeta, clip: Clip) => boolean
  moveClip: (
    trackId: string,
    clipId: string,
    newTimelineStart: number,
    targetTrackId?: string,
  ) => boolean
  trimClipLeft: (trackId: string, clipId: string, newTimelineStart: number) => boolean
  trimClipRight: (trackId: string, clipId: string, newDuration: number) => boolean
  splitClipAt: (trackId: string, clipId: string, timeSec: number) => string | null
  deleteClip: (trackId: string, clipId: string) => boolean
  renameClip: (trackId: string, clipId: string, name: string) => void

  // Project lifecycle
  newProject: () => boolean
  loadProject: (project: Project, persistedAssetIds?: string[]) => boolean
  markProjectSaved: (savedName?: string, persistedAssetIds?: string[]) => void

  // Transaction & Undo/Redo
  beginTransaction: () => void
  commitTransaction: () => void
  cancelTransaction: () => void
  undo: () => boolean
  redo: () => boolean

  // Non-undoable UI / session actions
  selectTrack: (trackId: string | null) => void
  selectClip: (trackId: string | null, clipId: string | null) => void
  toggleLrCompare: (trackId: string) => void
  setLrCompareTrackId: (trackId: string | null) => void
  setZoomPxPerSec: (pxPerSec: number) => void
  setPlayheadSec: (sec: number) => void
  setDirty: (dirty: boolean) => void
  setPlaying: (playing: boolean) => void
  setRecording: (recording: boolean) => void
  setCountingIn: (countingIn: boolean) => void
  setPersistedAssetIds: (ids: string[]) => void
  setActiveBanner: (banner: DawBanner | null) => void
  setImportModalOpen: (open: boolean) => void
  setExportModalOpen: (open: boolean) => void
  setMicPopoverOpen: (open: boolean) => void
  setToolsMenuOpen: (open: boolean) => void
  setTunerOpen: (open: boolean) => void
  toggleTunerOpen: () => void
  setTunerScaleMode: (mode: TunerScaleMode) => void
  setTunerFeel: (feel: TunerFeelMode) => void
  setTunerRefA4Hz: (hz: number) => void
}

export type DawStore = DawStoreState & DawStoreActions

export function generateId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  const part = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0')
  return `${part()}-${part().slice(0, 4)}-4${part().slice(0, 3)}-a${part().slice(0, 3)}-${part()}${part().slice(0, 4)}`
}

function cloneProject(project: Project): Project {
  return structuredClone(project)
}

function formatTrackPrefix(index: number): string {
  return String(index + 1).padStart(2, '0')
}

export function createTrack(kind: TrackKind, name: string, recordArmed = false): Track {
  return {
    id: generateId(),
    name,
    kind,
    volume: 1.0,
    pan: 0,
    muted: false,
    solo: false,
    recordArmed,
    clips: [],
    pitch: createDefaultPitchSettings(kind),
    tone: createDefaultToneSettings(kind),
  }
}

export function createInitialProject(): Project {
  const leadTrack = createTrack('vocal', '01 LEAD VOCAL', true)
  const harmonyTrack = createTrack('vocal', '02 HARMONY', false)

  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: generateId(),
    name: 'Untitled Session',
    bpm: 96,
    timeSignature: '4/4',
    projectKey: 0, // C
    projectScale: 'major', // C Major
    metronomeEnabled: false,
    countInEnabled: true,
    latencyOffsetMs: 0,
    tracks: [leadTrack, harmonyTrack],
    assets: {},
  }
}

/**
 * Pure DAW Mute/Solo audibility check.
 * - Muted tracks are never audible.
 * - If any track in the project is soloed, only soloed (and unmuted) tracks are audible.
 * - Otherwise all unmuted tracks are audible.
 */
export function isTrackAudible(
  tracks: readonly Pick<Track, 'muted' | 'solo'>[],
  track: Pick<Track, 'muted' | 'solo'>,
): boolean {
  if (track.muted) return false
  const anySolo = tracks.some((t) => t.solo)
  if (anySolo) return track.solo
  return true
}

/**
 * Collect all `assetId`s referenced by clips across `present` + `past` + `future`
 * (and any in-flight transaction snapshot), enabling safe ref-counted GC in `audioBufferPool`.
 */
export function getReferencedAssetIds(
  state: Pick<DawStoreState, 'project' | 'past' | 'future' | 'activeTransactionSnapshot'>,
): Set<string> {
  const referenced = new Set<string>()
  const snapshots: Project[] = [state.project, ...state.past, ...state.future]
  if (state.activeTransactionSnapshot) {
    snapshots.push(state.activeTransactionSnapshot)
  }

  for (const snap of snapshots) {
    for (const track of snap.tracks) {
      for (const clip of track.clips) {
        referenced.add(clip.assetId)
      }
    }
  }
  return referenced
}

const OVERRIDE_OVERLAP_EPS = 1e-6

function quantizeOverrideSec(sec: number): number {
  return Math.max(0, Math.round(sec * 1000) / 1000)
}

function overridesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd - OVERRIDE_OVERLAP_EPS && aEnd > bStart + OVERRIDE_OVERLAP_EPS
}

function withUpdatedNoteOverrides(
  track: Track,
  nextMap: Record<string, NoteTargetOverride[]> | undefined,
): Track {
  if (!nextMap || Object.keys(nextMap).length === 0) {
    if (track.noteOverrides === undefined) return track
    const { noteOverrides: _removed, ...rest } = track
    return rest
  }
  return { ...track, noteOverrides: nextMap }
}

function pruneUnusedAssets(project: Project): Project {
  const usedIds = new Set<string>()
  let tracksChanged = false

  const nextTracks = project.tracks.map((track) => {
    const trackAssetIds = new Set<string>()
    for (const clip of track.clips) {
      usedIds.add(clip.assetId)
      trackAssetIds.add(clip.assetId)
    }

    if (!track.noteOverrides) {
      return track
    }

    let prunedTrackOverrides = false
    const nextOverrides: Record<string, NoteTargetOverride[]> = {}
    for (const [assetId, list] of Object.entries(track.noteOverrides)) {
      if (trackAssetIds.has(assetId) && list.length > 0) {
        nextOverrides[assetId] = list
      } else {
        prunedTrackOverrides = true
      }
    }

    if (!prunedTrackOverrides) {
      return track
    }

    tracksChanged = true
    return withUpdatedNoteOverrides(track, nextOverrides)
  })

  let removedAny = false
  const nextAssets: Record<string, AssetMeta> = {}
  for (const [id, meta] of Object.entries(project.assets)) {
    if (usedIds.has(id)) {
      nextAssets[id] = meta
    } else {
      removedAny = true
    }
  }

  if (!removedAny && !tracksChanged) {
    return project
  }

  return {
    ...project,
    ...(removedAny ? { assets: nextAssets } : {}),
    ...(tracksChanged ? { tracks: nextTracks } : {}),
  }
}

/**
 * Validate and clamp a clip against project/asset bounds.
 * Returns `null` if the resulting clip would be shorter than `MIN_CLIP_DURATION_SEC`.
 */
function clampClipBounds(clip: Clip, asset: AssetMeta | undefined): Clip | null {
  const timelineStart = Math.max(0, Number.isFinite(clip.timelineStart) ? clip.timelineStart : 0)
  let trimStart = Math.max(0, Number.isFinite(clip.trimStart) ? clip.trimStart : 0)
  let duration = Number.isFinite(clip.duration) ? clip.duration : 0

  if (asset) {
    const assetDur = Math.max(0, asset.duration)
    if (assetDur < MIN_CLIP_DURATION_SEC) {
      return null
    }
    trimStart = Math.min(trimStart, Math.max(0, assetDur - MIN_CLIP_DURATION_SEC))
    const maxDur = assetDur - trimStart
    duration = Math.min(duration, maxDur)
  }

  if (duration < MIN_CLIP_DURATION_SEC - 1e-9) {
    return null
  }

  return {
    ...clip,
    timelineStart,
    trimStart,
    duration: asset ? Math.min(duration, Math.max(0, asset.duration - trimStart)) : duration,
  }
}

/**
 * Enforce single-lane non-overlapping clip invariant on a track when placing `placedClip`.
 * Any existing clip overlapped by `placedClip` is trimmed, split into left/right remainders,
 * or dropped if completely covered or if a remainder falls below `MIN_CLIP_DURATION_SEC`.
 */
export function resolveNonOverlappingClips(existingClips: readonly Clip[], placedClip: Clip): Clip[] {
  const pStart = placedClip.timelineStart
  const pEnd = pStart + placedClip.duration
  const result: Clip[] = []

  for (const other of existingClips) {
    if (other.id === placedClip.id) continue

    const oStart = other.timelineStart
    const oEnd = oStart + other.duration

    // No overlap
    if (oEnd <= pStart + 1e-9 || oStart >= pEnd - 1e-9) {
      result.push(other)
      continue
    }

    // Completely covered -> drop
    if (pStart <= oStart + 1e-9 && pEnd >= oEnd - 1e-9) {
      continue
    }

    // Placed clip falls strictly inside `other` -> split into left + right remainders
    if (oStart < pStart && oEnd > pEnd) {
      const leftDur = pStart - oStart
      if (leftDur >= MIN_CLIP_DURATION_SEC - 1e-9) {
        result.push({
          ...other,
          duration: leftDur,
        })
      }

      const rightDur = oEnd - pEnd
      if (rightDur >= MIN_CLIP_DURATION_SEC - 1e-9) {
        result.push({
          id: generateId(),
          assetId: other.assetId,
          name: other.name,
          timelineStart: pEnd,
          trimStart: other.trimStart + (pEnd - oStart),
          duration: rightDur,
        })
      }
      continue
    }

    // Placed clip overlaps right tail of `other` -> trim right edge of `other`
    if (oStart < pStart && oEnd > pStart) {
      const leftDur = pStart - oStart
      if (leftDur >= MIN_CLIP_DURATION_SEC - 1e-9) {
        result.push({
          ...other,
          duration: leftDur,
        })
      }
      continue
    }

    // Placed clip overlaps left head of `other` -> trim left edge of `other`
    if (oStart >= pStart && oStart < pEnd && oEnd > pEnd) {
      const cut = pEnd - oStart
      const rightDur = oEnd - pEnd
      if (rightDur >= MIN_CLIP_DURATION_SEC - 1e-9) {
        result.push({
          ...other,
          timelineStart: pEnd,
          trimStart: other.trimStart + cut,
          duration: rightDur,
        })
      }
    }
  }

  result.push(placedClip)
  result.sort((a, b) => a.timelineStart - b.timelineStart)
  return result
}

function pushPast(past: Project[], snapshot: Project): Project[] {
  const next = [...past, snapshot]
  if (next.length > MAX_HISTORY) {
    return next.slice(next.length - MAX_HISTORY)
  }
  return next
}

function sanitizeSelection(
  project: Project,
  selectedTrackId: string | null,
  selectedClipId: string | null,
  lrCompareTrackId: string | null = null,
): {
  selectedTrackId: string | null
  selectedClipId: string | null
  lrCompareTrackId: string | null
} {
  const track = project.tracks.find((t) => t.id === selectedTrackId)
  const nextTrackId = track ? track.id : (project.tracks[0]?.id ?? null)

  let nextClipId: string | null = null
  if (selectedClipId) {
    for (const t of project.tracks) {
      if (t.clips.some((c) => c.id === selectedClipId)) {
        nextClipId = selectedClipId
        break
      }
    }
  }

  const nextLrCompareTrackId =
    lrCompareTrackId &&
    lrCompareTrackId === nextTrackId &&
    project.tracks.some((t) => t.id === lrCompareTrackId)
      ? lrCompareTrackId
      : null

  return {
    selectedTrackId: nextTrackId,
    selectedClipId: nextClipId,
    lrCompareTrackId: nextLrCompareTrackId,
  }
}

function snapVocalTracksFollowingProjectKey(tracks: readonly Track[]): {
  tracks: Track[]
  changed: boolean
} {
  let changed = false
  const nextTracks = tracks.map((track) => {
    if (
      track.kind !== 'vocal' ||
      !track.pitch.enabled ||
      !track.pitch.useProjectKey ||
      track.pitch.mode === 'custom'
    ) {
      return track
    }
    const nextStrength = track.pitch.strength === 0 ? 0.65 : track.pitch.strength
    if (
      track.pitch.mode === 'scale' &&
      !track.pitch.bypassed &&
      track.pitch.strength === nextStrength
    ) {
      return track
    }
    changed = true
    return {
      ...track,
      pitch: {
        ...track.pitch,
        mode: 'scale' as const,
        bypassed: false,
        strength: nextStrength,
      },
    }
  })
  return { tracks: changed ? nextTracks : (tracks as Track[]), changed }
}

function createInitialState(): DawStoreState {
  const project = createInitialProject()
  const tunerPrefs = loadPersistedTunerPrefs()
  return {
    project,
    past: [],
    future: [],
    activeTransactionSnapshot: null,
    transactionDirty: false,
    preTransactionDirty: false,
    selectedTrackId: project.tracks[0]?.id ?? null,
    selectedClipId: null,
    lrCompareTrackId: null,
    zoomPxPerSec: 80,
    playheadSec: 0,
    isDirty: false,
    isPlaying: false,
    isRecording: false,
    isCountingIn: false,
    persistedAssetIds: [],
    activeBanner: null,
    isImportModalOpen: false,
    isExportModalOpen: false,
    isMicPopoverOpen: false,
    isToolsMenuOpen: false,
    isTunerOpen: false,
    tunerScaleMode: tunerPrefs.scaleMode,
    tunerFeel: tunerPrefs.feel,
    tunerRefA4Hz: tunerPrefs.refA4Hz,
  }
}

export const useDawStore = create<DawStore>()((set, get) => {
  /**
   * Apply a project mutation respecting active transactions vs discrete undo steps.
   */
  function applyProjectUpdate(
    updater: (project: Project) => Project | null,
    extraUi?: (nextProject: Project, state: DawStoreState) => Partial<DawStoreState>,
  ): boolean {
    const state = get()
    const nextProject = updater(state.project)
    if (!nextProject || nextProject === state.project) {
      return false
    }

    const uiPatch = extraUi ? extraUi(nextProject, state) : {}

    if (state.activeTransactionSnapshot !== null) {
      set({
        project: nextProject,
        transactionDirty: true,
        isDirty: true,
        ...uiPatch,
      })
    } else {
      const snapshot = cloneProject(state.project)
      set({
        project: nextProject,
        past: pushPast(state.past, snapshot),
        future: [],
        isDirty: true,
        ...uiPatch,
      })
    }

    return true
  }

  return {
    ...createInitialState(),

    // --- Project-level actions ---
    setProjectName(name) {
      const trimmed = name.trim() || 'Untitled Session'
      applyProjectUpdate((p) => (p.name === trimmed ? null : { ...p, name: trimmed }))
    },

    setBpm(bpm) {
      const clamped = Math.round(clamp(bpm, 40, 240))
      applyProjectUpdate((p) => (p.bpm === clamped ? null : { ...p, bpm: clamped }))
    },

    setTimeSignature(timeSignature) {
      applyProjectUpdate((p) =>
        p.timeSignature === timeSignature ? null : { ...p, timeSignature },
      )
    },

    setProjectKey(projectKey) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      applyProjectUpdate((p) => {
        const snapped = snapVocalTracksFollowingProjectKey(p.tracks)
        if (p.projectKey === projectKey && !snapped.changed) return null
        return {
          ...p,
          projectKey,
          ...(snapped.changed ? { tracks: snapped.tracks } : {}),
        }
      })
    },

    setProjectScale(projectScale) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      applyProjectUpdate((p) => {
        const snapped = snapVocalTracksFollowingProjectKey(p.tracks)
        if (p.projectScale === projectScale && !snapped.changed) return null
        return {
          ...p,
          projectScale,
          ...(snapped.changed ? { tracks: snapped.tracks } : {}),
        }
      })
    },

    setMetronomeEnabled(metronomeEnabled) {
      applyProjectUpdate((p) =>
        p.metronomeEnabled === metronomeEnabled ? null : { ...p, metronomeEnabled },
      )
    },

    setCountInEnabled(countInEnabled) {
      applyProjectUpdate((p) =>
        p.countInEnabled === countInEnabled ? null : { ...p, countInEnabled },
      )
    },

    setLatencyOffsetMs(ms) {
      const clamped = Math.round(clamp(ms, -250, 250))
      applyProjectUpdate((p) =>
        p.latencyOffsetMs === clamped ? null : { ...p, latencyOffsetMs: clamped },
      )
    },

    // --- Track-level actions ---
    addTrack(kind = 'vocal', name, options) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return null
      let createdId: string | null = null
      const shouldAutoArm = Boolean(options?.autoArm && kind === 'vocal')

      applyProjectUpdate(
        (p) => {
          const prefix = formatTrackPrefix(p.tracks.length)
          const label = name?.trim() || `${prefix} ${kind === 'backing' ? 'BACKING' : 'VOCAL'}`
          const track = createTrack(kind, label, shouldAutoArm)
          createdId = track.id
          const existingTracks = shouldAutoArm
            ? p.tracks.map((t) => (t.recordArmed ? { ...t, recordArmed: false } : t))
            : p.tracks
          return {
            ...p,
            tracks: [...existingTracks, track],
          }
        },
        () =>
          createdId
            ? { selectedTrackId: createdId, selectedClipId: null, lrCompareTrackId: null }
            : {},
      )

      return createdId
    },

    addImportedTracks(entries) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return []
      const validEntries = entries.filter(
        (entry) => entry && entry.asset && entry.asset.duration >= MIN_CLIP_DURATION_SEC,
      )
      if (validEntries.length === 0) return []

      const created: { trackId: string; clipId: string; kind: TrackKind }[] = []

      applyProjectUpdate(
        (p) => {
          const nextAssets = { ...p.assets }
          const addedTracks: Track[] = []

          for (let i = 0; i < validEntries.length; i++) {
            const entry = validEntries[i]
            const resolvedName = entry.name ?? entry.asset.name
            const kind: TrackKind = entry.kind ?? classifyStemFilename(resolvedName)
            const prefix = formatTrackPrefix(p.tracks.length + addedTracks.length)
            const label = formatStemTrackName(resolvedName, kind)
            const track = createTrack(kind, `${prefix} ${label}`, false)
            // Imported tracks always start with Pitch Correction OFF until manually enabled
            track.pitch.enabled = false

            const clip: Clip = {
              id: generateId(),
              assetId: entry.asset.id,
              name: entry.asset.name,
              timelineStart: Math.max(0, entry.timelineStart ?? 0),
              trimStart: 0,
              duration: entry.asset.duration,
            }
            track.clips = [clip]
            addedTracks.push(track)
            nextAssets[entry.asset.id] = { ...entry.asset }
            created.push({ trackId: track.id, clipId: clip.id, kind })
          }

          return {
            ...p,
            assets: nextAssets,
            tracks: [...p.tracks, ...addedTracks],
          }
        },
        () => {
          if (created.length === 0) return {}
          const preferred = created.find((c) => c.kind === 'vocal') ?? created[0]
          return {
            selectedTrackId: preferred.trackId,
            selectedClipId: preferred.clipId,
            lrCompareTrackId: null,
          }
        },
      )

      return created
    },

    addImportedTrack(asset, timelineStart = 0, name, kind) {
      const created = get().addImportedTracks([{ asset, timelineStart, name, kind }])
      if (created.length === 0) return null
      return { trackId: created[0].trackId, clipId: created[0].clipId }
    },

    deleteTrack(trackId) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      return applyProjectUpdate(
        (p) => {
          const idx = p.tracks.findIndex((t) => t.id === trackId)
          if (idx < 0) return null
          const nextTracks = p.tracks.filter((t) => t.id !== trackId)
          return pruneUnusedAssets({ ...p, tracks: nextTracks })
        },
        (nextProject, state) =>
          sanitizeSelection(
            nextProject,
            state.selectedTrackId,
            state.selectedClipId,
            state.lrCompareTrackId,
          ),
      )
    },

    renameTrack(trackId, name) {
      const trimmed = name.trim()
      if (!trimmed) return
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target || target.name === trimmed) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, name: trimmed } : t)),
        }
      })
    },

    setTrackKind(trackId, kind) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target || target.kind === kind) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, kind } : t)),
        }
      })
    },

    setTrackVolume(trackId, volume) {
      const clamped = clamp(volume, 0, 1.5)
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target || target.volume === clamped) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, volume: clamped } : t)),
        }
      })
    },

    setTrackPan(trackId, pan) {
      const clamped = clamp(pan, -1, 1)
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target || target.pan === clamped) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, pan: clamped } : t)),
        }
      })
    },

    toggleTrackMute(trackId) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, muted: !t.muted } : t)),
        }
      })
    },

    setTrackMuted(trackId, muted) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target || target.muted === muted) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, muted } : t)),
        }
      })
    },

    toggleTrackSolo(trackId) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, solo: !t.solo } : t)),
        }
      })
    },

    setTrackSolo(trackId, solo) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target || target.solo === solo) return null
        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, solo } : t)),
        }
      })
    },

    setTrackRecordArmed(trackId, armed) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null
        if (!armed && !target.recordArmed) return null
        if (armed && target.recordArmed && p.tracks.every((t) => t.id === trackId || !t.recordArmed)) {
          return null
        }

        // Enforce mutually exclusive recordArmed across all tracks
        return {
          ...p,
          tracks: p.tracks.map((t) => ({
            ...t,
            recordArmed: armed ? t.id === trackId : t.id === trackId ? false : t.recordArmed,
          })),
        }
      })
    },

    updateTrackPitch(trackId, patch) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null

        const nextPitch: PitchSettings = {
          ...target.pitch,
          ...patch,
          customNotes: patch.customNotes
            ? ensureNonEmptyMask(patch.customNotes)
            : target.pitch.customNotes,
          strength:
            patch.strength !== undefined ? clamp(patch.strength, 0, 1) : target.pitch.strength,
          glideMs:
            patch.glideMs !== undefined ? clamp(patch.glideMs, 0, 300) : target.pitch.glideMs,
          vibratoPreserve:
            patch.vibratoPreserve !== undefined
              ? clamp(patch.vibratoPreserve, 0, 1)
              : target.pitch.vibratoPreserve,
          addVibratoDepthCents:
            patch.addVibratoDepthCents !== undefined
              ? clamp(patch.addVibratoDepthCents, 0, 80)
              : target.pitch.addVibratoDepthCents,
          addVibratoRateHz:
            patch.addVibratoRateHz !== undefined
              ? clamp(patch.addVibratoRateHz, 4.0, 7.5)
              : target.pitch.addVibratoRateHz,
          addVibratoOnsetMs:
            patch.addVibratoOnsetMs !== undefined
              ? clamp(patch.addVibratoOnsetMs, 0, 500)
              : target.pitch.addVibratoOnsetMs,
        }

        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, pitch: nextPitch } : t)),
        }
      })
    },

    toggleTrackPitchCustomNote(trackId, noteClass) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null

        const nextNotes = [...target.pitch.customNotes]
        const activeCount = nextNotes.filter(Boolean).length
        // Never allow disabling the last active note
        if (nextNotes[noteClass] && activeCount <= 1) {
          return null
        }
        nextNotes[noteClass] = !nextNotes[noteClass]

        return {
          ...p,
          tracks: p.tracks.map((t) =>
            t.id === trackId ? { ...t, pitch: { ...t.pitch, customNotes: nextNotes } } : t,
          ),
        }
      })
    },

    setTrackNoteOverride(trackId, assetId, override) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      const [canon] = canonicalizeNoteOverrides([override])
      if (!canon) return

      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null

        const existing = canonicalizeNoteOverrides(target.noteOverrides?.[assetId])
        const kept = existing.filter(
          (ov) => !overridesOverlap(ov.startSec, ov.endSec, canon.startSec, canon.endSec),
        )
        const nextList = canonicalizeNoteOverrides([...kept, canon])

        const unchanged =
          existing.length === nextList.length &&
          existing.every(
            (ov, idx) =>
              ov.startSec === nextList[idx].startSec &&
              ov.endSec === nextList[idx].endSec &&
              ov.targetMidi === nextList[idx].targetMidi,
          )
        if (unchanged) return null

        const nextNoteOverrides: Record<string, NoteTargetOverride[]> = {
          ...(target.noteOverrides ?? {}),
          [assetId]: nextList,
        }

        return {
          ...p,
          tracks: p.tracks.map((t) =>
            t.id === trackId ? withUpdatedNoteOverrides(t, nextNoteOverrides) : t,
          ),
        }
      })
    },

    clearTrackNoteOverride(trackId, assetId, startSec, endSec) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return
      const qStart = quantizeOverrideSec(startSec)
      const qEnd = Math.max(qStart, quantizeOverrideSec(endSec))
      if (qEnd <= qStart) return

      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null
        const rawExisting = target.noteOverrides?.[assetId]
        if (!rawExisting || rawExisting.length === 0) return null
        const existing = canonicalizeNoteOverrides(rawExisting)
        if (existing.length === 0) return null

        const nextList = existing.filter(
          (ov) => !overridesOverlap(ov.startSec, ov.endSec, qStart, qEnd),
        )
        if (nextList.length === existing.length) return null

        const nextNoteOverrides: Record<string, NoteTargetOverride[]> = {
          ...(target.noteOverrides ?? {}),
        }
        if (nextList.length > 0) {
          nextNoteOverrides[assetId] = nextList
        } else {
          delete nextNoteOverrides[assetId]
        }

        return {
          ...p,
          tracks: p.tracks.map((t) =>
            t.id === trackId ? withUpdatedNoteOverrides(t, nextNoteOverrides) : t,
          ),
        }
      })
    },

    resetClipNoteOverrides(trackId, assetId, clipStartSec, clipEndSec) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return
      if (!Number.isFinite(clipStartSec) || !Number.isFinite(clipEndSec)) {
        return
      }
      const qStart = quantizeOverrideSec(clipStartSec)
      const qEnd = Math.max(qStart, quantizeOverrideSec(clipEndSec))
      if (qEnd <= qStart) return

      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null
        const rawExisting = target.noteOverrides?.[assetId]
        if (!rawExisting || rawExisting.length === 0) return null
        const existing = canonicalizeNoteOverrides(rawExisting)
        if (existing.length === 0) return null

        const nextList = existing.filter(
          (ov) => !overridesOverlap(ov.startSec, ov.endSec, qStart, qEnd),
        )
        if (nextList.length === existing.length) return null

        const nextNoteOverrides: Record<string, NoteTargetOverride[]> = {
          ...(target.noteOverrides ?? {}),
        }
        if (nextList.length > 0) {
          nextNoteOverrides[assetId] = nextList
        } else {
          delete nextNoteOverrides[assetId]
        }

        return {
          ...p,
          tracks: p.tracks.map((t) =>
            t.id === trackId ? withUpdatedNoteOverrides(t, nextNoteOverrides) : t,
          ),
        }
      })
    },

    updateTrackTone(trackId, patch) {
      applyProjectUpdate((p) => {
        const target = p.tracks.find((t) => t.id === trackId)
        if (!target) return null

        const nextTone: ToneSettings = {
          ...target.tone,
          ...patch,
          warmthDb:
            patch.warmthDb !== undefined ? clamp(patch.warmthDb, -6, 6) : target.tone.warmthDb,
          presenceDb:
            patch.presenceDb !== undefined
              ? clamp(patch.presenceDb, -6, 6)
              : target.tone.presenceDb,
          airDb: patch.airDb !== undefined ? clamp(patch.airDb, -6, 6) : target.tone.airDb,
          compress:
            patch.compress !== undefined ? clamp(patch.compress, 0, 1) : target.tone.compress,
          room: patch.room !== undefined ? clamp(patch.room, 0, 1) : target.tone.room,
        }

        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, tone: nextTone } : t)),
        }
      })
    },

    // --- Clip-level actions ---
    addClip(trackId, clip, asset) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      return applyProjectUpdate(
        (p) => {
          const track = p.tracks.find((t) => t.id === trackId)
          if (!track) return null

          const nextAssets = asset ? { ...p.assets, [asset.id]: { ...asset } } : p.assets
          const meta = nextAssets[clip.assetId]
          const clamped = clampClipBounds(clip, meta)
          if (!clamped) return null

          const nextClips = resolveNonOverlappingClips(track.clips, clamped)
          const nextTracks = p.tracks.map((t) => {
            if (t.id !== trackId) return t
            const pitch =
              t.kind === 'backing' && asset?.sourceKind === 'imported' && t.clips.length === 0
                ? { ...t.pitch, enabled: false }
                : t.pitch
            return { ...t, clips: nextClips, pitch }
          })

          return pruneUnusedAssets({
            ...p,
            assets: nextAssets,
            tracks: nextTracks,
          })
        },
        () => ({ selectedTrackId: trackId, selectedClipId: clip.id }),
      )
    },

    commitRecordedClip(trackId, asset, clip) {
      // Single atomic set(): auto-commit any active transaction, exit recording/count-in,
      // and insert the recorded clip as a clean discrete Undo step.
      const state = get()
      let basePast = state.past
      if (state.activeTransactionSnapshot !== null && state.transactionDirty) {
        basePast = pushPast(basePast, state.activeTransactionSnapshot)
      }

      const track = state.project.tracks.find((t) => t.id === trackId)
      const nextAssets = { ...state.project.assets, [asset.id]: { ...asset } }
      const clamped = track ? clampClipBounds(clip, nextAssets[clip.assetId]) : null

      if (!track || !clamped) {
        set({
          past: basePast,
          future: state.activeTransactionSnapshot !== null && state.transactionDirty ? [] : state.future,
          activeTransactionSnapshot: null,
          transactionDirty: false,
          preTransactionDirty: false,
          isRecording: false,
          isCountingIn: false,
        })
        return false
      }

      const nextClips = resolveNonOverlappingClips(track.clips, clamped)
      const nextTracks = state.project.tracks.map((t) =>
        t.id === trackId ? { ...t, clips: nextClips } : t,
      )
      const nextProject = pruneUnusedAssets({
        ...state.project,
        assets: nextAssets,
        tracks: nextTracks,
      })

      set({
        project: nextProject,
        past: pushPast(basePast, cloneProject(state.project)),
        future: [],
        activeTransactionSnapshot: null,
        transactionDirty: false,
        preTransactionDirty: false,
        isDirty: true,
        isRecording: false,
        isCountingIn: false,
        selectedTrackId: trackId,
        selectedClipId: clamped.id,
      })
      return true
    },

    moveClip(trackId, clipId, newTimelineStart, targetTrackId) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      const destTrackId = targetTrackId ?? trackId

      return applyProjectUpdate(
        (p) => {
          const srcTrack = p.tracks.find((t) => t.id === trackId)
          const destTrack = p.tracks.find((t) => t.id === destTrackId)
          if (!srcTrack || !destTrack) return null

          const clip = srcTrack.clips.find((c) => c.id === clipId)
          if (!clip) return null

          const clamped = clampClipBounds(
            { ...clip, timelineStart: Math.max(0, newTimelineStart) },
            p.assets[clip.assetId],
          )
          if (!clamped) return null

          const isCrossTrack = trackId !== destTrackId
          const remainingSrcClips = isCrossTrack
            ? srcTrack.clips.filter((c) => c.id !== clipId)
            : srcTrack.clips

          let nextSrcNoteOverrides: Record<string, NoteTargetOverride[]> | undefined =
            srcTrack.noteOverrides
          let nextDestNoteOverrides: Record<string, NoteTargetOverride[]> | undefined =
            destTrack.noteOverrides

          if (isCrossTrack) {
            const srcOverrides = canonicalizeNoteOverrides(srcTrack.noteOverrides?.[clip.assetId])
            if (srcOverrides.length > 0) {
              const clipWinStart = quantizeOverrideSec(clamped.trimStart)
              const clipWinEnd = Math.max(
                clipWinStart,
                quantizeOverrideSec(clamped.trimStart + clamped.duration),
              )
              const migrating = srcOverrides.filter((ov) =>
                overridesOverlap(ov.startSec, ov.endSec, clipWinStart, clipWinEnd),
              )

              if (migrating.length > 0) {
                // Merge migrating overrides into destination track's noteOverrides[assetId]
                const destExisting = canonicalizeNoteOverrides(
                  destTrack.noteOverrides?.[clip.assetId],
                )
                const destKept = destExisting.filter(
                  (ov) =>
                    !migrating.some((m) =>
                      overridesOverlap(ov.startSec, ov.endSec, m.startSec, m.endSec),
                    ),
                )
                const mergedDestList = canonicalizeNoteOverrides([...destKept, ...migrating])
                nextDestNoteOverrides = {
                  ...(destTrack.noteOverrides ?? {}),
                  [clip.assetId]: mergedDestList,
                }

                // Remove from source track only if no remaining clip on source track overlaps them
                const remainingSameAsset = remainingSrcClips.filter(
                  (c) => c.assetId === clip.assetId,
                )
                const remainingSrcList = srcOverrides.filter((ov) => {
                  const wasMigrated = overridesOverlap(
                    ov.startSec,
                    ov.endSec,
                    clipWinStart,
                    clipWinEnd,
                  )
                  if (!wasMigrated) return true
                  return remainingSameAsset.some((rc) => {
                    const rcStart = quantizeOverrideSec(rc.trimStart)
                    const rcEnd = Math.max(
                      rcStart,
                      quantizeOverrideSec(rc.trimStart + rc.duration),
                    )
                    return overridesOverlap(ov.startSec, ov.endSec, rcStart, rcEnd)
                  })
                })

                const copiedSrcMap: Record<string, NoteTargetOverride[]> = {
                  ...(srcTrack.noteOverrides ?? {}),
                }
                if (remainingSrcList.length > 0) {
                  copiedSrcMap[clip.assetId] = remainingSrcList
                } else {
                  delete copiedSrcMap[clip.assetId]
                }
                nextSrcNoteOverrides = copiedSrcMap
              }
            }
          }

          const nextTracks = p.tracks.map((t) => {
            if (trackId === destTrackId && t.id === trackId) {
              return { ...t, clips: resolveNonOverlappingClips(t.clips, clamped) }
            }
            if (t.id === trackId) {
              return withUpdatedNoteOverrides(
                { ...t, clips: remainingSrcClips },
                nextSrcNoteOverrides,
              )
            }
            if (t.id === destTrackId) {
              return withUpdatedNoteOverrides(
                { ...t, clips: resolveNonOverlappingClips(t.clips, clamped) },
                nextDestNoteOverrides,
              )
            }
            return t
          })

          return pruneUnusedAssets({ ...p, tracks: nextTracks })
        },
        () => ({ selectedTrackId: destTrackId, selectedClipId: clipId }),
      )
    },

    trimClipLeft(trackId, clipId, newTimelineStart) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      return applyProjectUpdate((p) => {
        const track = p.tracks.find((t) => t.id === trackId)
        if (!track) return null
        const clip = track.clips.find((c) => c.id === clipId)
        if (!clip) return null

        const clipEnd = clip.timelineStart + clip.duration
        const minAllowedStart = Math.max(0, clip.timelineStart - clip.trimStart)
        const maxAllowedStart = clipEnd - MIN_CLIP_DURATION_SEC
        const clampedStart = clamp(newTimelineStart, minAllowedStart, maxAllowedStart)
        const delta = clampedStart - clip.timelineStart
        const nextTrimStart = Math.max(0, clip.trimStart + delta)
        const nextDuration = clipEnd - clampedStart

        const clamped = clampClipBounds(
          {
            ...clip,
            timelineStart: clampedStart,
            trimStart: nextTrimStart,
            duration: nextDuration,
          },
          p.assets[clip.assetId],
        )
        if (!clamped) return null

        const nextClips = resolveNonOverlappingClips(track.clips, clamped)
        return pruneUnusedAssets({
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, clips: nextClips } : t)),
        })
      })
    },

    trimClipRight(trackId, clipId, newDuration) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      return applyProjectUpdate((p) => {
        const track = p.tracks.find((t) => t.id === trackId)
        if (!track) return null
        const clip = track.clips.find((c) => c.id === clipId)
        if (!clip) return null

        const asset = p.assets[clip.assetId]
        const maxDuration = asset
          ? Math.max(MIN_CLIP_DURATION_SEC, asset.duration - clip.trimStart)
          : Number.POSITIVE_INFINITY
        const clampedDur = clamp(newDuration, MIN_CLIP_DURATION_SEC, maxDuration)

        const clamped = clampClipBounds(
          {
            ...clip,
            duration: clampedDur,
          },
          asset,
        )
        if (!clamped) return null

        const nextClips = resolveNonOverlappingClips(track.clips, clamped)
        return pruneUnusedAssets({
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, clips: nextClips } : t)),
        })
      })
    },

    splitClipAt(trackId, clipId, timeSec) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return null
      let rightClipId: string | null = null

      applyProjectUpdate((p) => {
        const track = p.tracks.find((t) => t.id === trackId)
        if (!track) return null
        const clip = track.clips.find((c) => c.id === clipId)
        if (!clip) return null

        const leftDur = timeSec - clip.timelineStart
        const rightDur = clip.timelineStart + clip.duration - timeSec

        // Reject splits within MIN_CLIP_DURATION_SEC of either edge
        if (leftDur < MIN_CLIP_DURATION_SEC || rightDur < MIN_CLIP_DURATION_SEC) {
          return null
        }

        const leftClip: Clip = {
          ...clip,
          duration: leftDur,
        }
        const rightClip: Clip = {
          id: generateId(),
          assetId: clip.assetId,
          name: clip.name,
          timelineStart: timeSec,
          trimStart: clip.trimStart + leftDur,
          duration: rightDur,
        }
        rightClipId = rightClip.id

        const nextClips = track.clips
          .flatMap((c) => (c.id === clipId ? [leftClip, rightClip] : [c]))
          .sort((a, b) => a.timelineStart - b.timelineStart)

        return {
          ...p,
          tracks: p.tracks.map((t) => (t.id === trackId ? { ...t, clips: nextClips } : t)),
        }
      })

      return rightClipId
    },

    deleteClip(trackId, clipId) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      return applyProjectUpdate(
        (p) => {
          const track = p.tracks.find((t) => t.id === trackId)
          if (!track || !track.clips.some((c) => c.id === clipId)) return null

          const nextTracks = p.tracks.map((t) =>
            t.id === trackId ? { ...t, clips: t.clips.filter((c) => c.id !== clipId) } : t,
          )
          return pruneUnusedAssets({ ...p, tracks: nextTracks })
        },
        (nextProject, state) =>
          sanitizeSelection(
            nextProject,
            state.selectedTrackId,
            state.selectedClipId,
            state.lrCompareTrackId,
          ),
      )
    },

    renameClip(trackId, clipId, name) {
      const trimmed = name.trim()
      if (!trimmed) return
      applyProjectUpdate((p) => {
        const track = p.tracks.find((t) => t.id === trackId)
        const clip = track?.clips.find((c) => c.id === clipId)
        if (!clip || clip.name === trimmed) return null
        return {
          ...p,
          tracks: p.tracks.map((t) =>
            t.id === trackId
              ? { ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, name: trimmed } : c)) }
              : t,
          ),
        }
      })
    },

    // --- Project lifecycle ---
    newProject() {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      const project = createInitialProject()
      set({
        project,
        past: [],
        future: [],
        activeTransactionSnapshot: null,
        transactionDirty: false,
        preTransactionDirty: false,
        selectedTrackId: project.tracks[0]?.id ?? null,
        selectedClipId: null,
        lrCompareTrackId: null,
        playheadSec: 0,
        isDirty: false,
        isPlaying: false,
        isRecording: false,
        isCountingIn: false,
        persistedAssetIds: [],
        activeBanner: null,
      })
      return true
    },

    loadProject(project, persistedAssetIds = []) {
      const s = get()
      if (s.isRecording || s.isCountingIn) return false
      const cloned = cloneProject(project)
      // Enforce mutually exclusive recordArmed on loaded projects
      let foundArmed = false
      cloned.tracks = cloned.tracks.map((t) => {
        if (t.recordArmed) {
          if (!foundArmed) {
            foundArmed = true
            return t
          }
          return { ...t, recordArmed: false }
        }
        return t
      })

      set({
        project: cloned,
        past: [],
        future: [],
        activeTransactionSnapshot: null,
        transactionDirty: false,
        preTransactionDirty: false,
        selectedTrackId: cloned.tracks[0]?.id ?? null,
        selectedClipId: null,
        lrCompareTrackId: null,
        playheadSec: 0,
        isDirty: false,
        isPlaying: false,
        isRecording: false,
        isCountingIn: false,
        persistedAssetIds: [...persistedAssetIds],
        activeBanner: null,
      })
      return true
    },

    markProjectSaved(savedName, persistedAssetIds) {
      set((state) => ({
        project: savedName ? { ...state.project, name: savedName } : state.project,
        isDirty: false,
        persistedAssetIds: persistedAssetIds
          ? [...persistedAssetIds]
          : state.persistedAssetIds,
      }))
    },

    // --- Transaction & Undo/Redo ---
    beginTransaction() {
      const state = get()
      if (state.activeTransactionSnapshot !== null) return
      set({
        activeTransactionSnapshot: cloneProject(state.project),
        transactionDirty: false,
        preTransactionDirty: state.isDirty,
      })
    },

    commitTransaction() {
      const state = get()
      if (state.activeTransactionSnapshot === null) return

      if (state.transactionDirty) {
        set({
          past: pushPast(state.past, state.activeTransactionSnapshot),
          future: [],
          activeTransactionSnapshot: null,
          transactionDirty: false,
          preTransactionDirty: false,
          isDirty: true,
        })
      } else {
        set({
          activeTransactionSnapshot: null,
          transactionDirty: false,
          preTransactionDirty: false,
        })
      }
    },

    cancelTransaction() {
      const state = get()
      if (state.activeTransactionSnapshot === null) return
      const restored = state.activeTransactionSnapshot
      const sel = sanitizeSelection(
        restored,
        state.selectedTrackId,
        state.selectedClipId,
        state.lrCompareTrackId,
      )
      set({
        project: restored,
        activeTransactionSnapshot: null,
        transactionDirty: false,
        preTransactionDirty: false,
        isDirty: state.preTransactionDirty,
        ...sel,
      })
    },

    undo() {
      const initial = get()
      if (initial.isRecording || initial.isCountingIn) return false

      // Auto-commit any active transaction before stepping undo history
      if (initial.activeTransactionSnapshot !== null) {
        initial.commitTransaction()
      }

      const state = get()
      if (state.past.length === 0) return false

      const previous = state.past[state.past.length - 1]
      const nextPast = state.past.slice(0, -1)
      const currentSnapshot = cloneProject(state.project)
      const sel = sanitizeSelection(
        previous,
        state.selectedTrackId,
        state.selectedClipId,
        state.lrCompareTrackId,
      )

      set({
        project: previous,
        past: nextPast,
        future: [currentSnapshot, ...state.future].slice(0, MAX_HISTORY),
        activeTransactionSnapshot: null,
        transactionDirty: false,
        preTransactionDirty: false,
        isDirty: true,
        ...sel,
      })
      return true
    },

    redo() {
      const initial = get()
      if (initial.isRecording || initial.isCountingIn) return false

      // Auto-commit any active transaction before attempting redo
      if (initial.activeTransactionSnapshot !== null) {
        initial.commitTransaction()
      }

      const state = get()
      if (state.future.length === 0) return false

      const next = state.future[0]
      const nextFuture = state.future.slice(1)
      const currentSnapshot = cloneProject(state.project)
      const sel = sanitizeSelection(
        next,
        state.selectedTrackId,
        state.selectedClipId,
        state.lrCompareTrackId,
      )

      set({
        project: next,
        past: pushPast(state.past, currentSnapshot),
        future: nextFuture,
        activeTransactionSnapshot: null,
        transactionDirty: false,
        preTransactionDirty: false,
        isDirty: true,
        ...sel,
      })
      return true
    },

    // --- Non-undoable UI / session state ---
    selectTrack(trackId) {
      set((state) => {
        if (trackId === null) {
          return { selectedTrackId: null, selectedClipId: null, lrCompareTrackId: null }
        }
        const track = state.project.tracks.find((t) => t.id === trackId)
        if (!track) return {}
        const keepClip =
          state.selectedClipId !== null &&
          track.clips.some((c) => c.id === state.selectedClipId)
        return {
          selectedTrackId: trackId,
          selectedClipId: keepClip ? state.selectedClipId : null,
          lrCompareTrackId: state.lrCompareTrackId === trackId ? trackId : null,
        }
      })
    },

    selectClip(trackId, clipId) {
      set((state) => {
        if (trackId === null) {
          return { selectedTrackId: null, selectedClipId: null, lrCompareTrackId: null }
        }
        const track = state.project.tracks.find((t) => t.id === trackId)
        if (!track) return {}
        const nextLr = state.lrCompareTrackId === trackId ? trackId : null
        if (clipId === null) {
          return { selectedTrackId: trackId, selectedClipId: null, lrCompareTrackId: nextLr }
        }
        if (!track.clips.some((c) => c.id === clipId)) {
          return {}
        }
        return {
          selectedTrackId: trackId,
          selectedClipId: clipId,
          lrCompareTrackId: nextLr,
        }
      })
    },

    toggleLrCompare(trackId) {
      set((state) => {
        if (state.isRecording || state.isCountingIn) return {}
        if (!state.project.tracks.some((t) => t.id === trackId)) return {}
        return {
          lrCompareTrackId: state.lrCompareTrackId === trackId ? null : trackId,
        }
      })
    },

    setLrCompareTrackId(trackId) {
      set((state) => {
        if (trackId === null) {
          return state.lrCompareTrackId === null ? {} : { lrCompareTrackId: null }
        }
        if (state.isRecording || state.isCountingIn) return {}
        if (!state.project.tracks.some((t) => t.id === trackId)) return {}
        return { lrCompareTrackId: trackId }
      })
    },

    setZoomPxPerSec(pxPerSec) {
      set({ zoomPxPerSec: clamp(pxPerSec, 20, 400) })
    },

    setPlayheadSec(sec) {
      set({ playheadSec: Math.max(0, Number.isFinite(sec) ? sec : 0) })
    },

    setDirty(isDirty) {
      set({ isDirty })
    },

    setPlaying(isPlaying) {
      set({ isPlaying })
    },

    setRecording(isRecording) {
      set((state) => ({
        isRecording,
        ...(isRecording && state.lrCompareTrackId !== null ? { lrCompareTrackId: null } : {}),
      }))
    },

    setCountingIn(isCountingIn) {
      set((state) => ({
        isCountingIn,
        ...(isCountingIn && state.lrCompareTrackId !== null ? { lrCompareTrackId: null } : {}),
      }))
    },

    setPersistedAssetIds(ids) {
      set({ persistedAssetIds: [...ids] })
    },

    setActiveBanner(activeBanner) {
      set({ activeBanner })
    },

    setImportModalOpen(isImportModalOpen) {
      set({ isImportModalOpen })
    },

    setExportModalOpen(isExportModalOpen) {
      set({ isExportModalOpen })
    },

    setMicPopoverOpen(isMicPopoverOpen) {
      set((state) => ({
        isMicPopoverOpen,
        ...(isMicPopoverOpen && state.isToolsMenuOpen ? { isToolsMenuOpen: false } : {}),
      }))
    },

    setToolsMenuOpen(isToolsMenuOpen) {
      set((state) => ({
        isToolsMenuOpen,
        ...(isToolsMenuOpen && state.isMicPopoverOpen ? { isMicPopoverOpen: false } : {}),
      }))
    },

    setTunerOpen(isTunerOpen) {
      set({ isTunerOpen })
    },

    toggleTunerOpen() {
      set((state) => ({ isTunerOpen: !state.isTunerOpen }))
    },

    setTunerScaleMode(tunerScaleMode) {
      set((state) => {
        const nextMode: TunerScaleMode = tunerScaleMode === 'key' ? 'key' : 'chromatic'
        savePersistedTunerPrefs({
          scaleMode: nextMode,
          feel: state.tunerFeel,
          refA4Hz: state.tunerRefA4Hz,
        })
        return { tunerScaleMode: nextMode }
      })
    },

    setTunerFeel(tunerFeel) {
      set((state) => {
        const nextFeel: TunerFeelMode = tunerFeel === 'smooth' ? 'smooth' : 'fast'
        savePersistedTunerPrefs({
          scaleMode: state.tunerScaleMode,
          feel: nextFeel,
          refA4Hz: state.tunerRefA4Hz,
        })
        return { tunerFeel: nextFeel }
      })
    },

    setTunerRefA4Hz(hz) {
      set((state) => {
        const clamped = clampTunerRefA4Hz(hz)
        savePersistedTunerPrefs({
          scaleMode: state.tunerScaleMode,
          feel: state.tunerFeel,
          refA4Hz: clamped,
        })
        return { tunerRefA4Hz: clamped }
      })
    },
  }
})
