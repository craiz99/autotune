import {
  clamp,
  ensureNonEmptyMask,
  findNearestAllowedMidi,
  isPitchProcessingActive,
} from '../shared/musicTheory'
import type { EffectivePitchParams, PitchAnalysisResult, PitchContourOutput } from '../shared/types'

export interface PitchContourDetails extends PitchContourOutput {
  slowMidi: Float32Array
  vibMidi: Float32Array
  corrDelta: Float32Array
  vibDelta: Float32Array
  totalDelta: Float32Array
  vibEnv: Float32Array
  vibDuck: Float32Array
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

/**
 * Compute full pitch contour including bilateral slow/vibrato separation,
 * causal glide correction, and steady-note added vibrato with natural-vibrato ducking.
 */
export function computePitchContourDetailed(
  analysis: PitchAnalysisResult,
  params: EffectivePitchParams,
): PitchContourDetails {
  const numFrames = analysis.rawMidi.length
  const noteMask = ensureNonEmptyMask(params.noteMask)
  const rawMidi = analysis.rawMidi
  const voiced = analysis.voiced

  const correctedMidi = new Float32Array(rawMidi)
  const targetMidi = new Float32Array(numFrames)
  targetMidi.fill(Number.NaN)
  const slowMidi = new Float32Array(numFrames)
  slowMidi.fill(Number.NaN)
  const vibMidi = new Float32Array(numFrames)
  const corrDelta = new Float32Array(numFrames)
  const vibDelta = new Float32Array(numFrames)
  const totalDelta = new Float32Array(numFrames)
  const vibEnv = new Float32Array(numFrames)
  const vibDuck = new Float32Array(numFrames)

  if (!isPitchProcessingActive(params) || numFrames === 0) {
    // Still compute reference nearest target for voiced frames (useful for UI display),
    // while keeping correctedMidi strictly bit-identical to rawMidi and all deltas === 0.
    for (const seg of analysis.voicedSegments) {
      let prevTarget: number | null = null
      for (let i = seg.startFrame; i <= seg.endFrame; i++) {
        const m = rawMidi[i]
        if (!Number.isFinite(m)) continue
        const t = findNearestAllowedMidi(m, noteMask, prevTarget, 15)
        targetMidi[i] = t
        prevTarget = t
        slowMidi[i] = m
      }
    }
    return {
      frameCentersSec: analysis.frameCentersSec,
      rawMidi,
      correctedMidi,
      targetMidi,
      voiced,
      effectiveNoteMask: noteMask,
      slowMidi,
      vibMidi,
      corrDelta,
      vibDelta,
      totalDelta,
      vibEnv,
      vibDuck,
    }
  }

  const hopSec = analysis.hopSamples / analysis.sampleRate
  const hopMs = hopSec * 1000

  // Bilateral filter parameters: sigma_t = 65 ms, sigma_p = 0.75 st
  const sigmaF = 0.065 / hopSec
  const bilateralRadius = Math.max(1, Math.ceil(3 * sigmaF))
  const invTwoSigmaF2 = 1 / (2 * sigmaF * sigmaF)
  const invTwoSigmaP2 = 1 / (2 * 0.75 * 0.75)

  const strength = clamp(params.strength, 0, 1)
  const glideMs = clamp(params.glideMs, 10, 300)
  const vibratoPreserve = clamp(params.vibratoPreserve, 0, 1)
  const addVibDepthCents = clamp(params.addVibratoDepthCents, 0, 80)
  const addVibRateHz = clamp(params.addVibratoRateHz, 4.0, 7.5)
  const addVibOnsetSec = clamp(params.addVibratoOnsetMs, 0, 500) / 1000

  const alphaGlide = 1 - Math.exp(-hopMs / glideMs)

  // Added vibrato constants
  const k40 = Math.max(1, Math.round(0.04 / hopSec))
  const breakConfirmFrames = Math.max(1, Math.round(0.02 / hopSec))
  const alphaAtk = 1 - Math.exp(-hopSec / 0.015)
  const alphaRel = 1 - Math.exp(-hopSec / 0.04)
  const alphaDuck = 1 - Math.exp(-hopSec / 0.06)
  const natVibHalfW = Math.max(1, Math.round(0.14 / hopSec)) // 280 ms symmetric Hann window
  const hannWeights = new Float64Array(2 * natVibHalfW + 1)
  for (let d = -natVibHalfW; d <= natVibHalfW; d++) {
    hannWeights[d + natVibHalfW] = 0.5 * (1 + Math.cos((Math.PI * d) / (natVibHalfW + 1)))
  }
  const remainingNatVibGain = 1 - strength * (1 - vibratoPreserve)

  for (const seg of analysis.voicedSegments) {
    const s = seg.startFrame
    const e = seg.endFrame
    const len = e - s + 1
    if (len <= 0) continue

    const mSeg = new Float64Array(len)
    const mSlow = new Float64Array(len)
    const mVib = new Float64Array(len)
    const targets = new Float64Array(len)
    const smoothedShift = new Float64Array(len)
    const segCorrDelta = new Float64Array(len)

    for (let k = 0; k < len; k++) {
      mSeg[k] = rawMidi[s + k]
    }

    // 1. Edge-preserving bilateral filter within contiguous voiced segment
    for (let k = 0; k < len; k++) {
      const mk = mSeg[k]
      const jMin = Math.max(0, k - bilateralRadius)
      const jMax = Math.min(len - 1, k + bilateralRadius)
      let sumW = 0
      let sumWM = 0
      for (let j = jMin; j <= jMax; j++) {
        const dt = j - k
        const dp = mSeg[j] - mk
        const w = Math.exp(-dt * dt * invTwoSigmaF2 - dp * dp * invTwoSigmaP2)
        sumW += w
        sumWM += w * mSeg[j]
      }
      const slow = sumW > 0 ? sumWM / sumW : mk
      mSlow[k] = slow
      mVib[k] = mk - slow
      slowMidi[s + k] = slow
      vibMidi[s + k] = mVib[k]
    }

    // 2. Nearest allowed MIDI target + causal 1-pole glide filter (zero onset swoop)
    let prevTarget: number | null = null
    for (let k = 0; k < len; k++) {
      const t = findNearestAllowedMidi(mSlow[k], noteMask, prevTarget, 15)
      targets[k] = t
      targetMidi[s + k] = t
      prevTarget = t

      const rawShift = t - mSlow[k]
      if (k === 0) {
        smoothedShift[0] = rawShift
      } else {
        smoothedShift[k] = smoothedShift[k - 1] + alphaGlide * (rawShift - smoothedShift[k - 1])
      }

      segCorrDelta[k] = strength * (smoothedShift[k] - (1 - vibratoPreserve) * mVib[k])
      corrDelta[s + k] = segCorrDelta[k]
    }

    // 3. Added Vibrato (only when addVibratoDepthCents > 0)
    const segVibDelta = new Float64Array(len)
    if (addVibDepthCents > 0) {
      // 3a. Compute unattenuated natural-vibrato residual against a 360ms Hann local pitch center
      // (full width 360ms puts spectral null right at 5.5–5.8 Hz; step-gated at 1.2 st to avoid step bleed)
      const refHalfW = Math.max(1, Math.round(0.18 / hopSec))
      const refHann = new Float64Array(2 * refHalfW + 1)
      for (let d = -refHalfW; d <= refHalfW; d++) {
        refHann[d + refHalfW] = 0.5 * (1 + Math.cos((Math.PI * d) / (refHalfW + 1)))
      }
      const detectVib = new Float64Array(len)
      for (let k = 0; k < len; k++) {
        const mk = mSeg[k]
        const jMin = Math.max(0, k - refHalfW)
        const jMax = Math.min(len - 1, k + refHalfW)
        let sumW = 0
        let sumWM = 0
        for (let j = jMin; j <= jMax; j++) {
          if (Math.abs(mSeg[j] - mk) > 1.2) continue
          const w = refHann[j - k + refHalfW]
          sumW += w
          sumWM += w * mSeg[j]
        }
        const localCenter = sumW > 0 ? sumWM / sumW : mk
        detectVib[k] = mk - localCenter
      }

      // 280 ms Hann-weighted symmetric RMS of natural vibrato + 60 ms smoothed ducking
      const duckArr = new Float64Array(len)
      for (let k = 0; k < len; k++) {
        const jMin = Math.max(0, k - natVibHalfW)
        const jMax = Math.min(len - 1, k + natVibHalfW)
        let sumW = 0
        let sumWV2 = 0
        for (let j = jMin; j <= jMax; j++) {
          const w = hannWeights[j - k + natVibHalfW]
          const v = detectVib[j]
          sumW += w
          sumWV2 += w * v * v
        }
        const natVibRms = sumW > 0 ? Math.sqrt(sumWV2 / sumW) : 0
        const effectiveNatVib = remainingNatVibGain * natVibRms
        const duckTarget = 1 - smoothstep(0.15, 0.38, effectiveNatVib)
        if (k === 0) {
          duckArr[0] = duckTarget
        } else {
          duckArr[k] = duckArr[k - 1] + alphaDuck * (duckTarget - duckArr[k - 1])
        }
        vibDuck[s + k] = duckArr[k]
      }

      // 3b. Steady-note tracking with 40ms-span slope + Schmitt hysteresis
      let isSteady = true
      let anchorMidi = mSlow[0]
      let holdSec = 0
      let highSlopeFrames = 0
      let env = 0
      let phi = 0

      for (let k = 0; k < len; k++) {
        const prevIdx = Math.max(0, k - k40)
        const dtSpan = (k - prevIdx) * hopSec
        const slope = dtSpan > 0 ? Math.abs(mSlow[k] - mSlow[prevIdx]) / dtSpan : 0
        const targetChanged = strength > 0 && k > 0 && targets[k] !== targets[k - 1]
        const anchorDrifted = Math.abs(mSlow[k] - anchorMidi) > 0.65

        if (slope > 8.0) {
          highSlopeFrames++
        } else {
          highSlopeFrames = 0
        }

        if (isSteady) {
          if (highSlopeFrames >= breakConfirmFrames || anchorDrifted || targetChanged) {
            isSteady = false
            holdSec = 0
          } else if (k > 0) {
            holdSec += hopSec
          }
        } else {
          holdSec = 0
          if (slope < 4.5 && !targetChanged) {
            isSteady = true
            anchorMidi = mSlow[k]
            highSlopeFrames = 0
          }
        }

        // 50 ms Hann fade-out at segment end
        const timeRemaining = (len - 1 - k) * hopSec
        const endFade =
          timeRemaining >= 0.05
            ? 1.0
            : 0.5 * (1 - Math.cos((Math.PI * Math.max(0, timeRemaining)) / 0.05))

        const envTarget = smoothstep(addVibOnsetSec, addVibOnsetSec + 0.22, holdSec) * endFade
        const alphaEnv = envTarget >= env ? alphaAtk : alphaRel
        env = env + alphaEnv * (envTarget - env)
        vibEnv[s + k] = env

        // Zero-crossing phase reset when envelope is fully closed
        if (env < 0.005 && envTarget === 0) {
          phi = 0
        }

        const tSec = analysis.frameCentersSec[s + k]
        const instRate = addVibRateHz * (1 + 0.03 * Math.sin(2 * Math.PI * 0.7 * tSec))
        const delta = (addVibDepthCents / 100) * env * duckArr[k] * Math.sin(phi)
        segVibDelta[k] = delta
        vibDelta[s + k] = delta

        phi += 2 * Math.PI * instRate * hopSec
      }
    }

    // 4. Combine correction + added vibrato with piecewise-linear ±4.5 st passthrough
    //    and smooth C1 tanh shoulder asymptotically bounded to ±6.0 st
    for (let k = 0; k < len; k++) {
      const rawTotal = segCorrDelta[k] + segVibDelta[k]
      const absTotal = Math.abs(rawTotal)
      const combined =
        absTotal <= 4.5
          ? rawTotal
          : Math.sign(rawTotal) * (4.5 + 1.5 * Math.tanh((absTotal - 4.5) / 1.5))
      totalDelta[s + k] = combined
      correctedMidi[s + k] = mSeg[k] + combined
    }
  }

  return {
    frameCentersSec: analysis.frameCentersSec,
    rawMidi,
    correctedMidi,
    targetMidi,
    voiced,
    effectiveNoteMask: noteMask,
    slowMidi,
    vibMidi,
    corrDelta,
    vibDelta,
    totalDelta,
    vibEnv,
    vibDuck,
  }
}

/**
 * Compute PitchContourOutput for rendering and UI display.
 */
export function computePitchContour(
  analysis: PitchAnalysisResult,
  params: EffectivePitchParams,
): PitchContourOutput {
  const detailed = computePitchContourDetailed(analysis, params)
  return {
    frameCentersSec: detailed.frameCentersSec,
    rawMidi: detailed.rawMidi,
    correctedMidi: detailed.correctedMidi,
    targetMidi: detailed.targetMidi,
    voiced: detailed.voiced,
    effectiveNoteMask: detailed.effectiveNoteMask,
  }
}
