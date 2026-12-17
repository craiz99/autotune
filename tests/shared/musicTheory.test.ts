import { describe, expect, it } from 'vitest'
import {
  buildScaleMask,
  canonicalizeNoteOverrides,
  clamp,
  clampTunerRefA4Hz,
  ensureNonEmptyMask,
  evaluateTunerPitch,
  findNearestAllowedMidi,
  getActivePitchPreset,
  getEffectiveNoteMask,
  getEffectivePitchParams,
  getScaleLabel,
  hashPitchSettings,
  hzToMidi,
  hzToMidiWithRef,
  isDryPitchHash,
  isPitchProcessingActive,
  midiToHz,
  midiToNoteName,
  PITCH_PRESETS,
  resolveTunerTraceSeries,
  SCALE_DEFINITIONS,
} from '@shared/musicTheory'
import { createDefaultPitchSettings, type EffectivePitchParams } from '@shared/types'

describe('musicTheory', () => {
  it('converts MIDI <-> Hz accurately across vocal range', () => {
    expect(midiToHz(69)).toBeCloseTo(440, 6)
    expect(midiToHz(60)).toBeCloseTo(261.625565, 4)
    expect(hzToMidi(440)).toBeCloseTo(69, 6)
    expect(hzToMidi(220)).toBeCloseTo(57, 6)
    expect(hzToMidi(880)).toBeCloseTo(81, 6)
    expect(Number.isNaN(hzToMidi(0))).toBe(true)
    expect(Number.isNaN(hzToMidi(-100))).toBe(true)
  })

  it('formats MIDI note names accurately', () => {
    expect(midiToNoteName(60)).toBe('C4')
    expect(midiToNoteName(69)).toBe('A4')
    expect(midiToNoteName(57)).toBe('A3')
    expect(midiToNoteName(61)).toBe('C#4')
    expect(midiToNoteName(Number.NaN)).toBe('--')
  })

  it('builds accurate scale masks for all supported scales and keys', () => {
    // C Major: C, D, E, F, G, A, B
    expect(buildScaleMask(0, 'major')).toEqual([
      true, false, true, false, true, true, false, true, false, true, false, true,
    ])
    // A Natural Minor (root 9): A, B, C, D, E, F, G (same pitch classes as C major)
    expect(buildScaleMask(9, 'naturalMinor')).toEqual(buildScaleMask(0, 'major'))
    // C Major Pentatonic: C, D, E, G, A
    expect(buildScaleMask(0, 'majorPentatonic')).toEqual([
      true, false, true, false, true, false, false, true, false, true, false, false,
    ])
    for (const def of SCALE_DEFINITIONS) {
      const mask = buildScaleMask(3, def.id)
      expect(mask.filter(Boolean).length).toBe(def.intervals.length)
      expect(getScaleLabel(def.id)).toBe(def.label)
    }
  })

  it('guarantees non-empty note mask even when custom mask is all false or invalid', () => {
    const allFalse = new Array<boolean>(12).fill(false)
    expect(ensureNonEmptyMask(allFalse).every(Boolean)).toBe(true)
    expect(ensureNonEmptyMask(undefined).every(Boolean)).toBe(true)
    expect(ensureNonEmptyMask([true, false]).every(Boolean)).toBe(true)
  })

  it('computes effective note mask for chromatic, scale (project & override), and custom modes', () => {
    const pitch = createDefaultPitchSettings('vocal')
    pitch.mode = 'chromatic'
    expect(getEffectiveNoteMask(0, 'major', pitch).every(Boolean)).toBe(true)

    pitch.mode = 'scale'
    pitch.useProjectKey = true
    expect(getEffectiveNoteMask(2, 'dorian', pitch)).toEqual(buildScaleMask(2, 'dorian'))

    pitch.useProjectKey = false
    pitch.overrideKey = 7
    pitch.overrideScale = 'minorPentatonic'
    expect(getEffectiveNoteMask(0, 'major', pitch)).toEqual(buildScaleMask(7, 'minorPentatonic'))

    pitch.mode = 'custom'
    pitch.customNotes = new Array<boolean>(12).fill(false)
    expect(getEffectiveNoteMask(0, 'major', pitch).every(Boolean)).toBe(true)
  })

  it('finds nearest allowed MIDI note with ±15c hysteresis', () => {
    const cMajor = buildScaleMask(0, 'major') // C=60, D=62, E=64
    // Without prevTarget: 60.4 -> C4 (60), 61.1 -> D4 (62)
    expect(findNearestAllowedMidi(60.4, cMajor)).toBe(60)
    expect(findNearestAllowedMidi(61.1, cMajor)).toBe(62)

    // Midpoint between C4 (60) and D4 (62) is 61.0.
    // With prevTarget=60 and 15c hysteresis:
    // at 61.05: bestDist(62)=0.95, prevDist(60)=1.05 -> diff = 0.10 < 0.15 => stays on 60!
    expect(findNearestAllowedMidi(61.05, cMajor, 60, 15)).toBe(60)
    // at 61.20: bestDist(62)=0.80, prevDist(60)=1.20 -> diff = 0.40 > 0.15 => switches to 62!
    expect(findNearestAllowedMidi(61.2, cMajor, 60, 15)).toBe(62)
  })

  it('evaluates isPitchProcessingActive, isDryPitchHash, and dry:<maskBits> hashes', () => {
    const cMajor = buildScaleMask(0, 'major')
    const dMinor = buildScaleMask(2, 'naturalMinor')
    const base: EffectivePitchParams = {
      enabled: true,
      bypassed: false,
      noteMask: cMajor,
      strength: 0,
      glideMs: 80,
      vibratoPreserve: 0.7,
      addVibratoDepthCents: 0,
      addVibratoRateHz: 5.5,
      addVibratoOnsetMs: 220,
    }
    expect(isPitchProcessingActive(base)).toBe(false)
    const dryCMaj = hashPitchSettings(base)
    expect(dryCMaj).toBe('dry:101011010101')
    expect(isDryPitchHash(dryCMaj)).toBe(true)
    expect(isDryPitchHash('dry')).toBe(true)

    // Changing Key/Scale while dry produces a distinct dry:<maskBits> hash so target blocks refresh
    const dryDMin = hashPitchSettings({ ...base, noteMask: dMinor })
    expect(isDryPitchHash(dryDMin)).toBe(true)
    expect(dryDMin).not.toBe(dryCMaj)

    // Added vibrato alone activates pitch processing even when strength === 0
    const vibOnly: EffectivePitchParams = { ...base, addVibratoDepthCents: 30 }
    expect(isPitchProcessingActive(vibOnly)).toBe(true)
    const h1 = hashPitchSettings(vibOnly)
    expect(isDryPitchHash(h1)).toBe(false)

    // Changing any of the 3 added vibrato parameters produces a distinct cache hash
    expect(hashPitchSettings({ ...vibOnly, addVibratoDepthCents: 35 })).not.toBe(h1)
    expect(hashPitchSettings({ ...vibOnly, addVibratoRateHz: 6.0 })).not.toBe(h1)
    expect(hashPitchSettings({ ...vibOnly, addVibratoOnsetMs: 180 })).not.toBe(h1)

    // Manual noteOverrides alone activate pitch processing even when strength === 0 & addVibratoDepthCents === 0
    const overrideOnly: EffectivePitchParams = {
      ...base,
      noteOverrides: [{ startSec: 0.2, endSec: 0.6, targetMidi: 67 }],
    }
    expect(isPitchProcessingActive(overrideOnly)).toBe(true)
    expect(isDryPitchHash(hashPitchSettings(overrideOnly))).toBe(false)

    // Bypassed or disabled returns dry:<maskBits> (plus :<ovPart> if overrides exist) so contour updates on Reset/Undo
    expect(isPitchProcessingActive({ ...overrideOnly, bypassed: true })).toBe(false)
    expect(isPitchProcessingActive({ ...overrideOnly, enabled: false })).toBe(false)
    expect(hashPitchSettings({ ...vibOnly, bypassed: true })).toBe('dry:101011010101')
    expect(hashPitchSettings({ ...vibOnly, enabled: false })).toBe('dry:101011010101')
    const bypassedWithOv = hashPitchSettings({ ...overrideOnly, bypassed: true })
    expect(bypassedWithOv).toBe('dry:101011010101:200-600=67')
    expect(isDryPitchHash(bypassedWithOv)).toBe(true)
    expect(bypassedWithOv).not.toBe(hashPitchSettings({ ...base, bypassed: true }))
  })

  it('canonicalizes noteOverrides deterministically in hashPitchSettings and getEffectivePitchParams', () => {
    const base: EffectivePitchParams = {
      enabled: true,
      bypassed: false,
      noteMask: buildScaleMask(0, 'major'),
      strength: 0.55,
      glideMs: 80,
      vibratoPreserve: 0.7,
      addVibratoDepthCents: 0,
      addVibratoRateHz: 5.5,
      addVibratoOnsetMs: 220,
    }

    // Unsorted order + sub-millisecond float jitter + fractional targetMidi canonicalize identically
    const hOrdered = hashPitchSettings({
      ...base,
      noteOverrides: [
        { startSec: 0.1, endSec: 0.4, targetMidi: 64 },
        { startSec: 0.5, endSec: 0.9, targetMidi: 67 },
      ],
    })
    const hShuffled = hashPitchSettings({
      ...base,
      noteOverrides: [
        { startSec: 0.5002, endSec: 0.8998, targetMidi: 67.2 },
        { startSec: 0.0999, endSec: 0.4001, targetMidi: 63.9 },
      ],
    })
    expect(hShuffled).toBe(hOrdered)

    // Changing a targetMidi or interval changes the hash
    const hDiff = hashPitchSettings({
      ...base,
      noteOverrides: [
        { startSec: 0.1, endSec: 0.4, targetMidi: 65 },
        { startSec: 0.5, endSec: 0.9, targetMidi: 67 },
      ],
    })
    expect(hDiff).not.toBe(hOrdered)

    // canonicalizeNoteOverrides filters invalid intervals, clamps MIDI [24..108], and resolves overlaps
    const canonical = canonicalizeNoteOverrides([
      { startSec: 0.5, endSec: 0.5, targetMidi: 60 }, // zero-length -> dropped
      { startSec: Number.NaN, endSec: 0.8, targetMidi: 60 }, // invalid -> dropped
      { startSec: 0.1, endSec: 0.4, targetMidi: 15 }, // clamped to 24
      { startSec: 0.2, endSec: 0.5, targetMidi: 120 }, // overlaps previous -> replaces & clamped to 108
    ])
    expect(canonical).toEqual([{ startSec: 0.2, endSec: 0.5, targetMidi: 108 }])

    // getEffectivePitchParams pulls asset-scoped canonicalized overrides
    const pitch = createDefaultPitchSettings('vocal')
    const track = {
      pitch,
      noteOverrides: {
        'asset-a': [{ startSec: 0.5, endSec: 0.9, targetMidi: 67 }],
        'asset-b': [{ startSec: 0.1, endSec: 0.3, targetMidi: 62 }],
      },
    }
    const effA = getEffectivePitchParams({ projectKey: 0, projectScale: 'major' }, track, 'asset-a')
    const effB = getEffectivePitchParams({ projectKey: 0, projectScale: 'major' }, track, 'asset-b')
    const effNone = getEffectivePitchParams({ projectKey: 0, projectScale: 'major' }, track)
    expect(effA.noteOverrides).toEqual([{ startSec: 0.5, endSec: 0.9, targetMidi: 67 }])
    expect(effB.noteOverrides).toEqual([{ startSec: 0.1, endSec: 0.3, targetMidi: 62 }])
    expect(effNone.noteOverrides).toEqual([])
  })

  it('clamps out-of-range pitch params cleanly in getEffectivePitchParams', () => {
    const pitch = createDefaultPitchSettings('vocal')
    pitch.strength = 2.5
    pitch.glideMs = -5
    pitch.vibratoPreserve = -0.3
    pitch.addVibratoDepthCents = 120
    pitch.addVibratoRateHz = 12
    pitch.addVibratoOnsetMs = 900

    const eff = getEffectivePitchParams({ projectKey: 0, projectScale: 'major' }, { pitch })
    expect(eff.strength).toBe(1)
    expect(eff.glideMs).toBe(0)
    expect(eff.vibratoPreserve).toBe(0)
    expect(eff.addVibratoDepthCents).toBe(80)
    expect(eff.addVibratoRateHz).toBe(7.5)
    expect(eff.addVibratoOnsetMs).toBe(500)
    expect(clamp(Number.NaN, 0, 10)).toBe(0)
  })

  it('matches SUBTLE / NATURAL / HARD pitch presets accurately via getActivePitchPreset', () => {
    expect(PITCH_PRESETS.map((p) => p.id)).toEqual(['subtle', 'natural', 'hard'])

    const pitch = createDefaultPitchSettings('vocal')
    // Default new vocal track is 55% strength (not an exact preset)
    expect(getActivePitchPreset(pitch)).toBeNull()

    // SUBTLE preserves any addVibratoDepthCents
    expect(
      getActivePitchPreset({
        strength: 0.35,
        glideMs: 140,
        vibratoPreserve: 0.85,
        addVibratoDepthCents: 25,
      }),
    ).toBe('subtle')

    // NATURAL preserves any addVibratoDepthCents
    expect(
      getActivePitchPreset({
        strength: 0.6,
        glideMs: 80,
        vibratoPreserve: 0.7,
        addVibratoDepthCents: 25,
      }),
    ).toBe('natural')

    // HARD requires addVibratoDepthCents === 0 for unmistakable flat robotic tuning
    expect(
      getActivePitchPreset({
        strength: 1.0,
        glideMs: 0,
        vibratoPreserve: 0,
        addVibratoDepthCents: 0,
      }),
    ).toBe('hard')
    expect(
      getActivePitchPreset({
        strength: 1.0,
        glideMs: 0,
        vibratoPreserve: 0,
        addVibratoDepthCents: 25,
      }),
    ).toBeNull()
  })

  it('evaluates live tuner pitch accurately for A4 calibration, Chromatic vs Key modes, and ±8¢ in-tune lock', () => {
    expect(clampTunerRefA4Hz(440)).toBe(440)
    expect(clampTunerRefA4Hz(420)).toBe(432)
    expect(clampTunerRefA4Hz(460)).toBe(448)
    expect(hzToMidiWithRef(432, 432)).toBeCloseTo(69, 6)
    expect(hzToMidiWithRef(442, 442)).toBeCloseTo(69, 6)
    expect(Number.isNaN(hzToMidiWithRef(0, 440))).toBe(true)

    // In-tune within ±8¢: A4 +5¢
    const inTune = evaluateTunerPitch(midiToHz(69.05), {
      refA4Hz: 440,
      scaleMode: 'chromatic',
      projectKey: 0,
      projectScale: 'major',
    })
    expect(inTune).not.toBeNull()
    expect(inTune?.targetNoteName).toBe('A4')
    expect(inTune?.cents).toBeCloseTo(5, 1)
    expect(inTune?.status).toBe('in-tune')
    expect(inTune?.inProjectKey).toBe(true)

    // Flat C4 −45¢ in C Major
    const flatC4 = evaluateTunerPitch(midiToHz(59.55), {
      refA4Hz: 440,
      scaleMode: 'chromatic',
      projectKey: 0,
      projectScale: 'major',
    })
    expect(flatC4?.targetNoteName).toBe('C4')
    expect(flatC4?.cents).toBeCloseTo(-45, 1)
    expect(flatC4?.status).toBe('flat')
    expect(flatC4?.inProjectKey).toBe(true)

    // Out-of-key C#4 +16¢ in Chromatic vs Project Key (C Major)
    const sharpCSharpChr = evaluateTunerPitch(midiToHz(61.16), {
      refA4Hz: 440,
      scaleMode: 'chromatic',
      projectKey: 0,
      projectScale: 'major',
    })
    expect(sharpCSharpChr?.targetNoteName).toBe('C#4')
    expect(sharpCSharpChr?.inProjectKey).toBe(false)
    expect(sharpCSharpChr?.status).toBe('sharp')
    expect(sharpCSharpChr?.cents).toBeCloseTo(16, 1)

    // Same pitch in Project Key (C Major) targets D4 (62) at −84¢ flat
    const sharpCSharpKey = evaluateTunerPitch(midiToHz(61.16), {
      refA4Hz: 440,
      scaleMode: 'key',
      projectKey: 0,
      projectScale: 'major',
    })
    expect(sharpCSharpKey?.targetNoteName).toBe('D4')
    expect(sharpCSharpKey?.cents).toBeCloseTo(-84, 1)
    expect(sharpCSharpKey?.status).toBe('flat')
    expect(sharpCSharpKey?.inProjectKey).toBe(false)
  })

  it('keeps both in-tune segments centered across an A4 -> B4 note change and trailing breath', () => {
    const samples = [
      // In-tune A4 (MIDI 69)
      { ts: 100, hz: midiToHz(69), voiced: true },
      { ts: 120, hz: midiToHz(69.02), voiced: true },
      { ts: 140, hz: midiToHz(68.98), voiced: true },
      // Switch directly to in-tune B4 (MIDI 71)
      { ts: 160, hz: midiToHz(71), voiced: true },
      { ts: 180, hz: midiToHz(71.03), voiced: true },
      // Breath pause (unvoiced)
      { ts: 200, hz: 0, voiced: false },
    ]

    for (const scaleMode of ['chromatic', 'key'] as const) {
      const points = resolveTunerTraceSeries(samples, {
        refA4Hz: 440,
        scaleMode,
        projectKey: 0, // C Major contains both A and B
        projectScale: 'major',
      })

      expect(points).toHaveLength(6)
      // Earlier A4 points stay centered around 0¢ (NOT shifted to −200¢ when B4 arrives!)
      expect(points[0].targetMidi).toBe(69)
      expect(Math.abs(points[0].cents)).toBeLessThan(1)
      expect(points[0].status).toBe('in-tune')
      expect(points[1].targetMidi).toBe(69)
      expect(points[1].connectedToPrev).toBe(true)
      expect(Math.abs(points[1].cents)).toBeLessThan(3)
      expect(points[2].targetMidi).toBe(69)
      expect(points[2].connectedToPrev).toBe(true)
      expect(Math.abs(points[2].cents)).toBeLessThan(3)

      // B4 segment starts cleanly disconnected from A4 and also stays centered around 0¢
      expect(points[3].targetMidi).toBe(71)
      expect(points[3].connectedToPrev).toBe(false)
      expect(Math.abs(points[3].cents)).toBeLessThan(1)
      expect(points[3].status).toBe('in-tune')
      expect(points[4].targetMidi).toBe(71)
      expect(points[4].connectedToPrev).toBe(true)
      expect(Math.abs(points[4].cents)).toBeLessThan(4)
      expect(points[4].status).toBe('in-tune')

      // Trailing unvoiced breath leaves earlier resolved points untouched
      expect(points[5].voiced).toBe(false)
    }
  })
})


