import { fftComplex, nextPow2 } from './fft'

/**
 * Deterministic stereo studio room impulse response generator.
 * Uses vocal-band [200, 3000] Hz DFT RMS normalization so ConvolverNode (with normalize = false)
 * produces identical perceptual wet levels across 44.1 / 48 / 96 kHz.
 */

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const EARLY_TAPS_MS: ReadonlyArray<{ timeMs: number; gainL: number; gainR: number }> = [
  { timeMs: 7.8, gainL: 0.42, gainR: 0.28 },
  { timeMs: 11.4, gainL: 0.25, gainR: 0.41 },
  { timeMs: 16.2, gainL: -0.34, gainR: -0.22 },
  { timeMs: 21.7, gainL: 0.21, gainR: 0.33 },
  { timeMs: 27.5, gainL: -0.26, gainR: 0.19 },
  { timeMs: 34.1, gainL: 0.18, gainR: -0.24 },
  { timeMs: 41.9, gainL: -0.17, gainR: -0.15 },
  { timeMs: 49.6, gainL: 0.14, gainR: 0.16 },
  { timeMs: 58.3, gainL: -0.11, gainR: 0.12 },
  { timeMs: 67.4, gainL: 0.09, gainR: -0.1 },
]

/**
 * Generate a deterministic stereo room impulse response `[left, right]`
 * with early vocal-booth reflections, smooth exponential damped tail,
 * and sample-rate-invariant vocal-band [200, 3000] Hz RMS normalization.
 */
export function generateRoomIR(
  sampleRate: number,
  durationSec = 1.25,
): [Float32Array, Float32Array] {
  const safeSampleRate = !Number.isFinite(sampleRate) || sampleRate <= 0 ? 48000 : sampleRate
  const safeDuration = !Number.isFinite(durationSec) || durationSec <= 0 ? 1.25 : durationSec
  const fs = Math.max(8000, safeSampleRate)
  const dur = Math.max(0.1, safeDuration)
  const length = Math.max(1, Math.round(fs * dur))

  const left = new Float32Array(length)
  const right = new Float32Array(length)

  const randL = createMulberry32(0x1a2b3c4d)
  const randR = createMulberry32(0x9e8f7a6b)

  // Single-sample impulse taps have flat frequency response already invariant to fs
  for (const tap of EARLY_TAPS_MS) {
    const idx = Math.round((tap.timeMs / 1000) * fs)
    if (idx > 0 && idx < length) {
      left[idx] += tap.gainL
      right[idx] += tap.gainR
    }
  }

  // Diffuse exponential tail with gentle onset bloom and warm 1-pole HF damping (~4.2 kHz)
  const tailStartIdx = Math.round(0.014 * fs)
  const onsetLen = Math.max(1, Math.round(0.025 * fs))
  const rt60Sec = Math.max(0.35, dur * 0.9)
  const decayRate = (Math.LN10 * 3) / rt60Sec // -60 dB at rt60Sec
  const lpfAlpha = 1 - Math.exp((-2 * Math.PI * 4200) / fs)

  let lpL = 0
  let lpR = 0
  const invSqrtFs = 1 / Math.sqrt(fs)

  for (let i = tailStartIdx; i < length; i++) {
    const t = (i - tailStartIdx) / fs
    const onset = i - tailStartIdx < onsetLen ? (i - tailStartIdx) / onsetLen : 1
    const env = onset * Math.exp(-decayRate * t)

    // Sum two uniform draws for softer triangular noise distribution
    const nL = randL() + randL() - 1
    const nR = randR() + randR() - 1
    lpL += lpfAlpha * (nL - lpL)
    lpR += lpfAlpha * (nR - lpR)

    left[i] += lpL * env * invSqrtFs * 22
    right[i] += lpR * env * invSqrtFs * 22
  }

  // Smooth 15ms tail fade-out to zero
  const fadeOutLen = Math.min(length, Math.round(0.015 * fs))
  for (let i = 0; i < fadeOutLen; i++) {
    const w = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeOutLen))
    const idx = length - fadeOutLen + i
    left[idx] *= w
    right[idx] *= w
  }

  // Vocal-band [200, 3000] Hz DFT RMS normalization so ConvolverNode (normalize = false)
  // produces identical perceptual wet levels across 44.1 / 48 / 96 kHz.
  // Target RMS gain ~ 0.555 (-5.11 dB), matching 48 kHz studio room calibration.
  const targetVocalGain = 0.555
  let norm = 1
  if (length <= 1 << 22) {
    const fftSize = Math.max(4, nextPow2(length))
    const re = new Float64Array(fftSize)
    const im = new Float64Array(fftSize)
    for (let i = 0; i < length; i++) {
      re[i] = left[i]
      im[i] = right[i]
    }
    fftComplex(re, im)

    const halfN = fftSize >>> 1
    const kMin = Math.max(1, Math.min(halfN - 1, Math.ceil((200 * fftSize) / fs)))
    const kMax = Math.max(kMin, Math.min(halfN - 1, Math.floor((3000 * fftSize) / fs)))
    let bandPowerSum = 0
    for (let k = kMin; k <= kMax; k++) {
      const mk = fftSize - k
      const pPos = re[k] * re[k] + im[k] * im[k]
      const pNeg = re[mk] * re[mk] + im[mk] * im[mk]
      // For z = L + i*R (L, R real): 0.5 * (|L[k]|^2 + |R[k]|^2) = 0.25 * (|Z[k]|^2 + |Z[N-k]|^2)
      bandPowerSum += 0.25 * (pPos + pNeg)
    }
    const vocalRmsGain = Math.sqrt(bandPowerSum / (kMax - kMin + 1))
    if (vocalRmsGain > 1e-12) {
      norm = targetVocalGain / vocalRmsGain
    }
  } else {
    let sumSqL = 0
    let sumSqR = 0
    for (let i = 0; i < length; i++) {
      sumSqL += left[i] * left[i]
      sumSqR += right[i] * right[i]
    }
    const avgRmsEnergy = Math.sqrt(0.5 * (sumSqL + sumSqR))
    if (avgRmsEnergy > 1e-12) {
      norm = (0.35 * Math.sqrt(48000 / fs)) / avgRmsEnergy
    }
  }

  for (let i = 0; i < length; i++) {
    left[i] *= norm
    right[i] *= norm
  }

  return [left, right]
}
