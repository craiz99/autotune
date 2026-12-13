import { describe, expect, it } from 'vitest'
import { analyzeYin, downmixForAnalysis } from '@dsp/yin'
import { hzToMidi } from '@shared/musicTheory'
import {
  concatFloat32,
  median,
  synthLegatoStep,
  synthSibilantBurst,
  synthSteadyVowel,
} from '../helpers/synthVocal'

describe('FFT-accelerated YIN pitch estimator', () => {
  it('tracks vocal F0 within ±2 cents across 95–880 Hz at 44.1 / 48 / 96 kHz', () => {
    const sampleRates = [44100, 48000, 96000]
    const testFreqsHz = [95, 146.83, 220, 329.63, 523.25, 880]

    for (const fs of sampleRates) {
      for (const f0 of testFreqsHz) {
        const expectedMidi = hzToMidi(f0)
        const audio = synthSteadyVowel(expectedMidi, 0.45, fs, 'a', 0.45)
        const result = analyzeYin(audio, fs)

        expect(result.voicedSegments.length).toBeGreaterThanOrEqual(1)
        const voicedMidis: number[] = []
        // Sample middle 60% of frames to avoid onset/release fades
        const fLo = Math.floor(result.rawMidi.length * 0.2)
        const fHi = Math.floor(result.rawMidi.length * 0.8)
        for (let f = fLo; f < fHi; f++) {
          if (result.voiced[f] === 1 && Number.isFinite(result.rawMidi[f])) {
            voicedMidis.push(result.rawMidi[f])
          }
        }

        expect(voicedMidis.length).toBeGreaterThan(10)
        const medMidi = median(voicedMidis)
        const errorCents = Math.abs(medMidi - expectedMidi) * 100
        expect(errorCents).toBeLessThan(2.0)
      }
    }
  })

  it('rejects DC offset and 40 Hz rumble without corrupting vocal tracking', () => {
    const fs = 48000
    const targetMidi = 57 // A3 = 220 Hz
    const vocal = synthSteadyVowel(targetMidi, 0.6, fs, 'a', 0.35)
    const contaminated = new Float32Array(vocal.length)
    for (let i = 0; i < vocal.length; i++) {
      const t = i / fs
      contaminated[i] = vocal[i] + 0.35 + 0.18 * Math.sin(2 * Math.PI * 40 * t)
    }

    const res = analyzeYin(contaminated, fs)
    const midis: number[] = []
    for (let f = Math.floor(res.rawMidi.length * 0.2); f < Math.floor(res.rawMidi.length * 0.8); f++) {
      if (res.voiced[f] === 1) midis.push(res.rawMidi[f])
    }
    expect(midis.length).toBeGreaterThan(20)
    expect(Math.abs(median(midis) - targetMidi) * 100).toBeLessThan(2.5)

    // Pure DC + 40 Hz rumble with no vocal should remain completely unvoiced
    const rumbleOnly = new Float32Array(Math.round(0.5 * fs))
    for (let i = 0; i < rumbleOnly.length; i++) {
      rumbleOnly[i] = 0.25 + 0.15 * Math.sin((2 * Math.PI * 40 * i) / fs)
    }
    const rumbleRes = analyzeYin(rumbleOnly, fs)
    expect(rumbleRes.voicedSegments.length).toBe(0)
  })

  it('rejects silence and unvoiced sibilant noise bursts', () => {
    const fs = 48000
    const silence = new Float32Array(Math.round(0.5 * fs))
    const silRes = analyzeYin(silence, fs)
    expect(silRes.voicedSegments.length).toBe(0)

    const sibilant = synthSibilantBurst(0.4, fs, 0.2)
    const sibRes = analyzeYin(sibilant, fs)
    let voicedCount = 0
    for (let i = 0; i < sibRes.voiced.length; i++) {
      if (sibRes.voiced[i] === 1) voicedCount++
    }
    expect(voicedCount).toBe(0)
  })

  it('tracks real melodic leaps cleanly while suppressing spurious octave jumps', () => {
    const fs = 48000
    // Real melodic leap: C4 (60) -> G4 (67), +7 semitones
    const audio = synthLegatoStep(60, 67, 0.4, 0.8, fs, 15, 'o')
    const res = analyzeYin(audio, fs)

    const firstHalf: number[] = []
    const secondHalf: number[] = []
    for (let f = 0; f < res.frameCentersSec.length; f++) {
      if (res.voiced[f] !== 1) continue
      const t = res.frameCentersSec[f]
      if (t > 0.08 && t < 0.34) firstHalf.push(res.rawMidi[f])
      if (t > 0.46 && t < 0.72) secondHalf.push(res.rawMidi[f])
    }

    expect(firstHalf.length).toBeGreaterThan(20)
    expect(secondHalf.length).toBeGreaterThan(20)
    expect(Math.abs(median(firstHalf) - 60) * 100).toBeLessThan(3)
    expect(Math.abs(median(secondHalf) - 67) * 100).toBeLessThan(3)

    // Verify zero octave errors in either stable half
    for (const m of firstHalf) expect(Math.abs(m - 60)).toBeLessThan(0.5)
    for (const m of secondHalf) expect(Math.abs(m - 67)).toBeLessThan(0.5)
  })

  it('handles phase-inverted stereo downmix safely without cancellation', () => {
    const fs = 48000
    const vocal = synthSteadyVowel(64, 0.35, fs, 'a', 0.4)
    const inverted = new Float32Array(vocal.length)
    for (let i = 0; i < vocal.length; i++) inverted[i] = -vocal[i]

    const downmixed = downmixForAnalysis([vocal, inverted])
    const res = analyzeYin(downmixed, fs)
    expect(res.voicedSegments.length).toBeGreaterThanOrEqual(1)

    const midis = Array.from(res.rawMidi).filter((m) => Number.isFinite(m))
    expect(Math.abs(median(midis) - 64) * 100).toBeLessThan(3)
  })

  it('separates voiced vowels around an unvoiced sibilant gap cleanly', () => {
    const fs = 48000
    const audio = concatFloat32(
      synthSteadyVowel(60, 0.25, fs, 'a'),
      synthSibilantBurst(0.12, fs, 0.16),
      synthSteadyVowel(64, 0.25, fs, 'o'),
    )
    const res = analyzeYin(audio, fs)
    expect(res.voicedSegments.length).toBe(2)
  })

  it('interpolates across a 7ms unvoiced noise burst inside a sustained A3 vowel without pitch spikes', () => {
    const fs = 48000
    const targetMidi = 57 // A3 = 220 Hz
    const full = synthSteadyVowel(targetMidi, 0.6, fs, 'a', 0.4)
    const burstLen = Math.round(0.007 * fs)
    const burst = synthSibilantBurst(0.007, fs, 0.35, 9876)
    const mid = Math.floor(full.length * 0.5)
    for (let i = 0; i < burstLen && mid + i < full.length; i++) {
      full[mid + i] = burst[i]
    }

    const res = analyzeYin(full, fs)
    expect(res.voicedSegments.length).toBeGreaterThanOrEqual(1)

    let voicedFrames = 0
    for (let f = 0; f < res.rawMidi.length; f++) {
      if (res.voiced[f] === 1) {
        voicedFrames++
        expect(Number.isFinite(res.rawMidi[f])).toBe(true)
        expect(Math.abs(res.rawMidi[f] - targetMidi)).toBeLessThan(1.0)
      }
    }
    expect(voicedFrames).toBeGreaterThan(50)
  })

  it('sanitizes single NaN/Infinity samples in dry vocal input and still tracks voiced pitch cleanly', () => {
    const fs = 48000
    const targetMidi = 57 // A3
    const audio = synthSteadyVowel(targetMidi, 0.5, fs, 'a', 0.4)
    audio[1000] = Number.NaN
    audio[5000] = Number.POSITIVE_INFINITY

    const downmixed = downmixForAnalysis([audio])
    const res = analyzeYin(downmixed, fs)
    expect(res.voicedSegments.length).toBeGreaterThanOrEqual(1)

    const midis: number[] = []
    for (let f = Math.floor(res.rawMidi.length * 0.2); f < Math.floor(res.rawMidi.length * 0.8); f++) {
      if (res.voiced[f] === 1) {
        expect(Number.isFinite(res.rawMidi[f])).toBe(true)
        midis.push(res.rawMidi[f])
      }
    }
    expect(midis.length).toBeGreaterThan(20)
    expect(Math.abs(median(midis) - targetMidi) * 100).toBeLessThan(2.5)

    // Calling analyzeYin directly with NaN in input also sanitizes cleanly
    const direct = analyzeYin(audio, fs)
    expect(direct.voicedSegments.length).toBeGreaterThanOrEqual(1)
  })

  it('tracks hard-panned quiet stereo vocal (amp = 0.015 on L, silence on R) without 6 dB drop', () => {
    const fs = 48000
    const targetMidi = 62 // D4
    const left = synthSteadyVowel(targetMidi, 0.5, fs, 'a', 0.015)
    const right = new Float32Array(left.length)

    const mono = downmixForAnalysis([left, right])
    const res = analyzeYin(mono, fs)
    expect(res.voicedSegments.length).toBeGreaterThanOrEqual(1)

    const midis: number[] = []
    for (let f = Math.floor(res.rawMidi.length * 0.2); f < Math.floor(res.rawMidi.length * 0.8); f++) {
      if (res.voiced[f] === 1 && Number.isFinite(res.rawMidi[f])) {
        midis.push(res.rawMidi[f])
      }
    }
    expect(midis.length).toBeGreaterThan(20)
    expect(Math.abs(median(midis) - targetMidi) * 100).toBeLessThan(3.0)
  })

  it('guards against non-finite/non-positive sampleRate cleanly', () => {
    const audio = synthSteadyVowel(60, 0.2, 48000, 'a', 0.4)
    expect(analyzeYin(audio, Number.NaN).voicedSegments.length).toBe(0)
    expect(analyzeYin(audio, 0).voicedSegments.length).toBe(0)
    expect(analyzeYin(audio, -48000).voicedSegments.length).toBe(0)
  })
})
