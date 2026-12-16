import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { generateDemoSession } from '@dsp/demoVocalSynth'
import { fftComplex, nextPow2 } from '@dsp/fft'
import { generateRoomIR } from '@dsp/impulseResponse'
import { computePitchContour } from '@dsp/pitchContour'
import { analyzeAudio, renderPitchCorrected } from '@dsp/pitchPipeline'
import { applyTdPsola } from '@dsp/tdPsola'
import { analyzeYin } from '@dsp/yin'
import { buildScaleMask } from '@shared/musicTheory'
import type { EffectivePitchParams } from '@shared/types'
import {
  concatFloat32,
  estimateFormantPeaksLpc,
  median,
  pearsonCorrelation,
  synthSibilantBurst,
  synthSteadyVowel,
} from '../helpers/synthVocal'

function singleTargetParams(targetNoteClass: number, strength = 1.0): EffectivePitchParams {
  const mask = new Array<boolean>(12).fill(false)
  mask[((targetNoteClass % 12) + 12) % 12] = true
  return {
    enabled: true,
    bypassed: false,
    noteMask: mask,
    strength,
    glideMs: 10,
    vibratoPreserve: 0.7,
    addVibratoDepthCents: 0,
    addVibratoRateHz: 5.5,
    addVibratoOnsetMs: 220,
  }
}

describe('TD-PSOLA pitch shifting, formant preservation, and performance', () => {
  it('converges within ±5 cents on +1.5 st and -1.5 st shifts while preserving formants F1≈700 Hz and F2≈1200 Hz', () => {
    const fs = 48000
    // Test +1.5 st and -1.5 st shifts in both baritone/tenor (C3=130.8Hz, dense harmonic sampling
    // for accurate LPC formant peak tracking) and higher vocal register (C4=261.6Hz).
    const cases: Array<{ label: string; inMidi: number; targetMidi: number; checkFormants: boolean }> = [
      { label: 'C3 +1.5 st upshift', inMidi: 46.5, targetMidi: 48, checkFormants: true },
      { label: 'C3 -1.5 st downshift', inMidi: 49.5, targetMidi: 48, checkFormants: true },
      { label: 'C4 +1.5 st upshift', inMidi: 58.5, targetMidi: 60, checkFormants: false },
      { label: 'C4 -1.5 st downshift', inMidi: 61.5, targetMidi: 60, checkFormants: false },
    ]

    for (const c of cases) {
      const dry = synthSteadyVowel(c.inMidi, 0.9, fs, 'a', 0.45)
      const analysis = analyzeAudio([dry], fs)
      const params = singleTargetParams(c.targetMidi % 12, 1.0)
      const { channels } = renderPitchCorrected([dry], analysis, params)
      const wet = channels[0]

      // 1. Verify zero NaN/Inf and preserved RMS level
      let drySumSq = 0
      let wetSumSq = 0
      const mStart = Math.floor(wet.length * 0.2)
      const mEnd = Math.floor(wet.length * 0.8)
      for (let i = 0; i < wet.length; i++) {
        expect(Number.isFinite(wet[i])).toBe(true)
        if (i >= mStart && i < mEnd) {
          drySumSq += dry[i] * dry[i]
          wetSumSq += wet[i] * wet[i]
        }
      }
      const rmsRatio = Math.sqrt(wetSumSq / Math.max(1e-12, drySumSq))
      expect(rmsRatio).toBeGreaterThan(0.85)
      expect(rmsRatio).toBeLessThan(1.15)

      // 2. Re-analyze output with YIN and confirm pitch converged within ±5 cents of target
      const outYin = analyzeYin(wet, fs)
      const outMidis: number[] = []
      for (let f = 0; f < outYin.frameCentersSec.length; f++) {
        const t = outYin.frameCentersSec[f]
        if (t >= 0.2 && t <= 0.7 && outYin.voiced[f] === 1) {
          outMidis.push(outYin.rawMidi[f])
        }
      }
      expect(outMidis.length).toBeGreaterThan(40)
      const errorCents = Math.abs(median(outMidis) - c.targetMidi) * 100
      expect(errorCents).toBeLessThan(5.0)

      // 3. LPC vocal-tract formant preservation check: |F1_out - 700| < 40 Hz, |F2_out - 1200| < 60 Hz
      if (c.checkFormants) {
        const dryFormants = estimateFormantPeaksLpc(dry, fs)
        const wetFormants = estimateFormantPeaksLpc(wet, fs)
        expect(Math.abs(wetFormants.f1Hz - 700)).toBeLessThan(40)
        expect(Math.abs(wetFormants.f2Hz - 1200)).toBeLessThan(60)
        expect(Math.abs(wetFormants.f1Hz - dryFormants.f1Hz)).toBeLessThan(35)
        expect(Math.abs(wetFormants.f2Hz - dryFormants.f2Hz)).toBeLessThan(50)
      }
    }
  })

  it('passes unvoiced sibilant bursts bit-identically unaltered between shifted voiced vowels', () => {
    const fs = 48000
    const vowel1 = synthSteadyVowel(59.4, 0.3, fs, 'a')
    const sibilant = synthSibilantBurst(0.18, fs, 0.16, 12345)
    const vowel2 = synthSteadyVowel(60.6, 0.3, fs, 'o')
    const dry = concatFloat32(vowel1, sibilant, vowel2)

    const analysis = analyzeAudio([dry], fs)
    expect(analysis.voicedSegments.length).toBe(2)

    const { channels } = renderPitchCorrected([dry], analysis, singleTargetParams(0, 1.0))
    const wet = channels[0]

    // Interior of the sibilant burst (excluding 25ms margin near vowel boundaries) must be bit-identical
    const sibStart = vowel1.length + Math.round(0.025 * fs)
    const sibEnd = vowel1.length + sibilant.length - Math.round(0.025 * fs)
    expect(sibEnd).toBeGreaterThan(sibStart)

    let maxDiff = 0
    for (let i = sibStart; i < sibEnd; i++) {
      const d = Math.abs(wet[i] - dry[i])
      if (d > maxDiff) maxDiff = d
    }
    expect(maxDiff).toBe(0)
  })

  it('maintains stereo L/R phase coherence (correlation > 0.98) on stereo pitch shift', () => {
    const fs = 48000
    const base = synthSteadyVowel(63.45, 0.7, fs, 'a', 0.42)
    // Create slightly different L/R stereo image (e.g. subtle level balance)
    const left = new Float32Array(base.length)
    const right = new Float32Array(base.length)
    for (let i = 0; i < base.length; i++) {
      left[i] = base[i] * 1.0
      right[i] = base[i] * 0.85
    }

    const analysis = analyzeAudio([left, right], fs)
    const { channels } = renderPitchCorrected([left, right], analysis, singleTargetParams(4, 1.0))

    const corr = pearsonCorrelation(channels[0], channels[1])
    expect(corr).toBeGreaterThan(0.98)
  })

  it('meets warmed-JIT performance budgets for 30s @ 48 kHz (YIN < 600ms, TD-PSOLA < 300ms)', () => {
    const fs = 48000
    // Build a 1s vowel tile and repeat 30x for fast test fixture setup
    const tile = synthSteadyVowel(60.4, 1.0, fs, 'a', 0.45)
    const audio30s = new Float32Array(tile.length * 30)
    for (let i = 0; i < 30; i++) {
      audio30s.set(tile, i * tile.length)
    }

    const params: EffectivePitchParams = {
      enabled: true,
      bypassed: false,
      noteMask: buildScaleMask(0, 'major'),
      strength: 0.8,
      glideMs: 80,
      vibratoPreserve: 0.7,
      addVibratoDepthCents: 25,
      addVibratoRateHz: 5.5,
      addVibratoOnsetMs: 220,
    }

    // Warm up JIT on 1s clip
    const warmAnalysis = analyzeAudio([tile], fs)
    renderPitchCorrected([tile], warmAnalysis, params)

    // Measure YIN on 30s @ 48 kHz
    const tYin0 = performance.now()
    const yin30 = analyzeYin(audio30s, fs)
    const yinMs = performance.now() - tYin0

    // Measure TD-PSOLA on 30s @ 48 kHz
    const fullAnalysis = analyzeAudio([audio30s], fs)
    const contour = computePitchContour(fullAnalysis, params)
    const tPsola0 = performance.now()
    const out30 = applyTdPsola([audio30s], fullAnalysis, contour)
    const psolaMs = performance.now() - tPsola0

    expect(yin30.voicedSegments.length).toBeGreaterThanOrEqual(1)
    expect(out30[0].length).toBe(audio30s.length)
    expect(yinMs).toBeLessThan(600)
    expect(psolaMs).toBeLessThan(300)
  })

  it('generates deterministic vocal-band sample-rate-invariant room IR across 44.1 / 48 / 96 kHz and musical demo session', () => {
    const measureVocalBandGainDb = (left: Float32Array, right: Float32Array, fs: number): number => {
      const n = nextPow2(left.length)
      const re = new Float64Array(n)
      const im = new Float64Array(n)
      for (let i = 0; i < left.length; i++) {
        re[i] = left[i]
        im[i] = right[i]
      }
      fftComplex(re, im)
      const halfN = n >>> 1
      const kMin = Math.max(1, Math.min(halfN - 1, Math.ceil((200 * n) / fs)))
      const kMax = Math.max(kMin, Math.min(halfN - 1, Math.floor((3000 * n) / fs)))
      let sumPow = 0
      for (let k = kMin; k <= kMax; k++) {
        const mk = n - k
        const pPos = re[k] * re[k] + im[k] * im[k]
        const pNeg = re[mk] * re[mk] + im[mk] * im[mk]
        sumPow += 0.25 * (pPos + pNeg)
      }
      const rmsGain = Math.sqrt(sumPow / (kMax - kMin + 1))
      return 20 * Math.log10(Math.max(1e-12, rmsGain))
    }

    const [ir44L, ir44R] = generateRoomIR(44100, 1.25)
    const [ir48L, ir48R] = generateRoomIR(48000, 1.25)
    const [ir48L2] = generateRoomIR(48000, 1.25)
    const [ir96L, ir96R] = generateRoomIR(96000, 1.25)

    // Deterministic output
    expect(ir48L).toEqual(ir48L2)
    // Stereo decorrelation
    expect(Math.abs(pearsonCorrelation(ir48L, ir48R))).toBeLessThan(0.7)

    // Vocal-band [200, 3000] Hz RMS gain matches within ±0.5 dB (tighter than ±0.75 dB) across 44.1 / 48 / 96 kHz
    const db44 = measureVocalBandGainDb(ir44L, ir44R, 44100)
    const db48 = measureVocalBandGainDb(ir48L, ir48R, 48000)
    const db96 = measureVocalBandGainDb(ir96L, ir96R, 96000)
    expect(Math.abs(db44 - db48)).toBeLessThan(0.5)
    expect(Math.abs(db96 - db48)).toBeLessThan(0.5)
    expect(Math.abs(db96 - db44)).toBeLessThan(0.5)

    // Guard invalid sample rates without NaN/crash
    const [irNanL, irNanR] = generateRoomIR(Number.NaN, 0.5)
    expect(irNanL.length).toBeGreaterThan(0)
    expect(Number.isFinite(irNanL[0])).toBe(true)
    expect(Number.isFinite(irNanR[0])).toBe(true)

    // Continuous legato demo session sanity check (1 seamless voiced phrase, 4 detected notes)
    const demo = generateDemoSession(48000)
    expect(demo.bpm).toBe(96)
    expect(demo.vocalChannels.length).toBe(1)
    expect(demo.padChannels.length).toBe(2)
    const demoAnalysis = analyzeAudio(demo.vocalChannels, demo.sampleRate)
    expect(demoAnalysis.voicedSegments.length).toBe(1)
    expect(demoAnalysis.baseNotes?.length).toBe(4)
    expect(demoAnalysis.baseNotes!.map((n) => Math.round(n.meanSlowMidi))).toEqual([64, 67, 69, 67])

    // Render continuous legato demo under NATURAL (80ms) and HARD (0ms) settings without NaN or clicks
    for (const cfg of [
      { strength: 0.65, glideMs: 80, vibratoPreserve: 0.7, addVibratoDepthCents: 25 },
      { strength: 1.0, glideMs: 0, vibratoPreserve: 0, addVibratoDepthCents: 0 },
    ]) {
      const rendered = renderPitchCorrected(demo.vocalChannels, demoAnalysis, {
        enabled: true,
        bypassed: false,
        noteMask: buildScaleMask(0, 'major'),
        addVibratoRateHz: 5.5,
        addVibratoOnsetMs: 220,
        ...cfg,
      })
      const out = rendered.channels[0]
      let peak = 0
      for (let i = 0; i < out.length; i++) {
        expect(Number.isFinite(out[i])).toBe(true)
        const a = Math.abs(out[i])
        if (a > peak) peak = a
      }
      expect(peak).toBeGreaterThan(0.25)
      expect(peak).toBeLessThan(1.2)
    }
  })

  it('handles integer-adjacent grain radii (r = 225 + 1e-12) without HANN_LUT OOB NaN or dry collapse', () => {
    const fs = 48000
    // f0 = 48000 / 225 = 213.333... Hz (~MIDI 56.467); shift up to A3 (MIDI 57) -> ~+0.53 st
    const exactPeriod = 225 + 1e-12
    const inMidi = 69 + 12 * Math.log2(fs / exactPeriod / 440)
    const dry = synthSteadyVowel(inMidi, 0.5, fs, 'a', 0.45)

    // Construct analysis with exact integer-adjacent mark spacing (rLeft = rRight = 225 + 1e-12)
    const hopSamples = 240
    const numFrames = Math.floor((dry.length - 1024) / hopSamples) + 1
    const frameCentersSec = new Float32Array(numFrames)
    const rawMidi = new Float32Array(numFrames)
    const correctedMidi = new Float32Array(numFrames)
    const targetMidi = new Float32Array(numFrames)
    const voiced = new Uint8Array(numFrames)
    const voicingConfidence = new Float32Array(numFrames)
    const rms = new Float32Array(numFrames)
    for (let f = 0; f < numFrames; f++) {
      frameCentersSec[f] = (f * hopSamples + 512) / fs
      rawMidi[f] = inMidi
      correctedMidi[f] = inMidi + 1.5
      targetMidi[f] = inMidi + 1.5
      voiced[f] = 1
      voicingConfidence[f] = 0.99
      rms[f] = 0.3
    }

    const markList: number[] = []
    for (let pos = 100; pos < dry.length - 100; pos += exactPeriod) {
      markList.push(pos)
    }
    const analysisMarks = Float64Array.from(markList)
    const segStart = 2000
    const segEnd = 19000
    const analysis = {
      sampleRate: fs,
      hopSamples,
      windowSamples: 1024,
      frameCentersSec,
      rawMidi,
      voiced,
      voicingConfidence,
      rms,
      analysisMarks,
      voicedSegments: [
        {
          startFrame: 0,
          endFrame: numFrames - 1,
          startSample: segStart,
          endSample: segEnd,
          markStart: 0,
          markEnd: analysisMarks.length,
        },
      ],
    }
    const contour = {
      frameCentersSec,
      rawMidi,
      correctedMidi,
      targetMidi,
      voiced,
      effectiveNoteMask: buildScaleMask(0, 'major'),
    }

    const out = applyTdPsola([dry], analysis, contour)[0]

    // Verify zero NaN/Inf and verify segment actually stayed pitch-shifted (did NOT collapse back to dry)
    let identicalToDryCount = 0
    for (let i = segStart + 1000; i < segEnd - 1000; i++) {
      expect(Number.isFinite(out[i])).toBe(true)
      if (out[i] === dry[i]) identicalToDryCount++
    }
    expect(identicalToDryCount).toBeLessThan(100)

    // Re-analyze output interior with YIN to confirm pitch shifted by ~+1.5 st
    const outYin = analyzeYin(out.subarray(segStart, segEnd), fs)
    const outMidis: number[] = []
    for (let f = Math.floor(outYin.rawMidi.length * 0.25); f < Math.floor(outYin.rawMidi.length * 0.75); f++) {
      if (outYin.voiced[f] === 1 && Number.isFinite(outYin.rawMidi[f])) {
        outMidis.push(outYin.rawMidi[f])
      }
    }
    expect(outMidis.length).toBeGreaterThan(15)
    expect(Math.abs(median(outMidis) - (inMidi + 1.5)) * 100).toBeLessThan(10)
  })

  it('isolates per-segment analysis marks across a tight 25ms unvoiced gap without inter-segment bleed', () => {
    const fs = 48000
    const seg1 = synthSteadyVowel(55, 0.25, fs, 'a', 0.42)
    const gap = synthSibilantBurst(0.025, fs, 0.14, 4242)
    const seg2 = synthSteadyVowel(67, 0.25, fs, 'i', 0.42)
    const dry = concatFloat32(seg1, gap, seg2)

    const analysis = analyzeAudio([dry], fs)
    expect(analysis.voicedSegments.length).toBe(2)

    const s0 = analysis.voicedSegments[0]
    const s1 = analysis.voicedSegments[1]
    expect(s0.markStart).toBeDefined()
    expect(s0.markEnd).toBeDefined()
    expect(s1.markStart).toBeDefined()
    expect(s1.markEnd).toBeDefined()
    expect(s0.markEnd!).toBeLessThanOrEqual(s1.markStart!)

    const midpoint = 0.5 * (s0.endSample + s1.startSample)
    for (let i = s0.markStart!; i < s0.markEnd!; i++) {
      expect(analysis.analysisMarks[i]).toBeLessThanOrEqual(midpoint + 1e-6)
    }
    for (let i = s1.markStart!; i < s1.markEnd!; i++) {
      expect(analysis.analysisMarks[i]).toBeGreaterThanOrEqual(midpoint - 1e-6)
    }

    // Also guard FFT nextPow2 against 32-bit overflow
    expect(() => nextPow2((1 << 24) + 1)).toThrow(RangeError)
  })

  it('cleanly shifts vocals by ±12 st and ±15 st (down to C2 = 65 Hz) without fundamental cancellation or DC offset', () => {
    const fs = 48000
    const wideCases = [
      { label: 'C4 -> C3 (-12 st)', inMidi: 60, targetMidi: 48 },
      { label: 'D#3 -> C2 (-15 st)', inMidi: 51, targetMidi: 36 },
      { label: 'C3 -> C4 (+12 st)', inMidi: 48, targetMidi: 60 },
      { label: 'C3 -> D#4 (+15 st)', inMidi: 48, targetMidi: 63 },
    ]

    for (const c of wideCases) {
      const dry = synthSteadyVowel(c.inMidi, 0.9, fs, 'a', 0.42)
      const analysis = analyzeAudio([dry], fs)
      expect(analysis.baseNotes!.length).toBe(1)
      const note = analysis.baseNotes![0]
      const params: EffectivePitchParams = {
        enabled: true,
        bypassed: false,
        noteMask: new Array<boolean>(12).fill(true),
        strength: 0.75,
        glideMs: 25,
        vibratoPreserve: 0.7,
        addVibratoDepthCents: 0,
        addVibratoRateHz: 5.5,
        addVibratoOnsetMs: 220,
        noteOverrides: [{ startSec: note.startSec, endSec: note.endSec, targetMidi: c.targetMidi }],
      }
      const { channels } = renderPitchCorrected([dry], analysis, params)
      const wet = channels[0]

      // 1. Verify finite output, matched RMS, and near-zero DC offset
      const mStart = Math.floor(wet.length * 0.2)
      const mEnd = Math.floor(wet.length * 0.8)
      let drySq = 0
      let wetSq = 0
      let wetMean = 0
      for (let i = 0; i < wet.length; i++) {
        expect(Number.isFinite(wet[i])).toBe(true)
        if (i >= mStart && i < mEnd) {
          drySq += dry[i] * dry[i]
          wetSq += wet[i] * wet[i]
          wetMean += wet[i]
        }
      }
      const count = mEnd - mStart
      const dcOffset = Math.abs(wetMean / count)
      expect(dcOffset).toBeLessThan(0.01)

      const rmsRatio = Math.sqrt(wetSq / Math.max(1e-12, drySq))
      expect(rmsRatio).toBeGreaterThan(0.75)
      expect(rmsRatio).toBeLessThan(1.3)

      // 2. Re-analyze output with YIN and confirm shifted F0 lands accurately on targetMidi
      const outYin = analyzeYin(wet, fs)
      const outMidis: number[] = []
      for (let f = 0; f < outYin.frameCentersSec.length; f++) {
        const t = outYin.frameCentersSec[f]
        if (t >= 0.25 && t <= 0.7 && outYin.voiced[f] === 1 && Number.isFinite(outYin.rawMidi[f])) {
          outMidis.push(outYin.rawMidi[f])
        }
      }
      expect(outMidis.length).toBeGreaterThan(30)
      const errCents = Math.abs(median(outMidis) - c.targetMidi) * 100
      expect(errCents).toBeLessThan(15)
    }
  })
})

