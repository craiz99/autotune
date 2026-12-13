import {
  synthesizeFormantVocal,
  VOWEL_FORMANTS,
  type FormantVocalOptions,
  type VowelId,
} from '@dsp/demoVocalSynth'
import { fftComplex, ifftComplex, nextPow2 } from '@dsp/fft'
import { clamp, midiToHz } from '@shared/musicTheory'

export { synthesizeFormantVocal, VOWEL_FORMANTS, type FormantVocalOptions, type VowelId }

export function synthSteadyVowel(
  midi: number,
  durationSec: number,
  sampleRate: number,
  vowel: VowelId = 'a',
  amplitude = 0.45,
): Float32Array {
  const f0 = midiToHz(midi)
  return synthesizeFormantVocal({
    durationSec,
    sampleRate,
    f0AtSec: () => f0,
    vowel,
    amplitude,
  })
}

export function synthVibratoVowel(
  centerMidi: number,
  vibDepthCents: number,
  vibRateHz: number,
  durationSec: number,
  sampleRate: number,
  vowel: VowelId = 'a',
  amplitude = 0.45,
): Float32Array {
  return synthesizeFormantVocal({
    durationSec,
    sampleRate,
    f0AtSec: (t) => midiToHz(centerMidi + (vibDepthCents / 100) * Math.sin(2 * Math.PI * vibRateHz * t)),
    vowel,
    amplitude,
  })
}

export function synthLegatoStep(
  midi1: number,
  midi2: number,
  stepTimeSec: number,
  durationSec: number,
  sampleRate: number,
  transitionMs = 15,
  vowel: VowelId = 'a',
): Float32Array {
  const halfTrans = (transitionMs / 1000) * 0.5
  return synthesizeFormantVocal({
    durationSec,
    sampleRate,
    f0AtSec: (t) => {
      if (t <= stepTimeSec - halfTrans) return midiToHz(midi1)
      if (t >= stepTimeSec + halfTrans) return midiToHz(midi2)
      const u = (t - (stepTimeSec - halfTrans)) / Math.max(1e-6, 2 * halfTrans)
      const s = u * u * (3 - 2 * u)
      return midiToHz(midi1 + s * (midi2 - midi1))
    },
    vowel,
    amplitude: 0.45,
  })
}

/**
 * Deterministic high-frequency noise burst (> 4 kHz) simulating an unvoiced sibilant (/s/).
 */
export function synthSibilantBurst(
  durationSec: number,
  sampleRate: number,
  amplitude = 0.14,
  seed = 0x99887766,
): Float32Array {
  const n = Math.max(0, Math.round(durationSec * sampleRate))
  const out = new Float32Array(n)
  if (n === 0) return out

  let a = seed >>> 0
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  // Two cascaded first-order differentiators for bright high-pass sibilance (> 4 kHz)
  let prev1 = 0
  let prev2 = 0
  let peak = 0
  const fade = Math.min(Math.floor(n / 4), Math.round(0.01 * sampleRate))

  for (let i = 0; i < n; i++) {
    const wn = rand() * 2 - 1
    const d1 = wn - prev1
    prev1 = wn
    const d2 = d1 - prev2
    prev2 = d1

    let env = 1
    if (fade > 0 && i < fade) env = i / fade
    else if (fade > 0 && i >= n - fade) env = (n - 1 - i) / fade

    const v = d2 * env
    out[i] = v
    if (Math.abs(v) > peak) peak = Math.abs(v)
  }

  if (peak > 1e-8) {
    const scale = amplitude / peak
    for (let i = 0; i < n; i++) out[i] *= scale
  }
  return out
}

export function concatFloat32(...arrays: Float32Array[]): Float32Array {
  let total = 0
  for (const a of arrays) total += a.length
  const out = new Float32Array(total)
  let offset = 0
  for (const a of arrays) {
    out.set(a, offset)
    offset += a.length
  }
  return out
}

export function median(values: number[]): number {
  if (values.length === 0) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >>> 1
  return sorted.length % 2 === 0 ? 0.5 * (sorted[mid - 1] + sorted[mid]) : sorted[mid]
}

/**
 * Measure dominant modulation frequency (Hz) of a pitch contour slice using a zero-padded FFT.
 */
export function measureModulationPeakHz(
  series: number[],
  hopSec: number,
  minHz = 2.0,
  maxHz = 12.0,
): { peakHz: number; magnitude: number } {
  if (series.length < 8) return { peakHz: 0, magnitude: 0 }

  let mean = 0
  for (const v of series) mean += v
  mean /= series.length

  const fftSize = Math.max(4096, nextPow2(series.length * 8))
  const re = new Float64Array(fftSize)
  const im = new Float64Array(fftSize)

  let winSum = 0
  for (let i = 0; i < series.length; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (series.length - 1)))
    re[i] = (series[i] - mean) * w
    winSum += w
  }

  fftComplex(re, im)

  const fsFrames = 1 / hopSec
  const binMin = Math.max(1, Math.floor((minHz * fftSize) / fsFrames))
  const binMax = Math.min((fftSize >>> 1) - 1, Math.ceil((maxHz * fftSize) / fsFrames))

  let bestBin = binMin
  let bestMag = -1
  for (let b = binMin; b <= binMax; b++) {
    const mag = Math.hypot(re[b], im[b])
    if (mag > bestMag) {
      bestMag = mag
      bestBin = b
    }
  }

  // Parabolic refinement around peak bin
  let delta = 0
  if (bestBin > binMin && bestBin < binMax) {
    const m0 = Math.hypot(re[bestBin - 1], im[bestBin - 1])
    const m1 = bestMag
    const m2 = Math.hypot(re[bestBin + 1], im[bestBin + 1])
    const denom = 2 * (m0 - 2 * m1 + m2)
    if (denom < -1e-12) {
      delta = clamp((m0 - m2) / denom, -0.5, 0.5)
    }
  }

  const peakHz = ((bestBin + delta) * fsFrames) / fftSize
  // Amplitude of sine wave recovered from Hann-windowed spectrum = 2 * mag / winSum
  const amplitude = (2 * bestMag) / Math.max(1e-9, winSum)
  return { peakHz, magnitude: amplitude }
}

/**
 * Estimate vocal tract formant peaks (F1, F2) via homomorphic real-cepstrum liftering
 * over the steady middle portion of a vocal buffer.
 */
export function estimateFormantPeaksCepstral(
  samples: Float32Array,
  sampleRate: number,
  lifterMs = 2.6,
): { f1Hz: number; f2Hz: number; envelopeDb: Float64Array; binHz: number } {
  const fftSize = 4096
  const start = Math.max(0, Math.floor(samples.length * 0.35))
  const end = Math.min(samples.length, Math.floor(samples.length * 0.65))
  const avail = end - start

  const numAvg = Math.max(1, Math.min(5, Math.floor((avail - fftSize) / 512) + 1))
  const avgLogMag = new Float64Array(fftSize)

  const re = new Float64Array(fftSize)
  const im = new Float64Array(fftSize)

  for (let k = 0; k < numAvg; k++) {
    const offset =
      numAvg === 1
        ? Math.max(0, Math.min(samples.length - fftSize, Math.floor((samples.length - fftSize) * 0.5)))
        : start + k * Math.floor((avail - fftSize) / Math.max(1, numAvg - 1))

    re.fill(0)
    im.fill(0)
    const len = Math.min(fftSize, samples.length - offset)
    for (let i = 0; i < len; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (len - 1)))
      // Mild pre-emphasis (+6 dB/oct) counteracts glottal -9 dB/oct rolloff so formants stand out clearly
      const prev = i > 0 ? samples[offset + i - 1] : 0
      re[i] = (samples[offset + i] - 0.92 * prev) * w
    }

    fftComplex(re, im)
    for (let b = 0; b < fftSize; b++) {
      const mag = Math.hypot(re[b], im[b])
      avgLogMag[b] += Math.log(mag + 1e-8) / numAvg
    }
  }

  // Real cepstrum = IFFT(log|X|)
  const cepRe = Float64Array.from(avgLogMag)
  const cepIm = new Float64Array(fftSize)
  ifftComplex(cepRe, cepIm)

  // Low-quefrency raised-cosine lifter removes pitch harmonics while retaining vocal-tract envelope
  const qCut = Math.max(8, Math.round((lifterMs / 1000) * sampleRate))
  for (let q = 1; q < fftSize; q++) {
    const dist = Math.min(q, fftSize - q)
    if (dist > qCut) {
      cepRe[q] = 0
    } else if (dist > qCut * 0.65) {
      const u = (dist - qCut * 0.65) / (qCut * 0.35)
      cepRe[q] *= 0.5 * (1 + Math.cos(Math.PI * u))
    }
    cepIm[q] = 0
  }

  // Smooth log spectral envelope = FFT(liftered cepstrum)
  fftComplex(cepRe, cepIm)

  const half = fftSize >>> 1
  const envelopeDb = new Float64Array(half)
  const scaleDb = 20 / Math.LN10
  for (let b = 0; b < half; b++) {
    envelopeDb[b] = cepRe[b] * scaleDb
  }

  const binHz = sampleRate / fftSize

  const findPeakInRange = (loHz: number, hiHz: number): number => {
    const bLo = Math.max(1, Math.floor(loHz / binHz))
    const bHi = Math.min(half - 2, Math.ceil(hiHz / binHz))
    let bestB = bLo
    let bestV = Number.NEGATIVE_INFINITY
    for (let b = bLo; b <= bHi; b++) {
      if (envelopeDb[b] > bestV) {
        bestV = envelopeDb[b]
        bestB = b
      }
    }
    // Parabolic refinement
    if (bestB > bLo && bestB < bHi) {
      const y0 = envelopeDb[bestB - 1]
      const y1 = envelopeDb[bestB]
      const y2 = envelopeDb[bestB + 1]
      const denom = 2 * (y0 - 2 * y1 + y2)
      if (denom < -1e-12) {
        const delta = clamp((y0 - y2) / denom, -0.5, 0.5)
        return (bestB + delta) * binHz
      }
    }
    return bestB * binHz
  }

  return {
    f1Hz: findPeakInRange(450, 950),
    f2Hz: findPeakInRange(950, 1600),
    envelopeDb,
    binHz,
  }
}

/**
 * Estimate vocal-tract formant peaks (F1, F2) via autocorrelation LPC (Levinson-Durbin)
 * downsampled to ~12 kHz (order 14), recovering the true all-pole vocal-tract resonances
 * without harmonic-spacing bias.
 */
export function estimateFormantPeaksLpc(
  samples: Float32Array,
  sampleRate: number,
): { f1Hz: number; f2Hz: number } {
  const start = Math.max(0, Math.floor(samples.length * 0.3))
  const end = Math.min(samples.length, Math.floor(samples.length * 0.7))
  const slice = samples.subarray(start, end)

  // Low-pass & decimate to ~12 kHz for classic vocal-tract LPC (order = fs/1000 + 2)
  const decim = Math.max(1, Math.round(sampleRate / 12000))
  const lpcFs = sampleRate / decim
  const cutoff = 0.42 * lpcFs
  // Simple zero-phase 2nd-order Butterworth LPF inline
  const w0 = (2 * Math.PI * cutoff) / sampleRate
  const cosW0 = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2
  const a0 = 1 + alpha
  const b0 = ((1 - cosW0) * 0.5) / a0
  const b1 = (1 - cosW0) / a0
  const b2 = b0
  const fa1 = (-2 * cosW0) / a0
  const fa2 = (1 - alpha) / a0

  const filtered = new Float64Array(slice.length)
  let z1 = 0
  let z2 = 0
  for (let i = 0; i < slice.length; i++) {
    const x = slice[i]
    const y = b0 * x + z1
    z1 = b1 * x - fa1 * y + z2
    z2 = b2 * x - fa2 * y
    filtered[i] = y
  }
  z1 = 0
  z2 = 0
  for (let i = slice.length - 1; i >= 0; i--) {
    const x = filtered[i]
    const y = b0 * x + z1
    z1 = b1 * x - fa1 * y + z2
    z2 = b2 * x - fa2 * y
    filtered[i] = y
  }

  const decLen = Math.floor(slice.length / decim)
  const dec = new Float64Array(decLen)
  for (let i = 0; i < decLen; i++) {
    dec[i] = filtered[i * decim]
  }

  // Pre-emphasis + Hann window
  const win = new Float64Array(decLen)
  for (let i = 0; i < decLen; i++) {
    const prev = i > 0 ? dec[i - 1] : dec[0]
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, decLen - 1)))
    win[i] = (dec[i] - 0.94 * prev) * w
  }

  // Autocorrelation r[0..order]
  const order = 14
  const r = new Float64Array(order + 1)
  for (let lag = 0; lag <= order; lag++) {
    let sum = 0
    for (let i = 0; i < decLen - lag; i++) {
      sum += win[i] * win[i + lag]
    }
    r[lag] = sum
  }

  // Levinson-Durbin recursion
  const a = new Float64Array(order + 1)
  const aPrev = new Float64Array(order + 1)
  a[0] = 1
  let err = Math.max(1e-12, r[0])

  for (let m = 1; m <= order; m++) {
    let acc = r[m]
    for (let j = 1; j < m; j++) {
      acc += a[j] * r[m - j]
    }
    const km = -acc / err
    aPrev.set(a)
    a[m] = km
    for (let j = 1; j < m; j++) {
      a[j] = aPrev[j] + km * aPrev[m - j]
    }
    err *= Math.max(1e-6, 1 - km * km)
  }

  // Evaluate 1 / |A(e^{jw})| via zero-padded 4096-point FFT
  const fftSize = 4096
  const re = new Float64Array(fftSize)
  const im = new Float64Array(fftSize)
  for (let i = 0; i <= order; i++) re[i] = a[i]
  fftComplex(re, im)

  const half = fftSize >>> 1
  const envDb = new Float64Array(half)
  for (let b = 0; b < half; b++) {
    const mag = Math.hypot(re[b], im[b])
    envDb[b] = -20 * Math.log10(Math.max(1e-9, mag))
  }

  const binHz = lpcFs / fftSize
  const findPeak = (loHz: number, hiHz: number): number => {
    const bLo = Math.max(1, Math.floor(loHz / binHz))
    const bHi = Math.min(half - 2, Math.ceil(hiHz / binHz))
    let bestB = bLo
    let bestV = Number.NEGATIVE_INFINITY
    for (let b = bLo; b <= bHi; b++) {
      if (envDb[b] > bestV) {
        bestV = envDb[b]
        bestB = b
      }
    }
    if (bestB > bLo && bestB < bHi) {
      const y0 = envDb[bestB - 1]
      const y1 = envDb[bestB]
      const y2 = envDb[bestB + 1]
      const denom = 2 * (y0 - 2 * y1 + y2)
      if (denom < -1e-12) {
        return (bestB + clamp((y0 - y2) / denom, -0.5, 0.5)) * binHz
      }
    }
    return bestB * binHz
  }

  return {
    f1Hz: findPeak(450, 950),
    f2Hz: findPeak(950, 1600),
  }
}

export function pearsonCorrelation(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  if (n === 0) return 0
  let sumA = 0
  let sumB = 0
  for (let i = 0; i < n; i++) {
    sumA += a[i]
    sumB += b[i]
  }
  const meanA = sumA / n
  const meanB = sumB / n
  let num = 0
  let denA = 0
  let denB = 0
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA
    const db = b[i] - meanB
    num += da * db
    denA += da * da
    denB += db * db
  }
  const denom = Math.sqrt(denA * denB)
  return denom > 1e-12 ? num / denom : 0
}
