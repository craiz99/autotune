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
})
