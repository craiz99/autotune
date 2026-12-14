import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const ICON_PNG_PATH = resolve(ROOT, 'build/icon.png')
const ICON_ICNS_PATH = resolve(ROOT, 'build/icon.icns')

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

interface ParsedPngHeader {
  width: number
  height: number
  bitDepth: number
  colorType: number
}

function parsePngHeader(buf: Buffer): ParsedPngHeader {
  expect(buf.length).toBeGreaterThanOrEqual(33)
  expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true)

  const ihdrLen = buf.readUInt32BE(8)
  const ihdrType = buf.subarray(12, 16).toString('ascii')
  expect(ihdrType).toBe('IHDR')
  expect(ihdrLen).toBe(13)

  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
  }
}

function decodePngRGBA(buf: Buffer): { width: number; height: number; rgba: Uint8Array } {
  const header = parsePngHeader(buf)
  expect(header.bitDepth).toBe(8)
  expect(header.colorType).toBe(6)

  const idatChunks: Buffer[] = []
  let offset = 8
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + len
    expect(dataEnd + 4).toBeLessThanOrEqual(buf.length)
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd))
    }
    offset = dataEnd + 4
    if (type === 'IEND') break
  }

  const inflated = inflateSync(Buffer.concat(idatChunks))
  const stride = header.width * 4
  expect(inflated.length).toBe((stride + 1) * header.height)

  const rgba = new Uint8Array(stride * header.height)
  const bpp = 4

  for (let y = 0; y < header.height; y++) {
    const filter = inflated[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    const prevRow = (y - 1) * stride

    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcRow + x]
      const a = x >= bpp ? rgba[dstRow + x - bpp] : 0
      const b = y > 0 ? rgba[prevRow + x] : 0
      const c = x >= bpp && y > 0 ? rgba[prevRow + x - bpp] : 0

      let recon: number
      if (filter === 0) {
        recon = raw
      } else if (filter === 1) {
        recon = (raw + a) & 0xff
      } else if (filter === 2) {
        recon = (raw + b) & 0xff
      } else if (filter === 3) {
        recon = (raw + ((a + b) >>> 1)) & 0xff
      } else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
        recon = (raw + pr) & 0xff
      } else {
        throw new Error(`Unsupported PNG filter type: ${filter}`)
      }
      rgba[dstRow + x] = recon
    }
  }

  return { width: header.width, height: header.height, rgba }
}

describe('macOS Swiss app icon assets (build/icon.png & build/icon.icns)', () => {
  it('generates a valid 1024x1024 RGBA PNG with transparent Apple HIG squircle corners', () => {
    expect(existsSync(ICON_PNG_PATH)).toBe(true)
    const png = readFileSync(ICON_PNG_PATH)
    const header = parsePngHeader(png)

    expect(header.width).toBe(1024)
    expect(header.height).toBe(1024)
    expect(header.bitDepth).toBe(8)
    expect(header.colorType).toBe(6)

    const { rgba } = decodePngRGBA(png)
    const alphaAt = (x: number, y: number) => rgba[(y * 1024 + x) * 4 + 3]

    // Apple HIG 824x824 squircle inside 1024x1024 leaves 100px transparent margin on all 4 sides
    expect(alphaAt(0, 0)).toBe(0)
    expect(alphaAt(1023, 0)).toBe(0)
    expect(alphaAt(0, 1023)).toBe(0)
    expect(alphaAt(1023, 1023)).toBe(0)
    expect(alphaAt(50, 512)).toBe(0)
    expect(alphaAt(512, 50)).toBe(0)

    // Interior of the squircle must be fully opaque
    expect(alphaAt(512, 512)).toBe(255)
    expect(alphaAt(512, 200)).toBe(255)
  })

  it('generates a valid Apple ICNS container with all 8 Retina & standard PNG chunks', () => {
    expect(existsSync(ICON_ICNS_PATH)).toBe(true)
    const icns = readFileSync(ICON_ICNS_PATH)

    expect(icns.length).toBeGreaterThan(8)
    expect(icns.subarray(0, 4).toString('ascii')).toBe('icns')
    expect(icns.readUInt32BE(4)).toBe(icns.length)

    const expectedChunks: Record<string, number> = {
      ic11: 32,
      ic12: 64,
      ic07: 128,
      ic08: 256,
      ic13: 256,
      ic09: 512,
      ic14: 512,
      ic10: 1024,
    }

    const found = new Map<string, ParsedPngHeader>()
    let offset = 8
    while (offset < icns.length) {
      expect(offset + 8).toBeLessThanOrEqual(icns.length)
      const osType = icns.subarray(offset, offset + 4).toString('ascii')
      const chunkLen = icns.readUInt32BE(offset + 4)
      expect(chunkLen).toBeGreaterThan(8)
      expect(offset + chunkLen).toBeLessThanOrEqual(icns.length)

      const payload = icns.subarray(offset + 8, offset + chunkLen)
      const pngHeader = parsePngHeader(payload)
      found.set(osType, pngHeader)
      offset += chunkLen
    }

    expect(offset).toBe(icns.length)
    expect(found.size).toBe(Object.keys(expectedChunks).length)

    for (const [osType, expectedDim] of Object.entries(expectedChunks)) {
      const hdr = found.get(osType)
      expect(hdr, `Missing ICNS chunk ${osType}`).toBeDefined()
      expect(hdr?.width).toBe(expectedDim)
      expect(hdr?.height).toBe(expectedDim)
      expect(hdr?.bitDepth).toBe(8)
      expect(hdr?.colorType).toBe(6)
    }
  })

  it('generates 100% opaque full-bleed iPad/PWA icons (180, 192, 512) with zero transparent corners', () => {
    const pwaIcons = [
      { relPath: 'src/renderer/public/apple-touch-icon.png', dim: 180 },
      { relPath: 'src/renderer/public/icon-192.png', dim: 192 },
      { relPath: 'src/renderer/public/icon-512.png', dim: 512 },
    ]

    for (const { relPath, dim } of pwaIcons) {
      const fullPath = resolve(ROOT, relPath)
      expect(existsSync(fullPath), `Missing ${relPath}`).toBe(true)
      const png = readFileSync(fullPath)
      const { width, height, rgba } = decodePngRGBA(png)
      expect(width).toBe(dim)
      expect(height).toBe(dim)

      const alphaAt = (x: number, y: number) => rgba[(y * dim + x) * 4 + 3]
      // All 4 corners and center must be strictly opaque (255) so iPadOS never fills black corners
      expect(alphaAt(0, 0)).toBe(255)
      expect(alphaAt(dim - 1, 0)).toBe(255)
      expect(alphaAt(0, dim - 1)).toBe(255)
      expect(alphaAt(dim - 1, dim - 1)).toBe(255)
      expect(alphaAt(Math.floor(dim / 2), Math.floor(dim / 2))).toBe(255)
    }
  })
})

