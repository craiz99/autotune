import {
  canonicalizeNoteOverrides,
  clamp,
  ensureNonEmptyMask,
  findNearestAllowedMidi,
  isPitchProcessingActive,
} from '../shared/musicTheory'
import type {
  BaseNoteSegment,
  DetectedNoteEvent,
  EffectivePitchParams,
  NoteTargetOverride,
  PitchAnalysisResult,
  PitchContourOutput,
} from '../shared/types'
import { computeBilateralSlowMidi, segmentBaseNotes } from './noteSegmentation'

export interface PitchContourDetails extends PitchContourOutput {
  detectedNotes: DetectedNoteEvent[]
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

function findMatchingOverride(
  note: BaseNoteSegment,
  overrides: readonly NoteTargetOverride[],
): NoteTargetOverride | null {
  if (overrides.length === 0) return null
  const midSec = 0.5 * (note.startSec + note.endSec)
  for (const ov of overrides) {
    if (midSec >= ov.startSec && midSec < ov.endSec) {
      return ov
    }
  }
  const noteDur = note.endSec - note.startSec
  if (noteDur <= 0) return null
  let bestOv: NoteTargetOverride | null = null
  let bestOverlap = 0
  for (const ov of overrides) {
    const overlap = Math.min(note.endSec, ov.endSec) - Math.max(note.startSec, ov.startSec)
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      bestOv = ov
    }
  }
  return bestOv && bestOverlap >= 0.5 * noteDur ? bestOv : null
}

function resolveDetectedNotes(
  baseNotes: readonly BaseNoteSegment[],
  noteMask: readonly boolean[],
  overrides: readonly NoteTargetOverride[],
): DetectedNoteEvent[] {
  const detected: DetectedNoteEvent[] = []
  let prevAutoNoteTarget: number | null = null
  let prevEndFrame = -2

  for (const note of baseNotes) {
    if (note.startFrame > prevEndFrame + 1) {
      prevAutoNoteTarget = null
    }
    const autoTargetMidi = findNearestAllowedMidi(note.meanSlowMidi, noteMask, prevAutoNoteTarget, 15)
    prevAutoNoteTarget = autoTargetMidi
    prevEndFrame = note.endFrame

    const matched = findMatchingOverride(note, overrides)
    const overrideMidi = matched ? matched.targetMidi : null
    const effectiveTargetMidi = overrideMidi ?? autoTargetMidi

    detected.push({
      ...note,
      autoTargetMidi,
      overrideMidi,
      effectiveTargetMidi,
    })
  }

  return detected
}

/**
 * Compute full pitch contour including bilateral slow/vibrato separation,
 * scale-independent detected notes, decomposed manual note-target overrides,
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
  const overrides = canonicalizeNoteOverrides(params.noteOverrides)

  const cachedSlowMidi =
    analysis.slowMidi && analysis.slowMidi.length === numFrames
      ? analysis.slowMidi
      : computeBilateralSlowMidi(analysis)
  const baseNotes = analysis.baseNotes ?? segmentBaseNotes(analysis, cachedSlowMidi)
  const detectedNotes = resolveDetectedNotes(baseNotes, noteMask, overrides)

  const correctedMidi = new Float32Array(rawMidi)
  const targetMidi = new Float32Array(numFrames)
  targetMidi.fill(Number.NaN)
  const slowMidi = new Float32Array(cachedSlowMidi)
  const vibMidi = new Float32Array(numFrames)
  const corrDelta = new Float32Array(numFrames)
  const vibDelta = new Float32Array(numFrames)
  const totalDelta = new Float32Array(numFrames)
  const vibEnv = new Float32Array(numFrames)
  const vibDuck = new Float32Array(numFrames)

  const invalidTiming =
    !Number.isFinite(analysis.sampleRate) ||
    analysis.sampleRate <= 0 ||
    !Number.isFinite(analysis.hopSamples) ||
    analysis.hopSamples <= 0

  if (!isPitchProcessingActive(params) || numFrames === 0 || invalidTiming) {
    // Still compute reference nearest target for voiced frames (useful for UI display),
    // while keeping correctedMidi strictly bit-identical to rawMidi and all deltas === 0.
    if (numFrames > 0) {
      for (const seg of analysis.voicedSegments) {
        if (!Number.isFinite(seg.startFrame) || !Number.isFinite(seg.endFrame)) continue
        const s = Math.max(0, Math.floor(seg.startFrame))
        const e = Math.min(numFrames - 1, Math.floor(seg.endFrame))
        if (s > e || s >= numFrames || e < 0) continue
        let prevTarget: number | null = null
        for (let i = s; i <= e; i++) {
          const m = rawMidi[i]
          if (!Number.isFinite(m)) continue
          const sVal = Number.isFinite(cachedSlowMidi[i]) ? cachedSlowMidi[i] : m
          const t = findNearestAllowedMidi(sVal, noteMask, prevTarget, 15)
          targetMidi[i] = t
          prevTarget = t
          slowMidi[i] = sVal
        }
      }
    }
    return {
      frameCentersSec: analysis.frameCentersSec,
      rawMidi,
      correctedMidi,
      targetMidi,
      voiced,
      effectiveNoteMask: noteMask,
      detectedNotes,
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

  const strength = clamp(params.strength, 0, 1)
  const glideMs = clamp(params.glideMs, 0, 300)
  const vibratoPreserve = clamp(params.vibratoPreserve, 0, 1)
  const addVibDepthCents = clamp(params.addVibratoDepthCents, 0, 80)
  const addVibRateHz = clamp(params.addVibratoRateHz, 4.0, 7.5)
  const addVibOnsetSec = clamp(params.addVibratoOnsetMs, 0, 500) / 1000

  // Continuous naturalness ramp: 0 at glideMs = 0ms (crisp hard-tune), 1 by 45ms+ (organic glides)
  const naturalness = smoothstep(0, 45, glideMs)
  const causalBodyMs = Math.min(glideMs * 0.5, 40)
  const causalEdgeMs = Math.min(glideMs, 25)
  const alphaGlide = causalBodyMs <= 0 ? 1 : 1 - Math.exp(-hopMs / causalBodyMs)
  const alphaEdgeGlide = causalEdgeMs <= 0 ? 1 : 1 - Math.exp(-hopMs / causalEdgeMs)
  const edgeMinFrames = Math.max(1, Math.round(40 / hopMs))
  const edgeMaxFrames = Math.max(edgeMinFrames, Math.round(150 / hopMs))

  // Build per-frame detectedNote meanSlowMidi + scale-resolved autoTargetMidi + override lookup
  const frameNoteMeanSlow = new Float64Array(numFrames)
  frameNoteMeanSlow.fill(Number.NaN)
  const frameAutoTarget = new Float64Array(numFrames)
  frameAutoTarget.fill(Number.NaN)
  for (const dn of detectedNotes) {
    const start = Math.max(0, dn.startFrame)
    const end = Math.min(numFrames - 1, dn.endFrame)
    for (let i = start; i <= end; i++) {
      frameNoteMeanSlow[i] = dn.meanSlowMidi
      frameAutoTarget[i] = dn.autoTargetMidi
    }
  }

  const frameOverrideTarget = new Float64Array(numFrames)
  frameOverrideTarget.fill(Number.NaN)
  if (overrides.length > 0) {
    for (const ov of overrides) {
      let sumSlow = 0
      let countSlow = 0
      const coveredFrames: number[] = []
      for (let i = 0; i < numFrames; i++) {
        const t = analysis.frameCentersSec[i]
        if (t >= ov.startSec && t < ov.endSec) {
          frameOverrideTarget[i] = ov.targetMidi
          coveredFrames.push(i)
          const sVal = cachedSlowMidi[i]
          if (Number.isFinite(sVal)) {
            sumSlow += sVal
            countSlow++
          }
        }
      }
      if (countSlow > 0) {
        const fallbackMean = sumSlow / countSlow
        for (const i of coveredFrames) {
          if (!Number.isFinite(frameNoteMeanSlow[i])) {
            frameNoteMeanSlow[i] = fallbackMean
          }
        }
      }
    }
  }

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
    if (!Number.isFinite(seg.startFrame) || !Number.isFinite(seg.endFrame)) continue
    const s = Math.max(0, Math.floor(seg.startFrame))
    const e = Math.min(numFrames - 1, Math.floor(seg.endFrame))
    if (s > e || s >= numFrames || e < 0) continue
    const len = e - s + 1

    const valid = new Uint8Array(len)
    const mSeg = new Float64Array(len)
    const mSlow = new Float64Array(len)
    const mVib = new Float64Array(len)
    const targets = new Float64Array(len)
    const isOverridden = new Uint8Array(len)
    const noteShift = new Float64Array(len)
    const fineShift = new Float64Array(len)
    const blendedNoteShift = new Float64Array(len)
    const fineDuck = new Float64Array(len)
    const desiredShift = new Float64Array(len)
    const smoothedShift = new Float64Array(len)
    const segCorrDelta = new Float64Array(len)

    // 1. Reuse scale-independent bilateral slow pitch center & extract vibrato residual
    let hasAnyValid = false
    for (let k = 0; k < len; k++) {
      const idx = s + k
      const mk = rawMidi[idx]
      if (!Number.isFinite(mk)) {
        mSeg[k] = Number.NaN
        mSlow[k] = Number.NaN
        mVib[k] = 0
        continue
      }
      valid[k] = 1
      hasAnyValid = true
      const slow = Number.isFinite(cachedSlowMidi[idx]) ? cachedSlowMidi[idx] : mk
      mSeg[k] = mk
      mSlow[k] = slow
      mVib[k] = mk - slow
      slowMidi[idx] = slow
      vibMidi[idx] = mVib[k]
    }
    if (!hasAnyValid) continue

    // 2a. Compute per-frame note-anchored targets and decomposed (noteShift + fineShift)
    //     Using resolved detectedNote targets eliminates intermediate scale-tone stair-stepping
    //     during smooth legato glides while preserving zero hysteresis bleed across override edges.
    let prevAutoTarget: number | null = null
    let lastValidTarget = Number.NaN
    let lastValidNoteShift = 0
    let lastValidFineShift = 0
    for (let k = 0; k < len; k++) {
      if (valid[k] === 0) {
        isOverridden[k] = k > 0 ? isOverridden[k - 1] : 0
        targets[k] = lastValidTarget
        noteShift[k] = lastValidNoteShift
        fineShift[k] = lastValidFineShift
        continue
      }
      const idx = s + k
      const ovTarget = frameOverrideTarget[idx]
      if (Number.isFinite(ovTarget)) {
        isOverridden[k] = 1
        prevAutoTarget = null
        targets[k] = ovTarget
        targetMidi[idx] = ovTarget
        const noteMeanSlow = Number.isFinite(frameNoteMeanSlow[idx])
          ? frameNoteMeanSlow[idx]
          : mSlow[k]
        // 100% coarse transposition + strength-scaled fine tightening around note mean
        noteShift[k] = ovTarget - noteMeanSlow
        fineShift[k] = strength * (noteMeanSlow - mSlow[k])
      } else {
        isOverridden[k] = 0
        const noteAutoT = frameAutoTarget[idx]
        if (Number.isFinite(noteAutoT)) {
          targets[k] = noteAutoT
          targetMidi[idx] = noteAutoT
          prevAutoTarget = noteAutoT
          const noteMeanSlow = Number.isFinite(frameNoteMeanSlow[idx])
            ? frameNoteMeanSlow[idx]
            : mSlow[k]
          noteShift[k] = strength * (noteAutoT - noteMeanSlow)
          fineShift[k] = strength * (noteMeanSlow - mSlow[k])
        } else {
          const t = findNearestAllowedMidi(mSlow[k], noteMask, prevAutoTarget, 15)
          targets[k] = t
          targetMidi[idx] = t
          prevAutoTarget = t
          noteShift[k] = strength * (t - mSlow[k])
          fineShift[k] = 0
        }
      }
      lastValidTarget = targets[k]
      lastValidNoteShift = noteShift[k]
      lastValidFineShift = fineShift[k]
    }

    // 2b. Glide-scaled symmetric transition blending across intra-segment note/override boundaries:
    //     - At glideMs = 0ms (naturalness = 0): zero blending & full fine tightening -> crisp hard-tune step
    //     - At glideMs > 0ms: smoothly S-curve noteShift and duck fineShift across the boundary so
    //       natural portamento glides remain monotonic with zero pre-dip, overshoot, or stair-stepping.
    for (let k = 0; k < len; k++) {
      blendedNoteShift[k] = noteShift[k]
      fineDuck[k] = 1.0
    }

    if (glideMs > 0) {
      interface TargetRun {
        startK: number
        endK: number
        isOv: number
        target: number
        shift: number
      }
      const runs: TargetRun[] = []
      for (let k = 0; k < len; k++) {
        if (valid[k] === 0) continue
        const prevRun = runs[runs.length - 1]
        if (
          prevRun &&
          prevRun.isOv === isOverridden[k] &&
          prevRun.target === targets[k] &&
          Math.abs(prevRun.shift - noteShift[k]) < 1e-6
        ) {
          prevRun.endK = k
        } else {
          runs.push({
            startK: k,
            endK: k,
            isOv: isOverridden[k],
            target: targets[k],
            shift: noteShift[k],
          })
        }
      }

      for (let r = 0; r < runs.length - 1; r++) {
        const left = runs[r]
        const right = runs[r + 1]
        const b = right.startK
        const isOvEdge = left.isOv === 1 || right.isOv === 1
        const halfMs = isOvEdge ? Math.min(glideMs * 0.6, 50) : Math.min(glideMs * 0.75, 80)
        const rawHalfW = Math.round(halfMs / hopMs)
        const maxLeft = Math.floor((left.endK - left.startK + 1) * 0.35)
        const maxRight = Math.floor((right.endK - right.startK + 1) * 0.35)
        const halfW = Math.min(rawHalfW, maxLeft, maxRight)
        if (halfW < 1) continue

        const winStart = Math.max(left.startK, b - halfW)
        const winEnd = Math.min(right.endK, b + halfW - 1)
        const span = 2 * halfW
        for (let k = winStart; k <= winEnd; k++) {
          if (valid[k] === 0) continue
          const u = clamp((k - (b - halfW) + 0.5) / span, 0, 1)
          const sCurve = u * u * (3 - 2 * u)
          blendedNoteShift[k] = left.shift + sCurve * (right.shift - left.shift)
          const dist = Math.abs(u - 0.5) * 2
          const bell = 0.5 * (1 + Math.cos(Math.PI * dist))
          const duck = 1 - naturalness * bell
          if (duck < fineDuck[k]) {
            fineDuck[k] = duck
          }
        }
      }
    }

    for (let k = 0; k < len; k++) {
      desiredShift[k] = valid[k] === 1 ? blendedNoteShift[k] + fineDuck[k] * fineShift[k] : 0
    }

    // 2c. Causal 1-pole glide filter with robust onset median initialization (immune to 1-frame spikes)
    let edgeMinRemaining = 0
    let edgeMaxRemaining = 0
    let hasInitializedGlide = false
    let prevSmoothedShift = 0
    let prevValidOverridden = 0
    let prevValidTarget = Number.NaN
    for (let k = 0; k < len; k++) {
      if (valid[k] === 0) {
        smoothedShift[k] = prevSmoothedShift
        segCorrDelta[k] = 0
        corrDelta[s + k] = 0
        continue
      }
      if (!hasInitializedGlide) {
        if (glideMs <= 0) {
          smoothedShift[k] = desiredShift[k]
        } else {
          // Initialize from the median of up to the first 3 valid frames so a single onset glitch
          // cannot launch a multi-frame causal spike.
          const initSamples: number[] = []
          for (let j = k; j < len && initSamples.length < 3; j++) {
            if (valid[j] === 1) initSamples.push(desiredShift[j])
          }
          initSamples.sort((a, b) => a - b)
          const initMedian = initSamples[initSamples.length >>> 1]
          smoothedShift[k] =
            Math.abs(desiredShift[k] - initMedian) > 3.0 ? initMedian : desiredShift[k]
        }
        hasInitializedGlide = true
      } else {
        const edgeTransition =
          isOverridden[k] !== prevValidOverridden ||
          (isOverridden[k] === 1 && targets[k] !== prevValidTarget)
        if (edgeTransition) {
          edgeMinRemaining = edgeMinFrames
          edgeMaxRemaining = edgeMaxFrames
        }

        let alpha = alphaGlide
        if (edgeMinRemaining > 0) {
          alpha = alphaEdgeGlide
          edgeMinRemaining--
          if (edgeMaxRemaining > 0) edgeMaxRemaining--
        } else if (edgeMaxRemaining > 0) {
          if (Math.abs(desiredShift[k] - prevSmoothedShift) > 0.02) {
            alpha = alphaEdgeGlide
            edgeMaxRemaining--
          } else {
            edgeMaxRemaining = 0
          }
        }

        smoothedShift[k] = prevSmoothedShift + alpha * (desiredShift[k] - prevSmoothedShift)
      }

      prevSmoothedShift = smoothedShift[k]
      prevValidOverridden = isOverridden[k]
      prevValidTarget = targets[k]

      segCorrDelta[k] = smoothedShift[k] - strength * (1 - vibratoPreserve) * mVib[k]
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
        if (valid[k] === 0) {
          detectVib[k] = 0
          continue
        }
        const mk = mSeg[k]
        const jMin = Math.max(0, k - refHalfW)
        const jMax = Math.min(len - 1, k + refHalfW)
        let sumW = 0
        let sumWM = 0
        for (let j = jMin; j <= jMax; j++) {
          if (valid[j] === 0) continue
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
      let hasDuckInit = false
      let prevDuck = 1
      for (let k = 0; k < len; k++) {
        if (valid[k] === 0) {
          duckArr[k] = prevDuck
          vibDuck[s + k] = prevDuck
          continue
        }
        const jMin = Math.max(0, k - natVibHalfW)
        const jMax = Math.min(len - 1, k + natVibHalfW)
        let sumW = 0
        let sumWV2 = 0
        for (let j = jMin; j <= jMax; j++) {
          if (valid[j] === 0) continue
          const w = hannWeights[j - k + natVibHalfW]
          const v = detectVib[j]
          sumW += w
          sumWV2 += w * v * v
        }
        const natVibRms = sumW > 0 ? Math.sqrt(sumWV2 / sumW) : 0
        const effectiveNatVib = remainingNatVibGain * natVibRms
        const duckTarget = 1 - smoothstep(0.15, 0.38, effectiveNatVib)
        if (!hasDuckInit) {
          duckArr[k] = duckTarget
          hasDuckInit = true
        } else {
          duckArr[k] = prevDuck + alphaDuck * (duckTarget - prevDuck)
        }
        prevDuck = duckArr[k]
        vibDuck[s + k] = duckArr[k]
      }

      // 3b. Steady-note tracking with 40ms-span slope + Schmitt hysteresis
      let firstValidIdx = 0
      while (firstValidIdx < len && valid[firstValidIdx] === 0) firstValidIdx++
      let isSteady = true
      let anchorMidi = mSlow[firstValidIdx]
      let holdSec = 0
      let highSlopeFrames = 0
      let env = 0
      let phi = 0
      let lastValidSlow = anchorMidi
      let prevValidK = -1

      for (let k = 0; k < len; k++) {
        if (valid[k] === 0) {
          vibEnv[s + k] = env
          segVibDelta[k] = 0
          vibDelta[s + k] = 0
          continue
        }
        const prevIdx = Math.max(0, k - k40)
        const dtSpan = (k - prevIdx) * hopSec
        const refSlow = valid[prevIdx] === 1 ? mSlow[prevIdx] : lastValidSlow
        const slope = dtSpan > 0 ? Math.abs(mSlow[k] - refSlow) / dtSpan : 0
        const targetChanged =
          (strength > 0 ||
            isOverridden[k] === 1 ||
            (prevValidK >= 0 && isOverridden[prevValidK] === 1)) &&
          prevValidK >= 0 &&
          targets[k] !== targets[prevValidK]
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
          } else if (prevValidK >= 0) {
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

        const rawTSec = analysis.frameCentersSec[s + k]
        const tSec = Number.isFinite(rawTSec) ? rawTSec : (s + k) * hopSec
        const instRate = addVibRateHz * (1 + 0.03 * Math.sin(2 * Math.PI * 0.7 * tSec))
        const delta = (addVibDepthCents / 100) * env * duckArr[k] * Math.sin(phi)
        segVibDelta[k] = delta
        vibDelta[s + k] = delta

        phi += 2 * Math.PI * instRate * hopSec
        lastValidSlow = mSlow[k]
        prevValidK = k
      }
    }

    // 4. Combine correction + added vibrato with piecewise-linear ±15.0 st passthrough
    //    and smooth C1 tanh shoulder asymptotically bounded to ±18.0 st
    for (let k = 0; k < len; k++) {
      if (valid[k] === 0) {
        totalDelta[s + k] = 0
        correctedMidi[s + k] = rawMidi[s + k]
        continue
      }
      const rawTotal = segCorrDelta[k] + segVibDelta[k]
      const absTotal = Math.abs(rawTotal)
      const combined =
        absTotal <= 15.0
          ? rawTotal
          : Math.sign(rawTotal) * (15.0 + 3.0 * Math.tanh((absTotal - 15.0) / 3.0))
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
    detectedNotes,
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
    detectedNotes: detailed.detectedNotes,
  }
}
