export interface DecodedWav {
  channels: Float32Array[]
  sampleRate: number
  bitDepth: number
}

const WAVE_FORMAT_PCM = 1
const WAVE_FORMAT_IEEE_FLOAT = 3
const WAVE_FORMAT_EXTENSIBLE = 0xfffe
const MIN_WAV_CHANNELS = 1
const MAX_WAV_CHANNELS = 32
const MIN_WAV_SAMPLE_RATE = 8000
const MAX_WAV_SAMPLE_RATE = 384000
const MAX_RIFF_BYTES = 0xffffffff

function clampUnit(sample: number): number {
  if (!Number.isFinite(sample)) return 0
  if (sample > 1) return 1
  if (sample < -1) return -1
  return sample
}

function sanitizeFloatSample(sample: number): number {
  return Number.isFinite(sample) ? sample : 0
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i])
  }
  return out
}

/**
 * Deterministic xorshift32 PRNG returning floats in [0, 1) for reproducible TPDF dither.
 */
function createDitherPrng(seed = 0x517cc1b7): () => number {
  let state = seed >>> 0
  return () => {
    state ^= (state << 13) >>> 0
    state ^= state >>> 17
    state ^= (state << 5) >>> 0
    return (state >>> 0) / 0x100000000
  }
}

/**
 * Encode planar Float32Array channels into a standard RIFF/WAVE binary buffer.
 * - 16-bit PCM: subtle 1-LSB TPDF dither, clamped to [-1, 1] before scaling
 * - 24-bit PCM: scaled by 0x7FFFFF (never 0x800000) to avoid positive overflow
 * - 32-bit IEEE float: format tag 3 with required `fact` chunk; preserves >0 dBFS headroom
 *   while sanitizing non-finite values to 0
 */
export function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  bitDepth: 16 | 24 | 32,
): Uint8Array {
  if (!Array.isArray(channels) || channels.length < MIN_WAV_CHANNELS || channels.length > MAX_WAV_CHANNELS) {
    throw new Error(
      `encodeWav requires between ${MIN_WAV_CHANNELS} and ${MAX_WAV_CHANNELS} audio channels`,
    )
  }
  if (!Number.isFinite(sampleRate)) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`)
  }
  const sr = Math.round(sampleRate)
  if (sr < MIN_WAV_SAMPLE_RATE || sr > MAX_WAV_SAMPLE_RATE) {
    throw new Error(
      `Invalid sampleRate: ${sampleRate} (supported range ${MIN_WAV_SAMPLE_RATE}..${MAX_WAV_SAMPLE_RATE} Hz)`,
    )
  }
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new Error(`Unsupported bitDepth: ${String(bitDepth)}`)
  }

  const numChannels = channels.length
  const numFrames = channels[0].length
  for (let ch = 1; ch < numChannels; ch++) {
    if (channels[ch].length !== numFrames) {
      throw new Error('All channels must have identical frame lengths')
    }
  }

  const bytesPerSample = bitDepth / 8
  const blockAlign = numChannels * bytesPerSample
  const byteRate = sr * blockAlign
  const dataSize = numFrames * blockAlign
  const dataPad = dataSize & 1
  const isFloat = bitDepth === 32

  // fmt chunk: 16 bytes for PCM, 18 bytes (with cbSize=0) + 12-byte fact chunk for IEEE float
  const fmtChunkBodySize = isFloat ? 18 : 16
  const factChunkTotalSize = isFloat ? 12 : 0
  const headerSize = 12 + (8 + fmtChunkBodySize) + factChunkTotalSize + 8
  const totalBytes = headerSize + dataSize + dataPad

  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes > MAX_RIFF_BYTES ||
    dataSize > MAX_RIFF_BYTES
  ) {
    throw new Error(`WAV file size (${totalBytes} bytes) exceeds 4 GiB RIFF/WAVE limit`)
  }

  const out = new Uint8Array(totalBytes)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)

  let offset = 0
  // RIFF header
  writeAscii(view, offset, 'RIFF')
  view.setUint32(offset + 4, totalBytes - 8, true)
  writeAscii(view, offset + 8, 'WAVE')
  offset += 12

  // fmt chunk
  writeAscii(view, offset, 'fmt ')
  view.setUint32(offset + 4, fmtChunkBodySize, true)
  view.setUint16(offset + 8, isFloat ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM, true)
  view.setUint16(offset + 10, numChannels, true)
  view.setUint32(offset + 12, sr, true)
  view.setUint32(offset + 16, byteRate, true)
  view.setUint16(offset + 20, blockAlign, true)
  view.setUint16(offset + 22, bitDepth, true)
  if (isFloat) {
    view.setUint16(offset + 24, 0, true) // cbSize = 0
  }
  offset += 8 + fmtChunkBodySize

  // fact chunk (required by WAVE spec for IEEE float)
  if (isFloat) {
    writeAscii(view, offset, 'fact')
    view.setUint32(offset + 4, 4, true)
    view.setUint32(offset + 8, numFrames >>> 0, true)
    offset += 12
  }

  // data chunk header
  writeAscii(view, offset, 'data')
  view.setUint32(offset + 4, dataSize, true)
  offset += 8

  if (bitDepth === 16) {
    const nextRand = createDitherPrng()
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const clamped = clampUnit(channels[ch][i])
        // Subtle 1-LSB TPDF dither
        const dither = nextRand() - nextRand()
        let scaled = Math.round(clamped * 0x7fff + dither)
        if (scaled > 32767) scaled = 32767
        else if (scaled < -32768) scaled = -32768
        view.setInt16(offset, scaled, true)
        offset += 2
      }
    }
  } else if (bitDepth === 24) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const clamped = clampUnit(channels[ch][i])
        // Scale strictly by 0x7FFFFF (never 0x800000) to avoid positive overflow
        let scaled = Math.round(clamped * 0x7fffff)
        if (scaled > 0x7fffff) scaled = 0x7fffff
        else if (scaled < -0x800000) scaled = -0x800000
        out[offset] = scaled & 0xff
        out[offset + 1] = (scaled >> 8) & 0xff
        out[offset + 2] = (scaled >> 16) & 0xff
        offset += 3
      }
    }
  } else {
    // 32-bit IEEE float: preserve >0 dBFS headroom, only sanitize non-finite samples to 0
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        view.setFloat32(offset, sanitizeFloatSample(channels[ch][i]), true)
        offset += 4
      }
    }
  }

  return out
}

/**
 * Decode a RIFF/WAVE buffer (16-bit PCM, 24-bit PCM, 32-bit PCM, or 32-bit IEEE float)
 * into planar Float32Array channels. Walks arbitrary RIFF subchunks cleanly.
 */
export function decodeWav(bytes: Uint8Array): DecodedWav {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) {
    throw new Error('Invalid WAV buffer: too small')
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
    throw new Error('Invalid WAV header: missing RIFF/WAVE signature')
  }

  let formatTag = 0
  let numChannels = 0
  let sampleRate = 0
  let bitDepth = 0
  let blockAlign = 0
  let foundFmt = false

  let dataOffset = -1
  let dataSize = 0

  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(bytes, offset, 4)
    const chunkSize = view.getUint32(offset + 4, true)
    const chunkBodyStart = offset + 8

    if (chunkBodyStart + chunkSize > bytes.byteLength) {
      throw new Error(`Truncated WAV chunk '${chunkId}' at offset ${offset}`)
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        throw new Error(`Invalid fmt chunk size: ${chunkSize}`)
      }
      formatTag = view.getUint16(chunkBodyStart, true)
      numChannels = view.getUint16(chunkBodyStart + 2, true)
      sampleRate = view.getUint32(chunkBodyStart + 4, true)
      blockAlign = view.getUint16(chunkBodyStart + 12, true)
      bitDepth = view.getUint16(chunkBodyStart + 14, true)

      if (formatTag === WAVE_FORMAT_EXTENSIBLE && chunkSize >= 40) {
        // SubFormat GUID starts at byte 24 of fmt body; first 2 bytes hold actual format tag
        formatTag = view.getUint16(chunkBodyStart + 24, true)
      }
      foundFmt = true
    } else if (chunkId === 'data') {
      dataOffset = chunkBodyStart
      dataSize = chunkSize
    }

    offset += 8 + chunkSize + (chunkSize & 1)
  }

  if (!foundFmt) {
    throw new Error('Invalid WAV file: missing fmt chunk')
  }
  if (dataOffset < 0) {
    throw new Error('Invalid WAV file: missing data chunk')
  }
  if (
    numChannels < MIN_WAV_CHANNELS ||
    numChannels > MAX_WAV_CHANNELS ||
    sampleRate < MIN_WAV_SAMPLE_RATE ||
    sampleRate > MAX_WAV_SAMPLE_RATE
  ) {
    throw new Error(
      `Invalid WAV format metadata: channels=${numChannels} (1..${MAX_WAV_CHANNELS}), sampleRate=${sampleRate} (${MIN_WAV_SAMPLE_RATE}..${MAX_WAV_SAMPLE_RATE})`,
    )
  }

  const isPcm = formatTag === WAVE_FORMAT_PCM
  const isFloat = formatTag === WAVE_FORMAT_IEEE_FLOAT
  if (!isPcm && !isFloat) {
    throw new Error(`Unsupported WAV format tag: ${formatTag}`)
  }

  const bytesPerSample = bitDepth / 8
  const expectedBlockAlign = numChannels * bytesPerSample
  if (
    (isPcm && bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) ||
    (isFloat && bitDepth !== 32)
  ) {
    throw new Error(`Unsupported WAV bit depth ${bitDepth} for format ${formatTag}`)
  }

  const stride = blockAlign > 0 ? blockAlign : expectedBlockAlign
  if (stride < expectedBlockAlign) {
    throw new Error(`Invalid WAV blockAlign ${stride} for ${numChannels}ch ${bitDepth}-bit audio`)
  }

  const numFrames = Math.floor(dataSize / stride)
  const channels: Float32Array[] = Array.from({ length: numChannels }, () => new Float32Array(numFrames))

  if (isPcm && bitDepth === 16) {
    for (let i = 0; i < numFrames; i++) {
      const frameBase = dataOffset + i * stride
      for (let ch = 0; ch < numChannels; ch++) {
        const val = view.getInt16(frameBase + ch * 2, true)
        channels[ch][i] = val / 32768
      }
    }
  } else if (isPcm && bitDepth === 24) {
    for (let i = 0; i < numFrames; i++) {
      const frameBase = dataOffset + i * stride
      for (let ch = 0; ch < numChannels; ch++) {
        const pos = frameBase + ch * 3
        const raw = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16)
        const signed = (raw << 8) >> 8
        channels[ch][i] = signed / 0x800000
      }
    }
  } else if (isPcm && bitDepth === 32) {
    for (let i = 0; i < numFrames; i++) {
      const frameBase = dataOffset + i * stride
      for (let ch = 0; ch < numChannels; ch++) {
        const val = view.getInt32(frameBase + ch * 4, true)
        channels[ch][i] = val / 0x80000000
      }
    }
  } else {
    // 32-bit IEEE float
    for (let i = 0; i < numFrames; i++) {
      const frameBase = dataOffset + i * stride
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getFloat32(frameBase + ch * 4, true)
      }
    }
  }

  return { channels, sampleRate, bitDepth }
}
