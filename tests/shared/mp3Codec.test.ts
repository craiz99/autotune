import { describe, expect, it } from 'vitest'
import { encodeMp3 } from '../../src/shared/mp3Codec'

function makeSineStereo(sampleRate: number, durationSec: number, freqHz = 440): [Float32Array, Float32Array] {
  const frames = Math.floor(sampleRate * durationSec)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate
    left[i] = 0.6 * Math.sin(2 * Math.PI * freqHz * t)
    right[i] = 0.6 * Math.sin(2 * Math.PI * freqHz * t + 0.35)
  }
  return [left, right]
}

function hasValidMpeg1Layer3Sync(bytes: Uint8Array): boolean {
  for (let i = 0; i + 3 < bytes.length; i++) {
    // MPEG-1 (version bits = 11) + Layer III (layer bits = 01):
    // byte 0 = 0xFF, byte 1 & 0xFE === 0xFA (sync 11111111 111 + ver 11 + layer 01)
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xfe) === 0xfa) {
      return true
    }
  }
  return false
}

describe('mp3Codec', () => {
  it('encodes stereo 48 kHz PCM to valid MPEG-1 Layer III MP3 across 192/256/320 kbps', () => {
    const channels = makeSineStereo(48000, 1.0, 440)
    const mp3_192 = encodeMp3(channels, 48000, 192)
    const mp3_256 = encodeMp3(channels, 48000, 256)
    const mp3_320 = encodeMp3(channels, 48000, 320)

    expect(mp3_192.byteLength).toBeGreaterThan(10_000)
    expect(mp3_256.byteLength).toBeGreaterThan(mp3_192.byteLength)
    expect(mp3_320.byteLength).toBeGreaterThan(mp3_256.byteLength)

    expect(hasValidMpeg1Layer3Sync(mp3_192)).toBe(true)
    expect(hasValidMpeg1Layer3Sync(mp3_256)).toBe(true)
    expect(hasValidMpeg1Layer3Sync(mp3_320)).toBe(true)
  })

  it('encodes 44.1 kHz stereo and mono buffers cleanly and deterministically', () => {
    const [left, right] = makeSineStereo(44100, 0.5, 523.25)
    const a = encodeMp3([left, right], 44100, 320)
    const b = encodeMp3([left, right], 44100, 320)
    const mono = encodeMp3([left], 44100, 192)

    expect(a.byteLength).toBe(b.byteLength)
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0)
    expect(hasValidMpeg1Layer3Sync(a)).toBe(true)
    expect(hasValidMpeg1Layer3Sync(mono)).toBe(true)
  })

  it('sanitizes out-of-range and non-finite float samples without throwing', () => {
    const dirty = new Float32Array(4096)
    dirty[0] = Number.NaN
    dirty[1] = Number.POSITIVE_INFINITY
    dirty[2] = Number.NEGATIVE_INFINITY
    dirty[3] = 2.5
    dirty[4] = -3.0
    const out = encodeMp3([dirty, new Float32Array(dirty)], 48000, 192)
    expect(out.byteLength).toBeGreaterThan(500)
    expect(hasValidMpeg1Layer3Sync(out)).toBe(true)
  })

  it('rejects invalid channel counts, empty buffers, or mismatched channel lengths', () => {
    expect(() => encodeMp3([], 48000, 320)).toThrow()
    expect(() => encodeMp3([new Float32Array(0)], 48000, 320)).toThrow()
    expect(() => encodeMp3([new Float32Array(100), new Float32Array(50)], 48000, 320)).toThrow()
  })
})
