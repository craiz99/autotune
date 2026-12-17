import { describe, expect, it } from 'vitest'
import { synthesizeFormantVocal } from '@dsp/demoVocalSynth'
import { LivePitchTracker } from '@dsp/livePitchTracker'
import { hzToMidi, midiToHz } from '@shared/musicTheory'
import type { LivePitchFrame } from '@shared/types'

function generateSine(hz: number, durationSec: number, sampleRate: number, amp = 0.4): Float32Array {
  const len = Math.round(durationSec * sampleRate)
  const out = new Float32Array(len)
  const omega = (2 * Math.PI * hz) / sampleRate
  for (let i = 0; i < len; i++) {
    out[i] = amp * Math.sin(omega * i)
  }
  return out
}

function feedInQuanta(
  tracker: LivePitchTracker,
  signal: Float32Array,
  quantumSize = 128,
): { frames: LivePitchFrame[]; sampleEndIndices: number[] } {
  const frames: LivePitchFrame[] = []
  const sampleEndIndices: number[] = []
  for (let offset = 0; offset < signal.length; offset += quantumSize) {
    const slice = signal.subarray(offset, Math.min(signal.length, offset + quantumSize))
    tracker.pushSamples(slice, slice.length, (frame) => {
      frames.push({ ...frame })
      sampleEndIndices.push(offset + slice.length)
    })
  }
  return { frames, sampleEndIndices }
}

describe('LivePitchTracker', () => {
  it('detects pure sine pitches within ±1.5 cents across full vocal range (C2–C6) at 48 kHz', () => {
    const sr = 48000
    const testMidis = [36, 45, 52, 60, 69, 76, 84] // C2, A2, E3, C4, A4, E5, C6

    for (const expectedMidi of testMidis) {
      const tracker = new LivePitchTracker(sr)
      const expectedHz = midiToHz(expectedMidi)
      const signal = generateSine(expectedHz, 0.25, sr, 0.4)
      const { frames } = feedInQuanta(tracker, signal)

      const steadyFrames = frames.slice(-10)
      expect(steadyFrames.length).toBeGreaterThanOrEqual(5)
      for (const frame of steadyFrames) {
        expect(frame.voiced).toBe(true)
        const errCents = Math.abs((hzToMidi(frame.hz) - expectedMidi) * 100)
        expect(errCents).toBeLessThan(1.5)
      }
    }
  })

  it('tracks harmonic formant-rich vocals accurately including off-pitch C4 −45¢', () => {
    const sr = 48000
    const targetMidi = 59.55 // 45 cents flat of C4 (~254.9 Hz)
    const signal = synthesizeFormantVocal({
      durationSec: 0.4,
      sampleRate: sr,
      f0AtSec: () => midiToHz(targetMidi),
      vowel: 'a',
      amplitude: 0.45,
      attackSec: 0.015,
      releaseSec: 0.015,
    })

    const tracker = new LivePitchTracker(sr)
    const { frames } = feedInQuanta(tracker, signal)
    const midFrames = frames.slice(Math.floor(frames.length * 0.3), Math.floor(frames.length * 0.85))

    expect(midFrames.length).toBeGreaterThan(10)
    const voicedFrames = midFrames.filter((f) => f.voiced)
    expect(voicedFrames.length).toBe(midFrames.length)

    const centsErrs = voicedFrames.map((f) => Math.abs((hzToMidi(f.hz) - targetMidi) * 100))
    const medianErr = [...centsErrs].sort((a, b) => a - b)[Math.floor(centsErrs.length / 2)]
    expect(medianErr).toBeLessThan(2.0)
  })

  it('locks quickly on onset (< 25 ms for C4/A4, < 38 ms for low C2) at 48 kHz', () => {
    const sr = 48000

    const measureLockMs = (midi: number): number => {
      const tracker = new LivePitchTracker(sr)
      const signal = generateSine(midiToHz(midi), 0.15, sr, 0.45)
      const { frames, sampleEndIndices } = feedInQuanta(tracker, signal, 128)
      for (let i = 0; i < frames.length; i++) {
        const f = frames[i]
        if (f.voiced && Math.abs((hzToMidi(f.hz) - midi) * 100) < 3.0) {
          return (sampleEndIndices[i] / sr) * 1000
        }
      }
      return Number.POSITIVE_INFINITY
    }

    expect(measureLockMs(60)).toBeLessThan(25) // C4 (261.63 Hz)
    expect(measureLockMs(69)).toBeLessThan(25) // A4 (440.00 Hz)
    expect(measureLockMs(36)).toBeLessThan(38) // C2 (65.41 Hz)
  })

  it('tracks melodic pitch step (C4 → G4) within < 30 ms', () => {
    const sr = 48000
    const stepSample = Math.round(0.16 * sr)
    const totalLen = Math.round(0.32 * sr)
    const signal = new Float32Array(totalLen)
    let phase = 0
    for (let i = 0; i < totalLen; i++) {
      const f0 = i < stepSample ? midiToHz(60) : midiToHz(67)
      phase += (2 * Math.PI * f0) / sr
      signal[i] = 0.4 * Math.sin(phase)
    }

    const tracker = new LivePitchTracker(sr)
    const { frames, sampleEndIndices } = feedInQuanta(tracker, signal, 128)

    let lockAfterStepMs = Number.POSITIVE_INFINITY
    for (let i = 0; i < frames.length; i++) {
      if (sampleEndIndices[i] < stepSample) continue
      const f = frames[i]
      if (f.voiced && Math.abs((hzToMidi(f.hz) - 67) * 100) < 4.0) {
        lockAfterStepMs = ((sampleEndIndices[i] - stepSample) / sr) * 1000
        break
      }
    }

    expect(lockAfterStepMs).toBeLessThan(30)
  })

  it('is sample-rate invariant across 44.1 kHz, 48 kHz, and 96 kHz', () => {
    for (const sr of [44100, 48000, 96000]) {
      const tracker = new LivePitchTracker(sr)
      const signal = generateSine(midiToHz(64), 0.25, sr, 0.4) // E4 (329.63 Hz)
      const { frames } = feedInQuanta(tracker, signal, 128)
      const last = frames[frames.length - 1]
      expect(last?.voiced).toBe(true)
      expect(Math.abs((hzToMidi(last.hz) - 64) * 100)).toBeLessThan(1.5)
    }
  })

  it('rejects silence, low-level noise, and non-finite samples cleanly, and resets state', () => {
    const sr = 48000
    const tracker = new LivePitchTracker(sr)

    // Digital silence
    const silence = new Float32Array(Math.round(0.15 * sr))
    const silentRes = feedInQuanta(tracker, silence)
    expect(silentRes.frames.length).toBeGreaterThan(5)
    expect(silentRes.frames.every((f) => !f.voiced && f.hz === 0)).toBe(true)

    // Low-level (-60 dBFS) noise
    const quietNoise = new Float32Array(Math.round(0.15 * sr))
    let seed = 1337
    for (let i = 0; i < quietNoise.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0
      quietNoise[i] = ((seed / 0xffffffff) * 2 - 1) * 0.0008
    }
    const noiseRes = feedInQuanta(tracker, quietNoise)
    expect(noiseRes.frames.every((f) => !f.voiced)).toBe(true)

    // Non-finite samples never produce NaN Hz
    const bad = new Float32Array(1024)
    bad.fill(Number.NaN)
    const badRes = feedInQuanta(tracker, bad)
    expect(badRes.frames.every((f) => !f.voiced && Number.isFinite(f.hz) && f.hz === 0)).toBe(true)

    // Lock onto A4 then reset() -> next silent quantum must immediately report unvoiced
    const a4 = generateSine(440, 0.15, sr, 0.4)
    const a4Res = feedInQuanta(tracker, a4)
    expect(a4Res.frames[a4Res.frames.length - 1]?.voiced).toBe(true)

    tracker.reset()
    const postReset = feedInQuanta(tracker, new Float32Array(2048))
    expect(postReset.frames.every((f) => !f.voiced)).toBe(true)
  })

  it('confirms genuine intentional octave leaps quickly without staying stuck', () => {
    const sr = 48000
    const jumpSample = Math.round(0.16 * sr)
    const totalLen = Math.round(0.35 * sr)
    const signal = new Float32Array(totalLen)
    let phase = 0
    for (let i = 0; i < totalLen; i++) {
      const f0 = i < jumpSample ? midiToHz(57) : midiToHz(69) // A3 (220 Hz) -> A4 (440 Hz)
      phase += (2 * Math.PI * f0) / sr
      signal[i] = 0.4 * Math.sin(phase)
    }

    const tracker = new LivePitchTracker(sr)
    const { frames } = feedInQuanta(tracker, signal, 128)
    const tail = frames.slice(-10)
    expect(tail.every((f) => f.voiced && Math.abs((hzToMidi(f.hz) - 69) * 100) < 2.0)).toBe(true)
  })

  it('tracks tones at both advertised range edges (62.1 Hz and 1149.9 Hz) across 44.1 kHz and 48 kHz', () => {
    const cases = [
      { sr: 44100, hz: 62.1 },
      { sr: 48000, hz: 62.1 },
      { sr: 44100, hz: 1149.9 },
      { sr: 48000, hz: 1149.9 },
    ]

    for (const { sr, hz } of cases) {
      const tracker = new LivePitchTracker(sr)
      const signal = generateSine(hz, 0.5, sr, 0.3)
      const { frames } = feedInQuanta(tracker, signal, 128)
      const final50 = frames.slice(-50)
      expect(final50).toHaveLength(50)
      for (const frame of final50) {
        expect(frame.voiced).toBe(true)
        const errCents = Math.abs((hzToMidi(frame.hz) - hzToMidi(hz)) * 100)
        expect(errCents).toBeLessThan(6.0)
      }
    }
  })
})
