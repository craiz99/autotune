import { encodeMp3 } from '../shared/mp3Codec'
import type { Mp3BitrateKbps } from '../shared/types'

export interface ExportWorkerRequest {
  type: 'encode-mp3'
  jobId: number
  sampleRate: 44100 | 48000
  bitrateKbps: Mp3BitrateKbps
  channels: Float32Array[]
}

export type ExportWorkerResponse =
  | {
      type: 'encoded-mp3'
      jobId: number
      data: Uint8Array
    }
  | {
      type: 'error'
      jobId: number
      message: string
    }

const workerScope = self as unknown as DedicatedWorkerGlobalScope

workerScope.onmessage = (event: MessageEvent<ExportWorkerRequest>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object' || msg.type !== 'encode-mp3') return

  try {
    const encoded = encodeMp3(msg.channels, msg.sampleRate, msg.bitrateKbps)
    const response: ExportWorkerResponse = {
      type: 'encoded-mp3',
      jobId: msg.jobId,
      data: encoded,
    }
    workerScope.postMessage(response, [encoded.buffer])
  } catch (err) {
    const response: ExportWorkerResponse = {
      type: 'error',
      jobId: msg.jobId,
      message: err instanceof Error ? err.message : 'MP3 encoding failed.',
    }
    workerScope.postMessage(response)
  }
}
