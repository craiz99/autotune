import { isPitchProcessingActive } from '../shared/musicTheory'
import type {
  EffectivePitchParams,
  PitchAnalysisResult,
  PitchContourOutput,
} from '../shared/types'
import { computeBilateralSlowMidi, segmentBaseNotes } from './noteSegmentation'
import { computePitchContour } from './pitchContour'
import { extractPitchMarks } from './pitchMarks'
import { applyTdPsola } from './tdPsola'
import { analyzeYin, downmixForAnalysis } from './yin'

/**
 * Run full pitch + glottal epoch analysis on mono or stereo audio channels.
 * Result is cacheable per (assetId, sampleRate) and reused across parameter tweaks.
 */
export function analyzeAudio(
  channels: Float32Array[],
  sampleRate: number,
): PitchAnalysisResult {
  const mono = downmixForAnalysis(channels)
  const yin = analyzeYin(mono, sampleRate)
  const analysisMarks = extractPitchMarks(mono, sampleRate, yin)
  const slowMidi = computeBilateralSlowMidi(yin)
  const baseNotes = segmentBaseNotes(yin, slowMidi)

  return {
    sampleRate: yin.sampleRate,
    hopSamples: yin.hopSamples,
    windowSamples: yin.windowSamples,
    frameCentersSec: yin.frameCentersSec,
    rawMidi: yin.rawMidi,
    slowMidi,
    baseNotes,
    voiced: yin.voiced,
    voicingConfidence: yin.voicingConfidence,
    rms: yin.rms,
    analysisMarks,
    voicedSegments: yin.voicedSegments,
  }
}

/**
 * Render pitch-corrected & added-vibrato audio from dry channels + cached analysis.
 * Strictly bypasses TD-PSOLA when `!isPitchProcessingActive(params)`.
 */
export function renderPitchCorrected(
  channels: Float32Array[],
  analysis: PitchAnalysisResult,
  params: EffectivePitchParams,
): { channels: Float32Array[]; contour: PitchContourOutput } {
  const contour = computePitchContour(analysis, params)

  if (!isPitchProcessingActive(params)) {
    return {
      channels: channels.map((ch) => new Float32Array(ch)),
      contour,
    }
  }

  const rendered = applyTdPsola(channels, analysis, contour)
  return { channels: rendered, contour }
}
