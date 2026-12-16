import { describe, expect, it } from 'vitest'
import { computeBilateralSlowMidi, segmentBaseNotes } from '@dsp/noteSegmentation'
import { computePitchContourDetailed } from '@dsp/pitchContour'
import { analyzeAudio } from '@dsp/pitchPipeline'
import { buildScaleMask } from '@shared/musicTheory'
import type { EffectivePitchParams, PitchAnalysisResult } from '@shared/types'
import {
  concatFloat32,
  synthLegatoStep,
  synthSteadyVowel,
  synthVibratoVowel,
} from '../helpers/synthVocal'

function makeParams(overrides: Partial<EffectivePitchParams> = {}): EffectivePitchParams {
  return {
    enabled: true,
    bypassed: false,
    noteMask: buildScaleMask(0, 'major'),
    strength: 0.55,
    glideMs: 80,
    vibratoPreserve: 0.7,
    addVibratoDepthCents: 0,
    addVibratoRateHz: 5.5,
    addVibratoOnsetMs: 220,
    ...overrides,
  }
}

function makeSyntheticAnalysis(
  midiFrames: number[],
  fs = 48000,
  hopSamples = 240,
): PitchAnalysisResult {
  const n = midiFrames.length
  const frameCentersSec = new Float32Array(n)
  const rawMidi = new Float32Array(n)
  const voiced = new Uint8Array(n)
  const voicingConfidence = new Float32Array(n)
  const rms = new Float32Array(n)

  const voicedSegments: PitchAnalysisResult['voicedSegments'] = []
  let segStart = -1

  for (let i = 0; i < n; i++) {
    frameCentersSec[i] = (i * hopSamples + 512) / fs
    const m = midiFrames[i]
    if (Number.isFinite(m)) {
      rawMidi[i] = m
      voiced[i] = 1
      voicingConfidence[i] = 0.99
      rms[i] = 0.3
      if (segStart < 0) segStart = i
    } else {
      rawMidi[i] = Number.NaN
      voiced[i] = 0
      voicingConfidence[i] = 0
      rms[i] = 0
      if (segStart >= 0) {
        voicedSegments.push({
          startFrame: segStart,
          endFrame: i - 1,
          startSample: segStart * hopSamples,
          endSample: i * hopSamples,
        })
        segStart = -1
      }
    }
  }
  if (segStart >= 0) {
    voicedSegments.push({
      startFrame: segStart,
      endFrame: n - 1,
      startSample: segStart * hopSamples,
      endSample: n * hopSamples,
    })
  }

  return {
    sampleRate: fs,
    hopSamples,
    windowSamples: 1024,
    frameCentersSec,
    rawMidi,
    voiced,
    voicingConfidence,
    rms,
    analysisMarks: new Float64Array(0),
    voicedSegments,
  }
}

describe('noteSegmentation', () => {
  it('produces 100% scale-independent baseNotes across C Major, D Minor, and Custom masks', () => {
    const fs = 48000
    // 3-note legato vocal phrase: E4 (64) -> F#4 (66) -> A4 (69)
    const n1 = synthLegatoStep(64, 66, 0.4, 0.8, fs, 15, 'a')
    const n2 = synthSteadyVowel(69, 0.4, fs, 'a')
    const dry = concatFloat32(n1, n2)
    const analysis = analyzeAudio([dry], fs)

    expect(analysis.slowMidi).toBeDefined()
    expect(analysis.baseNotes).toBeDefined()
    expect(analysis.baseNotes!.length).toBeGreaterThanOrEqual(3)

    const cMajor = buildScaleMask(0, 'major')
    const dMinor = buildScaleMask(2, 'naturalMinor')
    const customMask = [true, false, false, false, true, false, false, true, false, false, false, false] // C, E, G

    const contourCMaj = computePitchContourDetailed(analysis, makeParams({ noteMask: cMajor }))
    const contourDMin = computePitchContourDetailed(analysis, makeParams({ noteMask: dMinor }))
    const contourCustom = computePitchContourDetailed(analysis, makeParams({ noteMask: customMask }))
    const contourDry = computePitchContourDetailed(
      analysis,
      makeParams({ noteMask: cMajor, strength: 0, addVibratoDepthCents: 0 }),
    )

    const stripTargets = (notes: typeof contourCMaj.detectedNotes) =>
      notes.map(({ startFrame, endFrame, startSec, endSec, meanRawMidi, meanSlowMidi }) => ({
        startFrame,
        endFrame,
        startSec,
        endSec,
        meanRawMidi,
        meanSlowMidi,
      }))

    // Base note boundaries and acoustic means are bit-identical regardless of Key/Scale or dry/active state
    expect(stripTargets(contourCMaj.detectedNotes)).toEqual(stripTargets(contourDMin.detectedNotes))
    expect(stripTargets(contourCMaj.detectedNotes)).toEqual(stripTargets(contourCustom.detectedNotes))
    expect(stripTargets(contourCMaj.detectedNotes)).toEqual(stripTargets(contourDry.detectedNotes))

    // Auto targets still reflect the active scale (e.g. F#4=66 snaps to G4=67 in C Major vs F4=65 or G4=67, and in C-E-G custom mask snaps to G4=67)
    const fSharpCMaj = contourCMaj.detectedNotes.find((n) => Math.abs(n.meanSlowMidi - 66) < 0.4)
    const aNoteCustom = contourCustom.detectedNotes.find((n) => Math.abs(n.meanSlowMidi - 69) < 0.4)
    expect(fSharpCMaj).toBeDefined()
    expect(aNoteCustom).toBeDefined()
    expect(aNoteCustom!.autoTargetMidi).toBe(67) // G4 is nearest in C-E-G triad to A4 (69)
  })

  it('splits multi-note legato steps cleanly without false-splitting vibrato', () => {
    const fs = 48000
    // 1. Legato +2 st step C4 (60) -> D4 (62)
    const legato2 = synthLegatoStep(60, 62, 0.5, 1.0, fs, 15, 'a')
    const analysis2 = analyzeAudio([legato2], fs)
    const notes2 = analysis2.baseNotes!
    expect(notes2.length).toBe(2)
    expect(notes2[0].meanSlowMidi).toBeCloseTo(60, 0)
    expect(notes2[1].meanSlowMidi).toBeCloseTo(62, 0)
    expect(Math.abs(notes2[0].endSec - 0.5)).toBeLessThan(0.05)

    // 2. Single vibrato vowel (±45c @ 5.5 Hz around C4 + 30c) must remain 1 single note
    const vib = synthVibratoVowel(60.3, 45, 5.5, 1.0, fs, 'a')
    const analysisVib = analyzeAudio([vib], fs)
    expect(analysisVib.baseNotes!.length).toBe(1)
    expect(Math.abs(analysisVib.baseNotes![0].meanSlowMidi - 60.3)).toBeLessThan(0.1)

    // 3. Chromatic hysteresis split: slightly sharp C4 (60.30) -> C#4 (61.00) (diff = 0.70 < 0.80, caught by chromatic +25c hysteresis!)
    const frames: number[] = []
    for (let i = 0; i < 60; i++) frames.push(60.3) // 300ms
    for (let i = 0; i < 60; i++) frames.push(61.0) // 300ms
    const syn = makeSyntheticAnalysis(frames)
    const slow = computeBilateralSlowMidi(syn)
    const notesChrom = segmentBaseNotes(syn, slow)
    expect(notesChrom.length).toBe(2)
    expect(Math.abs(notesChrom[0].meanSlowMidi - 60.3)).toBeLessThan(0.05)
    expect(Math.abs(notesChrom[1].meanSlowMidi - 61.0)).toBeLessThan(0.05)
  })

  it('merges micro-fragments shorter than 45ms into closer neighbor and keeps isolated voiced notes >= 20ms', () => {
    // 5ms hop (240 samples @ 48kHz):
    // Note 1: 60.0 for 60 frames (300ms)
    // Micro-fragment: 65.0 for 6 frames (30ms < 45ms) — closer to Note 2 (67.0, dist 2 st) than Note 1 (60.0, dist 5 st)
    // Note 2: 67.0 for 60 frames (300ms)
    // Silence: 20 frames (100ms)
    // Isolated short note: 64.0 for 6 frames (30ms >= 20ms) -> kept
    // Silence: 20 frames (100ms)
    // Tiny blip: 70.0 for 2 frames (10ms < 20ms) -> dropped
    const frames: number[] = [
      ...new Array<number>(60).fill(60.0),
      ...new Array<number>(6).fill(65.0),
      ...new Array<number>(60).fill(67.0),
      ...new Array<number>(20).fill(Number.NaN),
      ...new Array<number>(6).fill(64.0),
      ...new Array<number>(20).fill(Number.NaN),
      ...new Array<number>(2).fill(70.0),
    ]
    const syn = makeSyntheticAnalysis(frames)
    const slow = computeBilateralSlowMidi(syn)
    const notes = segmentBaseNotes(syn, slow)

    // Expect 2 merged notes from first voiced segment + 1 isolated 30ms note = 3 total (10ms blip dropped)
    expect(notes.length).toBe(3)
    expect(Math.abs(notes[0].meanSlowMidi - 60.0)).toBeLessThan(0.2)
    // The 30ms 65.0 fragment merged into Note 2 (67.0), so Note 1 stays ~60 frames and Note 2 absorbs the 6 frames
    expect(notes[0].endFrame - notes[0].startFrame + 1).toBeGreaterThanOrEqual(58)
    expect(notes[0].endFrame - notes[0].startFrame + 1).toBeLessThanOrEqual(62)
    expect(notes[1].endFrame - notes[1].startFrame + 1).toBeGreaterThanOrEqual(64)
    expect(Math.abs(notes[2].meanSlowMidi - 64.0)).toBeLessThan(0.05)
  })

  it('maintains exact midpoint boundary continuity with zero gaps or overlaps between split notes', () => {
    const hopSamples = 240
    const fs = 48000
    const hopSec = hopSamples / fs
    const frames: number[] = [
      ...new Array<number>(50).fill(60.0),
      ...new Array<number>(50).fill(64.0),
      ...new Array<number>(50).fill(67.0),
    ]
    const syn = makeSyntheticAnalysis(frames, fs, hopSamples)
    const slow = computeBilateralSlowMidi(syn)
    const notes = segmentBaseNotes(syn, slow)

    expect(notes.length).toBe(3)
    expect(notes[0].startFrame).toBe(0)
    expect(notes[2].endFrame).toBe(frames.length - 1)
    expect(notes[0].startSec).toBeCloseTo(
      Math.max(0, syn.frameCentersSec[0] - 0.5 * hopSec),
      9,
    )
    expect(notes[2].endSec).toBeCloseTo(
      syn.frameCentersSec[frames.length - 1] + 0.5 * hopSec,
      9,
    )

    for (let i = 0; i < notes.length - 1; i++) {
      const a = notes[i]
      const b = notes[i + 1]
      expect(a.endFrame + 1).toBe(b.startFrame)
      const exactMid = 0.5 * (syn.frameCentersSec[a.endFrame] + syn.frameCentersSec[b.startFrame])
      // Exact zero-gap, zero-overlap shared midpoint
      expect(a.endSec).toBe(b.startSec)
      expect(a.endSec).toBeCloseTo(exactMid, 9)
    }
  })

  it('segments smooth 110ms portamento glides into exact notes without phantom intermediate notes', () => {
    const fs = 48000
    // Smooth 110ms E4 (-28c) -> G4 (+25c) portamento (+3.53 st across F4/F#4)
    const dry = synthLegatoStep(63.72, 67.25, 0.7, 1.4, fs, 110, 'a')
    const analysis = analyzeAudio([dry], fs)
    const notes = analysis.baseNotes!

    // Must produce exactly 2 notes (E4 and G4) with zero phantom F4/F#4 note mid-slide
    expect(notes.length).toBe(2)
    expect(Math.abs(notes[0].meanSlowMidi - 63.72)).toBeLessThan(0.08)
    expect(Math.abs(notes[1].meanSlowMidi - 67.25)).toBeLessThan(0.08)
    expect(Math.abs(notes[0].endSec - 0.7)).toBeLessThan(0.05)
    expect(notes[0].endSec).toBe(notes[1].startSec)
  })
})
