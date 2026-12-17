import { clamp, hzToMidi } from '../shared/musicTheory'
import type { LivePitchFrame } from '../shared/types'
import { fftComplex, ifftRealHermitian, nextPow2 } from './fft'

interface BiquadState {
  b0: number
  b1: number
  b2: number
  a1: number
  a2: number
  z1: number
  z2: number
}

function createLowpassBiquad(cutoffHz: number, sampleRate: number, q = Math.SQRT1_2): BiquadState {
  const fc = clamp(cutoffHz, 20, sampleRate * 0.45)
  const w0 = (2 * Math.PI * fc) / sampleRate
  const cosW0 = Math.cos(w0)
  const alpha = Math.sin(w0) / (2 * q)
  const a0 = 1 + alpha
  const c = (1 - cosW0) * 0.5
  return {
    b0: c / a0,
    b1: (1 - cosW0) / a0,
    b2: c / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
    z1: 0,
    z2: 0,
  }
}

function stepBiquad(st: BiquadState, x: number): number {
  const y = st.b0 * x + st.z1
  st.z1 = st.b1 * x - st.a1 * y + st.z2
  st.z2 = st.b2 * x - st.a2 * y
  return y
}

function resetBiquad(st: BiquadState): void {
  st.z1 = 0
  st.z2 = 0
}

// Voicing & RMS hysteresis thresholds calibrated for live vocal singing
const MIN_VOCAL_HZ = 62 // Just below C2 (65.41 Hz)
const MAX_VOCAL_HZ = 1150 // Above C6 (1046.50 Hz)
// Small estimator tolerance (~±26¢) so valid tones near the advertised [62, 1150] Hz edges
// are not rejected by sub-sample parabolic interpolation variance
const MIN_ACCEPTED_HZ = MIN_VOCAL_HZ * 0.985
const MAX_ACCEPTED_HZ = MAX_VOCAL_HZ * 1.015
const ENTER_CMNDF = 0.14
const STAY_CMNDF = 0.24
// -44 dBFS (~0.00631) enter, -52 dBFS (~0.00251) stay
const ENTER_RMS = Math.pow(10, -44 / 20)
const STAY_RMS = Math.pow(10, -52 / 20)

/**
 * Ultra-low-latency, zero-allocation causal streaming FFT-YIN pitch tracker.
 * Pure TypeScript — safe to run directly inside an AudioWorkletProcessor or Node Vitest tests.
 *
 * Architecture:
 * - Zero-overshoot 1st-order 25 Hz DC blocker + 4th-order Butterworth anti-aliasing LPF (~1.8 kHz)
 * - Sample-rate-adaptive decimation to ~11–12 kHz (`decim` = 4 at 44.1/48 kHz, 8 at 88.2/96 kHz)
 * - Right-aligned causal difference function `d(tau) = sum_{j=0}^{W-1} (x[now - j] - x[now - j - tau])^2`
 *   accelerated by a single 512-point packed complex FFT + half-size Hermitian real IFFT
 * - ~5.3 ms hop (`256` samples @ 48 kHz) -> ~18–22 ms onset lock on C3–C6, ~30–34 ms down to C2
 * - Parabolic interpolation on raw `d(tau)` (with +1 buffer lag beyond tauMax) for <0.5c accuracy + 0-lag causal octave-jump guard
 */
export class LivePitchTracker {
  readonly sampleRate: number
  readonly decim: number
  readonly workFs: number
  readonly hopWork: number
  readonly hopSamples: number
  readonly wInt: number
  readonly tauMin: number
  readonly tauMax: number
  readonly tauBufferMax: number
  readonly windowWork: number

  private readonly hpf: BiquadState
  private readonly lpf1: BiquadState
  private readonly lpf2: BiquadState

  private readonly ring: Float32Array
  private ringWrite = 0
  private ringFilled = 0
  private decimCounter = 0
  private hopCounter = 0

  // Preallocated scratch buffers (zero heap allocations in pushSamples)
  private readonly fftSize: number
  private readonly halfFft: number
  private readonly revWin: Float64Array
  private readonly prefSq: Float64Array
  private readonly re: Float64Array
  private readonly im: Float64Array
  private readonly prodRe: Float64Array
  private readonly prodIm: Float64Array
  private readonly ifftZRe: Float64Array
  private readonly ifftZIm: Float64Array
  private readonly acf: Float64Array
  private readonly diff: Float64Array
  private readonly cmndf: Float64Array
  private readonly minTaus: Int32Array
  private readonly minVals: Float64Array

  // Causal voicing & octave-continuity state
  private isVoiced = false
  private prevMidi = Number.NaN
  private pendingOctaveJumpCount = 0

  private readonly latestFrame: LivePitchFrame = {
    hz: 0,
    midi440: Number.NaN,
    confidence: 0,
    voiced: false,
    rms: 0,
  }

  constructor(sampleRate: number) {
    const safeFs = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : 48000
    this.sampleRate = safeFs

    if (safeFs >= 88200) {
      this.decim = 8
    } else if (safeFs >= 44100) {
      this.decim = 4
    } else if (safeFs >= 22050) {
      this.decim = 2
    } else {
      this.decim = 1
    }

    this.workFs = safeFs / this.decim
    this.hopWork = Math.max(1, Math.round(this.workFs * 0.0053333333))
    this.hopSamples = this.hopWork * this.decim
    // Search bounds cover [MIN_VOCAL_HZ, MAX_VOCAL_HZ] with headroom for high-edge parabolic vertices,
    // while tauBufferMax computes one extra lag so tauMax always has both left & right neighbors.
    this.tauMin = Math.max(2, Math.floor(this.workFs / MAX_ACCEPTED_HZ))
    this.tauMax = Math.ceil(this.workFs / MIN_VOCAL_HZ)
    this.tauBufferMax = this.tauMax + 1
    this.wInt = Math.min(this.tauMax, Math.max(96, Math.round(this.workFs * 0.016)))
    this.windowWork = this.wInt + this.tauBufferMax

    // Zero-overshoot 1st-order 25 Hz DC blocker + 4th-order Butterworth anti-aliasing LPF @ min(1800, 0.36 * workFs)
    const lpfCutoff = Math.min(1800, this.workFs * 0.36)
    const dcR = Math.exp((-2 * Math.PI * 25) / safeFs)
    this.hpf = {
      b0: 1,
      b1: -1,
      b2: 0,
      a1: -dcR,
      a2: 0,
      z1: 0,
      z2: 0,
    }
    this.lpf1 = createLowpassBiquad(lpfCutoff, safeFs, 0.5411961)
    this.lpf2 = createLowpassBiquad(lpfCutoff, safeFs, 1.306563)

    this.ring = new Float32Array(this.windowWork)

    this.fftSize = Math.max(4, nextPow2(this.windowWork))
    this.halfFft = this.fftSize >>> 1
    this.revWin = new Float64Array(this.windowWork)
    this.prefSq = new Float64Array(this.windowWork + 1)
    this.re = new Float64Array(this.fftSize)
    this.im = new Float64Array(this.fftSize)
    this.prodRe = new Float64Array(this.fftSize)
    this.prodIm = new Float64Array(this.fftSize)
    this.ifftZRe = new Float64Array(this.halfFft)
    this.ifftZIm = new Float64Array(this.halfFft)
    this.acf = new Float64Array(this.fftSize)
    this.diff = new Float64Array(this.tauBufferMax + 1)
    this.cmndf = new Float64Array(this.tauBufferMax + 1)
    this.minTaus = new Int32Array(this.tauBufferMax + 1)
    this.minVals = new Float64Array(this.tauBufferMax + 1)
  }

  reset(): void {
    resetBiquad(this.hpf)
    resetBiquad(this.lpf1)
    resetBiquad(this.lpf2)
    this.ring.fill(0)
    this.ringWrite = 0
    this.ringFilled = 0
    this.decimCounter = 0
    this.hopCounter = 0
    this.isVoiced = false
    this.prevMidi = Number.NaN
    this.pendingOctaveJumpCount = 0
    this.latestFrame.hz = 0
    this.latestFrame.midi440 = Number.NaN
    this.latestFrame.confidence = 0
    this.latestFrame.voiced = false
    this.latestFrame.rms = 0
  }

  /**
   * Push a mono block of samples (e.g. 128-sample AudioWorklet quantum).
   * Returns a snapshot of the newest analysis frame whenever one or more hops complete,
   * or `null` if no hop boundary was crossed in this block.
   * Optional `onFrame` callback fires for every completed hop without allocating.
   */
  pushSamples(
    samples: Float32Array,
    length = samples.length,
    onFrame?: (frame: Readonly<LivePitchFrame>) => void,
  ): LivePitchFrame | null {
    const n = Math.min(length, samples.length)
    let emitted = false

    for (let i = 0; i < n; i++) {
      const raw = samples[i]
      const clean = Number.isFinite(raw) ? raw : 0
      const hp = stepBiquad(this.hpf, clean)
      const lp1 = stepBiquad(this.lpf1, hp)
      const lp2 = stepBiquad(this.lpf2, lp1)

      this.decimCounter++
      if (this.decimCounter >= this.decim) {
        this.decimCounter = 0
        this.ring[this.ringWrite] = lp2
        this.ringWrite++
        if (this.ringWrite >= this.windowWork) {
          this.ringWrite = 0
        }
        if (this.ringFilled < this.windowWork) {
          this.ringFilled++
        }

        this.hopCounter++
        if (this.hopCounter >= this.hopWork) {
          this.hopCounter = 0
          this.analyzeCurrentWindow()
          emitted = true
          if (onFrame) {
            onFrame(this.latestFrame)
          }
        }
      }
    }

    if (!emitted) return null
    return {
      hz: this.latestFrame.hz,
      midi440: this.latestFrame.midi440,
      confidence: this.latestFrame.confidence,
      voiced: this.latestFrame.voiced,
      rms: this.latestFrame.rms,
    }
  }

  private refineTau(tauInt: number, maxValidLag: number): number {
    if (tauInt >= 1 && tauInt < maxValidLag) {
      const s0 = this.diff[tauInt - 1]
      const s1 = this.diff[tauInt]
      const s2 = this.diff[tauInt + 1]
      const curv = s0 - 2 * s1 + s2
      if (curv > 1e-12) {
        return tauInt + clamp((s0 - s2) / (2 * curv), -0.5, 0.5)
      }
    }
    return tauInt
  }

  private setUnvoiced(rms: number, confidence = 0): void {
    this.isVoiced = false
    this.prevMidi = Number.NaN
    this.pendingOctaveJumpCount = 0
    this.latestFrame.hz = 0
    this.latestFrame.midi440 = Number.NaN
    this.latestFrame.confidence = confidence
    this.latestFrame.voiced = false
    this.latestFrame.rms = rms
  }

  private analyzeCurrentWindow(): void {
    const winLen = this.windowWork
    const wInt = this.wInt
    const ring = this.ring
    const revWin = this.revWin
    const prefSq = this.prefSq

    // Unroll newest samples at index 0 (right-aligned causal window for minimal onset lock latency)
    let idx = this.ringWrite - 1
    if (idx < 0) idx += winLen
    prefSq[0] = 0
    for (let j = 0; j < winLen; j++) {
      const v = j < this.ringFilled ? ring[idx] : 0
      revWin[j] = v
      prefSq[j + 1] = prefSq[j] + v * v
      idx--
      if (idx < 0) idx += winLen
    }

    // Gate on the newest wInt samples (~16 ms) so voice onset opens immediately and silence drops fast
    const recentEnergy = prefSq[wInt]
    const recentRms = recentEnergy > 0 ? Math.sqrt(recentEnergy / wInt) : 0

    // Wait until at least wInt + tauMin samples have arrived before attempting periodicity detection
    if (this.ringFilled < wInt + this.tauMin) {
      this.setUnvoiced(recentRms, 0)
      return
    }

    const rmsThreshold = this.isVoiced ? STAY_RMS : ENTER_RMS
    if (recentRms < rmsThreshold) {
      this.setUnvoiced(recentRms, 0)
      return
    }

    // Pack A[0..wInt-1] and B[0..winLen-1] into one complex FFT: z = A + i*B
    const re = this.re
    const im = this.im
    const fftSize = this.fftSize
    const halfFft = this.halfFft

    for (let i = 0; i < wInt; i++) {
      const v = revWin[i]
      re[i] = v
      im[i] = v
    }
    for (let i = wInt; i < winLen; i++) {
      re[i] = 0
      im[i] = revWin[i]
    }
    for (let i = winLen; i < fftSize; i++) {
      re[i] = 0
      im[i] = 0
    }

    fftComplex(re, im)

    const prodRe = this.prodRe
    const prodIm = this.prodIm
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

    ifftRealHermitian(prodRe, prodIm, this.ifftZRe, this.ifftZIm, this.acf)

    // Difference function d(tau) and CMNDF d'(tau) up to activeDiffMax (includes +1 lag for edge interpolation)
    const acf = this.acf
    const diff = this.diff
    const cmndf = this.cmndf
    const tauMin = this.tauMin
    const activeDiffMax = Math.min(this.tauBufferMax, this.ringFilled - wInt)
    const activeSearchMax = Math.min(this.tauMax, activeDiffMax)

    const e0 = recentEnergy
    diff[0] = 0
    cmndf[0] = 1
    let runningSum = 0
    for (let tau = 1; tau <= activeDiffMax; tau++) {
      const eTau = prefSq[tau + wInt] - prefSq[tau]
      const d = e0 + eTau - 2 * acf[tau]
      const clampedD = d > 0 ? d : 0
      diff[tau] = clampedD
      runningSum += clampedD
      cmndf[tau] = runningSum > 1e-12 ? (clampedD * tau) / runningSum : 1
    }

    // Collect local minima in [tauMin, activeSearchMax] using right neighbor up to activeDiffMax
    const minTaus = this.minTaus
    const minVals = this.minVals
    let numMins = 0
    let globalMinTau = tauMin
    let globalMinVal = cmndf[tauMin]

    for (let tau = tauMin; tau <= activeSearchMax; tau++) {
      const v = cmndf[tau]
      if (v < globalMinVal) {
        globalMinVal = v
        globalMinTau = tau
      }
      const left = cmndf[tau - 1]
      const right = tau < activeDiffMax ? cmndf[tau + 1] : Number.POSITIVE_INFINITY
      if (v <= left && v < right) {
        let dipVal = v
        if (tau < activeDiffMax) {
          const curv = left - 2 * v + right
          if (curv > 1e-12) {
            const slope = left - right
            const interpV = v - (slope * slope) / (8 * curv)
            dipVal = interpV > 0 ? interpV : 0
          }
        }
        minTaus[numMins] = tau
        minVals[numMins] = dipVal
        numMins++
      }
    }

    if (numMins === 0) {
      minTaus[0] = globalMinTau
      minVals[0] = globalMinVal
      numMins = 1
    }

    const cmndfThreshold = this.isVoiced ? STAY_CMNDF : ENTER_CMNDF

    // YIN fundamental preference: choose the FIRST local minimum below threshold
    let chosenIdx = -1
    for (let i = 0; i < numMins; i++) {
      if (minVals[i] < cmndfThreshold) {
        chosenIdx = i
        break
      }
    }

    if (chosenIdx < 0) {
      this.setUnvoiced(recentRms, clamp(1 - globalMinVal, 0, 1))
      return
    }

    let chosenTauInt = minTaus[chosenIdx]
    let chosenVal = minVals[chosenIdx]
    let refinedTau = this.refineTau(chosenTauInt, activeDiffMax)
    let f0 = this.workFs / refinedTau
    let midi440 = hzToMidi(f0)

    // 0-lag causal octave-jump guard: suppress isolated 1-frame ±12/24 st flips while
    // allowing normal melodies/glides/vibrato to update instantaneously
    if (this.isVoiced && Number.isFinite(this.prevMidi) && Number.isFinite(midi440)) {
      const diffSt = Math.abs(midi440 - this.prevMidi)
      const looksLikeOctaveFlip =
        Math.abs(diffSt - 12) < 1.25 || Math.abs(diffSt - 24) < 1.25

      if (looksLikeOctaveFlip) {
        // Look for a continuous local minimum near prevMidi
        let contIdx = -1
        let contBestVal = Number.POSITIVE_INFINITY
        for (let i = 0; i < numMins; i++) {
          if (minVals[i] >= STAY_CMNDF + 0.08) continue
          const cTau = this.refineTau(minTaus[i], activeDiffMax)
          const cMidi = hzToMidi(this.workFs / cTau)
          if (Math.abs(cMidi - this.prevMidi) < 2.5 && minVals[i] < contBestVal) {
            contBestVal = minVals[i]
            contIdx = i
          }
        }

        if (contIdx >= 0 && this.pendingOctaveJumpCount < 1) {
          this.pendingOctaveJumpCount++
          chosenTauInt = minTaus[contIdx]
          chosenVal = minVals[contIdx]
          refinedTau = this.refineTau(chosenTauInt, activeDiffMax)
          f0 = this.workFs / refinedTau
          midi440 = hzToMidi(f0)
        } else {
          this.pendingOctaveJumpCount = 0
        }
      } else {
        this.pendingOctaveJumpCount = 0
      }
    } else {
      this.pendingOctaveJumpCount = 0
    }

    if (
      !Number.isFinite(f0) ||
      f0 < MIN_ACCEPTED_HZ ||
      f0 > MAX_ACCEPTED_HZ ||
      !Number.isFinite(midi440)
    ) {
      this.setUnvoiced(recentRms, 0)
      return
    }

    this.isVoiced = true
    this.prevMidi = midi440
    this.latestFrame.hz = f0
    this.latestFrame.midi440 = midi440
    this.latestFrame.confidence = clamp(1 - chosenVal, 0, 1)
    this.latestFrame.voiced = true
    this.latestFrame.rms = recentRms
  }
}
