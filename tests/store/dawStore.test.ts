import { beforeEach, describe, expect, it } from 'vitest'
import { MIN_CLIP_DURATION_SEC } from '../../src/shared/types'
import type { AssetMeta, Clip } from '../../src/shared/types'
import {
  getReferencedAssetIds,
  isTrackAudible,
  MAX_HISTORY,
  useDawStore,
} from '../../src/store/dawStore'

function makeAsset(id: string, duration = 10, sourceKind: AssetMeta['sourceKind'] = 'recorded'): AssetMeta {
  return {
    id,
    name: `${id}.wav`,
    sampleRate: 48000,
    numberOfChannels: 1,
    duration,
    sourceKind,
  }
}

function makeClip(id: string, assetId: string, timelineStart: number, duration: number, trimStart = 0): Clip {
  return {
    id,
    assetId,
    name: `${id}.wav`,
    timelineStart,
    trimStart,
    duration,
  }
}

describe('dawStore', () => {
  beforeEach(() => {
    useDawStore.getState().setRecording(false)
    useDawStore.getState().newProject()
  })

  it('initializes with 2 vocal tracks (01 LEAD VOCAL armed, 02 HARMONY) at 96 BPM, 4/4, C Major', () => {
    const state = useDawStore.getState()
    expect(state.project.bpm).toBe(96)
    expect(state.project.timeSignature).toBe('4/4')
    expect(state.project.projectKey).toBe(0)
    expect(state.project.projectScale).toBe('major')
    expect(state.project.tracks).toHaveLength(2)

    const [t1, t2] = state.project.tracks
    expect(t1.name).toBe('01 LEAD VOCAL')
    expect(t1.kind).toBe('vocal')
    expect(t1.recordArmed).toBe(true)
    expect(t1.pitch.enabled).toBe(true)

    expect(t2.name).toBe('02 HARMONY')
    expect(t2.kind).toBe('vocal')
    expect(t2.recordArmed).toBe(false)
    expect(t2.pitch.enabled).toBe(true)

    expect(state.selectedTrackId).toBe(t1.id)
    expect(state.isDirty).toBe(false)
    expect(state.past).toHaveLength(0)
    expect(state.future).toHaveLength(0)
  })

  it('enforces mutually exclusive recordArmed across tracks', () => {
    const store = useDawStore.getState()
    const [t1, t2] = store.project.tracks

    store.setTrackRecordArmed(t2.id, true)
    const afterArm2 = useDawStore.getState().project.tracks
    expect(afterArm2.find((t) => t.id === t1.id)?.recordArmed).toBe(false)
    expect(afterArm2.find((t) => t.id === t2.id)?.recordArmed).toBe(true)

    useDawStore.getState().setTrackRecordArmed(t2.id, false)
    const afterDisarm = useDawStore.getState().project.tracks
    expect(afterDisarm.every((t) => !t.recordArmed)).toBe(true)
  })

  it('defaults pitch.enabled = false for imported backing tracks', () => {
    const backingAsset = makeAsset('backing-0001', 30, 'imported')
    const added = useDawStore.getState().addImportedTrack(backingAsset, 0)
    expect(added).not.toBeNull()

    const state = useDawStore.getState()
    const track = state.project.tracks.find((t) => t.id === added!.trackId)
    expect(track).toBeDefined()
    expect(track!.kind).toBe('backing')
    expect(track!.pitch.enabled).toBe(false)
    expect(track!.recordArmed).toBe(false)
    expect(track!.clips).toHaveLength(1)
    expect(track!.clips[0].duration).toBe(30)
  })

  it('enforces single-lane non-overlapping clips on addClip (trim tail, trim head, split middle, cover)', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const a1 = makeAsset('asset-0001', 10)
    const a2 = makeAsset('asset-0002', 10)

    // Place base clip [0, 10]
    expect(useDawStore.getState().addClip(trackId, makeClip('c1', a1.id, 0, 10), a1)).toBe(true)

    // Place c2 [3, 6] strictly inside c1 -> c1 splits into [0, 3] and [6, 10] (with trimStart=6)
    expect(useDawStore.getState().addClip(trackId, makeClip('c2', a2.id, 3, 3), a2)).toBe(true)

    let clips = useDawStore.getState().project.tracks[0].clips
    expect(clips).toHaveLength(3)
    expect(clips[0]).toMatchObject({ timelineStart: 0, trimStart: 0, duration: 3 })
    expect(clips[1]).toMatchObject({ id: 'c2', timelineStart: 3, trimStart: 0, duration: 3 })
    expect(clips[2]).toMatchObject({ timelineStart: 6, trimStart: 6, duration: 4 })

    // Move c2 to [1, 4] -> trims left clip to [0, 1]
    expect(useDawStore.getState().moveClip(trackId, 'c2', 1)).toBe(true)
    clips = useDawStore.getState().project.tracks[0].clips
    expect(clips).toHaveLength(3)
    expect(clips[0]).toMatchObject({ timelineStart: 0, duration: 1 })
    expect(clips[1]).toMatchObject({ id: 'c2', timelineStart: 1, duration: 3 })
    expect(clips[2]).toMatchObject({ timelineStart: 6, trimStart: 6, duration: 4 })

    // Cover everything with c3 [0, 10] -> only c3 remains
    expect(useDawStore.getState().addClip(trackId, makeClip('c3', a1.id, 0, 10), a1)).toBe(true)
    clips = useDawStore.getState().project.tracks[0].clips
    expect(clips).toHaveLength(1)
    expect(clips[0].id).toBe('c3')
  })

  it('enforces clip trim bounds (timelineStart >= 0, trimStart >= 0, trimStart + duration <= asset.duration, MIN_CLIP_DURATION_SEC)', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-trim1', 5)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 2, 3, 1), asset)

    // Left trim past trimStart (trying to pull back by 2s when trimStart is only 1s)
    useDawStore.getState().trimClipLeft(trackId, 'c1', 0)
    let clip = useDawStore.getState().project.tracks[0].clips[0]
    expect(clip.timelineStart).toBeCloseTo(1, 5)
    expect(clip.trimStart).toBeCloseTo(0, 5)
    expect(clip.duration).toBeCloseTo(4, 5)

    // Left trim past right edge -> clamped to MIN_CLIP_DURATION_SEC
    useDawStore.getState().trimClipLeft(trackId, 'c1', 10)
    clip = useDawStore.getState().project.tracks[0].clips[0]
    expect(clip.duration).toBeCloseTo(MIN_CLIP_DURATION_SEC, 5)
    expect(clip.timelineStart + clip.duration).toBeCloseTo(5, 5)

    // Reset clip to [0, 2] with trimStart=1 on a 5s asset; right trim to 10s clamps to 4s
    useDawStore.getState().addClip(trackId, makeClip('c2', asset.id, 0, 2, 1), asset)
    useDawStore.getState().trimClipRight(trackId, 'c2', 10)
    clip = useDawStore.getState().project.tracks[0].clips[0]
    expect(clip.trimStart + clip.duration).toBeLessThanOrEqual(asset.duration + 1e-9)
    expect(clip.duration).toBeCloseTo(4, 5)

    // Right trim below MIN_CLIP_DURATION_SEC clamps to MIN_CLIP_DURATION_SEC
    useDawStore.getState().trimClipRight(trackId, 'c2', 0.001)
    clip = useDawStore.getState().project.tracks[0].clips[0]
    expect(clip.duration).toBeCloseTo(MIN_CLIP_DURATION_SEC, 5)
  })

  it('splits clips cleanly and rejects splits within MIN_CLIP_DURATION_SEC of either edge', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-split1', 4)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 1, 2, 0.5), asset)

    // Too close to left edge (1.02 - 1.0 = 0.02 < 0.05)
    expect(useDawStore.getState().splitClipAt(trackId, 'c1', 1.02)).toBeNull()
    // Too close to right edge (3.0 - 2.97 = 0.03 < 0.05)
    expect(useDawStore.getState().splitClipAt(trackId, 'c1', 2.97)).toBeNull()
    expect(useDawStore.getState().project.tracks[0].clips).toHaveLength(1)

    // Valid split at 2.25
    const rightId = useDawStore.getState().splitClipAt(trackId, 'c1', 2.25)
    expect(rightId).not.toBeNull()

    const clips = useDawStore.getState().project.tracks[0].clips
    expect(clips).toHaveLength(2)
    expect(clips[0]).toMatchObject({ id: 'c1', timelineStart: 1, trimStart: 0.5, duration: 1.25 })
    expect(clips[1]).toMatchObject({
      id: rightId,
      timelineStart: 2.25,
      trimStart: 1.75,
      duration: 0.75,
    })
  })

  it('groups continuous edits via beginTransaction/commitTransaction into a single Undo/Redo step', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.55)

    useDawStore.getState().beginTransaction()
    useDawStore.getState().updateTrackPitch(trackId, { strength: 0.65 })
    useDawStore.getState().updateTrackPitch(trackId, { strength: 0.75 })
    useDawStore.getState().updateTrackPitch(trackId, { strength: 0.85 })
    expect(useDawStore.getState().past).toHaveLength(0)

    useDawStore.getState().commitTransaction()
    expect(useDawStore.getState().past).toHaveLength(1)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.85)

    // Single undo restores 0.55
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.55)
    expect(useDawStore.getState().future).toHaveLength(1)

    // Single redo restores 0.85
    expect(useDawStore.getState().redo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.85)

    // Empty transaction adds no history entry
    useDawStore.getState().beginTransaction()
    useDawStore.getState().commitTransaction()
    expect(useDawStore.getState().past).toHaveLength(1)
  })

  it('caps undo history at MAX_HISTORY and keeps non-undoable UI state outside history', () => {
    for (let i = 0; i < MAX_HISTORY + 15; i++) {
      useDawStore.getState().setBpm(60 + i)
    }
    expect(useDawStore.getState().past).toHaveLength(MAX_HISTORY)

    const pastBeforeUi = useDawStore.getState().past.length
    useDawStore.getState().setZoomPxPerSec(150)
    useDawStore.getState().setPlaying(true)
    useDawStore.getState().setMicPopoverOpen(true)
    useDawStore.getState().setExportModalOpen(true)
    expect(useDawStore.getState().past).toHaveLength(pastBeforeUi)
  })

  it('blocks destructive track/clip mutations while isRecording is true', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-rec1', 5)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 0, 5), asset)

    useDawStore.getState().setRecording(true)

    expect(useDawStore.getState().deleteTrack(trackId)).toBe(false)
    expect(useDawStore.getState().deleteClip(trackId, 'c1')).toBe(false)
    expect(useDawStore.getState().moveClip(trackId, 'c1', 2)).toBe(false)
    expect(useDawStore.getState().trimClipLeft(trackId, 'c1', 1)).toBe(false)
    expect(useDawStore.getState().trimClipRight(trackId, 'c1', 2)).toBe(false)
    expect(useDawStore.getState().splitClipAt(trackId, 'c1', 2.5)).toBeNull()
    expect(useDawStore.getState().addTrack('vocal')).toBeNull()
    expect(useDawStore.getState().addImportedTrack(makeAsset('asset-imp1', 5))).toBeNull()
    expect(useDawStore.getState().undo()).toBe(false)
    expect(useDawStore.getState().redo()).toBe(false)
    expect(useDawStore.getState().newProject()).toBe(false)

    // commitRecordedClip atomically stops recording and inserts the new take
    const takeAsset = makeAsset('asset-take2', 3, 'recorded')
    expect(
      useDawStore.getState().commitRecordedClip(trackId, takeAsset, makeClip('c2', takeAsset.id, 6, 3)),
    ).toBe(true)
    expect(useDawStore.getState().isRecording).toBe(false)
    expect(useDawStore.getState().project.tracks[0].clips).toHaveLength(2)
  })

  it('tracks referenced assetIds across present + past + future for safe ref-counted GC', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const a1 = makeAsset('asset-gc01', 4)
    const a2 = makeAsset('asset-gc02', 4)

    useDawStore.getState().addClip(trackId, makeClip('c1', a1.id, 0, 4), a1)
    useDawStore.getState().addClip(trackId, makeClip('c2', a2.id, 5, 4), a2)

    // Delete c1: removed from present.assets, but still referenced in past (for Undo!)
    useDawStore.getState().deleteClip(trackId, 'c1')
    expect(useDawStore.getState().project.assets[a1.id]).toBeUndefined()
    expect(getReferencedAssetIds(useDawStore.getState()).has(a1.id)).toBe(true)
    expect(getReferencedAssetIds(useDawStore.getState()).has(a2.id)).toBe(true)

    // Undo restores c1 and its AssetMeta; a1 is in present, a2 still in present
    useDawStore.getState().undo()
    expect(useDawStore.getState().project.assets[a1.id]).toBeDefined()

    // Undo removing c2 -> a2 moves to future, still referenced
    useDawStore.getState().undo()
    expect(getReferencedAssetIds(useDawStore.getState()).has(a2.id)).toBe(true)

    // Making a new edit clears future -> a2 is no longer referenced anywhere and safe to GC!
    useDawStore.getState().setBpm(100)
    expect(getReferencedAssetIds(useDawStore.getState()).has(a2.id)).toBe(false)
    expect(getReferencedAssetIds(useDawStore.getState()).has(a1.id)).toBe(true)
  })

  it('implements proper DAW Mute/Solo audibility semantics via isTrackAudible', () => {
    const tracks = [
      { muted: false, solo: false },
      { muted: true, solo: false },
      { muted: false, solo: false },
    ]

    // No solo active: unmuted tracks audible, muted silent
    expect(isTrackAudible(tracks, tracks[0])).toBe(true)
    expect(isTrackAudible(tracks, tracks[1])).toBe(false)
    expect(isTrackAudible(tracks, tracks[2])).toBe(true)

    // Solo active on track 0: only track 0 audible
    const withSolo = [
      { muted: false, solo: true },
      { muted: true, solo: false },
      { muted: false, solo: false },
    ]
    expect(isTrackAudible(withSolo, withSolo[0])).toBe(true)
    expect(isTrackAudible(withSolo, withSolo[1])).toBe(false)
    expect(isTrackAudible(withSolo, withSolo[2])).toBe(false)

    // Mute overrides solo on the same track
    const soloAndMuted = [
      { muted: true, solo: true },
      { muted: false, solo: false },
    ]
    expect(isTrackAudible(soloAndMuted, soloAndMuted[0])).toBe(false)
    expect(isTrackAudible(soloAndMuted, soloAndMuted[1])).toBe(false)
  })

  it('prevents disabling the last active note in custom pitch mode', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const onlyC = [true, false, false, false, false, false, false, false, false, false, false, false]
    useDawStore.getState().updateTrackPitch(trackId, { mode: 'custom', customNotes: onlyC })

    // Trying to toggle off C (the only enabled note) must be ignored
    useDawStore.getState().toggleTrackPitchCustomNote(trackId, 0)
    expect(useDawStore.getState().project.tracks[0].pitch.customNotes[0]).toBe(true)

    // Enabling D then disabling C succeeds
    useDawStore.getState().toggleTrackPitchCustomNote(trackId, 2)
    useDawStore.getState().toggleTrackPitchCustomNote(trackId, 0)
    expect(useDawStore.getState().project.tracks[0].pitch.customNotes[0]).toBe(false)
    expect(useDawStore.getState().project.tracks[0].pitch.customNotes[2]).toBe(true)
  })

  it('defaults imported backing tracks to tone.hpf = "off" while vocal tracks default to "80"', () => {
    const vocalTrack = useDawStore.getState().project.tracks[0]
    expect(vocalTrack.kind).toBe('vocal')
    expect(vocalTrack.tone.hpf).toBe('80')

    const backingAsset = makeAsset('backing-hpf', 12, 'imported')
    const added = useDawStore.getState().addImportedTrack(backingAsset, 0)
    expect(added).not.toBeNull()
    const backingTrack = useDawStore.getState().project.tracks.find((t) => t.id === added!.trackId)
    expect(backingTrack?.tone.hpf).toBe('off')
  })

  it('blocks destructive mutations while isCountingIn is true', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-cnt1', 5)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 0, 5), asset)

    useDawStore.getState().setCountingIn(true)
    expect(useDawStore.getState().deleteTrack(trackId)).toBe(false)
    expect(useDawStore.getState().deleteClip(trackId, 'c1')).toBe(false)
    expect(useDawStore.getState().moveClip(trackId, 'c1', 2)).toBe(false)
    expect(useDawStore.getState().trimClipLeft(trackId, 'c1', 1)).toBe(false)
    expect(useDawStore.getState().trimClipRight(trackId, 'c1', 2)).toBe(false)
    expect(useDawStore.getState().splitClipAt(trackId, 'c1', 2.5)).toBeNull()
    expect(useDawStore.getState().addTrack('vocal')).toBeNull()
    expect(useDawStore.getState().undo()).toBe(false)
    expect(useDawStore.getState().redo()).toBe(false)
    expect(useDawStore.getState().newProject()).toBe(false)
    useDawStore.getState().setCountingIn(false)
  })

  it('restores pre-transaction isDirty on cancelTransaction and auto-commits active transactions before undo/redo/commitRecordedClip', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    expect(useDawStore.getState().isDirty).toBe(false)

    // Dirty edit inside transaction -> cancelTransaction must restore isDirty = false
    useDawStore.getState().beginTransaction()
    useDawStore.getState().updateTrackPitch(trackId, { strength: 0.9 })
    expect(useDawStore.getState().isDirty).toBe(true)
    useDawStore.getState().cancelTransaction()
    expect(useDawStore.getState().isDirty).toBe(false)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.55)

    // Active uncommitted transaction followed by undo() commits then reverts the transaction cleanly
    useDawStore.getState().beginTransaction()
    useDawStore.getState().updateTrackPitch(trackId, { strength: 0.88 })
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.55)
    expect(useDawStore.getState().activeTransactionSnapshot).toBeNull()
    // Redo re-applies the committed transaction edit
    expect(useDawStore.getState().redo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.88)

    // Active uncommitted transaction followed by commitRecordedClip preserves both steps in undo history
    useDawStore.getState().beginTransaction()
    useDawStore.getState().updateTrackPitch(trackId, { strength: 0.42 })
    useDawStore.getState().setRecording(true)
    const takeAsset = makeAsset('asset-atomic1', 2, 'recorded')
    expect(
      useDawStore.getState().commitRecordedClip(trackId, takeAsset, makeClip('c-rec', takeAsset.id, 0, 2)),
    ).toBe(true)
    expect(useDawStore.getState().isRecording).toBe(false)
    expect(useDawStore.getState().activeTransactionSnapshot).toBeNull()
    // First undo removes recorded clip, preserving strength=0.42
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].clips).toHaveLength(0)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.42)
    // Second undo reverts strength=0.42 back to 0.88
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.88)
  })

  it('validates track and clip existence in selectClip', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-sel1', 3)
    useDawStore.getState().addClip(trackId, makeClip('c-valid', asset.id, 0, 3), asset)

    useDawStore.getState().selectClip(trackId, 'c-nonexistent')
    expect(useDawStore.getState().selectedClipId).toBe('c-valid')

    useDawStore.getState().selectClip('missing-track', 'c-valid')
    expect(useDawStore.getState().selectedTrackId).toBe(trackId)

    useDawStore.getState().selectClip(trackId, null)
    expect(useDawStore.getState().selectedTrackId).toBe(trackId)
    expect(useDawStore.getState().selectedClipId).toBeNull()
  })

  it('atomically creates, selects, and auto-arms a new vocal layer in 1 Undo step', () => {
    const initialLeadId = useDawStore.getState().project.tracks[0].id
    expect(useDawStore.getState().project.tracks[0].recordArmed).toBe(true)
    expect(useDawStore.getState().past).toHaveLength(0)

    const newLayerId = useDawStore.getState().addTrack('vocal', undefined, { autoArm: true })
    expect(newLayerId).not.toBeNull()

    const afterAdd = useDawStore.getState()
    expect(afterAdd.past).toHaveLength(1)
    expect(afterAdd.selectedTrackId).toBe(newLayerId)
    expect(afterAdd.selectedClipId).toBeNull()
    expect(afterAdd.project.tracks).toHaveLength(3)
    expect(afterAdd.project.tracks.find((t) => t.id === initialLeadId)?.recordArmed).toBe(false)
    expect(afterAdd.project.tracks.find((t) => t.id === newLayerId)?.recordArmed).toBe(true)

    // Single Undo step removes the new layer AND restores recordArmed on Lead Vocal
    expect(useDawStore.getState().undo()).toBe(true)
    const afterUndo = useDawStore.getState()
    expect(afterUndo.project.tracks).toHaveLength(2)
    expect(afterUndo.project.tracks.find((t) => t.id === initialLeadId)?.recordArmed).toBe(true)

    // Single Redo step restores the new armed layer and disarms Lead Vocal
    expect(useDawStore.getState().redo()).toBe(true)
    const afterRedo = useDawStore.getState()
    expect(afterRedo.project.tracks).toHaveLength(3)
    expect(afterRedo.project.tracks.find((t) => t.id === initialLeadId)?.recordArmed).toBe(false)
    expect(afterRedo.project.tracks.find((t) => t.id === newLayerId)?.recordArmed).toBe(true)

    // autoArm does NOT arm backing tracks or disarm existing vocal tracks
    const backingId = useDawStore.getState().addTrack('backing', '04 PAD', { autoArm: true })
    expect(backingId).not.toBeNull()
    const afterBacking = useDawStore.getState()
    expect(afterBacking.project.tracks.find((t) => t.id === backingId)?.recordArmed).toBe(false)
    expect(afterBacking.project.tracks.find((t) => t.id === newLayerId)?.recordArmed).toBe(true)
  })

  it('sets, deduplicates/replaces overlapping, and clears note overrides atomically while preserving adjacent intervals', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-ov01', 6)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 0, 6), asset)
    const pastBefore = useDawStore.getState().past.length

    // Insert unsorted + adjacent intervals [1.0, 1.5) and [0.5, 1.0)
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 1.0, endSec: 1.5, targetMidi: 67 })
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 0.5, endSec: 1.0, targetMidi: 64 })

    let overrides = useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]
    expect(overrides).toEqual([
      { startSec: 0.5, endSec: 1.0, targetMidi: 64 },
      { startSec: 1.0, endSec: 1.5, targetMidi: 67 },
    ])
    expect(useDawStore.getState().past).toHaveLength(pastBefore + 2)

    // Overlapping replacement [0.9, 1.2) replaces BOTH [0.5, 1.0) and [1.0, 1.5) in 1 Undo step
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 0.9, endSec: 1.2, targetMidi: 69 })
    overrides = useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]
    expect(overrides).toEqual([{ startSec: 0.9, endSec: 1.2, targetMidi: 69 }])
    expect(useDawStore.getState().past).toHaveLength(pastBefore + 3)

    // Setting the exact same override again is a no-op (no duplicate Undo entry)
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 0.9, endSec: 1.2, targetMidi: 69 })
    expect(useDawStore.getState().past).toHaveLength(pastBefore + 3)

    // Blocked while recording or counting in
    useDawStore.getState().setRecording(true)
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 2.0, endSec: 2.5, targetMidi: 72 })
    useDawStore.getState().clearTrackNoteOverride(trackId, asset.id, 0.9, 1.2)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.9, endSec: 1.2, targetMidi: 69 },
    ])
    useDawStore.getState().setRecording(false)

    // Clear removes the override and deletes the empty asset key cleanly
    useDawStore.getState().clearTrackNoteOverride(trackId, asset.id, 0.9, 1.2)
    expect(useDawStore.getState().project.tracks[0].noteOverrides).toBeUndefined()

    // Single Undo restores [0.9, 1.2)
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.9, endSec: 1.2, targetMidi: 69 },
    ])
  })

  it('scopes resetClipNoteOverrides strictly to the inspected clip asset window', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-ov02', 6)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 0, 6), asset)

    // Three overrides: two inside [0, 3), one inside [3, 6)
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 0.5, endSec: 1.0, targetMidi: 62 })
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 2.0, endSec: 2.5, targetMidi: 65 })
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 4.0, endSec: 4.5, targetMidi: 69 })

    const pastBeforeReset = useDawStore.getState().past.length
    useDawStore.getState().resetClipNoteOverrides(trackId, asset.id, 0, 3)

    expect(useDawStore.getState().past).toHaveLength(pastBeforeReset + 1)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 4.0, endSec: 4.5, targetMidi: 69 },
    ])

    // Single Undo restores both cleared overrides
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toHaveLength(3)
  })

  it('migrates overlapping noteOverrides on cross-track moveClip and prunes orphaned overrides on deleteClip', () => {
    const [t1, t2] = useDawStore.getState().project.tracks
    const asset = makeAsset('asset-mig1', 6)
    useDawStore.getState().addClip(t1.id, makeClip('c1', asset.id, 0, 6), asset)

    // Split into [0, 3) (trimStart=0, dur=3) and [3, 6) (trimStart=3, dur=3)
    const rightClipId = useDawStore.getState().splitClipAt(t1.id, 'c1', 3)!
    expect(rightClipId).not.toBeNull()

    // Override on left half [0.5, 1.2) and right half [3.5, 4.2)
    useDawStore
      .getState()
      .setTrackNoteOverride(t1.id, asset.id, { startSec: 0.5, endSec: 1.2, targetMidi: 64 })
    useDawStore
      .getState()
      .setTrackNoteOverride(t1.id, asset.id, { startSec: 3.5, endSec: 4.2, targetMidi: 67 })

    // Move right half clip to Track 2
    expect(useDawStore.getState().moveClip(t1.id, rightClipId, 3, t2.id)).toBe(true)

    const tracksAfterMove = useDawStore.getState().project.tracks
    const srcTrack = tracksAfterMove.find((t) => t.id === t1.id)!
    const dstTrack = tracksAfterMove.find((t) => t.id === t2.id)!

    // Track 1 keeps only left half's override; Track 2 receives right half's override
    expect(srcTrack.noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.5, endSec: 1.2, targetMidi: 64 },
    ])
    expect(dstTrack.noteOverrides?.[asset.id]).toEqual([
      { startSec: 3.5, endSec: 4.2, targetMidi: 67 },
    ])

    // Deleting the moved clip on Track 2 prunes Track 2's orphaned noteOverrides[assetId]
    expect(useDawStore.getState().deleteClip(t2.id, rightClipId)).toBe(true)
    const dstAfterDelete = useDawStore.getState().project.tracks.find((t) => t.id === t2.id)!
    expect(dstAfterDelete.noteOverrides).toBeUndefined()
  })

  it('preserves adjacent contiguous 48 kHz and 44.1 kHz note overrides on clearTrackNoteOverride and resetClipNoteOverrides', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const asset = makeAsset('asset-48k-boundary', 4)
    useDawStore.getState().addClip(trackId, makeClip('c1', asset.id, 0, 4), asset)

    // Two contiguous 48 kHz YIN note events sharing boundary 0.51291768 (rounds UP to 0.513)
    const noteAStart = 0.1
    const boundary48k = 0.51291768
    const noteBEnd = 0.9

    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: noteAStart, endSec: boundary48k, targetMidi: 64 })
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: boundary48k, endSec: noteBEnd, targetMidi: 67 })

    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.1, endSec: 0.513, targetMidi: 64 },
      { startSec: 0.513, endSec: 0.9, targetMidi: 67 },
    ])

    // Clearing Note B using raw DetectedNoteEvent bounds MUST preserve Note A!
    useDawStore.getState().clearTrackNoteOverride(trackId, asset.id, boundary48k, noteBEnd)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.1, endSec: 0.513, targetMidi: 64 },
    ])

    // Also verify resetClipNoteOverrides scoped to [boundary48k, 4.0] preserves Note A
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: boundary48k, endSec: noteBEnd, targetMidi: 69 })
    useDawStore.getState().resetClipNoteOverrides(trackId, asset.id, boundary48k, 4.0)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.1, endSec: 0.513, targetMidi: 64 },
    ])

    // 44.1 kHz round-down boundary (1.512417 -> 1.512): clearing Note C preserves Note D
    const boundary44k = 1.512417
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: 1.1, endSec: boundary44k, targetMidi: 62 })
    useDawStore
      .getState()
      .setTrackNoteOverride(trackId, asset.id, { startSec: boundary44k, endSec: 1.9, targetMidi: 65 })
    useDawStore.getState().clearTrackNoteOverride(trackId, asset.id, 1.1, boundary44k)
    expect(useDawStore.getState().project.tracks[0].noteOverrides?.[asset.id]).toEqual([
      { startSec: 0.1, endSec: 0.513, targetMidi: 64 },
      { startSec: 1.512, endSec: 1.9, targetMidi: 65 },
    ])
  })

  it('auto-snaps vocal tracks following project key to scale mode in 1 Undo step while preserving overrides, custom, disabled, and backing tracks', () => {
    const store = useDawStore.getState()
    const [lead, harmony] = store.project.tracks

    // Add a custom-mask vocal track, a disabled spoken-word track, a track with useProjectKey=false, and a backing track
    const customId = store.addTrack('vocal', '03 CUSTOM')!
    const spokenId = store.addTrack('vocal', '04 SPOKEN')!
    const overrideId = store.addTrack('vocal', '05 OVERRIDE')!
    const backingAsset = makeAsset('backing-snap', 8, 'imported')
    const backingRes = store.addImportedTrack(backingAsset, 0)!

    // Put lead in 'chromatic' mode, bypassed=true, strength=0, with a manual noteOverride
    const vocalAsset = makeAsset('vocal-snap', 4)
    store.addClip(lead.id, makeClip('c-lead', vocalAsset.id, 0, 4), vocalAsset)
    store.updateTrackPitch(lead.id, { mode: 'chromatic', bypassed: true, strength: 0 })
    store.setTrackNoteOverride(lead.id, vocalAsset.id, { startSec: 0.5, endSec: 1.0, targetMidi: 69 })

    // Harmony in 'chromatic' mode with strength=0.4 (should keep 0.4, snap to scale)
    store.updateTrackPitch(harmony.id, { mode: 'chromatic', strength: 0.4 })

    // Custom track
    store.updateTrackPitch(customId, { mode: 'custom', strength: 0.8 })
    // Spoken-word track (disabled)
    store.updateTrackPitch(spokenId, { enabled: false, mode: 'chromatic', strength: 0 })
    // Explicit override track
    store.updateTrackPitch(overrideId, { useProjectKey: false, mode: 'chromatic', strength: 0.3 })

    const pastBefore = useDawStore.getState().past.length

    // Change project key to D (2) -> single atomic Undo step
    useDawStore.getState().setProjectKey(2)

    const after = useDawStore.getState()
    expect(after.project.projectKey).toBe(2)
    expect(after.past).toHaveLength(pastBefore + 1)

    const leadAfter = after.project.tracks.find((t) => t.id === lead.id)!
    expect(leadAfter.pitch.mode).toBe('scale')
    expect(leadAfter.pitch.bypassed).toBe(false)
    expect(leadAfter.pitch.strength).toBe(0.65) // bumped 0 -> 0.65
    expect(leadAfter.noteOverrides?.[vocalAsset.id]).toEqual([
      { startSec: 0.5, endSec: 1.0, targetMidi: 69 },
    ])

    const harmonyAfter = after.project.tracks.find((t) => t.id === harmony.id)!
    expect(harmonyAfter.pitch.mode).toBe('scale')
    expect(harmonyAfter.pitch.strength).toBe(0.4) // preserved non-zero strength

    // Untouched tracks
    expect(after.project.tracks.find((t) => t.id === customId)!.pitch.mode).toBe('custom')
    expect(after.project.tracks.find((t) => t.id === spokenId)!.pitch.enabled).toBe(false)
    expect(after.project.tracks.find((t) => t.id === spokenId)!.pitch.mode).toBe('chromatic')
    expect(after.project.tracks.find((t) => t.id === overrideId)!.pitch.mode).toBe('chromatic')
    expect(after.project.tracks.find((t) => t.id === backingRes.trackId)!.pitch.enabled).toBe(false)

    // Single Undo restores project key AND prior track pitch settings atomically
    expect(useDawStore.getState().undo()).toBe(true)
    const undone = useDawStore.getState()
    expect(undone.project.projectKey).toBe(0)
    expect(undone.project.tracks.find((t) => t.id === lead.id)!.pitch.mode).toBe('chromatic')
    expect(undone.project.tracks.find((t) => t.id === lead.id)!.pitch.bypassed).toBe(true)
    expect(undone.project.tracks.find((t) => t.id === lead.id)!.pitch.strength).toBe(0)

    // Blocked while recording
    useDawStore.getState().setRecording(true)
    useDawStore.getState().setProjectKey(5)
    useDawStore.getState().setProjectScale('naturalMinor')
    expect(useDawStore.getState().project.projectKey).toBe(0)
    expect(useDawStore.getState().project.projectScale).toBe('major')
    useDawStore.getState().setRecording(false)

    // Changing projectScale also auto-snaps
    useDawStore.getState().setProjectScale('naturalMinor')
    expect(useDawStore.getState().project.projectScale).toBe('naturalMinor')
    expect(useDawStore.getState().project.tracks.find((t) => t.id === lead.id)!.pitch.mode).toBe(
      'scale',
    )
  })

  it('manages lrCompareTrackId cleanly as non-undoable live monitoring state without affecting isTrackAudible', () => {
    const [t1, t2] = useDawStore.getState().project.tracks
    const pastBefore = useDawStore.getState().past.length

    // Toggle on -> non-undoable, does not mutate project or affect pure isTrackAudible()
    useDawStore.getState().toggleLrCompare(t1.id)
    expect(useDawStore.getState().lrCompareTrackId).toBe(t1.id)
    expect(useDawStore.getState().past).toHaveLength(pastBefore)
    expect(isTrackAudible(useDawStore.getState().project.tracks, t2)).toBe(true)

    // Switching tracks clears lrCompareTrackId
    useDawStore.getState().selectTrack(t2.id)
    expect(useDawStore.getState().lrCompareTrackId).toBeNull()

    // Deleting compared track clears lrCompareTrackId
    useDawStore.getState().toggleLrCompare(t2.id)
    expect(useDawStore.getState().lrCompareTrackId).toBe(t2.id)
    useDawStore.getState().deleteTrack(t2.id)
    expect(useDawStore.getState().lrCompareTrackId).toBeNull()

    // Blocked while recording & cleared when recording starts
    useDawStore.getState().toggleLrCompare(t1.id)
    expect(useDawStore.getState().lrCompareTrackId).toBe(t1.id)
    useDawStore.getState().setRecording(true)
    expect(useDawStore.getState().lrCompareTrackId).toBeNull()
    useDawStore.getState().toggleLrCompare(t1.id)
    expect(useDawStore.getState().lrCompareTrackId).toBeNull()
    useDawStore.getState().setRecording(false)

    // Cleared on newProject()
    useDawStore.getState().toggleLrCompare(t1.id)
    expect(useDawStore.getState().lrCompareTrackId).toBe(t1.id)
    useDawStore.getState().newProject()
    expect(useDawStore.getState().lrCompareTrackId).toBeNull()
  })

  it('supports 0ms hard-tune glide and applies preset patches as one atomic Undo/Redo step', () => {
    const trackId = useDawStore.getState().project.tracks[0].id
    const pastBefore = useDawStore.getState().past.length

    // Negative glideMs clamps to 0 (not 10)
    useDawStore.getState().updateTrackPitch(trackId, { glideMs: -5 })
    expect(useDawStore.getState().project.tracks[0].pitch.glideMs).toBe(0)

    // Apply HARD preset patch atomically
    useDawStore.getState().updateTrackPitch(trackId, {
      enabled: true,
      bypassed: false,
      strength: 1.0,
      glideMs: 0,
      vibratoPreserve: 0,
      addVibratoDepthCents: 0,
    })
    const hardPitch = useDawStore.getState().project.tracks[0].pitch
    expect(hardPitch.strength).toBe(1)
    expect(hardPitch.glideMs).toBe(0)
    expect(hardPitch.vibratoPreserve).toBe(0)
    expect(hardPitch.addVibratoDepthCents).toBe(0)
    expect(useDawStore.getState().past).toHaveLength(pastBefore + 2)

    // Single Undo reverts the entire HARD preset atomically
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[0].pitch.strength).toBe(0.55)
    expect(useDawStore.getState().project.tracks[0].pitch.vibratoPreserve).toBe(0.7)
  })

  it('appends multi-stem imports in one atomic Undo step with Pitch OFF and selects the vocal stem', () => {
    const initialCount = useDawStore.getState().project.tracks.length
    const pastBefore = useDawStore.getState().past.length

    const created = useDawStore.getState().addImportedTracks([
      {
        asset: {
          id: 'stem-vox-0001',
          name: 'MySong_Vocals.mp3',
          sampleRate: 48000,
          numberOfChannels: 2,
          duration: 12.5,
          sourceKind: 'imported',
        },
      },
      {
        asset: {
          id: 'stem-inst-0002',
          name: 'MySong_(No_Vocals).mp3',
          sampleRate: 48000,
          numberOfChannels: 2,
          duration: 12.5,
          sourceKind: 'imported',
        },
      },
    ])

    expect(created).toHaveLength(2)
    expect(created[0].kind).toBe('vocal')
    expect(created[1].kind).toBe('backing')

    const state = useDawStore.getState()
    // Existing starter tracks are untouched; stems are appended
    expect(state.project.tracks).toHaveLength(initialCount + 2)
    expect(state.past).toHaveLength(pastBefore + 1)

    const vocalTrack = state.project.tracks[initialCount]
    const backingTrack = state.project.tracks[initialCount + 1]
    expect(vocalTrack.kind).toBe('vocal')
    expect(backingTrack.kind).toBe('backing')
    // Pitch Correction stays OFF by default until user enables it
    expect(vocalTrack.pitch.enabled).toBe(false)
    expect(backingTrack.pitch.enabled).toBe(false)
    // Auto-selects the detected vocal track & clip
    expect(state.selectedTrackId).toBe(vocalTrack.id)
    expect(state.selectedClipId).toBe(created[0].clipId)

    // Manual track-kind toggle is undoable without mutating pitch.enabled
    useDawStore.getState().setTrackKind(backingTrack.id, 'vocal')
    expect(useDawStore.getState().project.tracks[initialCount + 1].kind).toBe('vocal')
    expect(useDawStore.getState().project.tracks[initialCount + 1].pitch.enabled).toBe(false)

    // Undo reverts track-kind toggle
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks[initialCount + 1].kind).toBe('backing')

    // Second Undo reverts the entire multi-stem import atomically
    expect(useDawStore.getState().undo()).toBe(true)
    expect(useDawStore.getState().project.tracks).toHaveLength(initialCount)
    expect(useDawStore.getState().project.assets['stem-vox-0001']).toBeUndefined()
    expect(useDawStore.getState().project.assets['stem-inst-0002']).toBeUndefined()
  })

  it('manages Tools menu and Live Tuner UI state cleanly without dirtying project or undo history', () => {
    const before = useDawStore.getState()
    expect(before.isToolsMenuOpen).toBe(false)
    expect(before.isTunerOpen).toBe(false)
    expect(before.tunerScaleMode).toBe('chromatic')
    expect(before.tunerFeel).toBe('fast')
    expect(before.tunerRefA4Hz).toBe(440)

    // Opening Tools menu closes MicPopover and vice versa
    useDawStore.getState().setMicPopoverOpen(true)
    expect(useDawStore.getState().isMicPopoverOpen).toBe(true)
    useDawStore.getState().setToolsMenuOpen(true)
    expect(useDawStore.getState().isToolsMenuOpen).toBe(true)
    expect(useDawStore.getState().isMicPopoverOpen).toBe(false)
    useDawStore.getState().setMicPopoverOpen(true)
    expect(useDawStore.getState().isMicPopoverOpen).toBe(true)
    expect(useDawStore.getState().isToolsMenuOpen).toBe(false)

    // Toggling tuner and changing scale/feel/A4 calibration stay strictly non-undoable
    useDawStore.getState().toggleTunerOpen()
    expect(useDawStore.getState().isTunerOpen).toBe(true)
    useDawStore.getState().setTunerScaleMode('key')
    useDawStore.getState().setTunerFeel('smooth')
    useDawStore.getState().setTunerRefA4Hz(442)
    expect(useDawStore.getState().tunerScaleMode).toBe('key')
    expect(useDawStore.getState().tunerFeel).toBe('smooth')
    expect(useDawStore.getState().tunerRefA4Hz).toBe(442)

    // Out-of-bounds A4 calibration clamps cleanly to [432, 448]
    useDawStore.getState().setTunerRefA4Hz(500)
    expect(useDawStore.getState().tunerRefA4Hz).toBe(448)
    useDawStore.getState().setTunerRefA4Hz(400)
    expect(useDawStore.getState().tunerRefA4Hz).toBe(432)

    // Undo history and dirty flag remain untouched
    expect(useDawStore.getState().past).toHaveLength(0)
    expect(useDawStore.getState().future).toHaveLength(0)
    expect(useDawStore.getState().isDirty).toBe(false)

    // Reset back to defaults for cleanliness
    useDawStore.getState().setTunerOpen(false)
    useDawStore.getState().setTunerScaleMode('chromatic')
    useDawStore.getState().setTunerFeel('fast')
    useDawStore.getState().setTunerRefA4Hz(440)
  })
})



