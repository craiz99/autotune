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

  it('applies exact 0.0c linear correction up to ±4.5 st (including +2.0 st) and smoothly saturates at ±6.0 st', () => {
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

    // 2. +4.5 st correction (57.5 -> 62.0): still on exact linear segment (0.0c error)
    const detail45st = computePitchContourDetailed(
      makeFlatAnalysis(57.5),
      makeParams({ noteMask: maskD, strength: 1.0, glideMs: 10, vibratoPreserve: 0 }),
    )
    expect(Math.abs(detail45st.totalDelta[40] - 4.5) * 100).toBeLessThan(1e-4)

    // 3. Large +5.9 st correction (56.1 -> 62.0): enters smooth shoulder, strictly < 6.0 st and > 5.2 st
    const detailPosSat = computePitchContourDetailed(
      makeFlatAnalysis(56.1),
      makeParams({ noteMask: maskD, strength: 1.0, glideMs: 10, vibratoPreserve: 0 }),
    )
    const expectedPos = 4.5 + 1.5 * Math.tanh((5.9 - 4.5) / 1.5)
    expect(Math.abs(detailPosSat.totalDelta[40] - expectedPos)).toBeLessThan(1e-4)
    expect(detailPosSat.totalDelta[40]).toBeGreaterThan(5.2)
    expect(detailPosSat.totalDelta[40]).toBeLessThan(6.0)

    // 4. Large -5.9 st correction (67.9 -> 62.0): symmetric smooth shoulder, strictly > -6.0 st
    const detailNegSat = computePitchContourDetailed(
      makeFlatAnalysis(67.9),
      makeParams({ noteMask: maskD, strength: 1.0, glideMs: 10, vibratoPreserve: 0 }),
    )
    expect(Math.abs(detailNegSat.totalDelta[40] + expectedPos)).toBeLessThan(1e-4)
    expect(detailNegSat.totalDelta[40]).toBeLessThan(-5.2)
    expect(detailNegSat.totalDelta[40]).toBeGreaterThan(-6.0)
  })
})
