/**
 * Zero-import AudioWorkletProcessor for discrete multi-channel CoreAudio capture.
 * Compiled standalone by esbuild to `/worklets/recorderWorklet.js`.
 */

import { LivePitchTracker } from '../dsp/livePitchTracker'

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor(options?: AudioWorkletNodeOptions)
  abstract process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor,
): void

declare const currentTime: number
declare const sampleRate: number

type RecorderWorkletCommand =
  | { type: 'start'; startAudioTime: number }
  | { type: 'stop' }
  | { type: 'channel'; channelMode: string }
  | { type: 'tuner'; enabled: boolean }

const CHUNK_SIZE = 4096

class IntonRecorderProcessor extends AudioWorkletProcessor {
  private recording = false
  private tunerEnabled = false
  private startAudioTime = 0
  private channelMode = 'ch1'

  private buffer = new Float32Array(CHUNK_SIZE)
  private writeIndex = 0
  private chunkPeak = 0

  private channelPeaks: number[] = []
  private peakSampleCount = 0

  private readonly pitchTracker = new LivePitchTracker(sampleRate)
  private tunerScratch = new Float32Array(128)

  constructor() {
    super()
    this.port.onmessage = (event: MessageEvent<RecorderWorkletCommand>) => {
      const msg = event.data
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'channel' && typeof msg.channelMode === 'string') {
        if (this.channelMode !== msg.channelMode) {
          this.channelMode = msg.channelMode
          this.pitchTracker.reset()
        }
      } else if (msg.type === 'tuner') {
        const nextEnabled = Boolean(msg.enabled)
        if (this.tunerEnabled !== nextEnabled) {
          this.tunerEnabled = nextEnabled
          this.pitchTracker.reset()
        }
      } else if (msg.type === 'start') {
        this.recording = true
        this.startAudioTime =
          typeof msg.startAudioTime === 'number' && Number.isFinite(msg.startAudioTime)
            ? msg.startAudioTime
            : 0
        this.buffer = new Float32Array(CHUNK_SIZE)
        this.writeIndex = 0
        this.chunkPeak = 0
      } else if (msg.type === 'stop') {
        if (this.recording) {
          this.recording = false
          this.flushPartialBuffer()
        }
        this.port.postMessage({ type: 'stopped' })
      }
    }
  }

  private flushPartialBuffer(): void {
    if (this.writeIndex <= 0) return
    const partial = new Float32Array(this.writeIndex)
    partial.set(this.buffer.subarray(0, this.writeIndex))
    const peak = this.chunkPeak
    this.writeIndex = 0
    this.chunkPeak = 0
    this.port.postMessage({ type: 'chunk', samples: partial, peak }, [partial.buffer])
  }

  private emitFullChunk(): void {
    const filled = this.buffer
    const peak = this.chunkPeak
    this.buffer = new Float32Array(CHUNK_SIZE)
    this.writeIndex = 0
    this.chunkPeak = 0
    this.port.postMessage({ type: 'chunk', samples: filled, peak }, [filled.buffer])
  }

  private sampleForMode(input: Float32Array[], sampleIdx: number): number {
    if (this.channelMode === 'mix12') {
      if (input.length >= 2) {
        const c0 = input[0][sampleIdx] ?? 0
        const c1 = input[1][sampleIdx] ?? 0
        return 0.5 * (c0 + c1)
      }
      // Single-channel mics stay at unity gain (never halved by -6 dB)
      return input[0][sampleIdx] ?? 0
    }

    if (this.channelMode.startsWith('ch')) {
      const parsed = Number.parseInt(this.channelMode.slice(2), 10)
      if (Number.isFinite(parsed) && parsed >= 1) {
        const chIdx = parsed - 1
        const ch = input[chIdx]
        return ch ? (ch[sampleIdx] ?? 0) : 0
      }
    }

    return input[0][sampleIdx] ?? 0
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0]
    // Guard Chromium's initial silent warmup quanta before audio buffers attach
    if (!input || input.length === 0 || !input[0]) {
      return true
    }

    const channelCount = input.length
    const blockSize = input[0].length
    if (blockSize === 0) {
      return true
    }

    if (this.channelPeaks.length !== channelCount) {
      this.channelPeaks = new Array<number>(channelCount).fill(0)
    }

    for (let ch = 0; ch < channelCount; ch++) {
      const data = input[ch]
      if (!data) continue
      let maxVal = this.channelPeaks[ch]
      for (let i = 0; i < blockSize; i++) {
        const abs = Math.abs(data[i])
        if (abs > maxVal) maxVal = abs
      }
      this.channelPeaks[ch] = maxVal
    }

    this.peakSampleCount += blockSize
    const peakIntervalSamples = Math.max(128, Math.round(sampleRate / 20))
    if (this.peakSampleCount >= peakIntervalSamples) {
      this.port.postMessage({
        type: 'peaks',
        channelCount,
        channelPeaks: this.channelPeaks.slice(),
      })
      for (let ch = 0; ch < channelCount; ch++) {
        this.channelPeaks[ch] = 0
      }
      this.peakSampleCount = 0
    }

    if (this.tunerEnabled) {
      if (this.tunerScratch.length < blockSize) {
        this.tunerScratch = new Float32Array(blockSize)
      }
      const scratch = this.tunerScratch
      for (let i = 0; i < blockSize; i++) {
        scratch[i] = this.sampleForMode(input, i)
      }
      this.pitchTracker.pushSamples(scratch, blockSize, (frame) => {
        this.port.postMessage({
          type: 'pitch',
          hz: frame.hz,
          midi440: frame.midi440,
          confidence: frame.confidence,
          voiced: frame.voiced,
          rms: frame.rms,
        })
      })
    }

    if (this.recording) {
      const quantumEndTime = currentTime + blockSize / sampleRate
      if (quantumEndTime > this.startAudioTime) {
        let startIdx = 0
        if (currentTime < this.startAudioTime) {
          startIdx = Math.round((this.startAudioTime - currentTime) * sampleRate)
          if (startIdx < 0) startIdx = 0
          if (startIdx > blockSize) startIdx = blockSize
        }

        for (let i = startIdx; i < blockSize; i++) {
          const sample = this.sampleForMode(input, i)
          const abs = Math.abs(sample)
          if (abs > this.chunkPeak) this.chunkPeak = abs
          this.buffer[this.writeIndex++] = sample
          if (this.writeIndex >= CHUNK_SIZE) {
            this.emitFullChunk()
          }
        }
      }
    }

    return true
  }
}

registerProcessor('inton-recorder-processor', IntonRecorderProcessor)

export {}
