import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

/**
 * Pure-Node deterministic Swiss Braun macOS app icon generator.
 *
 * Emits:
 * - build/icon.png  (1024x1024 RGBA PNG, Apple HIG 824x824 continuous squircle)
 * - build/icon.icns (All 8 Apple PNG ICNS chunks: ic11, ic12, ic07, ic08, ic13, ic09, ic14, ic10)
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const BUILD_DIR = resolve(ROOT, 'build')
const PUBLIC_DIR = resolve(ROOT, 'src/renderer/public')

const SIZE = 1024
const CENTER = 512
const SQUIRCLE_RADIUS = 412 // 824x824 inside 1024x1024 -> 100px Apple HIG margin on all 4 sides
const SQUIRCLE_EXP = 5

// Warm Matte Light Swiss / Dieter Rams Braun palette (matches tokens.css)
const COLOR_SURFACE_TOP = [246, 245, 240]
const COLOR_SURFACE_BOT = [240, 238, 231]
const COLOR_BORDER = [200, 197, 187] // #C8C5BB perimeter hairline for Light-mode Dock contrast
const COLOR_GRID = [223, 221, 212] // #DFDDD4 semitone hairlines
const COLOR_CENTER_LINE = [202, 199, 189] // #CAC7BD target pitch line
const COLOR_CHARCOAL = [20, 20, 19] // #141413 matte charcoal vocal wave
const COLOR_SWISS_RED = [217, 43, 43] // #D92B2B single functional Swiss accent
const COLOR_SWISS_RED_EDGE = [194, 34, 34] // subtle crisp perimeter tone on red dot

// Precompute vocal pitch-contour polyline segments for fast exact distance queries
const WAVE_X0 = 208
const WAVE_X1 = 684
const WAVE_SAMPLES = 360
const WAVE_PTS = new Float64Array((WAVE_SAMPLES + 1) * 2)

for (let i = 0; i <= WAVE_SAMPLES; i++) {
  const t = i / WAVE_SAMPLES
  const x = WAVE_X0 + (WAVE_X1 - WAVE_X0) * t
  // Expressive vocal pitch contour that settles cleanly onto a dead-level pitch-locked line (y = 512)
  const u = Math.min(1, t / 0.82)
  const damp = 1 - 0.36 * u
  const settle = 1 - smoothstep(0.72, 1.0, u)
  const y = CENTER - 164 * Math.sin(2 * Math.PI * u) * damp * settle
  WAVE_PTS[i * 2] = x
  WAVE_PTS[i * 2 + 1] = y
}

const WAVE_HALF_WIDTH = 17.5 // ~35px stroke at 1024px -> unmistakable down to 32px
const RED_DOT_X = 744
const RED_DOT_Y = CENTER
const RED_DOT_RADIUS = 68
const RED_HALO_RADIUS = 86

const GRID_YS = [CENTER - 208, CENTER - 104, CENTER, CENTER + 104, CENTER + 208]
const GRID_X_MIN = 196
const GRID_X_MAX = 828

function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/**
 * Signed-like normalized superellipse metric:
 * < 1 inside squircle, = 1 on boundary, > 1 outside.
 * Approximate Euclidean distance in pixels is (m - 1) * SQUIRCLE_RADIUS / gradientNorm.
 */
function squircleSignedDist(x, y) {
  const dx = Math.abs(x - CENTER) / SQUIRCLE_RADIUS
  const dy = Math.abs(y - CENTER) / SQUIRCLE_RADIUS
  const ax = Math.pow(dx, SQUIRCLE_EXP)
  const ay = Math.pow(dy, SQUIRCLE_EXP)
  const sum = ax + ay
  if (sum === 0) return -SQUIRCLE_RADIUS
  const m = Math.pow(sum, 1 / SQUIRCLE_EXP)
  // Gradient magnitude of f(x, y) = (|dx|^n + |dy|^n)^(1/n) with respect to pixel coords
  const gx = dx === 0 ? 0 : Math.pow(dx, SQUIRCLE_EXP - 1) * Math.pow(sum, 1 / SQUIRCLE_EXP - 1)
  const gy = dy === 0 ? 0 : Math.pow(dy, SQUIRCLE_EXP - 1) * Math.pow(sum, 1 / SQUIRCLE_EXP - 1)
  const gradMag = Math.hypot(gx, gy) / SQUIRCLE_RADIUS
  return gradMag > 1e-9 ? (m - 1) / gradMag : (m - 1) * SQUIRCLE_RADIUS
}

function distToWave(x, y) {
  // Quick bounding-box reject before scanning segments
  if (x < WAVE_X0 - 30 || x > WAVE_X1 + 30 || y < 240 || y > 784) {
    return 9999
  }
  // Narrow segment window based on x (wave is monotonic in x)
  const approxIdx = ((x - WAVE_X0) / (WAVE_X1 - WAVE_X0)) * WAVE_SAMPLES
  const start = Math.max(0, Math.floor(approxIdx) - 24)
  const end = Math.min(WAVE_SAMPLES - 1, Math.ceil(approxIdx) + 24)

  let minDistSq = Infinity
  for (let i = start; i <= end; i++) {
    const x0 = WAVE_PTS[i * 2]
    const y0 = WAVE_PTS[i * 2 + 1]
    const x1 = WAVE_PTS[(i + 1) * 2]
    const y1 = WAVE_PTS[(i + 1) * 2 + 1]
    const vx = x1 - x0
    const vy = y1 - y0
    const lenSq = vx * vx + vy * vy
    let t = lenSq > 0 ? ((x - x0) * vx + (y - y0) * vy) / lenSq : 0
    if (t < 0) t = 0
    else if (t > 1) t = 1
    const px = x0 + t * vx
    const py = y0 + t * vy
    const ddx = x - px
    const ddy = y - py
    const dSq = ddx * ddx + ddy * ddy
    if (dSq < minDistSq) minDistSq = dSq
  }
  return Math.sqrt(minDistSq)
}

function blendOver(bgR, bgG, bgB, fgR, fgG, fgB, alpha) {
  const a = clamp01(alpha)
  const inv = 1 - a
  return [bgR * inv + fgR * a, bgG * inv + fgG * a, bgB * inv + fgB * a]
}

function renderMasterIcon(fullBleed = false) {
  const pixels = new Uint8ClampedArray(SIZE * SIZE * 4)

  // 4x4 stratified supersampling offsets for silky-smooth anti-aliased curves & squircle edge
  const ssOffsets = [-0.375, -0.125, 0.125, 0.375]
  const invSamples = 1 / (ssOffsets.length * ssOffsets.length)

  for (let py = 0; py < SIZE; py++) {
    const rowBase = py * SIZE * 4
    // Coarse vertical skip outside squircle + margin (disabled for full-bleed iPad/PWA icons)
    if (!fullBleed && (py < 96 || py > 928)) continue

    const vGrad = fullBleed ? clamp01(py / SIZE) : clamp01((py - 100) / 824)
    const surfR = COLOR_SURFACE_TOP[0] + (COLOR_SURFACE_BOT[0] - COLOR_SURFACE_TOP[0]) * vGrad
    const surfG = COLOR_SURFACE_TOP[1] + (COLOR_SURFACE_BOT[1] - COLOR_SURFACE_TOP[1]) * vGrad
    const surfB = COLOR_SURFACE_TOP[2] + (COLOR_SURFACE_BOT[2] - COLOR_SURFACE_TOP[2]) * vGrad

    for (let px = 0; px < SIZE; px++) {
      if (!fullBleed && (px < 96 || px > 928)) continue

      const coarseSd = fullBleed ? -100 : squircleSignedDist(px + 0.5, py + 0.5)
      if (!fullBleed && coarseSd > 2.5) continue

      // Check if pixel is near any edge (squircle border, gridline, wave, or red dot)
      const nearSquircleEdge = !fullBleed && coarseSd > -6.0
      const nearRedDot = Math.hypot(px + 0.5 - RED_DOT_X, py + 0.5 - RED_DOT_Y) <= RED_HALO_RADIUS + 4
      const nearWave =
        px >= WAVE_X0 - 24 &&
        px <= WAVE_X1 + 24 &&
        py >= 260 &&
        py <= 764 &&
        distToWave(px + 0.5, py + 0.5) <= WAVE_HALF_WIDTH + 3

      let nearGrid = false
      if (px >= GRID_X_MIN - 3 && px <= GRID_X_MAX + 3) {
        for (let g = 0; g < GRID_YS.length; g++) {
          if (Math.abs(py + 0.5 - GRID_YS[g]) <= 4.5) {
            nearGrid = true
            break
          }
        }
      }

      if (!nearSquircleEdge && !nearRedDot && !nearWave && !nearGrid) {
        // Pure interior matte Swiss surface — fast path
        const idx = rowBase + px * 4
        pixels[idx] = Math.round(surfR)
        pixels[idx + 1] = Math.round(surfG)
        pixels[idx + 2] = Math.round(surfB)
        pixels[idx + 3] = 255
        continue
      }

      // Accumulate premultiplied RGBA across 4x4 sub-pixels
      let accR = 0
      let accG = 0
      let accB = 0
      let accA = 0

      for (let sy = 0; sy < ssOffsets.length; sy++) {
        const y = py + 0.5 + ssOffsets[sy]
        for (let sx = 0; sx < ssOffsets.length; sx++) {
          const x = px + 0.5 + ssOffsets[sx]

          const sd = fullBleed ? -100 : squircleSignedDist(x, y)
          if (!fullBleed && sd > 0.5) continue
          const shapeAlpha = fullBleed ? 1 : sd < -0.5 ? 1 : 0.5 - sd

          let r = surfR
          let g = surfG
          let b = surfB

          // 1. Subtle horizontal semitone pitch-grid hairlines
          if (x >= GRID_X_MIN && x <= GRID_X_MAX) {
            // Soft fade at horizontal ends so grid sits comfortably inside squircle
            const endFade =
              smoothstep(GRID_X_MIN, GRID_X_MIN + 28, x) *
              (1 - smoothstep(GRID_X_MAX - 28, GRID_X_MAX, x))

            for (let gi = 0; gi < GRID_YS.length; gi++) {
              const isCenter = gi === 2
              const halfThick = isCenter ? 2.25 : 1.5
              const dy = Math.abs(y - GRID_YS[gi])
              if (dy <= halfThick + 0.5) {
                const cov = clamp01(halfThick + 0.5 - dy) * endFade
                const col = isCenter ? COLOR_CENTER_LINE : COLOR_GRID
                ;[r, g, b] = blendOver(r, g, b, col[0], col[1], col[2], cov)
              }
            }
          }

          // 2. Bold matte charcoal vocal pitch-contour curve
          if (nearWave) {
            const wd = distToWave(x, y)
            if (wd <= WAVE_HALF_WIDTH + 0.5) {
              const cov = clamp01(WAVE_HALF_WIDTH + 0.5 - wd)
              ;[r, g, b] = blendOver(
                r,
                g,
                b,
                COLOR_CHARCOAL[0],
                COLOR_CHARCOAL[1],
                COLOR_CHARCOAL[2],
                cov,
              )
            }
          }

          // 3. Swiss International Red target-pitch / record node with crisp matte knockout ring
          if (nearRedDot) {
            const dd = Math.hypot(x - RED_DOT_X, y - RED_DOT_Y)
            if (dd <= RED_HALO_RADIUS + 0.5) {
              const haloCov = clamp01(RED_HALO_RADIUS + 0.5 - dd)
              ;[r, g, b] = blendOver(r, g, b, surfR, surfG, surfB, haloCov)
            }
            if (dd <= RED_DOT_RADIUS + 0.5) {
              const dotCov = clamp01(RED_DOT_RADIUS + 0.5 - dd)
              // Very subtle matte rim darkening on outer 3px of red circle for tactile Braun button feel
              const edgeT = smoothstep(RED_DOT_RADIUS - 3.5, RED_DOT_RADIUS, dd)
              const dotR = COLOR_SWISS_RED[0] + (COLOR_SWISS_RED_EDGE[0] - COLOR_SWISS_RED[0]) * edgeT
              const dotG = COLOR_SWISS_RED[1] + (COLOR_SWISS_RED_EDGE[1] - COLOR_SWISS_RED[1]) * edgeT
              const dotB = COLOR_SWISS_RED[2] + (COLOR_SWISS_RED_EDGE[2] - COLOR_SWISS_RED[2]) * edgeT
              ;[r, g, b] = blendOver(r, g, b, dotR, dotG, dotB, dotCov)
            }
          }

          // 4. Crisp 2.5px architectural perimeter hairline inside the squircle edge (macOS only)
          if (!fullBleed && sd > -3.0) {
            const borderCov = smoothstep(-3.0, -2.0, sd)
            ;[r, g, b] = blendOver(
              r,
              g,
              b,
              COLOR_BORDER[0],
              COLOR_BORDER[1],
              COLOR_BORDER[2],
              borderCov,
            )
          }

          accR += r * shapeAlpha
          accG += g * shapeAlpha
          accB += b * shapeAlpha
          accA += shapeAlpha
        }
      }

      const avgA = accA * invSamples
      if (avgA <= 0) continue

      const idx = rowBase + px * 4
      pixels[idx] = Math.round(accR / accA)
      pixels[idx + 1] = Math.round(accG / accA)
      pixels[idx + 2] = Math.round(accB / accA)
      pixels[idx + 3] = fullBleed ? 255 : Math.round(avgA * 255)
    }
  }

  return pixels
}

/**
 * Clean premultiplied-alpha box-filter downsample by an exact power-of-two factor.
 * Prevents dark-fringe edge halos at small Dock/Spotlight sizes (32px, 64px).
 */
function downsampleRGBA(src, srcSize, dstSize) {
  if (srcSize === dstSize) return src
  const factor = srcSize / dstSize
  if (!Number.isInteger(factor) || factor < 2) {
    throw new Error(`Unsupported downsample ratio: ${srcSize} -> ${dstSize}`)
  }

  const dst = new Uint8ClampedArray(dstSize * dstSize * 4)
  const invArea = 1 / (factor * factor)

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = dy * factor
    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = dx * factor
      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0

      for (let oy = 0; oy < factor; oy++) {
        const rowOffset = (sy0 + oy) * srcSize * 4
        for (let ox = 0; ox < factor; ox++) {
          const i = rowOffset + (sx0 + ox) * 4
          const a = src[i + 3] / 255
          sumR += src[i] * a
          sumG += src[i + 1] * a
          sumB += src[i + 2] * a
          sumA += a
        }
      }

      const outIdx = (dy * dstSize + dx) * 4
      if (sumA > 1e-6) {
        dst[outIdx] = Math.round(sumR / sumA)
        dst[outIdx + 1] = Math.round(sumG / sumA)
        dst[outIdx + 2] = Math.round(sumB / sumA)
        dst[outIdx + 3] = Math.round(sumA * invArea * 255)
      }
    }
  }

  return dst
}

// IEEE 802.3 CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  CRC_TABLE[n] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)

  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePngRGBA(pixels, width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression: deflate
  ihdr[11] = 0 // filter method: adaptive
  ihdr[12] = 0 // interlace: none

  // Build scanlines with Sub filter (filter byte = 1) for compact lossless compression
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const srcRow = y * stride
    const dstRow = y * (stride + 1)
    raw[dstRow] = 1 // Sub filter
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[srcRow + x - 4] : 0
      raw[dstRow + 1 + x] = (pixels[srcRow + x] - left) & 0xff
    }
  }

  const compressed = deflateSync(raw, { level: 9 })

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

function encodeIcns(entries) {
  const chunks = []
  let totalLength = 8 // 'icns' (4) + totalSize (4)

  for (const { osType, png } of entries) {
    if (osType.length !== 4) {
      throw new Error(`Invalid ICNS OSType: ${osType}`)
    }
    const header = Buffer.alloc(8)
    header.write(osType, 0, 4, 'ascii')
    header.writeUInt32BE(8 + png.length, 4)
    chunks.push(header, png)
    totalLength += 8 + png.length
  }

  const fileHeader = Buffer.alloc(8)
  fileHeader.write('icns', 0, 4, 'ascii')
  fileHeader.writeUInt32BE(totalLength, 4)

  return Buffer.concat([fileHeader, ...chunks], totalLength)
}

function resampleOpaqueRGBA(src, srcSize, dstSize) {
  if (srcSize === dstSize) return src
  const dst = new Uint8ClampedArray(dstSize * dstSize * 4)
  const scale = srcSize / dstSize

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = dy * scale
    const sy1 = (dy + 1) * scale
    const iy0 = Math.floor(sy0)
    const iy1 = Math.min(srcSize - 1, Math.floor(sy1 - 1e-9))

    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = dx * scale
      const sx1 = (dx + 1) * scale
      const ix0 = Math.floor(sx0)
      const ix1 = Math.min(srcSize - 1, Math.floor(sx1 - 1e-9))

      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumW = 0

      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0)
        const rowOff = sy * srcSize * 4
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0)
          const w = wx * wy
          const i = rowOff + sx * 4
          sumR += src[i] * w
          sumG += src[i + 1] * w
          sumB += src[i + 2] * w
          sumW += w
        }
      }

      const outIdx = (dy * dstSize + dx) * 4
      if (sumW > 1e-9) {
        dst[outIdx] = Math.round(sumR / sumW)
        dst[outIdx + 1] = Math.round(sumG / sumW)
        dst[outIdx + 2] = Math.round(sumB / sumW)
      }
      dst[outIdx + 3] = 255
    }
  }

  return dst
}

function main() {
  const t0 = Date.now()
  mkdirSync(BUILD_DIR, { recursive: true })
  mkdirSync(PUBLIC_DIR, { recursive: true })

  // 1. macOS squircle icon.png + 8-chunk icon.icns
  const rgba1024 = renderMasterIcon(false)
  const pngBySize = new Map()
  const sizes = [1024, 512, 256, 128, 64, 32]
  for (const size of sizes) {
    const rgba = downsampleRGBA(rgba1024, SIZE, size)
    pngBySize.set(size, encodePngRGBA(rgba, size, size))
  }

  const iconPngPath = resolve(BUILD_DIR, 'icon.png')
  writeFileSync(iconPngPath, pngBySize.get(1024))

  // All 8 Apple PNG ICNS chunks covering 16@2x through 512@2x
  const icnsEntries = [
    { osType: 'ic11', png: pngBySize.get(32) }, // 16x16@2x
    { osType: 'ic12', png: pngBySize.get(64) }, // 32x32@2x
    { osType: 'ic07', png: pngBySize.get(128) }, // 128x128
    { osType: 'ic08', png: pngBySize.get(256) }, // 256x256
    { osType: 'ic13', png: pngBySize.get(256) }, // 128x128@2x
    { osType: 'ic09', png: pngBySize.get(512) }, // 512x512
    { osType: 'ic14', png: pngBySize.get(512) }, // 256x256@2x
    { osType: 'ic10', png: pngBySize.get(1024) }, // 512x512@2x
  ]

  const icnsBuf = encodeIcns(icnsEntries)
  const iconIcnsPath = resolve(BUILD_DIR, 'icon.icns')
  writeFileSync(iconIcnsPath, icnsBuf)

  // 2. Opaque full-bleed iPadOS & PWA icons (100% opaque so iPadOS never fills transparent corners black)
  const fullBleed1024 = renderMasterIcon(true)
  const pwaTargets = [
    { name: 'apple-touch-icon.png', dim: 180 },
    { name: 'icon-192.png', dim: 192 },
    { name: 'icon-512.png', dim: 512 },
  ]
  for (const { name, dim } of pwaTargets) {
    const rgba = resampleOpaqueRGBA(fullBleed1024, SIZE, dim)
    writeFileSync(resolve(PUBLIC_DIR, name), encodePngRGBA(rgba, dim, dim))
  }

  const elapsed = Date.now() - t0
  console.log(
    `[generate-icon] Generated build/icon.png (${pngBySize.get(1024).length} bytes), build/icon.icns (${icnsBuf.length} bytes, 8 PNG chunks), and opaque iPad/PWA icons (180, 192, 512) in ${elapsed}ms.`,
  )
}

main()
