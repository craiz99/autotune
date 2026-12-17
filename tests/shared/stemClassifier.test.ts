import { describe, expect, it } from 'vitest'
import {
  classifyStemFilename,
  formatStemTrackName,
  sortStemImportBatch,
} from '../../src/shared/stemClassifier'
import {
  ALLOWED_EXTERNAL_URLS,
  isAllowedExternalUrl,
  RECOMMENDED_STEM_TOOLS,
} from '../../src/shared/stemTools'

describe('stemClassifier', () => {
  it('classifies vocal stems from UVR5, Demucs, BandLab, Moises, and LALAL.AI conventions', () => {
    expect(classifyStemFilename('vocals.mp3')).toBe('vocal')
    expect(classifyStemFilename('MySong_(Vocals)_UVR_MDXNET.wav')).toBe('vocal')
    expect(classifyStemFilename('track-01_lead_vox.mp3')).toBe('vocal')
    expect(classifyStemFilename('SongName_Acapella.m4a')).toBe('vocal')
    expect(classifyStemFilename('ChorusHarmony.wav')).toBe('vocal')
    expect(classifyStemFilename('song_backing_vocals.mp3')).toBe('vocal')
    expect(classifyStemFilename('track_BGV.wav')).toBe('vocal')
    expect(classifyStemFilename('LeadVocals.mp3')).toBe('vocal')
  })

  it('classifies negated-vocal and instrumental stems strictly as backing', () => {
    expect(classifyStemFilename('song (No Vocals).mp3')).toBe('backing')
    expect(classifyStemFilename('my_track_no_vocals.wav')).toBe('backing')
    expect(classifyStemFilename('TrackNoVocals.mp3')).toBe('backing')
    expect(classifyStemFilename('song_without_vocals.mp3')).toBe('backing')
    expect(classifyStemFilename('song-minus-vox.wav')).toBe('backing')
    expect(classifyStemFilename('MySong_(Instrumental)_UVR.mp3')).toBe('backing')
    expect(classifyStemFilename('track_inst.mp3')).toBe('backing')
    expect(classifyStemFilename('drums.wav')).toBe('backing')
    expect(classifyStemFilename('bass.mp3')).toBe('backing')
    expect(classifyStemFilename('other.mp3')).toBe('backing')
    expect(classifyStemFilename('piano_accompaniment.wav')).toBe('backing')
    expect(classifyStemFilename('karaoke_mix.mp3')).toBe('backing')
  })

  it('defaults unrecognized filenames to backing', () => {
    expect(classifyStemFilename('track_01.mp3')).toBe('backing')
    expect(classifyStemFilename('demo_mix_final.wav')).toBe('backing')
    expect(classifyStemFilename('')).toBe('backing')
  })

  it('orders multi-stem batches with vocal tracks first while preserving relative order', () => {
    const items = [
      { name: 'drums.mp3', kind: 'backing' as const },
      { name: 'lead_vocals.mp3', kind: 'vocal' as const },
      { name: 'bass.mp3', kind: 'backing' as const },
      { name: 'harmony_vox.mp3', kind: 'vocal' as const },
    ]
    const sorted = sortStemImportBatch(items)
    expect(sorted.map((x) => x.name)).toEqual([
      'lead_vocals.mp3',
      'harmony_vox.mp3',
      'drums.mp3',
      'bass.mp3',
    ])
  })

  it('formats clean uppercase track names without file extension', () => {
    expect(formatStemTrackName('my_song_vocals.mp3', 'vocal')).toBe('MY SONG VOCALS')
    expect(formatStemTrackName('path/to/song_inst.wav', 'backing')).toBe('SONG INST')
    expect(formatStemTrackName('.mp3', 'vocal')).toBe('VOCAL')
    expect(formatStemTrackName('', 'backing')).toBe('BACKING')
  })
})

describe('stemTools external URL allowlist', () => {
  it('allows every curated HTTPS stem splitter URL', () => {
    expect(RECOMMENDED_STEM_TOOLS.length).toBeGreaterThanOrEqual(4)
    for (const tool of RECOMMENDED_STEM_TOOLS) {
      expect(tool.url.startsWith('https://')).toBe(true)
      expect(ALLOWED_EXTERNAL_URLS.has(tool.url)).toBe(true)
      expect(isAllowedExternalUrl(tool.url)).toBe(true)
    }
  })

  it('rejects arbitrary, malformed, or non-HTTPS URLs', () => {
    expect(isAllowedExternalUrl('https://evil.example.com/')).toBe(false)
    expect(isAllowedExternalUrl('http://moises.ai/')).toBe(false)
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedExternalUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedExternalUrl('https://moises.ai/extra-path')).toBe(false)
    expect(isAllowedExternalUrl('')).toBe(false)
  })
})
