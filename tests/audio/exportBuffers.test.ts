import { describe, expect, it } from 'vitest'
import { AudioBufferPool } from '../../src/audio/audioBufferPool'
import { ExportBuffers } from '../../src/audio/exportBuffers'
import { getEffectivePitchParams, hashPitchSettings } from '../../src/shared/musicTheory'
import { validateProjectAudio } from '../../src/shared/projectAudio'
import { createInitialProject } from '../../src/store/dawStore'

function fixture() {
  const project = createInitialProject()
  const track = project.tracks[0]
  track.pitch.enabled = true
  track.pitch.strength = 1
  track.pitch.bypassed = false
  const pool = new AudioBufferPool()
  const clips = ['one', 'two'].map((assetId, timelineStart) => {
    project.assets[assetId] = {
      id: assetId, name: assetId, duration: 1, numberOfChannels: 1,
      sampleRate: 48000, sourceKind: 'recorded' as const,
    }
    pool.setDryBuffer(assetId, { sampleRate: 48000, duration: 1 } as AudioBuffer)
    return { assetId, name: assetId, id: assetId, timelineStart, duration: 1, trimStart: 0 }
  })
  track.clips = clips
  const hash = hashPitchSettings(getEffectivePitchParams(project, track, 'one'))
  return { project, track, clips, pool, hash }
}

describe('export source integrity', () => {
  it('pins cached and newly completed renders across playback eviction', async () => {
    const { project, clips, pool, hash } = fixture()
    const first = { sampleRate: 48000, length: 40_000_000, numberOfChannels: 1 } as AudioBuffer
    const second = { ...first } as AudioBuffer
    pool.setRenderedBuffer('one', 48000, hash, first)
    const buffers = new ExportBuffers(project, pool)
    buffers.capture('two', hash, second)
    pool.setRenderedBuffer('two', 48000, hash, second)
    expect(pool.getRenderedBuffer('one', 48000, hash)).toBeNull()
    await buffers.wait(() => false)
    expect(buffers.resolve(clips[0])).toBe(first)
    expect(buffers.resolve(clips[1])).toBe(second)
  })

  it('rejects wrong hashes, worker failures and timeouts instead of bouncing dry audio', async () => {
    const { project, pool } = fixture()
    const buffers = new ExportBuffers(project, pool)
    buffers.capture('one', 'old', pool.getDryBuffer('one')!)
    await expect(buffers.wait(() => true, 0)).rejects.toThrow(/timed out/i)
    const failed = new ExportBuffers(project, pool)
    failed.fail('worker error', 'two')
    await expect(failed.wait(() => false)).rejects.toThrow(/two.*worker error/)
    await expect(new ExportBuffers(project, pool).wait(() => false)).rejects.toThrow(/unavailable/)
  })

  it('identifies the track and clip for missing audio and ignores muted tracks on export', () => {
    const { project, track } = fixture()
    const empty = new AudioBufferPool()
    expect(() => new ExportBuffers(project, empty)).toThrow(/LEAD VOCAL.*one/)
    track.muted = true
    expect(() => new ExportBuffers(project, empty)).not.toThrow()
    expect(() => validateProjectAudio(project, new Map())).toThrow(/LEAD VOCAL.*one/)
  })

  it('rejects undeclared assets, impossible trims and invalid durations before loading', () => {
    const { project, clips } = fixture()
    const sources = new Map(clips.map((c) => [c.assetId, { duration: 1 }]))
    validateProjectAudio(project, sources)
    clips[0].trimStart = 1
    expect(() => validateProjectAudio(project, sources)).toThrow(/trim/)
    clips[0].trimStart = 0
    clips[0].duration = 0
    expect(() => validateProjectAudio(project, sources)).toThrow(/duration/)
    clips[0].duration = 1
    delete project.assets.one
    expect(() => validateProjectAudio(project, sources)).toThrow(/missing/)
  })
})
