import { describe, expect, it } from 'vitest'
import { crc32, createStoreZip, readStoreZip, validateZipEntryPath } from '../../src/shared/zipStore'

const enc = new TextEncoder()
const dec = new TextDecoder()

describe('zipStore', () => {
  it('computes standard IEEE 802.3 CRC-32 checksum', () => {
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926)
    expect(crc32(new Uint8Array(0))).toBe(0x00000000)
  })

  it('roundtrips an empty STORE ZIP archive', () => {
    const zip = createStoreZip(new Map())
    const parsed = readStoreZip(zip)
    expect(parsed.size).toBe(0)
  })

  it('roundtrips .inton project JSON and binary WAV assets losslessly', () => {
    const projectJson = JSON.stringify({
      schemaVersion: 1,
      id: 'proj-12345678',
      name: 'Café Take 01',
    })

    // Include every possible byte value 0..255
    const binaryAsset = new Uint8Array(1024)
    for (let i = 0; i < binaryAsset.length; i++) {
      binaryAsset[i] = i & 0xff
    }

    const entries = new Map<string, Uint8Array>([
      ['project.json', enc.encode(projectJson)],
      ['assets/a1b2c3d4-0000.wav', binaryAsset],
      ['assets/vocal-é-take.wav', new Uint8Array([0, 1, 2, 3, 4])],
    ])

    const archive = createStoreZip(entries)
    const restored = readStoreZip(archive)

    expect(restored.size).toBe(3)
    expect(dec.decode(restored.get('project.json'))).toBe(projectJson)
    expect(restored.get('assets/a1b2c3d4-0000.wav')).toEqual(binaryAsset)
    expect(restored.get('assets/vocal-é-take.wav')).toEqual(new Uint8Array([0, 1, 2, 3, 4]))
  })

  it('detects single-bit payload corruption via CRC-32 verification', () => {
    const entries = new Map<string, Uint8Array>([
      ['project.json', enc.encode('{"schemaVersion":1}')],
      ['assets/abc12345.wav', new Uint8Array([10, 20, 30, 40, 50, 60])],
    ])
    const archive = createStoreZip(entries)

    // Corrupt a byte inside the first entry's payload (local header is 30 + 12 = 42 bytes)
    const corrupted = new Uint8Array(archive)
    corrupted[42] ^= 0x01

    expect(() => readStoreZip(corrupted)).toThrow(/CRC-32 mismatch/i)
  })

  it('rejects path traversal, absolute paths, backslashes, and NUL bytes on write and read', () => {
    const badPaths = [
      '',
      '../escape.txt',
      'assets/../../etc/passwd',
      '/etc/passwd',
      'assets/',
      'assets\\file.wav',
      'assets/foo\0bar.wav',
      'C:/windows/system.ini',
      './project.json',
      'assets//double.wav',
    ]

    for (const bad of badPaths) {
      expect(() => validateZipEntryPath(bad)).toThrow()
      expect(() => createStoreZip(new Map([[bad, new Uint8Array([1])]]))).toThrow()
    }

    // Craft a raw ZIP binary containing a traversal path in Central Directory
    const safeArchive = createStoreZip(new Map([['aa/bb.txt', enc.encode('hi')]]))
    const tampered = new Uint8Array(safeArchive)
    // Replace every occurrence of 'aa/bb.txt' with '../bb.txt'
    const needle = enc.encode('aa/bb.txt')
    const evil = enc.encode('../bb.txt')
    for (let i = 0; i <= tampered.length - needle.length; i++) {
      let match = true
      for (let j = 0; j < needle.length; j++) {
        if (tampered[i + j] !== needle[j]) {
          match = false
          break
        }
      }
      if (match) {
        tampered.set(evil, i)
      }
    }

    expect(() => readStoreZip(tampered)).toThrow(/Invalid ZIP entry path/i)
  })

  it('rejects unsupported compression methods (e.g., DEFLATE)', () => {
    const archive = createStoreZip(new Map([['project.json', enc.encode('{}')]]))
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)

    // Patch local header compression method (offset 8) and central directory method
    view.setUint16(8, 8, true) // DEFLATE
    const cdOffset = view.getUint32(archive.byteLength - 6, true)
    view.setUint16(cdOffset + 10, 8, true)

    expect(() => readStoreZip(archive)).toThrow(/Unsupported ZIP compression method/i)
  })

  it('rejects non-ZIP or truncated buffers', () => {
    expect(() => readStoreZip(new Uint8Array(10))).toThrow()
    expect(() => readStoreZip(enc.encode('not a zip file at all 1234567890'))).toThrow()
  })

  it('rejects overlapping local payload ranges (alias amplification DoS)', () => {
    const archive = createStoreZip(
      new Map<string, Uint8Array>([
        ['a.bin', new Uint8Array([1, 2, 3, 4])],
        ['b.bin', new Uint8Array([1, 2, 3, 4])],
      ]),
    )
    const tampered = new Uint8Array(archive)
    const view = new DataView(tampered.buffer)
    const cdOffset = view.getUint32(tampered.byteLength - 6, true)

    // Entry 0 CD is 46 + 5 = 51 bytes; patch Entry 1 CD localHeaderOffset to point to Entry 0 (offset 0)
    // and match its local name? Even before or after name check, let's test direct overlap with matching name
    // by pointing Entry 1's localHeaderOffset inside Entry 0's payload (and verifying mismatch/overlap both reject)
    const entry1CdOffset = cdOffset + 46 + 5
    view.setUint32(entry1CdOffset + 42, 0, true)
    expect(() => readStoreZip(tampered)).toThrow(/local header name mismatch|overlapping entry range/i)

    // Construct an exact overlapping archive where Entry 1's local header starts inside Entry 0's payload
    const innerName = enc.encode('b.bin')
    const innerPayload = new Uint8Array([9, 8, 7, 6])
    const innerLocal = new Uint8Array(30 + innerName.length + innerPayload.length)
    const iv = new DataView(innerLocal.buffer)
    iv.setUint32(0, 0x04034b50, true)
    iv.setUint16(4, 20, true)
    iv.setUint16(6, 0x0800, true)
    iv.setUint16(8, 0, true)
    iv.setUint32(14, crc32(innerPayload), true)
    iv.setUint32(18, innerPayload.length, true)
    iv.setUint32(22, innerPayload.length, true)
    iv.setUint16(26, innerName.length, true)
    innerLocal.set(innerName, 30)
    innerLocal.set(innerPayload, 30 + innerName.length)

    // Entry 0 payload embeds Entry 1's entire local file header + payload!
    const outerZip = createStoreZip(new Map([['a.bin', innerLocal]]))
    // Append a second CD entry pointing directly to offset 30 + 5 = 35 (inside Entry 0's payload)
    const ov = new DataView(outerZip.buffer)
    const oldCdOffset = ov.getUint32(outerZip.byteLength - 6, true)
    const oldCdSize = ov.getUint32(outerZip.byteLength - 10, true)
    const extraCd = new Uint8Array(46 + innerName.length)
    const ecv = new DataView(extraCd.buffer)
    ecv.setUint32(0, 0x02014b50, true)
    ecv.setUint16(4, 20, true)
    ecv.setUint16(6, 20, true)
    ecv.setUint16(8, 0x0800, true)
    ecv.setUint16(10, 0, true)
    ecv.setUint32(16, crc32(innerPayload), true)
    ecv.setUint32(20, innerPayload.length, true)
    ecv.setUint32(24, innerPayload.length, true)
    ecv.setUint16(28, innerName.length, true)
    ecv.setUint32(42, 30 + 5, true) // Overlaps inside a.bin payload!
    extraCd.set(innerName, 46)

    const combined = new Uint8Array(outerZip.byteLength + extraCd.byteLength)
    combined.set(outerZip.subarray(0, oldCdOffset + oldCdSize), 0)
    combined.set(extraCd, oldCdOffset + oldCdSize)
    const newEocdOffset = oldCdOffset + oldCdSize + extraCd.byteLength
    combined.set(outerZip.subarray(oldCdOffset + oldCdSize), newEocdOffset)
    const cv = new DataView(combined.buffer)
    cv.setUint16(newEocdOffset + 8, 2, true)
    cv.setUint16(newEocdOffset + 10, 2, true)
    cv.setUint32(newEocdOffset + 12, oldCdSize + extraCd.byteLength, true)
    cv.setUint32(newEocdOffset + 16, oldCdOffset, true)

    expect(() => readStoreZip(combined)).toThrow(/overlapping entry range/i)
  })

  it('rejects local header CRC/size mismatches against Central Directory', () => {
    const archive = createStoreZip(new Map([['project.json', enc.encode('{"a":1}')]]))
    const tampered = new Uint8Array(archive)
    const view = new DataView(tampered.buffer)
    // Corrupt local header CRC-32 (offset 14) while leaving Central Directory intact
    view.setUint32(14, view.getUint32(14, true) ^ 0xdeadbeef, true)
    expect(() => readStoreZip(tampered)).toThrow(/local header metadata mismatch/i)
  })

  it('enforces cumulative extracted byte cap', () => {
    const archive = createStoreZip(
      new Map<string, Uint8Array>([
        ['a.bin', new Uint8Array(100)],
        ['b.bin', new Uint8Array(100)],
      ]),
    )
    expect(() => readStoreZip(archive, { maxTotalBytes: 150 })).toThrow(/exceeds limit/i)
    expect(readStoreZip(archive, { maxTotalBytes: 200 }).size).toBe(2)
  })
})

it('applies the archive cap to the entire ZIP including both directories and filenames', () => {
  const entries = new Map([['project.json', new Uint8Array(100)]])
  const size = createStoreZip(entries).length
  expect(() => createStoreZip(entries, size - 1)).toThrow(/limit/)
  expect(readStoreZip(createStoreZip(entries, size), { maxTotalBytes: size })).toEqual(entries)
})
