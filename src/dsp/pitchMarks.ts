import { clamp, midiToHz } from '../shared/musicTheory'
import { applyZeroPhaseBiquad, butterworthLowpassCoeffs, type YinAnalysisResult } from './yin'

/**
 * Interpolate raw MIDI at a fractional sample position within a voiced segment.
 */
function interpSegmentMidi(
  samplePos: number,
  yin: YinAnalysisResult,
  startFrame: number,
  endFrame: number,
): number {
  const firstCenter = yin.frameCentersSec[startFrame] * yin.sampleRate
  if (samplePos <= firstCenter || startFrame === endFrame) {
    return yin.rawMidi[startFrame]
  }
  const lastCenter = yin.frameCentersSec[endFrame] * yin.sampleRate
  if (samplePos >= lastCenter) {
    return yin.rawMidi[endFrame]
  }
  const fRel = (samplePos - firstCenter) / yin.hopSamples
  const f0Idx = Math.min(endFrame - 1, startFrame + Math.floor(fRel))
  const frac = clamp(fRel - (f0Idx - startFrame), 0, 1)
  return yin.rawMidi[f0Idx] + frac * (yin.rawMidi[f0Idx + 1] - yin.rawMidi[f0Idx])
}

/**
 * Refine an integer peak position in `signal * sign` via 3-point parabolic interpolation.
 */
function refinePeak(signal: Float32Array, idx: number, sign: number): number {
  if (idx <= 0 || idx >= signal.length - 1) return idx
  const y0 = sign * signal[idx - 1]
  const y1 = sign * signal[idx]
  const y2 = sign * signal[idx + 1]
  const denom = 2 * (y0 - 2 * y1 + y2)
  // Peak requires concave-down (y0 - 2*y1 + y2 < 0)
  if (denom >= -1e-12) return idx
  const delta = clamp((y0 - y2) / denom, -0.5, 0.5)
  return idx + delta
}

/**
 * Search for the best glottal peak near `pNext` within ±0.25 * T0 with parabolic proximity bias,
 * strictly enforcing `0.75 * T0 <= |mark - prevMark| <= 1.25 * T0`.
 */
function findNextMark(
  lp: Float32Array,
  lpOffset: number,
  prevMark: number,
  direction: 1 | -1,
  t0: number,
  sign: number,
  totalLength: number,
): number {
  const pNext = prevMark + direction * t0
  const halfSearch = 0.25 * t0
  const loGlobal = Math.max(1, Math.floor(pNext - halfSearch))
  const hiGlobal = Math.min(totalLength - 2, Math.ceil(pNext + halfSearch))

  const loLocal = Math.max(1, loGlobal - lpOffset)
  const hiLocal = Math.min(lp.length - 2, hiGlobal - lpOffset)

  if (loLocal > hiLocal) {
    return clamp(pNext, 1, totalLength - 2)
  }

  let minVal = Number.POSITIVE_INFINITY
  let maxVal = Number.NEGATIVE_INFINITY
  for (let i = loLocal; i <= hiLocal; i++) {
    const v = sign * lp[i]
    if (v < minVal) minVal = v
    if (v > maxVal) maxVal = v
  }

  const range = maxVal - minVal
  if (range < 1e-7) {
    // Nearly silent extension past boundary: place smoothly at predicted period
    return clamp(pNext, 1, totalLength - 2)
  }

  const invRange = 1 / range
  const invHalfSearch = 1 / Math.max(1, halfSearch)
  let bestLocal = Math.round(clamp(pNext - lpOffset, loLocal, hiLocal))
  let bestScore = Number.NEGATIVE_INFINITY

  for (let i = loLocal; i <= hiLocal; i++) {
    const normAmp = (sign * lp[i] - minVal) * invRange
    const dist = (i + lpOffset - pNext) * invHalfSearch
    const proximityBias = 1 - 0.35 * dist * dist
    const score = normAmp * proximityBias
    if (score > bestScore) {
      bestScore = score
      bestLocal = i
    }
  }

  const refinedGlobal = refinePeak(lp, bestLocal, sign) + lpOffset
  const step = (refinedGlobal - prevMark) * direction
  const clampedStep = clamp(step, 0.75 * t0, 1.25 * t0)
  return clamp(prevMark + direction * clampedStep, 1, totalLength - 2)
}

/**
 * Track glottal epoch pitch marks across every voiced segment using a zero-phase
 * low-pass filtered copy (`fc = min(1000 Hz, 2 * medianF0)`).
 * Anchors at the highest-energy frame's dominant peak and steps forward/backward,
 * extending 2–3 periods past both segment boundaries so crossfade zones are always covered.
 */
export function extractPitchMarks(
  mono: Float32Array,
  sampleRate: number,
  yin: YinAnalysisResult,
): Float64Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || mono.length < 4 || yin.voicedSegments.length === 0) {
    for (const seg of yin.voicedSegments) {
      seg.markStart = 0
      seg.markEnd = 0
    }
    return new Float64Array(0)
  }

  const allMarks: number[] = []
  const segments = yin.voicedSegments
  const biquadPad = Math.max(8, Math.round(sampleRate * 0.02))

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx]
    const f0List: number[] = []
    let bestFrame = seg.startFrame
    let bestRms = -1
    let minF0 = Number.POSITIVE_INFINITY

    for (let f = seg.startFrame; f <= seg.endFrame; f++) {
      const m = yin.rawMidi[f]
      if (!Number.isFinite(m)) continue
      const f0 = midiToHz(m)
      f0List.push(f0)
      if (f0 < minF0) minF0 = f0
      if (yin.rms[f] > bestRms) {
        bestRms = yin.rms[f]
        bestFrame = f
      }
    }

    if (f0List.length === 0) {
      seg.markStart = allMarks.length
      seg.markEnd = allMarks.length
      continue
    }

    f0List.sort((a, b) => a - b)
    const medianF0 = f0List[f0List.length >>> 1]
    const cutoffHz = clamp(Math.min(1000, 2 * medianF0), 100, sampleRate * 0.4)

    const maxPeriod = Math.ceil(sampleRate / Math.max(55, minF0))
    const padExtend = Math.ceil(3.5 * maxPeriod)
    const sliceStart = Math.max(0, seg.startSample - padExtend - biquadPad)
    const sliceEnd = Math.min(mono.length, seg.endSample + padExtend + biquadPad)
    const localSlice = mono.subarray(sliceStart, sliceEnd)

    const lp = applyZeroPhaseBiquad(
      localSlice,
      butterworthLowpassCoeffs(cutoffHz, sampleRate),
      Math.min(biquadPad, Math.max(8, localSlice.length - 1)),
    )

    const localPeriodAt = (pos: number): number => {
      const midi = interpSegmentMidi(pos, yin, seg.startFrame, seg.endFrame)
      const f0 = midiToHz(midi)
      return clamp(sampleRate / f0, sampleRate / 1500, sampleRate / 50)
    }

    // Anchor at highest-energy frame's dominant peak
    const anchorCenter = clamp(
      Math.round(yin.frameCentersSec[bestFrame] * sampleRate),
      seg.startSample,
      Math.max(seg.startSample, seg.endSample - 1),
    )
    const t0Anchor = localPeriodAt(anchorCenter)
    const winHalf = Math.ceil(0.6 * t0Anchor)
    const winLo = Math.max(1, anchorCenter - winHalf - sliceStart)
    const winHi = Math.min(lp.length - 2, anchorCenter + winHalf - sliceStart)

    // Determine dominant polarity in the anchor window so inverted-polarity mics track identically
    let maxPos = 0
    let maxPosIdx = Math.round(clamp(anchorCenter - sliceStart, winLo, winHi))
    let maxNeg = 0
    let maxNegIdx = maxPosIdx
    for (let i = winLo; i <= winHi; i++) {
      const v = lp[i]
      if (v > maxPos) {
        maxPos = v
        maxPosIdx = i
      }
      if (-v > maxNeg) {
        maxNeg = -v
        maxNegIdx = i
      }
    }

    const sign = maxPos >= maxNeg ? 1 : -1
    const anchorLocalIdx = sign === 1 ? maxPosIdx : maxNegIdx
    const anchorMark = refinePeak(lp, anchorLocalIdx, sign) + sliceStart

    // Determine boundary limits for 2–3 period extension without interleaving into neighboring segments
    const t0Start = localPeriodAt(seg.startSample)
    const t0End = localPeriodAt(seg.endSample)

    let minExtend = Math.max(1, seg.startSample - 3 * t0Start)
    let maxExtend = Math.min(mono.length - 2, seg.endSample + 3 * t0End)
    let segMinBound = 1
    let segMaxBound = mono.length - 2

    if (segIdx > 0) {
      const prevSeg = segments[segIdx - 1]
      const midpoint = 0.5 * (prevSeg.endSample + seg.startSample)
      segMinBound = Math.max(segMinBound, midpoint)
      minExtend = Math.max(minExtend, midpoint)
    }
    if (segIdx < segments.length - 1) {
      const nextSeg = segments[segIdx + 1]
      const midpoint = 0.5 * (seg.endSample + nextSeg.startSample)
      segMaxBound = Math.min(segMaxBound, midpoint)
      maxExtend = Math.min(maxExtend, midpoint)
    }

    const maxIter = Math.ceil((maxExtend - minExtend) / Math.max(1, sampleRate / 1500)) + 32

    // Step backward from anchor
    const backward: number[] = []
    let curr = anchorMark
    for (let iter = 0; iter < maxIter; iter++) {
      const t0 = localPeriodAt(curr)
      if (curr - t0 < minExtend) {
        // One last step if still above minExtend - 0.5*t0 and > 1
        if (curr > minExtend && curr - 0.75 * t0 >= 1) {
          const nextM = findNextMark(lp, sliceStart, curr, -1, t0, sign, mono.length)
          if (nextM < curr - 1 && nextM >= minExtend - 0.25 * t0) {
            backward.push(nextM)
          }
        }
        break
      }
      const nextM = findNextMark(lp, sliceStart, curr, -1, t0, sign, mono.length)
      if (nextM >= curr - 1) break
      backward.push(nextM)
      curr = nextM
    }

    // Step forward from anchor
    const forward: number[] = []
    curr = anchorMark
    for (let iter = 0; iter < maxIter; iter++) {
      const t0 = localPeriodAt(curr)
      if (curr + t0 > maxExtend) {
        if (curr < maxExtend && curr + 0.75 * t0 <= mono.length - 2) {
          const nextM = findNextMark(lp, sliceStart, curr, 1, t0, sign, mono.length)
          if (nextM > curr + 1 && nextM <= maxExtend + 0.25 * t0) {
            forward.push(nextM)
          }
        }
        break
      }
      const nextM = findNextMark(lp, sliceStart, curr, 1, t0, sign, mono.length)
      if (nextM <= curr + 1) break
      forward.push(nextM)
      curr = nextM
    }

    // Collect segment marks strictly ascending
    const segMarks: number[] = []
    for (let i = backward.length - 1; i >= 0; i--) {
      segMarks.push(backward[i])
    }
    const anchorSegIdx = segMarks.length
    segMarks.push(anchorMark)
    for (let i = 0; i < forward.length; i++) {
      segMarks.push(forward[i])
    }

    // Center the LP-tracked mark train onto the dry waveform's broadband glottal energy burst
    // (LP filtering can shift the fundamental peak by ~0.25*T0 relative to the F1/F2 formant excitation,
    // which would otherwise place the glottal burst on the Hann window skirt and distort formant peaks).
    const halfSearchOff = Math.floor(0.5 * t0Anchor)
    const energyHalfW = Math.max(2, Math.floor(0.32 * t0Anchor))
    const sampleIndices: number[] = []
    for (let d = -2; d <= 2; d++) {
      const idx = anchorSegIdx + d
      if (idx >= 0 && idx < segMarks.length) {
        const pos = segMarks[idx]
        if (pos >= seg.startSample && pos <= seg.endSample) {
          sampleIndices.push(idx)
        }
      }
    }

    let phaseShiftFrac = 0
    if (sampleIndices.length > 0 && halfSearchOff >= 2) {
      let bestOff = 0
      let bestEnergy = -1
      const step = Math.max(1, Math.floor(halfSearchOff / 64))
      for (let off = -halfSearchOff; off <= halfSearchOff; off += step) {
        let energy = 0
        for (const sIdx of sampleIndices) {
          const center = Math.round(segMarks[sIdx] + off)
          for (let u = -energyHalfW; u <= energyHalfW; u += 2) {
            const p = center + u
            if (p >= 0 && p < mono.length) {
              const w = 0.5 * (1 + Math.cos((Math.PI * u) / energyHalfW))
              const v = mono[p]
              if (Number.isFinite(v)) energy += w * v * v
            }
          }
        }
        if (energy > bestEnergy) {
          bestEnergy = energy
          bestOff = off
        }
      }
      // Fine 1-sample refinement around bestOff
      const fineLo = Math.max(-halfSearchOff, bestOff - step)
      const fineHi = Math.min(halfSearchOff, bestOff + step)
      for (let off = fineLo; off <= fineHi; off++) {
        let energy = 0
        for (const sIdx of sampleIndices) {
          const center = Math.round(segMarks[sIdx] + off)
          for (let u = -energyHalfW; u <= energyHalfW; u++) {
            const p = center + u
            if (p >= 0 && p < mono.length) {
              const w = 0.5 * (1 + Math.cos((Math.PI * u) / energyHalfW))
              const v = mono[p]
              if (Number.isFinite(v)) energy += w * v * v
            }
          }
        }
        if (energy > bestEnergy) {
          bestEnergy = energy
          bestOff = off
        }
      }
      phaseShiftFrac = bestOff / Math.max(1, t0Anchor)
    }

    // Apply proportional phase shift, enforce segment midpoint bounds AFTER phaseShiftFrac,
    // merge strictly ascending, and record [markStart, markEnd) on the segment.
    const markStart = allMarks.length
    for (let i = 0; i < segMarks.length; i++) {
      const m = segMarks[i]
      const shifted = m + phaseShiftFrac * localPeriodAt(m)
      if (shifted < segMinBound || shifted > segMaxBound) continue
      const clamped = clamp(shifted, 1, mono.length - 2)
      if (allMarks.length === 0 || clamped > allMarks[allMarks.length - 1] + 1) {
        allMarks.push(clamped)
      }
    }
    seg.markStart = markStart
    seg.markEnd = allMarks.length
  }

  return Float64Array.from(allMarks)
}
