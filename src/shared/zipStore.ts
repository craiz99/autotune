const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_HEADER_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const METHOD_STORE = 0
const UTF8_FLAG = 0x0800
const MAX_ZIP32_SIZE = 0xffffffff

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

// Precomputed standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  CRC32_TABLE[i] = c >>> 0
}

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Strictly validate ZIP entry paths to prevent traversal, absolute paths,
 * Windows backslash separators, NUL byte injection, or empty segments.
 */
export function validateZipEntryPath(entryPath: string): void {
  if (typeof entryPath !== 'string' || entryPath.length === 0) {
    throw new Error('ZIP entry path must be a non-empty string')
  }
  if (entryPath.includes('\0')) {
    throw new Error(`Invalid ZIP entry path (NUL byte): ${JSON.stringify(entryPath)}`)
  }
  if (entryPath.includes('\\')) {
    throw new Error(`Invalid ZIP entry path (backslash): ${entryPath}`)
  }
  if (entryPath.startsWith('/') || entryPath.endsWith('/')) {
    throw new Error(`Invalid ZIP entry path (leading or trailing slash): ${entryPath}`)
  }
  if (/^[a-zA-Z]:/.test(entryPath)) {
    throw new Error(`Invalid ZIP entry path (drive letter): ${entryPath}`)
  }

  const segments = entryPath.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(`Invalid ZIP entry path (unsafe segment): ${entryPath}`)
    }
  }
}

interface PreparedEntry {
  nameBytes: Uint8Array
  data: Uint8Array
  crc: number
  localHeaderOffset: number
}

/**
 * Create an uncompressed (STORE, method=0) ZIP archive from a Map of entry paths to bytes.
 */
export function createStoreZip(entries: Map<string, Uint8Array>, maxBytes = MAX_ZIP32_SIZE): Uint8Array {
  const prepared: PreparedEntry[] = []
  let localSectionSize = 0
  let centralDirSize = 0

  for (const [name, data] of entries) {
    validateZipEntryPath(name)
    if (!(data instanceof Uint8Array)) {
      throw new Error(`ZIP entry '${name}' must be a Uint8Array`)
    }
    if (data.byteLength > MAX_ZIP32_SIZE) {
      throw new Error(`ZIP entry '${name}' exceeds ZIP32 size limit`)
    }

    const nameBytes = textEncoder.encode(name)
    if (nameBytes.byteLength > 0xffff) {
      throw new Error(`ZIP entry path too long: ${name}`)
    }

    const localHeaderOffset = localSectionSize
    const entryLocalSize = 30 + nameBytes.byteLength + data.byteLength
    const entryCentralSize = 46 + nameBytes.byteLength

    if (localHeaderOffset > MAX_ZIP32_SIZE || localSectionSize + entryLocalSize > MAX_ZIP32_SIZE) {
      throw new Error('ZIP archive exceeds ZIP32 4 GB offset limit')
    }

    prepared.push({
      nameBytes,
      data,
      crc: crc32(data),
      localHeaderOffset,
    })
    localSectionSize += entryLocalSize
    centralDirSize += entryCentralSize
  }

  if (prepared.length > 0xffff) {
    throw new Error('ZIP archive exceeds maximum 65535 entries')
  }

  const totalSize = localSectionSize + centralDirSize + 22
  if (totalSize > maxBytes) {
    throw new Error(`Project archive exceeds the ${maxBytes / 1024 / 1024} MiB size limit.`)
  }
  const out = new Uint8Array(totalSize)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)

  let offset = 0

  // 1. Write local file headers + raw payloads
  for (const entry of prepared) {
    view.setUint32(offset, LOCAL_FILE_HEADER_SIG, true)
    view.setUint16(offset + 4, 20, true) // version needed: 2.0
    view.setUint16(offset + 6, UTF8_FLAG, true)
    view.setUint16(offset + 8, METHOD_STORE, true)
    view.setUint16(offset + 10, 0, true) // mod time
    view.setUint16(offset + 12, 0, true) // mod date
    view.setUint32(offset + 14, entry.crc, true)
    view.setUint32(offset + 18, entry.data.byteLength, true)
    view.setUint32(offset + 22, entry.data.byteLength, true)
    view.setUint16(offset + 26, entry.nameBytes.byteLength, true)
    view.setUint16(offset + 28, 0, true) // extra length
    offset += 30

    out.set(entry.nameBytes, offset)
    offset += entry.nameBytes.byteLength

    out.set(entry.data, offset)
    offset += entry.data.byteLength
  }

  // 2. Write central directory records
  const centralDirOffset = offset
  for (const entry of prepared) {
    view.setUint32(offset, CENTRAL_DIR_HEADER_SIG, true)
    view.setUint16(offset + 4, 20, true) // version made by
    view.setUint16(offset + 6, 20, true) // version needed
    view.setUint16(offset + 8, UTF8_FLAG, true)
    view.setUint16(offset + 10, METHOD_STORE, true)
    view.setUint16(offset + 12, 0, true) // mod time
    view.setUint16(offset + 14, 0, true) // mod date
    view.setUint32(offset + 16, entry.crc, true)
    view.setUint32(offset + 20, entry.data.byteLength, true)
    view.setUint32(offset + 24, entry.data.byteLength, true)
    view.setUint16(offset + 28, entry.nameBytes.byteLength, true)
    view.setUint16(offset + 30, 0, true) // extra length
    view.setUint16(offset + 32, 0, true) // comment length
    view.setUint16(offset + 34, 0, true) // disk number start
    view.setUint16(offset + 36, 0, true) // internal file attributes
    view.setUint32(offset + 38, 0, true) // external file attributes
    view.setUint32(offset + 42, entry.localHeaderOffset, true)
    offset += 46

    out.set(entry.nameBytes, offset)
    offset += entry.nameBytes.byteLength
  }

  // 3. Write End of Central Directory (EOCD) record
  view.setUint32(offset, EOCD_SIG, true)
  view.setUint16(offset + 4, 0, true) // disk number
  view.setUint16(offset + 6, 0, true) // start disk
  view.setUint16(offset + 8, prepared.length, true)
  view.setUint16(offset + 10, prepared.length, true)
  view.setUint32(offset + 12, centralDirSize, true)
  view.setUint32(offset + 16, centralDirOffset, true)
  view.setUint16(offset + 20, 0, true) // comment length

  return out
}

export const DEFAULT_MAX_EXTRACTED_BYTES = 512 * 1024 * 1024 // 512 MB

export interface ReadStoreZipOptions {
  maxTotalBytes?: number
}

/**
 * Read and verify a STORE (method=0) ZIP archive.
 * Strictly validates entry paths, compression method, bounds, local-vs-central
 * header consistency, non-overlapping local ranges, total extracted byte cap,
 * and CRC-32 checksums.
 */
export function readStoreZip(
  bytes: Uint8Array,
  options?: ReadStoreZipOptions,
): Map<string, Uint8Array> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22) {
    throw new Error('Invalid ZIP buffer: too small')
  }

  const maxTotalBytes =
    options?.maxTotalBytes !== undefined && Number.isFinite(options.maxTotalBytes) && options.maxTotalBytes >= 0
      ? options.maxTotalBytes
      : DEFAULT_MAX_EXTRACTED_BYTES

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  // Locate EOCD record searching backward up to max ZIP comment size (65535)
  const minEocdOffset = Math.max(0, bytes.byteLength - 22 - 0xffff)
  let eocdOffset = -1
  for (let pos = bytes.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true)
      if (pos + 22 + commentLen === bytes.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }

  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found')
  }

  const diskNum = view.getUint16(eocdOffset + 4, true)
  const cdDisk = view.getUint16(eocdOffset + 6, true)
  const diskEntries = view.getUint16(eocdOffset + 8, true)
  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)

  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error('Multi-disk ZIP archives are not supported')
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: Central Directory out of bounds')
  }

  const result = new Map<string, Uint8Array>()
  const usedIntervals: Array<[number, number]> = []
  let totalExtractedBytes = 0
  let cdPos = cdOffset

  for (let i = 0; i < totalEntries; i++) {
    if (cdPos + 46 > cdOffset + cdSize) {
      throw new Error('Invalid ZIP archive: truncated Central Directory entry')
    }
    if (view.getUint32(cdPos, true) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error('Invalid ZIP archive: bad Central Directory signature')
    }

    const method = view.getUint16(cdPos + 10, true)
    if (method !== METHOD_STORE) {
      throw new Error(`Unsupported ZIP compression method: ${method} (only STORE/0 is supported)`)
    }

    const expectedCrc = view.getUint32(cdPos + 16, true)
    const compressedSize = view.getUint32(cdPos + 20, true)
    const uncompressedSize = view.getUint32(cdPos + 24, true)
    const nameLen = view.getUint16(cdPos + 28, true)
    const extraLen = view.getUint16(cdPos + 30, true)
    const commentLen = view.getUint16(cdPos + 32, true)
    const localHeaderOffset = view.getUint32(cdPos + 42, true)

    if (compressedSize !== uncompressedSize) {
      throw new Error('Corrupt STORE ZIP entry: compressed and uncompressed sizes differ')
    }

    const nameStart = cdPos + 46
    const entryEnd = nameStart + nameLen + extraLen + commentLen
    if (entryEnd > cdOffset + cdSize) {
      throw new Error('Invalid ZIP archive: Central Directory entry extends past directory')
    }

    const cdNameBytes = bytes.subarray(nameStart, nameStart + nameLen)
    const name = textDecoder.decode(cdNameBytes)
    validateZipEntryPath(name)
    if (result.has(name)) {
      throw new Error(`Duplicate ZIP entry path: ${name}`)
    }

    // Verify corresponding Local File Header
    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid ZIP archive: local header out of bounds for '${name}'`)
    }
    if (view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP archive: bad local header signature for '${name}'`)
    }

    const localMethod = view.getUint16(localHeaderOffset + 8, true)
    if (localMethod !== METHOD_STORE) {
      throw new Error(`Unsupported local ZIP compression method: ${localMethod}`)
    }

    const localCrc = view.getUint32(localHeaderOffset + 14, true)
    const localCompressedSize = view.getUint32(localHeaderOffset + 18, true)
    const localUncompressedSize = view.getUint32(localHeaderOffset + 22, true)
    const localNameLen = view.getUint16(localHeaderOffset + 26, true)
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true)

    if (
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new Error(`Invalid ZIP archive: local header metadata mismatch for '${name}'`)
    }

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + uncompressedSize

    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error(`Invalid ZIP archive: payload out of bounds for '${name}'`)
    }

    if (localNameLen !== nameLen) {
      throw new Error(`Invalid ZIP archive: local header name mismatch for '${name}'`)
    }
    const localNameStart = localHeaderOffset + 30
    for (let k = 0; k < nameLen; k++) {
      if (bytes[localNameStart + k] !== cdNameBytes[k]) {
        throw new Error(`Invalid ZIP archive: local header name mismatch for '${name}'`)
      }
    }

    // Reject overlapping [localHeaderOffset, dataEnd) ranges to prevent alias amplification DoS
    for (const [usedStart, usedEnd] of usedIntervals) {
      if (localHeaderOffset < usedEnd && usedStart < dataEnd) {
        throw new Error(`Invalid ZIP archive: overlapping entry range for '${name}'`)
      }
    }
    usedIntervals.push([localHeaderOffset, dataEnd])

    totalExtractedBytes += uncompressedSize
    if (totalExtractedBytes > maxTotalBytes) {
      throw new Error(
        `Invalid ZIP archive: total extracted size (${totalExtractedBytes} bytes) exceeds limit (${maxTotalBytes} bytes)`,
      )
    }

    const payload = bytes.slice(dataStart, dataEnd)
    const actualCrc = crc32(payload)
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch for '${name}': expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
      )
    }

    result.set(name, payload)
    cdPos = entryEnd
  }

  return result
}
