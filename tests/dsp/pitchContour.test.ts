import { describe, expect, it } from 'vitest'
import { computePitchContourDetailed } from '@dsp/pitchContour'
import { analyzeAudio, renderPitchCorrected } from '@dsp/pitchPipeline'
import { buildScaleMask } from '@shared/musicTheory'
import type { EffectivePitchParams } from '@shared/types'
import {
  concatFloat32,
  measureModulationPeakHz,
  median,
  synthLegatoStep,
  synthSteadyVowel,
  synthVibratoVowel,
} from '../helpers/synthVocal'

function makeParams(overrides: Partial<EffectivePitchParams> = {}): EffectivePitchParams {
  return {
    enabled: true,
    bypassed: false,
    noteMask: buildScaleMask(0, 'major'),
    strength: 0.75,
    glideMs: 80,
    vibratoPreserve: 0.7,
    addVibratoDepthCents: 0,
    addVibratoRateHz: 5.5,
    addVibratoOnsetMs: 220,
    ...overrides,
  }
}

describe('pitchContour & added vibrato', () => {
  it('performs strict bit-exact bypass when strength = 0 and addVibratoDepthCents = 0', () => {
    const fs = 48000
    const dry = synthSteadyVowel(60.35, 0.5, fs, 'a')
    const analysis = analyzeAudio([dry], fs)
    const params = makeParams({ strength: 0, addVibratoDepthCents: 0 })

    const contour = computePitchContourDetailed(analysis, params)
    for (let i = 0; i < contour.rawMidi.length; i++) {
      if (Number.isFinite(contour.rawMidi[i])) {
        expect(contour.correctedMidi[i]).toBe(contour.rawMidi[i])
      } else {
        expect(Number.isNaN(contour.correctedMidi[i])).toBe(true)
      }
      expect(contour.totalDelta[i]).toBe(0)
    }

    const rendered = renderPitchCorrected([dry], analysis, params)
    expect(rendered.channels[0]).toEqual(dry)
  })

  it('preserves natural vibrato when vibratoPreserve = 1 and flattens it when vibratoPreserve = 0', () => {
    const fs = 48000
    // Sung at C4 + 35c with ±45c natural vibrato @ 5.5 Hz
    const dry = synthVibratoVowel(60.35, 45, 5.5, 1.2, fs, 'a')
    const analysis = analyzeAudio([dry], fs)

    const preserved = computePitchContourDetailed(
      analysis,
      makeParams({ strength: 1.0, glideMs: 50, vibratoPreserve: 1.0 }),
    )
    const flattened = computePitchContourDetailed(
      analysis,
      makeParams({ strength: 1.0, glideMs: 50, vibratoPreserve: 0.0 }),
    )

    const extractMid = (arr: Float32Array) => {
      const vals: number[] = []
      for (let i = 0; i < analysis.frameCentersSec.length; i++) {
        const t = analysis.frameCentersSec[i]
        if (t >= 0.3 && t <= 0.9 && analysis.voiced[i] === 1) {
          vals.push(arr[i])
        }
      }
      return vals
    }

    const midPres = extractMid(preserved.correctedMidi)
    const midFlat = extractMid(flattened.correctedMidi)

    // Both shift the center close to C4 (60.0)
    expect(Math.abs(median(midPres) - 60.0)).toBeLessThan(0.08)
    expect(Math.abs(median(midFlat) - 60.0)).toBeLessThan(0.08)

    // Std dev of preserved vibrato stays near 0.45 / sqrt(2) ≈ 0.32 st, while flattened is dramatically smaller
    const std = (xs: number[]) => {
      const m = xs.reduce((a, b) => a + b, 0) / xs.length
      return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / xs.length)
    }

    const stdPres = std(midPres)
    const stdFlat = std(midFlat)
    expect(stdPres).toBeGreaterThan(0.24)
    expect(stdFlat).toBeLessThan(0.08)
    expect(stdPres).toBeGreaterThan(stdFlat * 3.5)
  })

  it('keeps legato +2 st steps crisp via bilateral filter (zero pre-ringing before step)', () => {
    const fs = 48000
    // C4 (60) -> D4 (62) step at t = 0.50s
    const dry = synthLegatoStep(60, 62, 0.5, 1.0, fs, 15, 'a')
    const analysis = analyzeAudio([dry], fs)
    const detail = computePitchContourDetailed(
      analysis,
      makeParams({ strength: 0.8, glideMs: 40, vibratoPreserve: 0.7 }),
    )

    // 40 ms before the step (t = 0.44..0.46s), mSlow must still sit cleanly at C4 without early upward bleed
    const preStepSlow: number[] = []
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.42 && t <= 0.46 && analysis.voiced[i] === 1) {
        preStepSlow.push(detail.slowMidi[i])
      }
    }
    expect(preStepSlow.length).toBeGreaterThan(3)
    for (const v of preStepSlow) {
      expect(Math.abs(v - 60)).toBeLessThan(0.15)
    }
  })

  it('blooms added vibrato cleanly on sustained straight vowel: flat onset, 5.5±0.3 Hz peak & expected depth', () => {
    const fs = 48000
    const dry = synthSteadyVowel(64, 1.5, fs, 'a')
    const analysis = analyzeAudio([dry], fs)
    const params = makeParams({
      strength: 0,
      addVibratoDepthCents: 30,
      addVibratoRateHz: 5.5,
      addVibratoOnsetMs: 220,
    })

    const detail = computePitchContourDetailed(analysis, params)
    const hopSec = analysis.hopSamples / fs

    // [30ms, 200ms] stays flat (< 5 cents)
    let maxEarlyCents = 0
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.03 && t <= 0.2 && analysis.voiced[i] === 1) {
        const c = Math.abs(detail.vibDelta[i]) * 100
        if (c > maxEarlyCents) maxEarlyCents = c
      }
    }
    expect(maxEarlyCents).toBeLessThan(5.0)

    // [500ms, 1400ms] zero-padded FFT peaks at 5.5 ± 0.3 Hz with depth near 30 cents
    const lateSeries: number[] = []
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.5 && t <= 1.4 && analysis.voiced[i] === 1) {
        lateSeries.push(detail.vibDelta[i] * 100)
      }
    }
    expect(lateSeries.length).toBeGreaterThan(100)
    const { peakHz, magnitude } = measureModulationPeakHz(lateSeries, hopSec)
    expect(peakHz).toBeGreaterThanOrEqual(5.2)
    expect(peakHz).toBeLessThanOrEqual(5.8)
    expect(magnitude).toBeGreaterThan(24)
    expect(magnitude).toBeLessThan(35)
  })

  it('leaves short 150ms staccato notes bit-identically dry when strength = 0 and onset = 220ms', () => {
    const fs = 48000
    const silence = new Float32Array(Math.round(0.1 * fs))
    const note1 = synthSteadyVowel(60, 0.15, fs, 'a')
    const note2 = synthSteadyVowel(64, 0.15, fs, 'o')
    const dry = concatFloat32(silence, note1, silence, note2, silence)

    const analysis = analyzeAudio([dry], fs)
    expect(analysis.voicedSegments.length).toBe(2)

    const params = makeParams({
      strength: 0,
      addVibratoDepthCents: 40,
      addVibratoRateHz: 5.5,
      addVibratoOnsetMs: 220,
    })

    const { channels } = renderPitchCorrected([dry], analysis, params)
    // Because holdSec never reaches 220ms, max(|totalDelta|) < 0.005 -> exact dry passthrough!
    expect(channels[0]).toEqual(dry)
  })

  it('releases added vibrato smoothly without click/jump discontinuity on legato +2 st step mid-vibrato', () => {
    const fs = 48000
    // Hold C4 (60) for 0.8s (vibrato fully bloomed), then legato step to D4 (62) and hold until 1.6s
    const dry = synthLegatoStep(60, 62, 0.8, 1.6, fs, 20, 'a')
    const analysis = analyzeAudio([dry], fs)
    const detail = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0,
        addVibratoDepthCents: 50,
        addVibratoRateHz: 5.5,
        addVibratoOnsetMs: 200,
      }),
    )

    // Verify vibrato was active just before the step
    let maxBefore = 0
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.55 && t <= 0.75) {
        maxBefore = Math.max(maxBefore, detail.vibEnv[i])
      }
    }
    expect(maxBefore).toBeGreaterThan(0.85)

    // Verify smooth frame-to-frame continuity of vibDelta across the entire transition (zero cliff/click)
    let maxFrameJumpCents = 0
    for (let i = 1; i < detail.vibDelta.length; i++) {
      if (analysis.voiced[i] === 1 && analysis.voiced[i - 1] === 1) {
        const jumpCents = Math.abs(detail.vibDelta[i] - detail.vibDelta[i - 1]) * 100
        if (jumpCents > maxFrameJumpCents) maxFrameJumpCents = jumpCents
      }
    }
    // 50c @ 5.5 Hz has max natural slope ~ 50 * 2*pi*5.5 * 0.005 ≈ 8.6c/frame; smooth 40ms release stays < 15c/frame
    expect(maxFrameJumpCents).toBeLessThan(15)

    // Verify envelope dipped cleanly after the step and re-bloomed on the new held note
    let minDuringStep = 1
    let maxAfterRebloom = 0
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.88 && t <= 1.02) minDuringStep = Math.min(minDuringStep, detail.vibEnv[i])
      if (t >= 1.32 && t <= 1.48) maxAfterRebloom = Math.max(maxAfterRebloom, detail.vibEnv[i])
    }
    expect(minDuringStep).toBeLessThan(0.25)
    expect(maxAfterRebloom).toBeGreaterThan(0.8)
  })

  it('ducks added vibrato cleanly when singer already has strong ±50c natural vibrato', () => {
    const fs = 48000
    const straight = synthSteadyVowel(64, 1.4, fs, 'a')
    const strongNatVib = synthVibratoVowel(64, 50, 5.8, 1.4, fs, 'a')

    const params = makeParams({
      strength: 0,
      vibratoPreserve: 0.7,
      addVibratoDepthCents: 40,
      addVibratoRateHz: 5.5,
      addVibratoOnsetMs: 200,
    })

    const detailStraight = computePitchContourDetailed(analyzeAudio([straight], fs), params)
    const detailNatVib = computePitchContourDetailed(analyzeAudio([strongNatVib], fs), params)

    const avgDuckMid = (d: ReturnType<typeof computePitchContourDetailed>) => {
      let sum = 0
      let count = 0
      for (let i = 0; i < d.frameCentersSec.length; i++) {
        const t = d.frameCentersSec[i]
        if (t >= 0.5 && t <= 1.1 && d.voiced[i] === 1) {
          sum += d.vibDuck[i]
          count++
        }
      }
      return sum / Math.max(1, count)
    }

    const straightDuck = avgDuckMid(detailStraight)
    const natVibDuck = avgDuckMid(detailNatVib)

    // Straight vocal gets ~100% depth; ±50c natural vibrato ducks synthetic vibrato by > 85%
    expect(straightDuck).toBeGreaterThan(0.95)
    expect(natVibDuck).toBeLessThan(0.15)
  })

  it('applies exact 0.0c linear correction up to ±15.0 st (including ±12 st) and smoothly saturates at ±18.0 st', () => {
    const fs = 48000
    const hopSamples = 240
    const numFrames = 80
    const makeFlatAnalysis = (midiVal: number) => {
      const frameCentersSec = new Float32Array(numFrames)
      const rawMidi = new Float32Array(numFrames)
      const voiced = new Uint8Array(numFrames)
      const voicingConfidence = new Float32Array(numFrames)
      const rms = new Float32Array(numFrames)
      for (let i = 0; i < numFrames; i++) {
        frameCentersSec[i] = (i * hopSamples + 512) / fs
        rawMidi[i] = midiVal
        voiced[i] = 1
        voicingConfidence[i] = 0.99
        rms[i] = 0.3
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
        voicedSegments: [
          {
            startFrame: 0,
            endFrame: numFrames - 1,
            startSample: 0,
            endSample: numFrames * hopSamples,
          },
        ],
      }
    }

    // 1. +2.0 st correction (C4 = 60 -> D4 = 62): exact 0.0 cents error
    const maskD = new Array<boolean>(12).fill(false)
    maskD[2] = true // D
    const detail2st = computePitchContourDetailed(
      makeFlatAnalysis(60.0),
      makeParams({ noteMask: maskD, strength: 1.0, glideMs: 10, vibratoPreserve: 0 }),
    )
    const errAt2StCents = Math.abs(detail2st.totalDelta[40] - 2.0) * 100
    expect(errAt2StCents).toBeLessThan(1e-4)
    expect(Math.abs(detail2st.correctedMidi[40] - 62.0) * 100).toBeLessThan(1e-4)

    // 2. +12.0 st and ±15.0 st overrides: exact linear passthrough (0.0c error)
    const detail12st = computePitchContourDetailed(
      makeFlatAnalysis(60.0),
      makeParams({
        noteMask: maskD,
        strength: 1.0,
        glideMs: 10,
        vibratoPreserve: 0,
        noteOverrides: [{ startSec: 0, endSec: 1.0, targetMidi: 72 }],
      }),
    )
    expect(Math.abs(detail12st.totalDelta[40] - 12.0) * 100).toBeLessThan(1e-4)

    const detail15st = computePitchContourDetailed(
      makeFlatAnalysis(48.0),
      makeParams({
        noteMask: maskD,
        strength: 1.0,
        glideMs: 10,
        vibratoPreserve: 0,
        noteOverrides: [{ startSec: 0, endSec: 1.0, targetMidi: 63 }],
      }),
    )
    expect(Math.abs(detail15st.totalDelta[40] - 15.0) * 100).toBeLessThan(1e-4)

    const detailNeg15st = computePitchContourDetailed(
      makeFlatAnalysis(63.0),
      makeParams({
        noteMask: maskD,
        strength: 1.0,
        glideMs: 10,
        vibratoPreserve: 0,
        noteOverrides: [{ startSec: 0, endSec: 1.0, targetMidi: 48 }],
      }),
    )
    expect(Math.abs(detailNeg15st.totalDelta[40] + 15.0) * 100).toBeLessThan(1e-4)

    // 3. Extreme +20.0 st override (48.0 -> 68.0):
    //    enters smooth tanh shoulder, strictly < 18.0 st and > 17.5 st
    const detailPosSat = computePitchContourDetailed(
      makeFlatAnalysis(48.0),
      makeParams({
        noteMask: maskD,
        strength: 1.0,
        glideMs: 10,
        vibratoPreserve: 0,
        noteOverrides: [{ startSec: 0, endSec: 1.0, targetMidi: 68 }],
      }),
    )
    const expectedPos = 15.0 + 3.0 * Math.tanh((20.0 - 15.0) / 3.0)
    expect(Math.abs(detailPosSat.totalDelta[40] - expectedPos)).toBeLessThan(1e-4)
    expect(detailPosSat.totalDelta[40]).toBeGreaterThan(17.5)
    expect(detailPosSat.totalDelta[40]).toBeLessThan(18.0)

    // 4. Symmetric -20.0 st override (68.0 -> 48.0): smooth negative shoulder, strictly > -18.0 st
    const detailNegSat = computePitchContourDetailed(
      makeFlatAnalysis(68.0),
      makeParams({
        noteMask: maskD,
        strength: 1.0,
        glideMs: 10,
        vibratoPreserve: 0,
        noteOverrides: [{ startSec: 0, endSec: 1.0, targetMidi: 48 }],
      }),
    )
    expect(Math.abs(detailNegSat.totalDelta[40] + expectedPos)).toBeLessThan(1e-4)
    expect(detailNegSat.totalDelta[40]).toBeLessThan(-17.5)
    expect(detailNegSat.totalDelta[40]).toBeGreaterThan(-18.0)
  })

  it('lands manual note overrides within ±3c of targetMidi at strength = 0 and strength = 0.55 while preserving vibrato', () => {
    const fs = 48000
    // Sung at E4 + 25c (64.25) with ±45c natural vibrato @ 5.0 Hz (integer cycles over 1.2s & [0.2s, 1.0s])
    const dry = synthVibratoVowel(64.25, 45, 5.0, 1.2, fs, 'a')
    const analysis = analyzeAudio([dry], fs)
    expect(analysis.baseNotes!.length).toBe(1)
    const note = analysis.baseNotes![0]
    const override = { startSec: note.startSec, endSec: note.endSec, targetMidi: 67 } // drag to G4

    const extractMid = (arr: Float32Array) => {
      const vals: number[] = []
      for (let i = 0; i < analysis.frameCentersSec.length; i++) {
        const t = analysis.frameCentersSec[i]
        if (t >= 0.2 && t <= 1.0 && analysis.voiced[i] === 1) {
          vals.push(arr[i])
        }
      }
      return vals
    }

    const extractAll = (arr: Float32Array) => {
      const vals: number[] = []
      for (let i = note.startFrame; i <= note.endFrame; i++) {
        if (analysis.voiced[i] === 1) vals.push(arr[i])
      }
      return vals
    }

    const meanOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
    const stdOf = (xs: number[]) => {
      const m = meanOf(xs)
      return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / xs.length)
    }

    const rawStd = stdOf(extractMid(analysis.rawMidi))

    // 1. At strength = 0: 100% coarse shift lands on G4 (67.0) within ±3c, and vibrato is 100% preserved!
    const detailStr0 = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0,
        glideMs: 80,
        vibratoPreserve: 0.7,
        noteOverrides: [override],
      }),
    )
    expect(detailStr0.detectedNotes[0].overrideMidi).toBe(67)
    expect(detailStr0.detectedNotes[0].effectiveTargetMidi).toBe(67)
    const mid0 = extractMid(detailStr0.correctedMidi)
    expect(Math.abs(meanOf(extractAll(detailStr0.correctedMidi)) - 67.0) * 100).toBeLessThan(3.0)
    expect(Math.abs(meanOf(mid0) - 67.0) * 100).toBeLessThan(3.0)
    expect(stdOf(mid0)).toBeCloseTo(rawStd, 2)

    // 2. At default strength = 0.55: still lands on G4 (67.0) within ±3c (NOT halfway at +1.5 st), keeping natural vibrato
    const detailStr55 = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0.55,
        glideMs: 80,
        vibratoPreserve: 0.7,
        noteOverrides: [override],
      }),
    )
    const mid55 = extractMid(detailStr55.correctedMidi)
    expect(Math.abs(meanOf(extractAll(detailStr55.correctedMidi)) - 67.0) * 100).toBeLessThan(3.0)
    expect(Math.abs(meanOf(mid55) - 67.0) * 100).toBeLessThan(3.0)
    expect(stdOf(mid55)).toBeGreaterThan(rawStd * 0.75)
  })

  it('renders ±5 st manual overrides with 0.0c soft-clip detuning', () => {
    const fs = 48000
    const dry = synthSteadyVowel(64.0, 0.8, fs, 'a')
    const analysis = analyzeAudio([dry], fs)
    const note = analysis.baseNotes![0]

    const up5 = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0.55,
        glideMs: 50,
        noteOverrides: [{ startSec: note.startSec, endSec: note.endSec, targetMidi: 69 }],
      }),
    )
    const down5 = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0.55,
        glideMs: 50,
        noteOverrides: [{ startSec: note.startSec, endSec: note.endSec, targetMidi: 59 }],
      }),
    )

    const midVals = (arr: Float32Array) => {
      const xs: number[] = []
      for (let i = 0; i < analysis.frameCentersSec.length; i++) {
        const t = analysis.frameCentersSec[i]
        if (t >= 0.25 && t <= 0.55 && analysis.voiced[i] === 1) xs.push(arr[i])
      }
      return xs
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

    expect(Math.abs(mean(midVals(up5.correctedMidi)) - 69.0) * 100).toBeLessThan(1.0)
    expect(Math.abs(mean(midVals(down5.correctedMidi)) - 59.0) * 100).toBeLessThan(1.0)
  })

  it('isolates override boundaries with zero hysteresis bleed and minimal glide bleed to adjacent notes', () => {
    const fs = 48000
    const hopSamples = 240
    // 1. Hysteresis isolation:
    //    C Major has C4 (60) and D4 (62); midpoint is 61.0.
    //    Note 1 (frames 0..79): sung at 60.0, overridden to D4 (62).
    //    Note 2 (frames 80..159): sung at 60.95 (closer to C4=60, but within 15c hysteresis of D4=62 if prevAutoTarget leaked!).
    const numFrames = 160
    const frameCentersSec = new Float32Array(numFrames)
    const rawMidi = new Float32Array(numFrames)
    const voiced = new Uint8Array(numFrames)
    const voicingConfidence = new Float32Array(numFrames)
    const rms = new Float32Array(numFrames)
    for (let i = 0; i < numFrames; i++) {
      frameCentersSec[i] = (i * hopSamples + 512) / fs
      rawMidi[i] = i < 80 ? 60.0 : 60.95
      voiced[i] = 1
      voicingConfidence[i] = 0.99
      rms[i] = 0.3
    }
    const synAnalysis = {
      sampleRate: fs,
      hopSamples,
      windowSamples: 1024,
      frameCentersSec,
      rawMidi,
      voiced,
      voicingConfidence,
      rms,
      analysisMarks: new Float64Array(0),
      voicedSegments: [
        { startFrame: 0, endFrame: numFrames - 1, startSample: 0, endSample: numFrames * hopSamples },
      ],
    }

    const splitSec = 0.5 * (frameCentersSec[79] + frameCentersSec[80])
    const hystDetail = computePitchContourDetailed(
      synAnalysis,
      makeParams({
        noteMask: buildScaleMask(0, 'major'),
        strength: 1.0,
        glideMs: 200,
        noteOverrides: [{ startSec: 0, endSec: splitSec, targetMidi: 62 }],
      }),
    )

    // Note 2 must target C4 (60) from its very first frame (zero hysteresis bleed from Note 1's D4 override!)
    expect(hystDetail.targetMidi[80]).toBe(60)
    expect(hystDetail.targetMidi[120]).toBe(60)

    // 2. Glide isolation on a legato vocal step with high glideMs = 200ms:
    //    Note 1 = C4 (60) overridden +3 st to D#4 (63); Note 2 = E4 (64) not overridden, strength = 0
    const legato = synthLegatoStep(60, 64, 0.5, 1.0, fs, 15, 'a')
    const analysis = analyzeAudio([legato], fs)
    expect(analysis.baseNotes!.length).toBe(2)
    const firstNote = analysis.baseNotes![0]
    const glideDetail = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0,
        glideMs: 200,
        noteOverrides: [{ startSec: firstNote.startSec, endSec: firstNote.endSec, targetMidi: 63 }],
      }),
    )

    // In the middle of Note 2 (t = 0.70..0.90s), even with glideMs = 200ms, bleed from the +3 st override is < 3c
    let maxBleedCents = 0
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.7 && t <= 0.9 && analysis.voiced[i] === 1) {
        const bleedCents = Math.abs(glideDetail.totalDelta[i]) * 100
        if (bleedCents > maxBleedCents) maxBleedCents = bleedCents
      }
    }
    expect(maxBleedCents).toBeLessThan(3.0)
  })

  it('resets steady-note addVibrato cleanly across manual override transitions even when strength = 0', () => {
    const fs = 48000
    // Steady C4 held for 1.6s; manual override shifts [0.80s, 1.60s] up to E4 (64) while strength = 0
    const dry = synthSteadyVowel(60, 1.6, fs, 'a')
    const analysis = analyzeAudio([dry], fs)
    const detail = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0,
        glideMs: 50,
        addVibratoDepthCents: 50,
        addVibratoRateHz: 5.5,
        addVibratoOnsetMs: 200,
        noteOverrides: [{ startSec: 0.8, endSec: 1.65, targetMidi: 64 }],
      }),
    )

    let maxBefore = 0
    let minAfterEdge = 1
    let maxRebloom = 0
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.55 && t <= 0.75) maxBefore = Math.max(maxBefore, detail.vibEnv[i])
      if (t >= 0.88 && t <= 1.02) minAfterEdge = Math.min(minAfterEdge, detail.vibEnv[i])
      if (t >= 1.32 && t <= 1.48) maxRebloom = Math.max(maxRebloom, detail.vibEnv[i])
    }

    expect(maxBefore).toBeGreaterThan(0.85)
    expect(minAfterEdge).toBeLessThan(0.25)
    expect(maxRebloom).toBeGreaterThan(0.8)

    // Smooth vibDelta continuity across the manual override boundary
    let maxFrameJumpCents = 0
    for (let i = 1; i < detail.vibDelta.length; i++) {
      if (analysis.voiced[i] === 1 && analysis.voiced[i - 1] === 1) {
        const jump = Math.abs(detail.vibDelta[i] - detail.vibDelta[i - 1]) * 100
        if (jump > maxFrameJumpCents) maxFrameJumpCents = jump
      }
    }
    expect(maxFrameJumpCents).toBeLessThan(15)
  })

  it('safely handles degenerate sampleRate/hopSamples, out-of-bounds segments, and NaN frames without poisoning', () => {
    const numFrames = 80
    const hopSamples = 240
    const fs = 48000
    const makeSynthetic = (sampleRate: number, hop: number) => {
      const frameCentersSec = new Float32Array(numFrames)
      const rawMidi = new Float32Array(numFrames)
      const voiced = new Uint8Array(numFrames)
      const voicingConfidence = new Float32Array(numFrames)
      const rms = new Float32Array(numFrames)
      for (let i = 0; i < numFrames; i++) {
        frameCentersSec[i] = (i * hopSamples + 512) / fs
        rawMidi[i] = 60.25
        voiced[i] = 1
        voicingConfidence[i] = 0.99
        rms[i] = 0.3
      }
      return {
        sampleRate,
        hopSamples: hop,
        windowSamples: 1024,
        frameCentersSec,
        rawMidi,
        voiced,
        voicingConfidence,
        rms,
        analysisMarks: new Float64Array(0),
        voicedSegments: [
          { startFrame: -5, endFrame: numFrames + 10, startSample: 0, endSample: numFrames * hopSamples },
        ],
      }
    }

    // Degenerate sampleRate / hopSamples must not OOM or produce NaN deltas
    const badSr = computePitchContourDetailed(
      makeSynthetic(0, hopSamples),
      makeParams({ strength: 1.0, addVibratoDepthCents: 30 }),
    )
    expect(badSr.totalDelta.every((v) => v === 0)).toBe(true)

    const badHop = computePitchContourDetailed(
      makeSynthetic(fs, 0),
      makeParams({ strength: 1.0, addVibratoDepthCents: 30 }),
    )
    expect(badHop.totalDelta.every((v) => v === 0)).toBe(true)

    // Mid-segment NaN rawMidi frame inside an out-of-bounds clamped segment must not poison subsequent frames
    const withNan = makeSynthetic(fs, hopSamples)
    withNan.rawMidi[0] = Number.NaN
    withNan.rawMidi[20] = Number.NaN
    const detail = computePitchContourDetailed(
      withNan,
      makeParams({ strength: 1.0, glideMs: 40, addVibratoDepthCents: 30, addVibratoOnsetMs: 50 }),
    )
    expect(Number.isNaN(detail.correctedMidi[0])).toBe(true)
    expect(Number.isNaN(detail.correctedMidi[20])).toBe(true)
    expect(detail.totalDelta[20]).toBe(0)
    for (let i = 1; i < numFrames; i++) {
      if (i === 20) continue
      expect(Number.isFinite(detail.correctedMidi[i])).toBe(true)
      expect(Number.isFinite(detail.totalDelta[i])).toBe(true)
      expect(Number.isFinite(detail.vibDuck[i])).toBe(true)
      expect(Number.isFinite(detail.vibEnv[i])).toBe(true)
    }
    expect(Math.abs(detail.correctedMidi[40] - 60.0)).toBeLessThan(0.5)
  })

  it('keeps smooth legato portamento monotonic at GLIDE=80ms (no F4 stair-stepping) and snaps crisply at GLIDE=0ms (HARD)', () => {
    const fs = 48000
    // Smooth 110ms portamento E4 (-28c) -> G4 (+25c) in C Major (F4=65 is in-scale between them)
    const dry = synthLegatoStep(63.72, 67.25, 0.7, 1.4, fs, 110, 'a')
    const analysis = analyzeAudio([dry], fs)
    expect(analysis.baseNotes!.length).toBe(2)

    // 1. NATURAL (strength=0.65, glideMs=80, preserve=0.70):
    //    No frame should ever target F4 (65), and correctedMidi glides monotonically without pre-dip or overshoot.
    const natural = computePitchContourDetailed(
      analysis,
      makeParams({ strength: 0.65, glideMs: 80, vibratoPreserve: 0.7 }),
    )
    for (let i = 0; i < natural.targetMidi.length; i++) {
      if (natural.voiced[i] === 1 && Number.isFinite(natural.targetMidi[i])) {
        expect(natural.targetMidi[i]).not.toBe(65)
      }
    }

    const glideVals: number[] = []
    for (let i = 0; i < analysis.frameCentersSec.length; i++) {
      const t = analysis.frameCentersSec[i]
      if (t >= 0.62 && t <= 0.78 && analysis.voiced[i] === 1) {
        glideVals.push(natural.correctedMidi[i])
      }
    }
    expect(glideVals.length).toBeGreaterThan(20)
    // Verify smooth monotonic rise (allow tiny <= 0.04 st jitter from YIN quantization, zero pre-dip!)
    for (let i = 1; i < glideVals.length; i++) {
      expect(glideVals[i] - glideVals[i - 1]).toBeGreaterThan(-0.04)
    }

    // 2. HARD (strength=1.0, glideMs=0, vibratoPreserve=0):
    //    Dead-flat E4 (64.00) -> instantaneous step -> dead-flat G4 (67.00)
    const hard = computePitchContourDetailed(
      analysis,
      makeParams({ strength: 1.0, glideMs: 0, vibratoPreserve: 0, addVibratoDepthCents: 0 }),
    )
    const splitFrame = analysis.baseNotes![1].startFrame
    expect(Math.abs(hard.correctedMidi[splitFrame - 1] - 64.0) * 100).toBeLessThan(2.0)
    expect(Math.abs(hard.correctedMidi[splitFrame] - 67.0) * 100).toBeLessThan(2.0)
  })

  it('prevents onset outlier spikes and produces smooth monotonic override transitions across large leaps', () => {
    const fs = 48000
    const hopSamples = 240
    // Synthetic segment with a severe 1-frame onset glitch (rawMidi[0] = 40 -> -27 st below G4!)
    // followed by G4 (67.22) for 80 frames, with manual override down to E4 (64).
    const numFrames = 80
    const frameCentersSec = new Float32Array(numFrames)
    const rawMidi = new Float32Array(numFrames)
    const voiced = new Uint8Array(numFrames)
    const voicingConfidence = new Float32Array(numFrames)
    const rms = new Float32Array(numFrames)
    for (let i = 0; i < numFrames; i++) {
      frameCentersSec[i] = (i * hopSamples + 512) / fs
      rawMidi[i] = i === 0 ? 40.0 : 67.22
      voiced[i] = 1
      voicingConfidence[i] = 0.99
      rms[i] = 0.3
    }
    const analysis = {
      sampleRate: fs,
      hopSamples,
      windowSamples: 1024,
      frameCentersSec,
      rawMidi,
      voiced,
      voicingConfidence,
      rms,
      analysisMarks: new Float64Array(0),
      voicedSegments: [
        { startFrame: 0, endFrame: numFrames - 1, startSample: 0, endSample: numFrames * hopSamples },
      ],
    }

    const detail = computePitchContourDetailed(
      analysis,
      makeParams({
        strength: 0.65,
        glideMs: 80,
        vibratoPreserve: 0.7,
        noteOverrides: [{ startSec: 0, endSec: 0.5, targetMidi: 64 }],
      }),
    )

    // Frame 1 (first true G4 frame) must NOT shoot up to A#5 (82) from causal glide poisoning!
    for (let i = 1; i < numFrames; i++) {
      expect(detail.correctedMidi[i]).toBeGreaterThan(63.0)
      expect(detail.correctedMidi[i]).toBeLessThan(65.5)
    }

    // Also verify large opposite-direction manual overrides across a legato glide (D5=74 -> E4=64)
    const legato = synthLegatoStep(68.7, 67.22, 0.7, 1.4, fs, 110, 'a')
    const legatoAnalysis = analyzeAudio([legato], fs)
    expect(legatoAnalysis.baseNotes!.length).toBe(2)
    const [n1, n2] = legatoAnalysis.baseNotes!
    const leap = computePitchContourDetailed(
      legatoAnalysis,
      makeParams({
        strength: 0.65,
        glideMs: 80,
        vibratoPreserve: 0.7,
        noteOverrides: [
          { startSec: n1.startSec, endSec: n1.endSec, targetMidi: 74 },
          { startSec: n2.startSec, endSec: n2.endSec, targetMidi: 64 },
        ],
      }),
    )
    for (let i = 0; i < leap.correctedMidi.length; i++) {
      if (leap.voiced[i] === 1 && Number.isFinite(leap.correctedMidi[i])) {
        // Strictly bounded within [63.5, 74.5] — zero overshoot or vertical needle spikes
        expect(leap.correctedMidi[i]).toBeGreaterThan(63.5)
        expect(leap.correctedMidi[i]).toBeLessThan(74.5)
      }
    }
  })
})

