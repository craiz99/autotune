import type { PitchContourOutput } from '../shared/types'

const MAX_RENDERED_CACHE_BYTES = 256 * 1024 * 1024 // ~256 MB LRU cap

interface RenderedCacheEntry {
  assetId: string
  buffer: AudioBuffer
  bytes: number
}

function estimateAudioBufferBytes(buffer: AudioBuffer): number {
  return buffer.numberOfChannels * buffer.length * Float32Array.BYTES_PER_ELEMENT
}

export class AudioBufferPool {
  private readonly dryBuffers = new Map<string, AudioBuffer>()
  private readonly waveformPeaks = new Map<string, Float32Array>()
  private readonly pitchContours = new Map<string, PitchContourOutput>()
  private readonly renderedBuffers = new Map<string, RenderedCacheEntry>()
  private renderedTotalBytes = 0
  private onEvictAssets: ((assetIds: string[]) => void) | null = null

  setEvictCallback(cb: ((assetIds: string[]) => void) | null): void {
    this.onEvictAssets = cb
  }

  setDryBuffer(assetId: string, buffer: AudioBuffer): void {
    this.dryBuffers.set(assetId, buffer)
    // Invalidate any previously cached waveform peaks for this assetId
    const peakPrefix = `${assetId}:`
    for (const key of this.waveformPeaks.keys()) {
      if (key.startsWith(peakPrefix)) {
        this.waveformPeaks.delete(key)
      }
    }
  }

  getDryBuffer(assetId: string): AudioBuffer | null {
    return this.dryBuffers.get(assetId) ?? null
  }

  hasDryBuffer(assetId: string): boolean {
    return this.dryBuffers.has(assetId)
  }

  /**
   * Returns freshly copied Float32Array channel buffers safe to transfer to a Web Worker.
   */
  getDryChannelsCopy(assetId: string): Float32Array[] | null {
    const buffer = this.dryBuffers.get(assetId)
    if (!buffer) return null
    const channels: Float32Array[] = []
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      channels.push(new Float32Array(buffer.getChannelData(ch)))
    }
    return channels
  }

  getWaveformPeaks(assetId: string, bins = 400): Float32Array | null {
    const buffer = this.dryBuffers.get(assetId)
    if (!buffer) return null

    const safeBins = Math.max(1, Math.min(8192, Math.floor(bins)))
    const cacheKey = `${assetId}:${safeBins}`
    const cached = this.waveformPeaks.get(cacheKey)
    if (cached) return cached

    const peaks = new Float32Array(safeBins)
    const length = buffer.length
    if (length === 0) {
      this.waveformPeaks.set(cacheKey, peaks)
      return peaks
    }

    const numChannels = buffer.numberOfChannels
    const channelData: Float32Array[] = []
    for (let ch = 0; ch < numChannels; ch++) {
      channelData.push(buffer.getChannelData(ch))
    }

    const samplesPerBin = length / safeBins
    for (let b = 0; b < safeBins; b++) {
      const start = Math.floor(b * samplesPerBin)
      const end = Math.min(length, Math.max(start + 1, Math.floor((b + 1) * samplesPerBin)))
      let maxAbs = 0
      // Stride slightly on huge clips to stay snappy while keeping accurate visual peaks
      const span = end - start
      const step = span > 2048 ? Math.floor(span / 1024) : 1
      for (let ch = 0; ch < numChannels; ch++) {
        const data = channelData[ch]
        for (let i = start; i < end; i += step) {
          const abs = Math.abs(data[i])
          if (abs > maxAbs) maxAbs = abs
        }
      }
      peaks[b] = maxAbs
    }

    this.waveformPeaks.set(cacheKey, peaks)
    return peaks
  }

  private contourKey(trackId: string, assetId: string): string {
    return `${trackId}:${assetId}`
  }

  setPitchContour(trackId: string, assetId: string, contour: PitchContourOutput): void {
    this.pitchContours.set(this.contourKey(trackId, assetId), contour)
  }

  getPitchContour(trackId: string, assetId: string): PitchContourOutput | null {
    return this.pitchContours.get(this.contourKey(trackId, assetId)) ?? null
  }

  deleteTrackContours(trackId: string): void {
    const prefix = `${trackId}:`
    for (const key of this.pitchContours.keys()) {
      if (key.startsWith(prefix)) {
        this.pitchContours.delete(key)
      }
    }
  }

  getRenderedKey(assetId: string, sampleRate: number, pitchHash: string): string {
    return `${assetId}:${Math.round(sampleRate)}:${pitchHash}`
  }

  getRenderedBuffer(assetId: string, sampleRate: number, pitchHash: string): AudioBuffer | null {
    const key = this.getRenderedKey(assetId, sampleRate, pitchHash)
    const entry = this.renderedBuffers.get(key)
    if (!entry) return null
    // Touch LRU order
    this.renderedBuffers.delete(key)
    this.renderedBuffers.set(key, entry)
    return entry.buffer
  }

  setRenderedBuffer(
    assetId: string,
    sampleRate: number,
    pitchHash: string,
    buffer: AudioBuffer,
  ): void {
    const key = this.getRenderedKey(assetId, sampleRate, pitchHash)
    const existing = this.renderedBuffers.get(key)
    if (existing) {
      this.renderedTotalBytes -= existing.bytes
      this.renderedBuffers.delete(key)
    }

    const bytes = estimateAudioBufferBytes(buffer)
    this.renderedBuffers.set(key, { assetId, buffer, bytes })
    this.renderedTotalBytes += bytes

    // Evict least-recently-used entries until within budget (keep at least the newest entry)
    while (this.renderedTotalBytes > MAX_RENDERED_CACHE_BYTES && this.renderedBuffers.size > 1) {
      const oldestKey = this.renderedBuffers.keys().next().value as string | undefined
      if (!oldestKey || oldestKey === key) break
      const oldest = this.renderedBuffers.get(oldestKey)
      this.renderedBuffers.delete(oldestKey)
      if (oldest) {
        this.renderedTotalBytes = Math.max(0, this.renderedTotalBytes - oldest.bytes)
      }
    }
  }

  /**
   * Evict all dry buffers, waveform peaks, pitch contours, and rendered buffers
   * for any assetId not in `referencedAssetIds`, and notify the pitch worker.
   */
  garbageCollect(referencedAssetIds: Set<string>): string[] {
    const evictedSet = new Set<string>()

    for (const assetId of this.dryBuffers.keys()) {
      if (!referencedAssetIds.has(assetId)) {
        this.dryBuffers.delete(assetId)
        evictedSet.add(assetId)
      }
    }

    for (const key of this.waveformPeaks.keys()) {
      const sep = key.indexOf(':')
      const assetId = sep >= 0 ? key.slice(0, sep) : key
      if (!referencedAssetIds.has(assetId)) {
        this.waveformPeaks.delete(key)
        evictedSet.add(assetId)
      }
    }

    for (const key of this.pitchContours.keys()) {
      const sep = key.indexOf(':')
      const assetId = sep >= 0 ? key.slice(sep + 1) : key
      if (!referencedAssetIds.has(assetId)) {
        this.pitchContours.delete(key)
        evictedSet.add(assetId)
      }
    }

    for (const [key, entry] of this.renderedBuffers.entries()) {
      if (!referencedAssetIds.has(entry.assetId)) {
        this.renderedBuffers.delete(key)
        this.renderedTotalBytes = Math.max(0, this.renderedTotalBytes - entry.bytes)
        evictedSet.add(entry.assetId)
      }
    }

    const evicted = Array.from(evictedSet)
    if (evicted.length > 0 && this.onEvictAssets) {
      this.onEvictAssets(evicted)
    }
    return evicted
  }

  clearAll(): void {
    const allAssetIds = Array.from(this.dryBuffers.keys())
    this.dryBuffers.clear()
    this.waveformPeaks.clear()
    this.pitchContours.clear()
    this.renderedBuffers.clear()
    this.renderedTotalBytes = 0
    if (allAssetIds.length > 0 && this.onEvictAssets) {
      this.onEvictAssets(allAssetIds)
    }
  }
}
