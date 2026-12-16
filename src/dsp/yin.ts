import { clamp, hzToMidi } from '../shared/musicTheory'
import type { VoicedSegment } from '../shared/types'
import { fftComplex, ifftRealHermitian, nextPow2 } from './fft'

export interface YinAnalysisResult {
  sampleRate: number
  hopSamples: number
  windowSamples: number
  frameCentersSec: Float32Array
  /** Continuous MIDI note per frame; NaN when unvoiced */
  rawMidi: Float32Array
  /** 1 = voiced, 0 = unvoiced */
  voiced: Uint8Array
  voicingConfidence: Float32Array
  rms: Float32Array
  voicedSegments: VoicedSegment[]
}

export interface BiquadCoeffs {
  b0: number
  b1: number
  b2: number
  a1: number
  a2: number
}

/**
 * 2nd-order Butterworth high-pass filter coefficients (Q = 1/sqrt(2)).
 */
export function butterworthHighpassCoeffs(cutoffHz: number, sampleRate: number): BiquadCoeffs {
  const fc = clamp(cutoffHz, 5, sampleRate * 0.45)
  const w0 = (2 * Math.PI * fc) / sampleRate
  const cosW0 = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2
  const a0 = 1 + alpha
  const c = (1 + cosW0) * 0.5
  return {
    b0: c / a0,
    b1: -(1 + cosW0) / a0,
    b2: c / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  }
}

/**
 * 2nd-order Butterworth low-pass filter coefficients (Q = 1/sqrt(2)).
 */
export function butterworthLowpassCoeffs(cutoffHz: number, sampleRate: number): BiquadCoeffs {
  const fc = clamp(cutoffHz, 20, sampleRate * 0.45)
  const w0 = (2 * Math.PI * fc) / sampleRate
  const cosW0 = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2
  const a0 = 1 + alpha
  const c = (1 - cosW0) * 0.5
  return {
    b0: c / a0,
    b1: (1 - cosW0) / a0,
    b2: c / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  }
}

/**
 * Return a copy with non-finite samples replaced by 0 (zero-copy fast path when already clean).
 */
function sanitizeSignal(input: Float32Array): Float32Array {
  for (let i = 0; i < input.length; i++) {
    if (!Number.isFinite(input[i])) {
      const clean = new Float32Array(input.length)
      for (let j = 0; j < input.length; j++) {
        const v = input[j]
        clean[j] = Number.isFinite(v) ? v : 0
      }
      return clean
    }
  }
  return input
}

/**
 * Zero-phase forward + backward biquad filter with edge reflection padding
 * and steady-state initial conditions (zi * x[0]) to eliminate startup/ending
 * transients and group delay.
 */
export function applyZeroPhaseBiquad(
  input: Float32Array,
  coeffs: BiquadCoeffs,
  padSamples = 512,
): Float32Array {
  const n = input.length
  if (n === 0) return new Float32Array(0)
  if (n === 1) {
    const out = new Float32Array(1)
    out[0] = Number.isFinite(input[0]) ? input[0] : 0
    return out
  }

  const safeInput = sanitizeSignal(input)
  const pad = Math.min(padSamples, n - 1)
  const totalLen = n + 2 * pad
  const buf = new Float64Array(totalLen)

  const x0 = safeInput[0]
  const xLast = safeInput[n - 1]
  for (let i = 0; i < pad; i++) {
    buf[pad - 1 - i] = 2 * x0 - safeInput[i + 1]
    buf[pad + n + i] = 2 * xLast - safeInput[n - 2 - i]
  }
  for (let i = 0; i < n; i++) {
    buf[pad + i] = safeInput[i]
  }

  const { b0, b1, b2, a1, a2 } = coeffs
  const denom = 1 + a1 + a2
  const dcGain = Math.abs(denom) > 1e-12 ? (b0 + b1 + b2) / denom : 0
  const zi1 = dcGain - b0
  const zi2 = b2 - a2 * dcGain

  let z1 = zi1 * buf[0]
  let z2 = zi2 * buf[0]
  for (let i = 0; i < totalLen; i++) {
    const x = buf[i]
    const y = b0 * x + z1
    z1 = b1 * x - a1 * y + z2
    z2 = b2 * x - a2 * y
    buf[i] = y
  }

  z1 = zi1 * buf[totalLen - 1]
  z2 = zi2 * buf[totalLen - 1]
  for (let i = totalLen - 1; i >= 0; i--) {
    const x = buf[i]
    const y = b0 * x + z1
    z1 = b1 * x - a1 * y + z2
    z2 = b2 * x - a2 * y
    buf[i] = y
  }

  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = buf[pad + i]
  }
  return out
}

/**
 * Zero-phase 2x anti-aliased decimation using a symmetric 5-tap binomial LPF [1, 4, 6, 4, 1]/16.
 * Attenuates Nyquist aliasing completely while keeping [65, 2000] Hz intact.
 */
function decimate2x(input: Float32Array): Float32Array {
  const n = input.length
  const outLen = Math.floor(n / 2)
  const out = new Float32Array(outLen)
  if (outLen === 0) return out

  for (let i = 0; i < outLen; i++) {
    const idx = i << 1
    const xm2 = idx >= 2 ? input[idx - 2] : input[0]
    const xm1 = idx >= 1 ? input[idx - 1] : input[0]
    const x0 = input[idx]
    const xp1 = idx + 1 < n ? input[idx + 1] : input[n - 1]
    const xp2 = idx + 2 < n ? input[idx + 2] : input[n - 1]
    out[i] = (xm2 + 4 * xm1 + 6 * x0 + 4 * xp1 + xp2) * 0.0625
  }
  return out
}

/**
 * Phase-safe mono downmix for pitch analysis.
 * Sanitizes non-finite samples and selects the dominant channel when stereo cancels
 * (RMS(L+R) < 0.5 * max(RMS(L), RMS(R))) or is hard-panned (min(RMS) < 0.1 * max(RMS)).
 */
export function downmixForAnalysis(channels: Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0)
  if (channels.length === 1) return sanitizeSignal(channels[0])

  const n = channels[0].length
  const left = channels[0]
  const right = channels[1]

  let sumSqL = 0
  let sumSqR = 0
  let sumSqMix = 0
  for (let i = 0; i < n; i++) {
    const rawL = left[i]
    const rawR = right[i]
    const l = Number.isFinite(rawL) ? rawL : 0
    const r = Number.isFinite(rawR) ? rawR : 0
    const m = 0.5 * (l + r)
    sumSqL += l * l
    sumSqR += r * r
    sumSqMix += m * m
  }

  const rmsL = Math.sqrt(sumSqL / Math.max(1, n))
  const rmsR = Math.sqrt(sumSqR / Math.max(1, n))
  const rmsSum = Math.sqrt(sumSqMix / Math.max(1, n)) * 2
  const maxRms = Math.max(rmsL, rmsR)
  const minRms = Math.min(rmsL, rmsR)

  if (maxRms > 0 && (rmsSum < 0.5 * maxRms || (channels.length === 2 && minRms < 0.1 * maxRms))) {
    return sanitizeSignal(rmsL >= rmsR ? left : right)
  }

  const mono = new Float32Array(n)
  const scale = 1 / channels.length
  for (let i = 0; i < n; i++) {
    let acc = 0
    for (let c = 0; c < channels.length; c++) {
      const v = channels[c][i]
      if (Number.isFinite(v)) acc += v
    }
    mono[i] = acc * scale
  }
  return mono
}

const ENTER_CMNDF = 0.15
const STAY_CMNDF = 0.25
// -46 dBFS (~0.00501), -54 dBFS (~0.001995)
const ENTER_RMS = Math.pow(10, -46 / 20)
const STAY_RMS = Math.pow(10, -54 / 20)
const MAX_CANDIDATES = 3
const UNVOICED_STATE = MAX_CANDIDATES

/**
 * O(N log N) FFT-accelerated YIN pitch estimator with:
 * - Sample-rate-adaptive framing (5 ms hop, 55–1200 Hz F0 range) + 2x/4x anti-aliased decimation
 * - Zero-phase 50 Hz HPF + 2 kHz LPF pre-conditioning on analysis copy only
 * - Half-size Hermitian real-IFFT autocorrelation + zero per-frame allocations
 * - Parabolic interpolation on raw difference function d(tau)
 * - Schmitt-trigger voicing hysteresis + <20ms gap bridging + <15ms blip removal
 * - Lightweight Viterbi DP over top-3 YIN minima + unvoiced state to suppress octave jumps
 */
export function analyzeYin(mono: Float32Array, sampleRate: number): YinAnalysisResult {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    return {
      sampleRate: Number.isFinite(sampleRate) ? sampleRate : 0,
      hopSamples: 0,
      windowSamples: 0,
      frameCentersSec: new Float32Array(0),
      rawMidi: new Float32Array(0),
      voiced: new Uint8Array(0),
      voicingConfidence: new Float32Array(0),
      rms: new Float32Array(0),
      voicedSegments: [],
    }
  }

  const cleanMono = sanitizeSignal(mono)

  // Decimate analysis copy to ~11–12 kHz (vocal F0 <= 1200 Hz << 5.5 kHz Nyquist, LPF @ 2 kHz).
  // Cuts FFT size to 512 and frame work by ~10x while maintaining <1c parabolic accuracy up to 880+ Hz.
  let decim = 1
  let workSignal = cleanMono
  if (sampleRate >= 88200) {
    decim = 8
    workSignal = decimate2x(decimate2x(decimate2x(cleanMono)))
  } else if (sampleRate >= 44100) {
    decim = 4
    workSignal = decimate2x(decimate2x(cleanMono))
  } else if (sampleRate >= 22050) {
    decim = 2
    workSignal = decimate2x(cleanMono)
  }

  const workFs = sampleRate / decim
  const hopWork = Math.max(1, Math.round(workFs * 0.005))
  const tauMin = Math.max(2, Math.floor(workFs / 1200))
  const tauMax = Math.ceil(workFs / 55)
  const wInt = tauMax
  const windowWork = wInt + tauMax

  const hopSamples = hopWork * decim
  const windowSamples = windowWork * decim

  if (workSignal.length < windowWork) {
    return {
      sampleRate,
      hopSamples,
      windowSamples,
      frameCentersSec: new Float32Array(0),
      rawMidi: new Float32Array(0),
      voiced: new Uint8Array(0),
      voicingConfidence: new Float32Array(0),
      rms: new Float32Array(0),
      voicedSegments: [],
    }
  }

  // Pre-condition decimated analysis copy ONLY: zero-phase 50 Hz HPF + 2 kHz LPF
  const padSamples = Math.max(8, Math.round(workFs * 0.02))
  const hpf = applyZeroPhaseBiquad(workSignal, butterworthHighpassCoeffs(50, workFs), padSamples)
  const precond = applyZeroPhaseBiquad(hpf, butterworthLowpassCoeffs(2000, workFs), padSamples)

  const numFrames = Math.floor((workSignal.length - windowWork) / hopWork) + 1
  // For lags 0 <= tau <= tauMax and 0 <= j < wInt, j + tau <= windowWork - 1 < fftSize (zero wrap-around)
  const fftSize = Math.max(4, nextPow2(windowWork))
  const halfFft = fftSize >>> 1

  const frameCentersSec = new Float32Array(numFrames)
  const rawMidi = new Float32Array(numFrames)
  rawMidi.fill(Number.NaN)
  const voiced = new Uint8Array(numFrames)
  const voicingConfidence = new Float32Array(numFrames)
  const rms = new Float32Array(numFrames)

  // Flat preallocated candidate storage (zero heap allocations inside frame loop)
  const candCount = new Uint8Array(numFrames)
  const candMidi = new Float32Array(numFrames * MAX_CANDIDATES)
  const candCmndf = new Float32Array(numFrames * MAX_CANDIDATES)
  const candSubPen = new Float32Array(numFrames * MAX_CANDIDATES)
  const bestCmndfPerFrame = new Float32Array(numFrames)
  bestCmndfPerFrame.fill(1)

  // Global Float64 prefix sum of squared samples (O(N) once instead of O(N*W))
  const globalPrefSq = new Float64Array(precond.length + 1)
  for (let i = 0; i < precond.length; i++) {
    const s = precond[i]
    globalPrefSq[i + 1] = globalPrefSq[i] + s * s
  }

  // Reusable per-frame scratch buffers
  const re = new Float64Array(fftSize)
  const im = new Float64Array(fftSize)
  const prodRe = new Float64Array(fftSize)
  const prodIm = new Float64Array(fftSize)
  const ifftZRe = new Float64Array(halfFft)
  const ifftZIm = new Float64Array(halfFft)
  const acf = new Float64Array(fftSize)
  const diff = new Float64Array(tauMax + 1)
  const cmndf = new Float64Array(tauMax + 1)
  const localMinTaus = new Int32Array(tauMax + 1)
  const localMinVals = new Float64Array(tauMax + 1)
  const selIdx = new Int32Array(MAX_CANDIDATES)

  const invWindowWork = 1 / windowWork

  const refineTau = (tauInt: number): number => {
    if (tauInt >= 1 && tauInt < tauMax) {
      const s0 = diff[tauInt - 1]
      const s1 = diff[tauInt]
      const s2 = diff[tauInt + 1]
      const curv = s0 - 2 * s1 + s2
      if (curv > 1e-12) {
        return tauInt + clamp((s0 - s2) / (2 * curv), -0.5, 0.5)
      }
    }
    return tauInt
  }

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopWork
    frameCentersSec[f] = (f * hopSamples + windowSamples * 0.5) / sampleRate

    const frameEnergy = globalPrefSq[start + windowWork] - globalPrefSq[start]
    const frameRms = frameEnergy > 0 ? Math.sqrt(frameEnergy * invWindowWork) : 0
    rms[f] = frameRms

    if (frameRms < STAY_RMS * 0.5) {
      candCount[f] = 0
      bestCmndfPerFrame[f] = 1
      voicingConfidence[f] = 0
      continue
    }

    // Pack real sequences A[0..wInt-1] and B[0..windowWork-1] into one complex FFT: z = A + i*B
    for (let i = 0; i < wInt; i++) {
      const v = precond[start + i]
      re[i] = v
      im[i] = v
    }
    for (let i = wInt; i < windowWork; i++) {
      re[i] = 0
      im[i] = precond[start + i]
    }
    for (let i = windowWork; i < fftSize; i++) {
      re[i] = 0
      im[i] = 0
    }

    fftComplex(re, im)

    // Unpack conj(A_hat) * B_hat (conjugate-symmetric)
    prodRe[0] = re[0] * im[0]
    prodIm[0] = 0
    for (let k = 1; k < halfFft; k++) {
      const mk = fftSize - k
      const zr = re[k]
      const zi = im[k]
      const mr = re[mk]
      const mi = im[mk]

      const ar = 0.5 * (zr + mr)
      const ai = 0.5 * (zi - mi)
      const br = 0.5 * (zi + mi)
      const bi = 0.5 * (mr - zr)

      const pr = ar * br + ai * bi
      const pi = ar * bi - ai * br
      prodRe[k] = pr
      prodIm[k] = pi
      prodRe[mk] = pr
      prodIm[mk] = -pi
    }
    prodRe[halfFft] = re[halfFft] * im[halfFft]
    prodIm[halfFft] = 0

    // Half-size Hermitian real IFFT -> acf[0..tauMax]
    ifftRealHermitian(prodRe, prodIm, ifftZRe, ifftZIm, acf)

    // Difference function d(tau) and CMNDF d'(tau)
    const e0 = globalPrefSq[start + wInt] - globalPrefSq[start]
    diff[0] = 0
    cmndf[0] = 1
    let runningSum = 0
    for (let tau = 1; tau <= tauMax; tau++) {
      const eTau = globalPrefSq[start + tau + wInt] - globalPrefSq[start + tau]
      const d = e0 + eTau - 2 * acf[tau]
      const clampedD = d > 0 ? d : 0
      diff[tau] = clampedD
      runningSum += clampedD
      cmndf[tau] = runningSum > 1e-12 ? (clampedD * tau) / runningSum : 1
    }

    // Collect local minima of CMNDF in [tauMin, tauMax], evaluating parabolic vertex depth
    // so high-F0 half-integer lags (e.g. 880 Hz at 11–12 kHz) accurately reflect their true dip depth.
    // Because tauMin >= 2, cmndf[tauMin - 1] is always valid and prevents >1200 Hz tones from
    // triggering false boundary minima at tauMin.
    let numMins = 0
    let globalMinTau = tauMin
    let globalMinVal = cmndf[tauMin]
    for (let tau = tauMin; tau <= tauMax; tau++) {
      const v = cmndf[tau]
      if (v < globalMinVal) {
        globalMinVal = v
        globalMinTau = tau
      }
      const left = cmndf[tau - 1]
      const right = tau < tauMax ? cmndf[tau + 1] : Number.POSITIVE_INFINITY
      if (v <= left && v < right) {
        let dipVal = v
        if (tau < tauMax) {
          const curv = left - 2 * v + right
          if (curv > 1e-12) {
            const slope = left - right
            const interpV = v - (slope * slope) / (8 * curv)
            dipVal = interpV > 0 ? interpV : 0
          }
        }
        localMinTaus[numMins] = tau
        localMinVals[numMins] = dipVal
        numMins++
      }
    }

    if (numMins === 0) {
      localMinTaus[0] = globalMinTau
      localMinVals[0] = globalMinVal
      numMins = 1
    }

    // Identify first YIN dip below threshold and first strong dip (< ENTER_CMNDF)
    let firstGoodIdx = -1
    let firstStrongTau = -1
    for (let i = 0; i < numMins; i++) {
      const v = localMinVals[i]
      if (firstGoodIdx < 0 && v < STAY_CMNDF) {
        firstGoodIdx = i
      }
      if (firstStrongTau < 0 && v < ENTER_CMNDF) {
        firstStrongTau = refineTau(localMinTaus[i])
      }
    }

    // Select up to MAX_CANDIDATES distinct local minima
    let numSel = 0
    if (firstGoodIdx >= 0) {
      selIdx[numSel++] = firstGoodIdx
    }

    while (numSel < MAX_CANDIDATES && numSel < numMins) {
      let bestIdx = -1
      let bestVal = Number.POSITIVE_INFINITY
      for (let i = 0; i < numMins; i++) {
        let already = false
        for (let s = 0; s < numSel; s++) {
          if (selIdx[s] === i) {
            already = true
            break
          }
        }
        if (already) continue
        if (localMinVals[i] < bestVal) {
          bestVal = localMinVals[i]
          bestIdx = i
        }
      }
      if (bestIdx < 0) break
      selIdx[numSel++] = bestIdx
    }

    const baseOut = f * MAX_CANDIDATES
    let frameBestCmndf = 1

    for (let s = 0; s < numSel; s++) {
      const idx = selIdx[s]
      const tauInt = localMinTaus[idx]
      const cVal = localMinVals[idx]
      if (cVal < frameBestCmndf) frameBestCmndf = cVal

      // Parabolic interpolation on RAW difference function d(tau)
      const refinedTau = refineTau(tauInt)
      const f0 = workFs / refinedTau
      const midi = hzToMidi(f0)

      let subPen = 0
      if (firstStrongTau > 0 && refinedTau > firstStrongTau * 1.5) {
        const ratio = refinedTau / firstStrongTau
        const nearestInt = Math.round(ratio)
        if (nearestInt >= 2 && Math.abs(ratio - nearestInt) < 0.08) {
          subPen = 0.35 * (nearestInt - 1)
        }
      }

      candMidi[baseOut + s] = midi
      candCmndf[baseOut + s] = cVal
      candSubPen[baseOut + s] = subPen
    }

    candCount[f] = numSel
    bestCmndfPerFrame[f] = frameBestCmndf
    voicingConfidence[f] = clamp(1 - frameBestCmndf, 0, 1)
  }

  // Schmitt-trigger voicing hysteresis pass
  let isVoiced = false
  for (let f = 0; f < numFrames; f++) {
    const c = bestCmndfPerFrame[f]
    const r = rms[f]
    if (!isVoiced) {
      if (c < ENTER_CMNDF && r > ENTER_RMS) {
        isVoiced = true
      }
    } else {
      if (!(c < STAY_CMNDF && r > STAY_RMS)) {
        isVoiced = false
      }
    }
    voiced[f] = isVoiced ? 1 : 0
  }

  const hopSec = hopSamples / sampleRate
  const maxGapFrames = Math.floor(0.02 / hopSec) // bridge unvoiced gaps < 20ms
  const minVoicedFrames = Math.ceil(0.015 / hopSec) // drop isolated voiced blips < 15ms

  // Bridge brief unvoiced gaps (< 20ms) between voiced regions
  {
    let f = 0
    while (f < numFrames) {
      if (voiced[f] === 0) {
        const gapStart = f
        while (f < numFrames && voiced[f] === 0) f++
        const gapEnd = f
        const gapLen = gapEnd - gapStart
        if (gapStart > 0 && gapEnd < numFrames && gapLen < maxGapFrames) {
          for (let g = gapStart; g < gapEnd; g++) {
            voiced[g] = 1
          }
        }
      } else {
        f++
      }
    }
  }

  // Drop isolated voiced blips (< 15ms)
  {
    let f = 0
    while (f < numFrames) {
      if (voiced[f] === 1) {
        const segStart = f
        while (f < numFrames && voiced[f] === 1) f++
        const segLen = f - segStart
        if (segLen < minVoicedFrames) {
          for (let s = segStart; s < f; s++) {
            voiced[s] = 0
          }
        }
      } else {
        f++
      }
    }
  }

  // Lightweight Viterbi DP over top-3 YIN minima + unvoiced state (4 states/frame)
  const numStates = MAX_CANDIDATES + 1
  const dpCost = new Float64Array(numStates)
  const nextCost = new Float64Array(numStates)
  const backptr = new Int8Array(numFrames * numStates)

  const frameObsCost = (f: number, state: number): number => {
    const isSchmittVoiced = voiced[f] === 1
    if (state === UNVOICED_STATE) {
      return isSchmittVoiced ? 1.8 : 0.0
    }
    if (state >= candCount[f]) return 1e9
    if (rms[f] < STAY_RMS * 0.5) return 1e9
    const idx = f * MAX_CANDIDATES + state
    let cost = candCmndf[idx] * 6.0 + candSubPen[idx]
    if (!isSchmittVoiced) {
      cost += 1.4
    }
    return cost
  }

  for (let s = 0; s < numStates; s++) {
    dpCost[s] = frameObsCost(0, s)
    backptr[s] = -1
  }

  for (let f = 1; f < numFrames; f++) {
    const prevBase = (f - 1) * MAX_CANDIDATES
    const currBase = f * MAX_CANDIDATES
    const rowOffset = f * numStates

    for (let curr = 0; curr < numStates; curr++) {
      const obs = frameObsCost(f, curr)
      if (obs >= 1e8) {
        nextCost[curr] = 1e9
        backptr[rowOffset + curr] = UNVOICED_STATE
        continue
      }

      let bestPrev = UNVOICED_STATE
      let bestTotal = Number.POSITIVE_INFINITY
      const currMidi = curr < MAX_CANDIDATES ? candMidi[currBase + curr] : 0

      for (let prev = 0; prev < numStates; prev++) {
        const pc = dpCost[prev]
        if (pc >= 1e8) continue

        let trans = 0
        if (prev === UNVOICED_STATE && curr === UNVOICED_STATE) {
          trans = 0
        } else if (prev === UNVOICED_STATE && curr !== UNVOICED_STATE) {
          trans = 0.5
        } else if (prev !== UNVOICED_STATE && curr === UNVOICED_STATE) {
          trans = 0.4
        } else {
          const prevMidi = candMidi[prevBase + prev]
          const diffSt = Math.abs(currMidi - prevMidi)
          trans = 0.1 * Math.min(diffSt, 6) + 0.025 * Math.max(0, diffSt - 6)
          if (Math.abs(diffSt - 12) < 1.5 || Math.abs(diffSt - 24) < 1.5) {
            trans += 2.4
          }
        }

        const total = pc + trans + obs
        if (total < bestTotal) {
          bestTotal = total
          bestPrev = prev
        }
      }

      nextCost[curr] = bestTotal
      backptr[rowOffset + curr] = bestPrev
    }

    dpCost.set(nextCost)
  }

  // Backtrack optimal Viterbi path
  const bestState = new Int8Array(numFrames)
  let lastState = UNVOICED_STATE
  let minFinal = Number.POSITIVE_INFINITY
  for (let s = 0; s < numStates; s++) {
    if (dpCost[s] < minFinal) {
      minFinal = dpCost[s]
      lastState = s
    }
  }
  bestState[numFrames - 1] = lastState
  for (let f = numFrames - 1; f > 0; f--) {
    bestState[f - 1] = backptr[f * numStates + bestState[f]]
  }

  for (let f = 0; f < numFrames; f++) {
    if (voiced[f] === 0) {
      rawMidi[f] = Number.NaN
      voicingConfidence[f] = 0
      continue
    }
    const st = bestState[f]
    const cnt = candCount[f]
    const base = f * MAX_CANDIDATES
    if (st >= 0 && st < cnt) {
      rawMidi[f] = candMidi[base + st]
    } else {
      rawMidi[f] = Number.NaN
    }
  }

  // Linearly interpolate bridged gap frames inside voiced segments
  for (let f = 0; f < numFrames; f++) {
    if (voiced[f] === 1 && !Number.isFinite(rawMidi[f])) {
      let left = f - 1
      while (left >= 0 && voiced[left] === 1 && !Number.isFinite(rawMidi[left])) left--
      let right = f + 1
      while (right < numFrames && voiced[right] === 1 && !Number.isFinite(rawMidi[right])) right++

      const hasLeft = left >= 0 && voiced[left] === 1 && Number.isFinite(rawMidi[left])
      const hasRight = right < numFrames && voiced[right] === 1 && Number.isFinite(rawMidi[right])
      if (hasLeft && hasRight) {
        const t = (f - left) / (right - left)
        rawMidi[f] = rawMidi[left] + t * (rawMidi[right] - rawMidi[left])
      } else if (hasLeft) {
        rawMidi[f] = rawMidi[left]
      } else if (hasRight) {
        rawMidi[f] = rawMidi[right]
      } else {
        voiced[f] = 0
        rawMidi[f] = Number.NaN
      }
    }
  }

  // Extract contiguous voiced segments
  const voicedSegments: VoicedSegment[] = []
  {
    let f = 0
    while (f < numFrames) {
      if (voiced[f] === 1) {
        const startFrame = f
        while (f < numFrames && voiced[f] === 1) f++
        const endFrame = f - 1

        let startSample =
          startFrame === 0
            ? 0
            : Math.max(0, Math.round(frameCentersSec[startFrame] * sampleRate - hopSamples * 0.5))
        const endSample =
          endFrame === numFrames - 1
            ? mono.length
            : Math.min(
                mono.length,
                Math.round(frameCentersSec[endFrame] * sampleRate + hopSamples * 0.5),
              )

        if (voicedSegments.length > 0) {
          const prev = voicedSegments[voicedSegments.length - 1]
          if (startSample < prev.endSample) {
            startSample = prev.endSample
          }
        }

        if (endSample > startSample) {
          voicedSegments.push({ startFrame, endFrame, startSample, endSample })
        }
      } else {
        f++
      }
    }
  }

  // Suppress 1-3 frame onset/offset attack outliers and isolated 1-2 frame impulse blips
  // inside each voiced segment so octave/subharmonic glitches never poison downstream glide state.
  const medianOf = (vals: number[]): number => {
    vals.sort((a, b) => a - b)
    return vals[vals.length >>> 1]
  }
  for (const seg of voicedSegments) {
    const segLen = seg.endFrame - seg.startFrame + 1
    if (segLen < 7) continue

    const edgeGuard = Math.min(3, Math.floor((segLen - 3) / 2))

    // 1. Onset edge guard (first 1..3 frames vs median of next 5 interior frames)
    const onsetRefVals: number[] = []
    for (let k = edgeGuard; k < Math.min(segLen, edgeGuard + 5); k++) {
      const v = rawMidi[seg.startFrame + k]
      if (Number.isFinite(v)) onsetRefVals.push(v)
    }
    if (onsetRefVals.length > 0) {
      const onsetMed = medianOf(onsetRefVals)
      const anchorVal = Number.isFinite(rawMidi[seg.startFrame + edgeGuard]) &&
        Math.abs(rawMidi[seg.startFrame + edgeGuard] - onsetMed) < 4.0
        ? rawMidi[seg.startFrame + edgeGuard]
        : onsetMed
      for (let k = 0; k < edgeGuard; k++) {
        const idx = seg.startFrame + k
        if (Number.isFinite(rawMidi[idx]) && Math.abs(rawMidi[idx] - onsetMed) >= 4.0) {
          rawMidi[idx] = anchorVal
        }
      }
    }

    // 2. Offset edge guard (last 1..3 frames vs median of preceding 5 interior frames)
    const offsetRefVals: number[] = []
    for (let k = Math.max(0, segLen - edgeGuard - 5); k < segLen - edgeGuard; k++) {
      const v = rawMidi[seg.startFrame + k]
      if (Number.isFinite(v)) offsetRefVals.push(v)
    }
    if (offsetRefVals.length > 0) {
      const offsetMed = medianOf(offsetRefVals)
      const tailAnchorIdx = seg.endFrame - edgeGuard
      const anchorVal = Number.isFinite(rawMidi[tailAnchorIdx]) &&
        Math.abs(rawMidi[tailAnchorIdx] - offsetMed) < 4.0
        ? rawMidi[tailAnchorIdx]
        : offsetMed
      for (let k = 0; k < edgeGuard; k++) {
        const idx = seg.endFrame - k
        if (Number.isFinite(rawMidi[idx]) && Math.abs(rawMidi[idx] - offsetMed) >= 4.0) {
          rawMidi[idx] = anchorVal
        }
      }
    }

    // 3. Interior 1-frame and 2-frame impulse despike (>= 5 st jump away from consistent neighbors)
    for (let i = seg.startFrame + 1; i <= seg.endFrame - 1; i++) {
      const prev = rawMidi[i - 1]
      const curr = rawMidi[i]
      const next = rawMidi[i + 1]
      if (!Number.isFinite(prev) || !Number.isFinite(curr) || !Number.isFinite(next)) continue

      if (
        Math.abs(curr - prev) >= 5.0 &&
        Math.abs(curr - next) >= 5.0 &&
        Math.abs(prev - next) <= 2.5
      ) {
        rawMidi[i] = 0.5 * (prev + next)
        continue
      }

      if (i + 2 <= seg.endFrame) {
        const next2 = rawMidi[i + 2]
        if (
          Number.isFinite(next2) &&
          Math.abs(curr - prev) >= 5.0 &&
          Math.abs(next - next2) >= 5.0 &&
          Math.abs(prev - next2) <= 2.5
        ) {
          rawMidi[i] = prev + (next2 - prev) / 3
          rawMidi[i + 1] = prev + (2 * (next2 - prev)) / 3
        }
      }
    }
  }

  return {
    sampleRate,
    hopSamples,
    windowSamples,
    frameCentersSec,
    rawMidi,
    voiced,
    voicingConfidence,
    rms,
    voicedSegments,
  }
}
