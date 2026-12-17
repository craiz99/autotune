import { Mp3Encoder } from '@breezystack/lamejs'
import type { Mp3BitrateKbps } from './types'

const MPEG1_LAYER3_FRAME_SAMPLES = 1152
const VALID_SAMPLE_RATES = new Set<number>([44100, 48000])
const VALID_BITRATES = new Set<number>([192, 256, 320])

function floatToInt16Sample(value: number): number {
  if (!Number.isFinite(value)) return 0
  const clamped = value < -1 ? -1 : value > 1 ? 1 : value
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
}

function concatUint8Chunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export type Mp3EncoderCtor = typeof Mp3Encoder

/**
 * Pure JavaScript/TypeScript MPEG-1 Layer III (MP3) CBR encoder wrapping `@breezystack/lamejs`.
 * Zero DOM, Node, or Electron dependencies; supports mono or stereo Float32Array PCM at 44.1/48 kHz.
 */
export function encodeMp3(
  channels: readonly Float32Array[],
  sampleRate: 44100 | 48000,
  bitrateKbps: Mp3BitrateKbps = 320,
  EncoderCtor: Mp3EncoderCtor = Mp3Encoder,
): Uint8Array {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error('encodeMp3 requires at least 1 audio channel.')
  }
  if (!VALID_SAMPLE_RATES.has(sampleRate)) {
    throw new Error(`Unsupported MP3 sampleRate: ${String(sampleRate)}`)
  }
  if (!VALID_BITRATES.has(bitrateKbps)) {
    throw new Error(`Unsupported MP3 bitrate: ${String(bitrateKbps)} kbps`)
  }

  const numChannels = channels.length >= 2 ? 2 : 1
  const left = channels[0]
  const right = numChannels === 2 ? channels[1] : null
  const numFrames = left.length

  if (numFrames <= 0) {
    throw new Error('encodeMp3 requires non-empty audio frames.')
  }
  if (right && right.length !== numFrames) {
    throw new Error('encodeMp3 channel lengths must match.')
  }

  const encoder = new EncoderCtor(numChannels, sampleRate, bitrateKbps)
  const leftScratch = new Int16Array(MPEG1_LAYER3_FRAME_SAMPLES)
  const rightScratch = numChannels === 2 ? new Int16Array(MPEG1_LAYER3_FRAME_SAMPLES) : null

  const chunks: Uint8Array[] = []
  let totalBytes = 0

  for (let offset = 0; offset < numFrames; offset += MPEG1_LAYER3_FRAME_SAMPLES) {
    const count = Math.min(MPEG1_LAYER3_FRAME_SAMPLES, numFrames - offset)
    const leftBlock = count === MPEG1_LAYER3_FRAME_SAMPLES ? leftScratch : leftScratch.subarray(0, count)
    for (let i = 0; i < count; i++) {
      leftBlock[i] = floatToInt16Sample(left[offset + i])
    }

    let encoded: Uint8Array
    if (right && rightScratch) {
      const rightBlock =
        count === MPEG1_LAYER3_FRAME_SAMPLES ? rightScratch : rightScratch.subarray(0, count)
      for (let i = 0; i < count; i++) {
        rightBlock[i] = floatToInt16Sample(right[offset + i])
      }
      encoded = encoder.encodeBuffer(leftBlock, rightBlock)
    } else {
      encoded = encoder.encodeBuffer(leftBlock)
    }

    if (encoded.byteLength > 0) {
      chunks.push(new Uint8Array(encoded))
      totalBytes += encoded.byteLength
    }
  }

  const flushed = encoder.flush()
  if (flushed.byteLength > 0) {
    chunks.push(new Uint8Array(flushed))
    totalBytes += flushed.byteLength
  }

  return concatUint8Chunks(chunks, totalBytes)
}
