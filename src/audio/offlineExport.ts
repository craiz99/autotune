import { generateRoomIR } from '../dsp/impulseResponse'
import { validateClipAudio } from '../shared/projectAudio'
import type {
  Clip,
  ExportAudioOptions,
  ExportWavOptions,
  Mp3BitrateKbps,
  Project,
} from '../shared/types'
import { encodeWav } from '../shared/wavCodec'
import { isTrackAudible } from '../store/dawStore'
import type { ExportWorkerRequest, ExportWorkerResponse } from './exportWorker'
import { buildMasterGraph, buildTrackStripGraph, dbToLinear } from './trackStrip'

const REVERB_TAIL_SEC = 1.5
const EDGE_FADE_SEC = 0.005

export interface OfflineExportParams {
  project: Project
  options: ExportWavOptions
  resolveClipBuffer: (clip: Clip) => AudioBuffer
}

export interface OfflineExportAudioParams {
  project: Project
  options: ExportAudioOptions
  resolveClipBuffer: (clip: Clip) => AudioBuffer
}

export interface RenderedStereoPcm {
  left: Float32Array
  right: Float32Array
  sampleRate: 44100 | 48000
}

function createRoomIrBuffer(ctx: BaseAudioContext, sampleRate: number): AudioBuffer {
  const [irL, irR] = generateRoomIR(sampleRate)
  const buf = ctx.createBuffer(2, irL.length, sampleRate)
  buf.getChannelData(0).set(irL)
  buf.getChannelData(1).set(irR)
  return buf
}

let nextExportJobId = 1

async function encodeMp3Fallback(
  left: Float32Array,
  right: Float32Array,
  sampleRate: 44100 | 48000,
  bitrateKbps: Mp3BitrateKbps,
): Promise<Uint8Array> {
  const { encodeMp3 } = await import('../shared/mp3Codec')
  return encodeMp3([left, right], sampleRate, bitrateKbps)
}

async function encodeMp3OffThread(
  left: Float32Array,
  right: Float32Array,
  sampleRate: 44100 | 48000,
  bitrateKbps: Mp3BitrateKbps,
): Promise<Uint8Array> {
  if (typeof Worker === 'undefined') {
    return encodeMp3Fallback(left, right, sampleRate, bitrateKbps)
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./exportWorker.ts', import.meta.url), {
        type: 'module',
      })
    } catch {
      void encodeMp3Fallback(left, right, sampleRate, bitrateKbps).then(resolve, reject)
      return
    }

    const jobId = nextExportJobId++
    let settled = false
    const cleanup = () => {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
    }

    worker.onmessage = (event: MessageEvent<ExportWorkerResponse>) => {
      const msg = event.data
      if (!msg || msg.jobId !== jobId || settled) return
      settled = true
      cleanup()
      if (msg.type === 'encoded-mp3') {
        resolve(msg.data)
      } else {
        reject(new Error(msg.message || 'MP3 encoding failed.'))
      }
    }

    worker.onerror = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(err.message || 'MP3 export worker crashed.'))
    }

    const req: ExportWorkerRequest = {
      type: 'encode-mp3',
      jobId,
      sampleRate,
      bitrateKbps,
      channels: [left, right],
    }
    worker.postMessage(req, [left.buffer, right.buffer])
  })
}

/**
 * Render the entire audible project mixdown via `OfflineAudioContext`,
 * reusing identical `buildTrackStripGraph` and `buildMasterGraph` topology
 * (strictly excluding live metronome clicks), and applying optional peak normalization
 * or transparent soft-ceiling limiting.
 */
export async function renderProjectStereoPcm(
  params: OfflineExportParams,
): Promise<RenderedStereoPcm> {
  const { project, options, resolveClipBuffer } = params

  const audibleTracks = project.tracks.filter(
    (track) => isTrackAudible(project.tracks, track) && track.clips.length > 0,
  )

  let songEndSec = 0
  for (const track of audibleTracks) {
    for (const clip of track.clips) {
      const end = clip.timelineStart + clip.duration
      if (end > songEndSec) songEndSec = end
    }
  }

  if (songEndSec <= 0) {
    throw new Error('No audible clips to export. Record, import, or unmute a track first.')
  }

  const targetSampleRate = options.sampleRate
  const totalDurationSec = songEndSec + REVERB_TAIL_SEC
  const totalFrames = Math.max(1, Math.ceil(totalDurationSec * targetSampleRate))

  const OfflineCtxCtor =
    typeof OfflineAudioContext !== 'undefined'
      ? OfflineAudioContext
      : (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
          .webkitOfflineAudioContext
  if (!OfflineCtxCtor) {
    throw new Error('Offline audio rendering is unavailable in this browser.')
  }

  const offlineCtx = new OfflineCtxCtor(2, totalFrames, targetSampleRate)
  const sharedRoomIR = createRoomIrBuffer(offlineCtx, targetSampleRate)
  const master = buildMasterGraph(offlineCtx, false)

  for (const track of audibleTracks) {
    const strip = buildTrackStripGraph(
      offlineCtx,
      {
        volume: track.volume,
        pan: track.pan,
        audible: true,
        tone: track.tone,
      },
      sharedRoomIR,
      false,
    )
    strip.output.connect(master.input)

    for (const clip of track.clips) {
      const buffer = resolveClipBuffer(clip)
      validateClipAudio(track, clip, buffer?.duration)

      const src = offlineCtx.createBufferSource()
      src.buffer = buffer

      const clipGain = offlineCtx.createGain()
      const start = Math.max(0, Number.isFinite(clip.timelineStart) ? clip.timelineStart : 0)
      const trimStart = Math.max(0, Number.isFinite(clip.trimStart) ? clip.trimStart : 0)
      const duration = Math.max(0, Math.min(clip.duration, buffer.duration - trimStart))

      const fade = Math.min(EDGE_FADE_SEC, duration * 0.25)
      clipGain.gain.setValueAtTime(0, start)
      clipGain.gain.linearRampToValueAtTime(1, start + fade)
      clipGain.gain.setValueAtTime(1, Math.max(start + fade, start + duration - fade))
      clipGain.gain.linearRampToValueAtTime(0, start + duration)

      src.connect(clipGain)
      clipGain.connect(strip.input)
      src.start(start, trimStart, duration)
    }
  }

  const rendered = await offlineCtx.startRendering()
  const left = new Float32Array(rendered.getChannelData(0))
  const right =
    rendered.numberOfChannels >= 2
      ? new Float32Array(rendered.getChannelData(1))
      : new Float32Array(left)

  // Sanitize any non-finite samples to 0 before peak detection or encoding
  for (let i = 0; i < left.length; i++) {
    if (!Number.isFinite(left[i])) left[i] = 0
    if (!Number.isFinite(right[i])) right[i] = 0
  }

  if (options.normalize) {
    let peak = 0
    for (let i = 0; i < left.length; i++) {
      const aL = Math.abs(left[i])
      const aR = Math.abs(right[i])
      if (aL > peak) peak = aL
      if (aR > peak) peak = aR
    }
    if (peak > 1e-6) {
      const targetLinear = dbToLinear(options.targetPeakDbfs)
      const scale = targetLinear / peak
      for (let i = 0; i < left.length; i++) {
        left[i] *= scale
        right[i] *= scale
      }
    }
  } else {
    // Transparent soft ceiling above -0.18 dBFS (0.98) so Master Limiter attack overshoots
    // never hard-clip into integer PCM / MP3 encoding
    const softKnee = 0.98
    const headroom = 1.0 - softKnee
    for (let i = 0; i < left.length; i++) {
      const sL = left[i]
      if (Math.abs(sL) > softKnee) {
        const limited =
          Math.sign(sL) * (softKnee + headroom * Math.tanh((Math.abs(sL) - softKnee) / headroom))
        left[i] = Math.max(-1, Math.min(1, limited))
      }
      const sR = right[i]
      if (Math.abs(sR) > softKnee) {
        const limited =
          Math.sign(sR) * (softKnee + headroom * Math.tanh((Math.abs(sR) - softKnee) / headroom))
        right[i] = Math.max(-1, Math.min(1, limited))
      }
    }
  }

  return { left, right, sampleRate: targetSampleRate }
}

/**
 * Render the audible project mixdown and encode to 16-bit or 24-bit stereo WAV.
 */
export async function exportProjectToWav(params: OfflineExportParams): Promise<Uint8Array> {
  const { left, right, sampleRate } = await renderProjectStereoPcm(params)
  return encodeWav([left, right], sampleRate, params.options.bitDepth)
}

/**
 * Render the audible project mixdown and encode to either stereo WAV (16/24-bit)
 * or stereo MP3 (192/256/320 kbps CBR via off-thread Web Worker).
 */
export async function exportProjectToAudio(params: OfflineExportAudioParams): Promise<Uint8Array> {
  const { left, right, sampleRate } = await renderProjectStereoPcm(params)
  if (params.options.format === 'mp3') {
    return encodeMp3OffThread(left, right, sampleRate, params.options.mp3BitrateKbps)
  }
  return encodeWav([left, right], sampleRate, params.options.bitDepth)
}
