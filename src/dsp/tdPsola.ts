import { clamp, midiToHz } from '../shared/musicTheory'
import type { PitchAnalysisResult, PitchContourOutput } from '../shared/types'

// Precomputed 4096-entry half-Hann LUT for x in [0, 1]: 0.5 * (1 + cos(pi * x))
// Allocated with +2 sentinel zeros so lut[idx + 1] can never read undefined/NaN.
const HANN_LUT_SIZE = 4096
const HANN_LUT = new Float64Array(HANN_LUT_SIZE + 2)
for (let i = 0; i <= HANN_LUT_SIZE; i++) {
  HANN_LUT[i] = 0.5 * (1 + Math.cos((Math.PI * i) / HANN_LUT_SIZE))
}
HANN_LUT[HANN_LUT_SIZE] = 0
HANN_LUT[HANN_LUT_SIZE + 1] = 0

/**
 * Binary search for first index in sorted Float64Array with value >= target.
 */
function lowerBound(arr: Float64Array, target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function interpMidiAtSample(
  samplePos: number,
  midiArr: Float32Array,
  frameCentersSec: Float32Array,
  sampleRate: number,
  hopSamples: number,
  startFrame: number,
  endFrame: number,
): number {
  const firstCenter = frameCentersSec[startFrame] * sampleRate
  if (samplePos <= firstCenter || startFrame === endFrame) {
    return midiArr[startFrame]
  }
  const lastCenter = frameCentersSec[endFrame] * sampleRate
  if (samplePos >= lastCenter) {
    return midiArr[endFrame]
  }
  const fRel = (samplePos - firstCenter) / hopSamples
  const f0Idx = Math.min(endFrame - 1, startFrame + Math.floor(fRel))
  const frac = clamp(fRel - (f0Idx - startFrame), 0, 1)
  const m0 = midiArr[f0Idx]
  const m1 = midiArr[f0Idx + 1]
  if (!Number.isFinite(m0)) return m1
  if (!Number.isFinite(m1)) return m0
  return m0 + frac * (m1 - m0)
}

/**
 * Fast inner loop for mono/stereo/multi-channel fractional-sample grain OLA.
 * Key invariants exploited:
 * - readPos = (markPos - synthPos) + n -> fractional sample offset `frac` is CONSTANT across the entire grain!
 * - Loop is split at `nMid = Math.floor(synthPos)` into left/right halves so zero branches occur per sample.
 */
function accumulateGrain(
  dryChannels: Float32Array[],
  wetChannels: Float32Array[],
  numChannels: number,
  numSamples: number,
  segStart: number,
  segLen: number,
  markPos: number,
  synthPos: number,
  rLeft: number,
  rRight: number,
  grainWeight: number,
): void {
  if (
    !Number.isFinite(grainWeight) ||
    grainWeight <= 1e-6 ||
    !Number.isFinite(markPos) ||
    !Number.isFinite(synthPos) ||
    !Number.isFinite(rLeft) ||
    !Number.isFinite(rRight)
  ) {
    return
  }

  const shift = markPos - synthPos
  const shiftFloor = Math.floor(shift)
  const frac = shift - shiftFloor
  const oneMinusFrac = 1 - frac

  // Compute tight valid integer sample bounds [nStart, nEnd] so ZERO bounds checks are needed inside loops:
  // Need: segStart <= n <= segStart + segLen - 1
  //       synthPos - rLeft < n < synthPos + rRight
  //       0 <= n + shiftFloor <= numSamples - 2
  const segEndIncl = segStart + segLen - 1
  let nStart = Math.floor(synthPos - rLeft) + 1
  if (nStart < segStart) nStart = segStart
  if (nStart < -shiftFloor) nStart = -shiftFloor

  let nEnd = Math.ceil(synthPos + rRight) - 1
  if (nEnd > segEndIncl) nEnd = segEndIncl
  const maxNForRead = numSamples - 2 - shiftFloor
  if (nEnd > maxNForRead) nEnd = maxNForRead

  if (nStart > nEnd) return

  const nMid = Math.floor(synthPos)
  const leftEnd = nMid < nEnd ? nMid : nEnd
  const rightStart = nMid + 1 > nStart ? nMid + 1 : nStart

  const lutScaleLeft = HANN_LUT_SIZE / Math.max(1, rLeft)
  const lutScaleRight = HANN_LUT_SIZE / Math.max(1, rRight)
  const lut = HANN_LUT
  const maxLutIdx = HANN_LUT_SIZE - 1

  if (numChannels === 1) {
    const dry = dryChannels[0]
    const wet = wetChannels[0]

    // Left half: u = n - synthPos <= 0 -> norm = (synthPos - n) / rLeft
    if (nStart <= leftEnd) {
      let lutPos = (synthPos - nStart) * lutScaleLeft
      let rIdx = nStart + shiftFloor
      let wIdx = nStart - segStart
      const count = leftEnd - nStart + 1
      for (let i = 0; i < count; i++) {
        const p = lutPos <= 0 ? 0 : lutPos >= HANN_LUT_SIZE ? HANN_LUT_SIZE : lutPos
        const idx = p >= HANN_LUT_SIZE ? maxLutIdx : p | 0
        const w = grainWeight * (lut[idx] + (p - idx) * (lut[idx + 1] - lut[idx]))
        const sample = dry[rIdx] * oneMinusFrac + dry[rIdx + 1] * frac
        if (Number.isFinite(sample)) wet[wIdx] += w * sample
        lutPos -= lutScaleLeft
        rIdx++
        wIdx++
      }
    }

    // Right half: u = n - synthPos > 0 -> norm = (n - synthPos) / rRight
    if (rightStart <= nEnd) {
      let lutPos = (rightStart - synthPos) * lutScaleRight
      let rIdx = rightStart + shiftFloor
      let wIdx = rightStart - segStart
      const count = nEnd - rightStart + 1
      for (let i = 0; i < count; i++) {
        const p = lutPos <= 0 ? 0 : lutPos >= HANN_LUT_SIZE ? HANN_LUT_SIZE : lutPos
        const idx = p >= HANN_LUT_SIZE ? maxLutIdx : p | 0
        const w = grainWeight * (lut[idx] + (p - idx) * (lut[idx + 1] - lut[idx]))
        const sample = dry[rIdx] * oneMinusFrac + dry[rIdx + 1] * frac
        if (Number.isFinite(sample)) wet[wIdx] += w * sample
        lutPos += lutScaleRight
        rIdx++
        wIdx++
      }
    }
    return
  }

  if (numChannels === 2) {
    const dry0 = dryChannels[0]
    const dry1 = dryChannels[1]
    const wet0 = wetChannels[0]
    const wet1 = wetChannels[1]

    if (nStart <= leftEnd) {
      let lutPos = (synthPos - nStart) * lutScaleLeft
      let rIdx = nStart + shiftFloor
      let wIdx = nStart - segStart
      const count = leftEnd - nStart + 1
      for (let i = 0; i < count; i++) {
        const p = lutPos <= 0 ? 0 : lutPos >= HANN_LUT_SIZE ? HANN_LUT_SIZE : lutPos
        const idx = p >= HANN_LUT_SIZE ? maxLutIdx : p | 0
        const w = grainWeight * (lut[idx] + (p - idx) * (lut[idx + 1] - lut[idx]))
        const s0 = dry0[rIdx] * oneMinusFrac + dry0[rIdx + 1] * frac
        const s1 = dry1[rIdx] * oneMinusFrac + dry1[rIdx + 1] * frac
        if (Number.isFinite(s0)) wet0[wIdx] += w * s0
        if (Number.isFinite(s1)) wet1[wIdx] += w * s1
        lutPos -= lutScaleLeft
        rIdx++
        wIdx++
      }
    }

    if (rightStart <= nEnd) {
      let lutPos = (rightStart - synthPos) * lutScaleRight
      let rIdx = rightStart + shiftFloor
      let wIdx = rightStart - segStart
      const count = nEnd - rightStart + 1
      for (let i = 0; i < count; i++) {
        const p = lutPos <= 0 ? 0 : lutPos >= HANN_LUT_SIZE ? HANN_LUT_SIZE : lutPos
        const idx = p >= HANN_LUT_SIZE ? maxLutIdx : p | 0
        const w = grainWeight * (lut[idx] + (p - idx) * (lut[idx + 1] - lut[idx]))
        const s0 = dry0[rIdx] * oneMinusFrac + dry0[rIdx + 1] * frac
        const s1 = dry1[rIdx] * oneMinusFrac + dry1[rIdx + 1] * frac
        if (Number.isFinite(s0)) wet0[wIdx] += w * s0
        if (Number.isFinite(s1)) wet1[wIdx] += w * s1
        lutPos += lutScaleRight
        rIdx++
        wIdx++
      }
    }
    return
  }

  // Generic N-channel path
  if (nStart <= leftEnd) {
    let lutPos = (synthPos - nStart) * lutScaleLeft
    let rIdx = nStart + shiftFloor
    let wIdx = nStart - segStart
    const count = leftEnd - nStart + 1
    for (let i = 0; i < count; i++) {
      const p = lutPos <= 0 ? 0 : lutPos >= HANN_LUT_SIZE ? HANN_LUT_SIZE : lutPos
      const idx = p >= HANN_LUT_SIZE ? maxLutIdx : p | 0
      const w = grainWeight * (lut[idx] + (p - idx) * (lut[idx + 1] - lut[idx]))
      for (let ch = 0; ch < numChannels; ch++) {
        const dry = dryChannels[ch]
        const s = dry[rIdx] * oneMinusFrac + dry[rIdx + 1] * frac
        if (Number.isFinite(s)) wetChannels[ch][wIdx] += w * s
      }
      lutPos -= lutScaleLeft
      rIdx++
      wIdx++
    }
  }

  if (rightStart <= nEnd) {
    let lutPos = (rightStart - synthPos) * lutScaleRight
    let rIdx = rightStart + shiftFloor
    let wIdx = rightStart - segStart
    const count = nEnd - rightStart + 1
    for (let i = 0; i < count; i++) {
      const p = lutPos <= 0 ? 0 : lutPos >= HANN_LUT_SIZE ? HANN_LUT_SIZE : lutPos
      const idx = p >= HANN_LUT_SIZE ? maxLutIdx : p | 0
      const w = grainWeight * (lut[idx] + (p - idx) * (lut[idx + 1] - lut[idx]))
      for (let ch = 0; ch < numChannels; ch++) {
        const dry = dryChannels[ch]
        const s = dry[rIdx] * oneMinusFrac + dry[rIdx + 1] * frac
        if (Number.isFinite(s)) wetChannels[ch][wIdx] += w * s
      }
      lutPos += lutScaleRight
      rIdx++
      wIdx++
    }
  }
}

/**
 * Formant-preserving Time-Domain PSOLA pitch shifter with:
 * - Single shared (a[j], s[k]) mark sequence across stereo channels
 * - Float64 synthesis marks with fractional-sample linear grain interpolation
 * - Asymmetric local analysis radii (0.6*Ta .. 1.4*Ta)
 * - Linear crossfade between bracketing analysis grains a[j] and a[j+1] (eliminates upshift buzz)
 * - Stereo-linked smooth 20ms local RMS energy matching ([0.5, 2.0])
 * - Bit-identical dry passthrough for unvoiced segments and segments with max(|totalDelta|) < 0.005 st
 * - Phase-locked Hann onset crossfade (9ms) and equal-power exit crossfade (9ms)
 */
export function applyTdPsola(
  channels: Float32Array[],
  analysis: PitchAnalysisResult,
  contour: PitchContourOutput,
): Float32Array[] {
  const numChannels = channels.length
  if (numChannels === 0) return []

  const numSamples = channels[0].length
  const outChannels = channels.map((ch) => new Float32Array(ch))

  if (numSamples < 4 || analysis.voicedSegments.length === 0 || analysis.analysisMarks.length < 3) {
    return outChannels
  }

  const sampleRate = analysis.sampleRate
  const hopSamples = analysis.hopSamples
  const marks = analysis.analysisMarks
  const minPeriod = sampleRate / 1800
  const maxPeriod = sampleRate / 32
  const baseRmsHalfWin = Math.max(1, Math.round(0.01 * sampleRate)) // >= 20 ms total window
  const dcBlockCoeff = Math.exp((-2 * Math.PI * 25) / sampleRate)

  for (const seg of analysis.voicedSegments) {
    // Check whether this voiced segment actually has non-trivial pitch modification
    let maxAbsDelta = 0
    for (let f = seg.startFrame; f <= seg.endFrame; f++) {
      const r = contour.rawMidi[f]
      const c = contour.correctedMidi[f]
      if (Number.isFinite(r) && Number.isFinite(c)) {
        const d = Math.abs(c - r)
        if (d > maxAbsDelta) maxAbsDelta = d
      }
    }
    // Untouched dry passthrough when pitch delta is negligible (< 0.5 cents)
    if (maxAbsDelta < 0.005) {
      continue
    }

    const segStart = clamp(seg.startSample, 0, numSamples)
    const segEnd = clamp(seg.endSample, segStart, numSamples)
    const segLen = segEnd - segStart
    if (segLen < 8) continue

    const getRawPeriod = (pos: number): number => {
      const mRaw = interpMidiAtSample(
        pos,
        analysis.rawMidi,
        analysis.frameCentersSec,
        sampleRate,
        hopSamples,
        seg.startFrame,
        seg.endFrame,
      )
      if (!Number.isFinite(mRaw)) return sampleRate / 200
      return clamp(sampleRate / midiToHz(mRaw), minPeriod, maxPeriod)
    }

    const getTargetPeriod = (pos: number): number => {
      const mOut = interpMidiAtSample(
        pos,
        contour.correctedMidi,
        analysis.frameCentersSec,
        sampleRate,
        hopSamples,
        seg.startFrame,
        seg.endFrame,
      )
      if (!Number.isFinite(mOut)) return sampleRate / 200
      return clamp(sampleRate / midiToHz(mOut), minPeriod, maxPeriod)
    }

    let segMaxTargetPeriod = sampleRate / 200
    for (let f = seg.startFrame; f <= seg.endFrame; f++) {
      const mOut = contour.correctedMidi[f]
      if (Number.isFinite(mOut)) {
        const p = clamp(sampleRate / midiToHz(mOut), minPeriod, maxPeriod)
        if (p > segMaxTargetPeriod) segMaxTargetPeriod = p
      }
    }
    const rmsHalfWin = Math.max(baseRmsHalfWin, Math.ceil(1.25 * segMaxTargetPeriod))

    const localPeriodStart = Math.max(getRawPeriod(segStart), getTargetPeriod(segStart))
    const localPeriodEnd = Math.max(getRawPeriod(segEnd), getTargetPeriod(segEnd))

    // Gather analysis marks belonging strictly to this segment (avoiding inter-segment bleed)
    let mLo: number
    let mHi: number
    if (
      seg.markStart !== undefined &&
      seg.markEnd !== undefined &&
      seg.markStart >= 0 &&
      seg.markEnd <= marks.length &&
      seg.markEnd >= seg.markStart
    ) {
      mLo = seg.markStart
      mHi = seg.markEnd
    } else {
      mLo = lowerBound(marks, segStart - 3 * localPeriodStart)
      mHi = lowerBound(marks, segEnd + 3 * localPeriodEnd)
    }
    const numSegMarks = mHi - mLo
    if (numSegMarks < 3) continue

    const a = marks.subarray(mLo, mHi)

    // Precompute local asymmetric radii R_left, R_right for each analysis mark in this segment
    // (always single-epoch 0.6*Ta..1.4*Ta — widening on downshifts creates an octave spectral null)
    const rLeft = new Float64Array(numSegMarks)
    const rRight = new Float64Array(numSegMarks)
    for (let j = 0; j < numSegMarks; j++) {
      const mRaw = interpMidiAtSample(
        a[j],
        analysis.rawMidi,
        analysis.frameCentersSec,
        sampleRate,
        hopSamples,
        seg.startFrame,
        seg.endFrame,
      )
      const ta = Number.isFinite(mRaw)
        ? clamp(sampleRate / midiToHz(mRaw), minPeriod, maxPeriod)
        : clamp(j > 0 ? a[j] - a[j - 1] : a[j + 1] - a[j], minPeriod, maxPeriod)
      const dLeft = j > 0 ? a[j] - a[j - 1] : ta
      const dRight = j < numSegMarks - 1 ? a[j + 1] - a[j] : ta
      rLeft[j] = clamp(dLeft, 0.6 * ta, 1.4 * ta)
      rRight[j] = clamp(dRight, 0.6 * ta, 1.4 * ta)
    }

    // Phase-lock synthesis onset mark s0 to the first analysis mark at or after segStart
    let j0 = 0
    for (let j = 0; j < numSegMarks; j++) {
      if (a[j] >= segStart) {
        j0 = j
        break
      }
      j0 = j
    }
    const anchorS = a[j0]

    // Generate Float64 synthesis marks backward and forward bounded by 2 * localPeriod
    const maxSynthMarks =
      Math.ceil((segLen + 4 * (localPeriodStart + localPeriodEnd)) / Math.max(1, minPeriod)) + 64
    const backS: number[] = []
    {
      let s = anchorS
      const limitLo = segStart - 2 * localPeriodStart
      for (let iter = 0; iter < maxSynthMarks; iter++) {
        const ts = getTargetPeriod(s)
        s -= ts
        backS.push(s)
        if (s < limitLo) break
      }
    }

    const fwdS: number[] = []
    {
      let s = anchorS
      const limitHi = segEnd + 2 * localPeriodEnd
      for (let iter = 0; iter < maxSynthMarks; iter++) {
        const ts = getTargetPeriod(s)
        s += ts
        fwdS.push(s)
        if (s > limitHi) break
      }
    }

    const synthMarks = new Float64Array(backS.length + 1 + fwdS.length)
    let writeIdx = 0
    for (let i = backS.length - 1; i >= 0; i--) {
      synthMarks[writeIdx++] = backS[i]
    }
    synthMarks[writeIdx++] = anchorS
    for (let i = 0; i < fwdS.length; i++) {
      synthMarks[writeIdx++] = fwdS[i]
    }

    // Allocate wet buffers for this segment
    const wetChannels: Float32Array[] = new Array(numChannels)
    for (let ch = 0; ch < numChannels; ch++) {
      wetChannels[ch] = new Float32Array(segLen)
    }

    // Overlap-add synthesis with linear crossfade between bracketing analysis grains a[j] and a[j+1]
    let jPtr = 0
    const lastBracket = numSegMarks - 2
    let segHasLargeUpshift = false
    for (let k = 0; k < synthMarks.length; k++) {
      const sk = synthMarks[k]

      while (jPtr < lastBracket && a[jPtr + 1] < sk) {
        jPtr++
      }

      let alpha = 0
      if (sk <= a[0]) {
        jPtr = 0
        alpha = 0
      } else if (sk >= a[numSegMarks - 1]) {
        jPtr = lastBracket
        alpha = 1
      } else {
        const span = a[jPtr + 1] - a[jPtr]
        alpha = span > 1e-6 ? clamp((sk - a[jPtr]) / span, 0, 1) : 0
      }

      // On large upward shifts (T_s < 0.75 * T_a, > +5 st), smoothly cap grain half-width toward
      // 1.05 * T_s to prevent adjacent overlapping grains from canceling the fundamental at +12 st.
      // Normal shifts (<= +5 st, including all ±1.5 st vocal tuning) remain bit-identical.
      const ts = getTargetPeriod(sk)
      const ta = getRawPeriod(sk)
      const ratio = ta > 1e-6 ? ts / ta : 1

      let effL0 = rLeft[jPtr]
      let effR0 = rRight[jPtr]
      let effL1 = rLeft[jPtr + 1]
      let effR1 = rRight[jPtr + 1]

      if (ratio < 0.75) {
        segHasLargeUpshift = true
        const blend = clamp((0.75 - ratio) / 0.25, 0, 1)
        const cap = Math.max(2, 1.05 * ts)
        effL0 = effL0 + blend * (Math.min(effL0, cap) - effL0)
        effR0 = effR0 + blend * (Math.min(effR0, cap) - effR0)
        effL1 = effL1 + blend * (Math.min(effL1, cap) - effL1)
        effR1 = effR1 + blend * (Math.min(effR1, cap) - effR1)
      }

      accumulateGrain(
        channels,
        wetChannels,
        numChannels,
        numSamples,
        segStart,
        segLen,
        a[jPtr],
        sk,
        effL0,
        effR0,
        1 - alpha,
      )
      accumulateGrain(
        channels,
        wetChannels,
        numChannels,
        numSamples,
        segStart,
        segLen,
        a[jPtr + 1],
        sk,
        effL1,
        effR1,
        alpha,
      )
    }

    // Strip DC pedestal introduced by short-window upward grain capping before RMS matching
    if (segHasLargeUpshift) {
      const initMeanLen = Math.min(segLen, Math.max(1, Math.round(0.02 * sampleRate)))
      for (let ch = 0; ch < numChannels; ch++) {
        const wet = wetChannels[ch]
        let sumInit = 0
        for (let i = 0; i < initMeanLen; i++) {
          const v = wet[i]
          if (Number.isFinite(v)) sumInit += v
        }
        let xPrev = sumInit / initMeanLen
        let yPrev = 0
        for (let i = 0; i < segLen; i++) {
          const x = wet[i]
          const y = x - xPrev + dcBlockCoeff * yPrev
          xPrev = x
          yPrev = y
          wet[i] = y
        }
      }
    }

    // Smooth stereo-linked adaptive local RMS energy matching: RMS_dry / (RMS_wet + eps) clamped [0.30, 2.8]
    // Evaluated at 32-sample control points (0.67 ms @ 48 kHz) with linear interpolation for high speed.
    const prefDry = new Float64Array(segLen + 1)
    const prefWet = new Float64Array(segLen + 1)
    if (numChannels === 1) {
      const dry0 = channels[0]
      const wet0 = wetChannels[0]
      let pD = 0
      let pW = 0
      for (let i = 0; i < segLen; i++) {
        const dv = dry0[segStart + i]
        const wv = wet0[i]
        if (Number.isFinite(dv)) pD += dv * dv
        if (Number.isFinite(wv)) pW += wv * wv
        prefDry[i + 1] = pD
        prefWet[i + 1] = pW
      }
    } else {
      let pD = 0
      let pW = 0
      for (let i = 0; i < segLen; i++) {
        let dSq = 0
        let wSq = 0
        for (let ch = 0; ch < numChannels; ch++) {
          const dv = channels[ch][segStart + i]
          const wv = wetChannels[ch][i]
          if (Number.isFinite(dv)) dSq += dv * dv
          if (Number.isFinite(wv)) wSq += wv * wv
        }
        pD += dSq
        pW += wSq
        prefDry[i + 1] = pD
        prefWet[i + 1] = pW
      }
    }

    const computeGainAt = (idx: number): number => {
      const lo = idx > rmsHalfWin ? idx - rmsHalfWin : 0
      const hi = idx + rmsHalfWin + 1 < segLen ? idx + rmsHalfWin + 1 : segLen
      const dryE = prefDry[hi] - prefDry[lo]
      const wetE = prefWet[hi] - prefWet[lo]
      if (!Number.isFinite(dryE) || !Number.isFinite(wetE) || wetE <= 1e-14 || dryE < 0) return 1.0
      const g = Math.sqrt(dryE / (wetE + 1e-12))
      if (!Number.isFinite(g)) return 1.0
      return g < 0.3 ? 0.3 : g > 2.8 ? 2.8 : g
    }

    const fadeLen = Math.min(Math.round(sampleRate * 0.009), Math.floor(segLen / 3))
    const doOnsetFade = segStart > 0 && fadeLen > 0
    const doExitFade = segEnd < numSamples && fadeLen > 0
    const exitStart = segLen - fadeLen

    const rmsBlock = 32
    let gPrev = computeGainAt(0)
    for (let blockStart = 0; blockStart < segLen; blockStart += rmsBlock) {
      const blockEnd = Math.min(segLen, blockStart + rmsBlock)
      const gNext = computeGainAt(Math.min(segLen - 1, blockEnd))
      const blockLen = blockEnd - blockStart
      const gStep = (gNext - gPrev) / blockLen

      const inInterior = (!doOnsetFade || blockStart >= fadeLen) && (!doExitFade || blockEnd <= exitStart)

      if (inInterior && numChannels === 1) {
        const out0 = outChannels[0]
        const wet0 = wetChannels[0]
        const dry0 = channels[0]
        let g = gPrev
        for (let i = blockStart; i < blockEnd; i++) {
          const val = wet0[i] * g
          out0[segStart + i] = Number.isFinite(val) ? val : dry0[segStart + i]
          g += gStep
        }
      } else {
        let g = gPrev
        for (let i = blockStart; i < blockEnd; i++) {
          const sampleIdx = segStart + i
          let wWet = 1
          let wDry = 0

          if (doOnsetFade && i < fadeLen) {
            const t = (i + 0.5) / fadeLen
            wWet = 0.5 * (1 - Math.cos(Math.PI * t))
            wDry = 1 - wWet
          } else if (doExitFade && i >= exitStart) {
            const t = (i - exitStart + 0.5) / fadeLen
            wWet = Math.cos(0.5 * Math.PI * t)
            wDry = Math.sin(0.5 * Math.PI * t)
          }

          for (let ch = 0; ch < numChannels; ch++) {
            const dryVal = channels[ch][sampleIdx]
            const wetVal = wetChannels[ch][i] * g
            const mixed = wWet * wetVal + wDry * dryVal
            outChannels[ch][sampleIdx] = Number.isFinite(mixed) ? mixed : dryVal
          }
          g += gStep
        }
      }
      gPrev = gNext
    }
  }

  return outChannels
}
