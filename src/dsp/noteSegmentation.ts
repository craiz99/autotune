import type { BaseNoteSegment, PitchAnalysisResult } from '../shared/types'

export type BilateralAnalysisInput = Pick<
  PitchAnalysisResult,
  'rawMidi' | 'voicedSegments' | 'hopSamples' | 'sampleRate'
>

export type NoteSegmentationInput = Pick<
  PitchAnalysisResult,
  'rawMidi' | 'frameCentersSec' | 'voicedSegments' | 'hopSamples' | 'sampleRate'
>

interface RawNoteSlice {
  startFrame: number
  endFrame: number
  meanRawMidi: number
  meanSlowMidi: number
}

/**
 * Compute edge-preserving bilateral slow pitch center per frame across each
 * contiguous voiced segment (sigma_t = 65 ms, sigma_p = 0.75 st).
 * Unvoiced frames are NaN. 100% scale-independent and pure TypeScript.
 */
export function computeBilateralSlowMidi(analysis: BilateralAnalysisInput): Float32Array {
  const numFrames = analysis.rawMidi.length
  const slowMidi = new Float32Array(numFrames)
  slowMidi.fill(Number.NaN)

  if (numFrames === 0 || analysis.sampleRate <= 0 || analysis.hopSamples <= 0) {
    return slowMidi
  }

  const hopSec = analysis.hopSamples / analysis.sampleRate
  const sigmaF = 0.065 / hopSec
  const bilateralRadius = Math.max(1, Math.ceil(3 * sigmaF))
  const invTwoSigmaF2 = 1 / (2 * sigmaF * sigmaF)
  const invTwoSigmaP2 = 1 / (2 * 0.75 * 0.75)

  for (const seg of analysis.voicedSegments) {
    const s = Math.max(0, seg.startFrame)
    const e = Math.min(numFrames - 1, seg.endFrame)
    const len = e - s + 1
    if (len <= 0) continue

    for (let k = 0; k < len; k++) {
      const mk = analysis.rawMidi[s + k]
      if (!Number.isFinite(mk)) continue
      const jMin = Math.max(0, k - bilateralRadius)
      const jMax = Math.min(len - 1, k + bilateralRadius)
      let sumW = 0
      let sumWM = 0
      for (let j = jMin; j <= jMax; j++) {
        const mj = analysis.rawMidi[s + j]
        if (!Number.isFinite(mj)) continue
        const dt = j - k
        const dp = mj - mk
        const w = Math.exp(-dt * dt * invTwoSigmaF2 - dp * dp * invTwoSigmaP2)
        sumW += w
        sumWM += w * mj
      }
      slowMidi[s + k] = sumW > 0 ? sumWM / sumW : mk
    }
  }

  return slowMidi
}

function computeSliceStats(
  rawMidi: Float32Array,
  slowMidi: Float32Array,
  startFrame: number,
  endFrame: number,
  hopSec: number,
): RawNoteSlice | null {
  let sumRaw = 0
  let countRaw = 0
  let sumSlow = 0
  let countSlow = 0

  for (let i = startFrame; i <= endFrame; i++) {
    const r = rawMidi[i]
    const s = slowMidi[i]
    if (Number.isFinite(r)) {
      sumRaw += r
      countRaw++
    }
    if (Number.isFinite(s)) {
      sumSlow += s
      countSlow++
    }
  }

  if (countSlow === 0 && countRaw === 0) return null
  const meanRawMidi = countRaw > 0 ? sumRaw / countRaw : sumSlow / countSlow

  // Prefer steady interior frames (slope < 5.0 st/s) for meanSlowMidi so entry/exit portamento
  // tails do not bias a note's acoustic center on legato phrases.
  const k20 = Math.max(1, Math.round(0.02 / hopSec))
  const dt20 = k20 * hopSec
  let steadySum = 0
  let steadyCount = 0
  if (countSlow >= k20 + 2) {
    for (let i = startFrame; i <= endFrame; i++) {
      const s = slowMidi[i]
      if (!Number.isFinite(s)) continue
      const prevIdx = Math.max(startFrame, i - k20)
      const nextIdx = Math.min(endFrame, i + k20)
      const sPrev = slowMidi[prevIdx]
      const sNext = slowMidi[nextIdx]
      const leftSlope =
        prevIdx < i && Number.isFinite(sPrev)
          ? Math.abs(s - sPrev) / ((i - prevIdx) * hopSec)
          : 0
      const rightSlope =
        nextIdx > i && Number.isFinite(sNext)
          ? Math.abs(sNext - s) / ((nextIdx - i) * hopSec)
          : 0
      if (leftSlope < 5.0 && rightSlope < 5.0 && dt20 > 0) {
        steadySum += s
        steadyCount++
      }
    }
  }

  const meanSlowMidi =
    steadyCount >= Math.max(3, Math.floor(countSlow * 0.25))
      ? steadySum / steadyCount
      : countSlow > 0
        ? sumSlow / countSlow
        : meanRawMidi
  return { startFrame, endFrame, meanRawMidi, meanSlowMidi }
}

/**
 * Segment contiguous voiced segments into scale-independent acoustic base notes
 * using bilateral slow pitch contours. Never inspects noteMask or pitch settings.
 */
export function segmentBaseNotes(
  analysis: NoteSegmentationInput,
  slowMidi: Float32Array,
): BaseNoteSegment[] {
  const numFrames = analysis.rawMidi.length
  if (numFrames === 0 || analysis.sampleRate <= 0 || analysis.hopSamples <= 0) {
    return []
  }

  const hopSec = analysis.hopSamples / analysis.sampleRate
  const devMinFrames = Math.max(2, Math.round(0.025 / hopSec))
  const chromMinFrames = Math.max(3, Math.round(0.035 / hopSec))
  const settleStepFrames = Math.max(1, Math.round(0.02 / hopSec))
  const maxSettleFrames = Math.max(4, Math.round(0.22 / hopSec))
  const minMergedNoteSec = 0.045
  const minIsolatedNoteSec = 0.02

  const result: BaseNoteSegment[] = []

  for (const seg of analysis.voicedSegments) {
    const segStart = Math.max(0, seg.startFrame)
    const segEnd = Math.min(numFrames - 1, seg.endFrame)
    if (segEnd < segStart) continue

    // Find first finite frame in segment
    let firstValid = -1
    for (let i = segStart; i <= segEnd; i++) {
      if (Number.isFinite(slowMidi[i]) || Number.isFinite(analysis.rawMidi[i])) {
        firstValid = i
        break
      }
    }
    if (firstValid < 0) continue

    const rawSlices: RawNoteSlice[] = []

    const getSlow = (idx: number): number => {
      const s = slowMidi[idx]
      return Number.isFinite(s) ? s : analysis.rawMidi[idx]
    }

    let noteStart = firstValid
    const initSlow = getSlow(firstValid)
    let noteSumSlow = initSlow
    let noteCount = 1
    let anchorSlow = initSlow
    let anchorChrom = Math.round(initSlow)

    // Trigger A: |slowMidi[k] - anchorSlow| >= 0.80 st sustained >= 25ms
    let devStart = -1
    let devCount = 0
    let devSign = 0

    // Trigger B: chromatic semitone shift with ±25c hysteresis sustained >= 35ms
    let chromStart = -1
    let chromCount = 0
    let pendingChrom: number | null = null

    for (let i = firstValid + 1; i <= segEnd; i++) {
      const sVal = getSlow(i)
      if (!Number.isFinite(sVal)) continue

      // Check Trigger A
      const diffAnchor = sVal - anchorSlow
      if (Math.abs(diffAnchor) >= 0.8) {
        const sign = diffAnchor >= 0 ? 1 : -1
        if (devCount === 0 || sign !== devSign) {
          devStart = i
          devCount = 1
          devSign = sign
        } else {
          devCount++
        }
      } else {
        devStart = -1
        devCount = 0
        devSign = 0
      }

      // Check Trigger B: chromatic shift with ±25c hysteresis around 50c midpoint (=> >= 0.75 st)
      const candChrom = Math.round(sVal)
      if (candChrom !== anchorChrom && Math.abs(sVal - anchorChrom) >= 0.75) {
        if (chromCount === 0 || candChrom !== pendingChrom) {
          chromStart = i
          chromCount = 1
          pendingChrom = candChrom
        } else {
          chromCount++
        }
      } else {
        chromStart = -1
        chromCount = 0
        pendingChrom = null
      }

      const triggerA = devCount >= devMinFrames
      const triggerB = chromCount >= chromMinFrames

      if (triggerA || triggerB) {
        const triggerStart = triggerA && triggerB
          ? Math.min(devStart, chromStart)
          : triggerA
            ? devStart
            : chromStart

        // If the singer is mid-portamento (actively gliding in the same direction), wait for
        // the slide to settle onto the destination note so we never spawn a phantom mid-slide note.
        const dir = sVal >= anchorSlow ? 1 : -1
        let settledIdx = i
        let settledVal = sVal
        const settleLimit = Math.min(segEnd, i + maxSettleFrames)
        while (settledIdx < settleLimit) {
          const nextOne = getSlow(settledIdx + 1)
          const stepDelta = Number.isFinite(nextOne) ? (nextOne - settledVal) * dir : 0
          const lookIdx = Math.min(segEnd, settledIdx + settleStepFrames)
          const lookVal = getSlow(lookIdx)
          const lookDt = (lookIdx - settledIdx) * hopSec
          const lookSlope =
            lookDt > 0 && Number.isFinite(lookVal) ? ((lookVal - settledVal) * dir) / lookDt : 0
          if (stepDelta > 0.01 && lookSlope > 4.5) {
            settledIdx++
            settledVal = nextOne
          } else {
            break
          }
        }

        // Place split frame at midpoint crossing between old anchor and settled pitch
        const midpointMidi = 0.5 * (anchorSlow + settledVal)
        const goingUp = settledVal >= anchorSlow
        let splitFrame = triggerStart
        for (let f = triggerStart; f <= settledIdx; f++) {
          const fv = getSlow(f)
          if (!Number.isFinite(fv)) continue
          if ((goingUp && fv >= midpointMidi) || (!goingUp && fv <= midpointMidi)) {
            splitFrame = f
            break
          }
        }
        splitFrame = Math.max(noteStart + 1, Math.min(settledIdx, splitFrame))

        const prevSlice = computeSliceStats(
          analysis.rawMidi,
          slowMidi,
          noteStart,
          splitFrame - 1,
          hopSec,
        )
        if (prevSlice) {
          rawSlices.push(prevSlice)
        }

        // Start new note anchored at the confirmed settled pitch and resume scanning after settle
        noteStart = splitFrame
        noteSumSlow = settledVal
        noteCount = 1
        anchorSlow = settledVal
        anchorChrom = Math.round(settledVal)
        i = settledIdx

        devStart = -1
        devCount = 0
        devSign = 0
        chromStart = -1
        chromCount = 0
        pendingChrom = null
      } else if (devCount === 0 && chromCount === 0) {
        // Stable frame: refine running anchor and keep chromatic anchor synchronized
        noteSumSlow += sVal
        noteCount++
        anchorSlow = noteSumSlow / noteCount
        anchorChrom = Math.round(anchorSlow)
      }
    }

    const tailSlice = computeSliceStats(analysis.rawMidi, slowMidi, noteStart, segEnd, hopSec)
    if (tailSlice) {
      rawSlices.push(tailSlice)
    }

    if (rawSlices.length === 0) continue

    // Merge micro-fragments shorter than 45ms into closer adjacent note within the same voiced segment
    const sliceDurationSec = (slice: RawNoteSlice): number =>
      (slice.endFrame - slice.startFrame + 1) * hopSec

    while (rawSlices.length > 1) {
      let shortestIdx = -1
      let shortestDur = minMergedNoteSec
      for (let idx = 0; idx < rawSlices.length; idx++) {
        const dur = sliceDurationSec(rawSlices[idx])
        if (dur < shortestDur) {
          shortestDur = dur
          shortestIdx = idx
        }
      }
      if (shortestIdx < 0) break

      const frag = rawSlices[shortestIdx]
      let targetIdx: number
      if (shortestIdx === 0) {
        targetIdx = 1
      } else if (shortestIdx === rawSlices.length - 1) {
        targetIdx = shortestIdx - 1
      } else {
        const leftDist = Math.abs(frag.meanSlowMidi - rawSlices[shortestIdx - 1].meanSlowMidi)
        const rightDist = Math.abs(frag.meanSlowMidi - rawSlices[shortestIdx + 1].meanSlowMidi)
        targetIdx = leftDist <= rightDist ? shortestIdx - 1 : shortestIdx + 1
      }

      const lo = Math.min(shortestIdx, targetIdx)
      const hi = Math.max(shortestIdx, targetIdx)
      const merged = computeSliceStats(
        analysis.rawMidi,
        slowMidi,
        rawSlices[lo].startFrame,
        rawSlices[hi].endFrame,
        hopSec,
      )
      if (merged) {
        rawSlices.splice(lo, 2, merged)
      } else {
        rawSlices.splice(shortestIdx, 1)
      }
    }

    // Keep isolated single-note voiced segments only if >= 20ms
    if (rawSlices.length === 1 && sliceDurationSec(rawSlices[0]) < minIsolatedNoteSec) {
      continue
    }

    // Convert segment slices into midpoint-bounded [startSec, endSec] BaseNoteSegments
    for (let idx = 0; idx < rawSlices.length; idx++) {
      const slice = rawSlices[idx]
      let startSec: number
      if (idx === 0) {
        startSec = Math.max(0, analysis.frameCentersSec[slice.startFrame] - 0.5 * hopSec)
      } else {
        const prevSlice = rawSlices[idx - 1]
        startSec =
          0.5 *
          (analysis.frameCentersSec[prevSlice.endFrame] +
            analysis.frameCentersSec[slice.startFrame])
      }

      let endSec: number
      if (idx === rawSlices.length - 1) {
        endSec = analysis.frameCentersSec[slice.endFrame] + 0.5 * hopSec
      } else {
        const nextSlice = rawSlices[idx + 1]
        endSec =
          0.5 *
          (analysis.frameCentersSec[slice.endFrame] +
            analysis.frameCentersSec[nextSlice.startFrame])
      }

      // Guard against overlap with any prior voiced segment in degenerate fixtures
      if (result.length > 0 && startSec < result[result.length - 1].endSec) {
        startSec = result[result.length - 1].endSec
      }
      if (endSec <= startSec) {
        endSec = startSec + hopSec
      }

      result.push({
        startFrame: slice.startFrame,
        endFrame: slice.endFrame,
        startSec,
        endSec,
        meanRawMidi: slice.meanRawMidi,
        meanSlowMidi: slice.meanSlowMidi,
      })
    }
  }

  return result
}
