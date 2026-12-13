import { computePitchContour } from '../dsp/pitchContour'
import { analyzeAudio, renderPitchCorrected } from '../dsp/pitchPipeline'
import { isDryPitchHash } from '../shared/musicTheory'
import type {
  EffectivePitchParams,
  PitchAnalysisResult,
  PitchContourOutput,
} from '../shared/types'

export type PitchWorkerRequest =
  | {
      type: 'analyze'
      jobId: number
      assetId: string
      sampleRate: number
      channels: Float32Array[]
    }
  | {
      type: 'render'
      jobId: number
      revision: number
      trackId: string
      assetId: string
      sampleRate: number
      pitchHash: string
      channels: Float32Array[]
      params: EffectivePitchParams
      contourOnly?: boolean
    }
  | {
      type: 'evict'
      assetIds: string[]
    }

export type PitchWorkerResponse =
  | {
      type: 'analyzed'
      jobId: number
      assetId: string
      sampleRate: number
      frameCount: number
    }
  | {
      type: 'rendered'
      jobId: number
      revision: number
      trackId: string
      assetId: string
      sampleRate: number
      pitchHash: string
      channels: Float32Array[]
      contour: PitchContourOutput
    }
  | {
      type: 'error'
      jobId: number
      revision?: number
      trackId?: string
      assetId?: string
      message: string
    }

const analysisCache = new Map<string, PitchAnalysisResult>()

function cacheKey(assetId: string, sampleRate: number): string {
  return `${assetId}:${Math.round(sampleRate)}`
}

const workerScope = self as unknown as DedicatedWorkerGlobalScope

workerScope.onmessage = (event: MessageEvent<PitchWorkerRequest>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'evict') {
    for (const assetId of msg.assetIds) {
      const prefix = `${assetId}:`
      for (const key of analysisCache.keys()) {
        if (key.startsWith(prefix)) {
          analysisCache.delete(key)
        }
      }
    }
    return
  }

  if (msg.type === 'analyze') {
    try {
      const key = cacheKey(msg.assetId, msg.sampleRate)
      let analysis = analysisCache.get(key)
      if (!analysis) {
        analysis = analyzeAudio(msg.channels, msg.sampleRate)
        analysisCache.set(key, analysis)
      }
      const response: PitchWorkerResponse = {
        type: 'analyzed',
        jobId: msg.jobId,
        assetId: msg.assetId,
        sampleRate: msg.sampleRate,
        frameCount: analysis.rawMidi.length,
      }
      workerScope.postMessage(response)
    } catch (err) {
      const response: PitchWorkerResponse = {
        type: 'error',
        jobId: msg.jobId,
        assetId: msg.assetId,
        message: err instanceof Error ? err.message : 'Pitch analysis failed',
      }
      workerScope.postMessage(response)
    }
    return
  }

  if (msg.type === 'render') {
    try {
      const key = cacheKey(msg.assetId, msg.sampleRate)
      let analysis = analysisCache.get(key)
      if (!analysis) {
        if (msg.channels.length === 0) {
          throw new Error(`Missing cached pitch analysis for asset ${msg.assetId}`)
        }
        analysis = analyzeAudio(msg.channels, msg.sampleRate)
        analysisCache.set(key, analysis)
      }

      if (msg.contourOnly || isDryPitchHash(msg.pitchHash)) {
        const contour = computePitchContour(analysis, msg.params)
        const response: PitchWorkerResponse = {
          type: 'rendered',
          jobId: msg.jobId,
          revision: msg.revision,
          trackId: msg.trackId,
          assetId: msg.assetId,
          sampleRate: msg.sampleRate,
          pitchHash: msg.pitchHash,
          channels: [],
          contour,
        }
        workerScope.postMessage(response)
        return
      }

      const rendered = renderPitchCorrected(msg.channels, analysis, msg.params)

      // Transfer rendered PCM buffers zero-copy; keep contour arrays cloned/safe so cached analysis stays intact
      const transferables: Transferable[] = rendered.channels.map((ch) => ch.buffer)
      const response: PitchWorkerResponse = {
        type: 'rendered',
        jobId: msg.jobId,
        revision: msg.revision,
        trackId: msg.trackId,
        assetId: msg.assetId,
        sampleRate: msg.sampleRate,
        pitchHash: msg.pitchHash,
        channels: rendered.channels,
        contour: rendered.contour,
      }
      workerScope.postMessage(response, transferables)
    } catch (err) {
      const response: PitchWorkerResponse = {
        type: 'error',
        jobId: msg.jobId,
        revision: msg.revision,
        trackId: msg.trackId,
        assetId: msg.assetId,
        message: err instanceof Error ? err.message : 'Pitch render failed',
      }
      workerScope.postMessage(response)
    }
  }
}
