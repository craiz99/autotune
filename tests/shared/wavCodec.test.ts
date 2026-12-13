import { describe, expect, it } from 'vitest'
import { decodeWav, encodeWav } from '../../src/shared/wavCodec'

function makeSine(length: number, freqHz: number, sampleRate: number, amp = 0.8): Float32Array {
  const buf = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    buf[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate)
  }
  return buf
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
}

describe('wavCodec', () => {
  it('roundtrips 16-bit stereo WAV within TPDF dither tolerance', () => {
    const sr = 48000
    const left = makeSine(1024, 440, sr, 0.75)
    const right = makeSine(1024, 660, sr, 0.5)

    const encoded = encodeWav([left, right], sr, 16)
    const decoded = decodeWav(encoded)

    expect(decoded.sampleRate).toBe(sr)
    expect(decoded.bitDepth).toBe(16)
    expect(decoded.channels).toHaveLength(2)
    expect(decoded.channels[0].length).toBe(1024)
    expect(decoded.channels[1].length).toBe(1024)

    let maxErr = 0
    for (let i = 0; i < 1024; i++) {
      maxErr = Math.max(maxErr, Math.abs(decoded.channels[0][i] - left[i]))
      maxErr = Math.max(maxErr, Math.abs(decoded.channels[1][i] - right[i]))
    }
    // 1-LSB TPDF dither + quantization stays well under 3 LSBs (< 1e-4)
    expect(maxErr).toBeLessThan(3 / 32768 + 1e-5)
  })

  it('applies subtle TPDF dither on 16-bit export without adding excessive noise', () => {
    const sr = 44100
    const lowLevel = new Float32Array(2048).fill(0.5 / 32768)
    const encoded = encodeWav([lowLevel], sr, 16)
    const decoded = decodeWav(encoded)

    const uniqueValues = new Set<number>()
    let maxAbs = 0
    for (let i = 0; i < decoded.channels[0].length; i++) {
      const v = decoded.channels[0][i]
      uniqueValues.add(v)
      maxAbs = Math.max(maxAbs, Math.abs(v))
    }

    // Dither toggles across adjacent quantization steps instead of sticking to one constant
    expect(uniqueValues.size).toBeGreaterThan(1)
    expect(maxAbs).toBeLessThanOrEqual(2 / 32768 + 1e-7)
  })

  it('roundtrips 24-bit WAV with sign extension and no +1.0 overflow', () => {
    const sr = 48000
    // Odd frame count mono also exercises RIFF even-byte padding
    const samples = new Float32Array([1.0, -1.0, 0.5, -0.5, 0.0, 0.25, -0.75, 0.999999, -0.999999])

    const encoded = encodeWav([samples], sr, 24)
    expect(encoded.byteLength % 2).toBe(0)

    const decoded = decodeWav(encoded)
    expect(decoded.sampleRate).toBe(sr)
    expect(decoded.bitDepth).toBe(24)
    expect(decoded.channels).toHaveLength(1)
    expect(decoded.channels[0].length).toBe(samples.length)

    // Verify +1.0 stayed strictly positive (did not wrap negative via 0x800000 overflow!)
    expect(decoded.channels[0][0]).toBeGreaterThan(0.9999)
    // Verify -1.0 sign-extended properly to negative
    expect(decoded.channels[0][1]).toBeLessThan(-0.9999)

    for (let i = 0; i < samples.length; i++) {
      expect(Math.abs(decoded.channels[0][i] - samples[i])).toBeLessThan(2e-6)
    }
  })

  it('encodes 32-bit IEEE float WAV with format=3 and required fact chunk', () => {
    const sr = 96000
    const left = makeSine(512, 330, sr, 0.9)
    const right = makeSine(512, 550, sr, 0.4)

    const encoded = encodeWav([left, right], sr, 32)
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)

    // Walk chunks to verify fmt=3 and presence of fact chunk with dwSampleLength=512
    let offset = 12
    let foundFmtTag = 0
    let factSampleLength = -1
    while (offset + 8 <= encoded.byteLength) {
      const id = readFourCC(encoded, offset)
      const size = view.getUint32(offset + 4, true)
      if (id === 'fmt ') {
        foundFmtTag = view.getUint16(offset + 8, true)
      } else if (id === 'fact') {
        factSampleLength = view.getUint32(offset + 8, true)
      }
      offset += 8 + size + (size & 1)
    }

    expect(foundFmtTag).toBe(3)
    expect(factSampleLength).toBe(512)

    const decoded = decodeWav(encoded)
    expect(decoded.sampleRate).toBe(sr)
    expect(decoded.bitDepth).toBe(32)
    for (let i = 0; i < 512; i++) {
      expect(decoded.channels[0][i]).toBeCloseTo(left[i], 6)
      expect(decoded.channels[1][i]).toBeCloseTo(right[i], 6)
    }
  })

  it('clamps 16/24-bit PCM to [-1, 1], preserves 32-bit float headroom, and sanitizes non-finite samples to 0', () => {
    const extreme = new Float32Array([2.5, -3.7, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.25])

    for (const depth of [16, 24] as const) {
      const decoded = decodeWav(encodeWav([extreme], 44100, depth))
      const ch = decoded.channels[0]
      expect(ch[0]).toBeGreaterThan(0.99)
      expect(ch[0]).toBeLessThanOrEqual(1.0)
      expect(ch[1]).toBeLessThan(-0.99)
      expect(ch[1]).toBeGreaterThanOrEqual(-1.0)
      expect(Math.abs(ch[2])).toBeLessThan(2e-4)
      expect(Math.abs(ch[3])).toBeLessThan(2e-4)
      expect(Math.abs(ch[4])).toBeLessThan(2e-4)
      expect(ch[5]).toBeCloseTo(0.25, 3)
    }

    // 32-bit IEEE float preserves >0 dBFS headroom while sanitizing non-finite values to 0
    const decoded32 = decodeWav(encodeWav([extreme], 44100, 32))
    const ch32 = decoded32.channels[0]
    expect(ch32[0]).toBeCloseTo(2.5, 5)
    expect(ch32[1]).toBeCloseTo(-3.7, 5)
    expect(ch32[2]).toBe(0)
    expect(ch32[3]).toBe(0)
    expect(ch32[4]).toBe(0)
    expect(ch32[5]).toBeCloseTo(0.25, 5)
  })

  it('enforces channel (1..32), sampleRate (8000..384000), and 4 GiB RIFF bounds on encode and decode', () => {
    const sample = new Float32Array([0.1, -0.1])
    expect(() => encodeWav([], 48000, 16)).toThrow()
    expect(() => encodeWav(Array.from({ length: 33 }, () => sample), 48000, 16)).toThrow()
    expect(() => encodeWav([sample], 4000, 16)).toThrow()
    expect(() => encodeWav([sample], 500000, 16)).toThrow()

    // Guard against 4 GiB RIFF Uint32 overflow before allocating buffer
    const fakeHugeChannel = { length: 0x40000000 } as unknown as Float32Array
    expect(() => encodeWav([fakeHugeChannel], 48000, 32)).toThrow(/4 GiB/i)

    // Patch valid WAV header with out-of-bounds channel count (64) and sampleRate (1000 Hz)
    const valid = encodeWav([sample], 48000, 16)
    const badChannels = new Uint8Array(valid)
    new DataView(badChannels.buffer).setUint16(22, 64, true)
    expect(() => decodeWav(badChannels)).toThrow(/Invalid WAV format metadata/i)

    const badRate = new Uint8Array(valid)
    new DataView(badRate.buffer).setUint32(24, 1000, true)
    expect(() => decodeWav(badRate)).toThrow(/Invalid WAV format metadata/i)
  })

  it('walks arbitrary odd-sized RIFF subchunks before and between fmt and data', () => {
    const sr = 44100
    const src = new Float32Array([0.1, -0.2, 0.3, -0.4])
    const baseWav = encodeWav([src], sr, 24)

    // Extract fmt and data chunks from baseWav and inject odd-sized JUNK and LIST chunks
    const fmtChunk = baseWav.slice(12, 12 + 24)
    const dataChunk = baseWav.slice(36)

    // Odd-sized JUNK chunk (size = 5 bytes + 1 pad byte = 14 bytes total)
    const junkChunk = new Uint8Array(8 + 5 + 1)
    junkChunk.set([0x4a, 0x55, 0x4e, 0x4b], 0) // 'JUNK'
    new DataView(junkChunk.buffer).setUint32(4, 5, true)
    junkChunk.set([1, 2, 3, 4, 5, 0], 8)

    // LIST chunk between fmt and data (size = 7 bytes + 1 pad byte = 16 bytes total)
    const listChunk = new Uint8Array(8 + 7 + 1)
    listChunk.set([0x4c, 0x49, 0x53, 0x54], 0) // 'LIST'
    new DataView(listChunk.buffer).setUint32(4, 7, true)
    listChunk.set([0x49, 0x4e, 0x46, 0x4f, 0x41, 0x42, 0x43, 0], 8)

    const totalLen = 12 + junkChunk.length + fmtChunk.length + listChunk.length + dataChunk.length
    const custom = new Uint8Array(totalLen)
    const view = new DataView(custom.buffer)
    custom.set([0x52, 0x49, 0x46, 0x46], 0) // 'RIFF'
    view.setUint32(4, totalLen - 8, true)
    custom.set([0x57, 0x41, 0x56, 0x45], 8) // 'WAVE'

    let pos = 12
    custom.set(junkChunk, pos)
    pos += junkChunk.length
    custom.set(fmtChunk, pos)
    pos += fmtChunk.length
    custom.set(listChunk, pos)
    pos += listChunk.length
    custom.set(dataChunk, pos)

    const decoded = decodeWav(custom)
    expect(decoded.sampleRate).toBe(sr)
    expect(decoded.bitDepth).toBe(24)
    expect(decoded.channels[0].length).toBe(src.length)
    for (let i = 0; i < src.length; i++) {
      expect(Math.abs(decoded.channels[0][i] - src[i])).toBeLessThan(2e-6)
    }
  })

  it('rejects malformed or truncated WAV buffers', () => {
    expect(() => decodeWav(new Uint8Array([1, 2, 3]))).toThrow()
    const badHeader = new Uint8Array(44)
    expect(() => decodeWav(badHeader)).toThrow()

    const valid = encodeWav([new Float32Array(64)], 48000, 16)
    expect(() => decodeWav(valid.slice(0, valid.length - 10))).toThrow()
  })
})
