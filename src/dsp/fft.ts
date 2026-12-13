/**
 * Iterative in-place radix-2 Cooley-Tukey FFT with cached bit-reversal and twiddle tables.
 * Pure TypeScript, zero DOM/WebAudio dependencies.
 */

interface FftPlan {
  size: number
  bitRev: Uint32Array
  cos: Float64Array
  sin: Float64Array
}

const PLAN_CACHE = new Map<number, FftPlan>()

const MAX_FFT_SIZE = 1 << 24

export function nextPow2(n: number): number {
  if (!Number.isFinite(n) || n <= 1) return 1
  if (n > MAX_FFT_SIZE) {
    throw new RangeError(`Requested FFT size ${n} exceeds maximum supported size ${MAX_FFT_SIZE}`)
  }
  let p = 1
  while (p < n) {
    p *= 2
  }
  return p
}

function getPlan(size: number): FftPlan {
  const existing = PLAN_CACHE.get(size)
  if (existing) return existing

  if (!Number.isInteger(size) || size <= 0 || size > MAX_FFT_SIZE || (size & (size - 1)) !== 0) {
    throw new RangeError(`FFT size must be a power of 2 in [1, ${MAX_FFT_SIZE}], got ${size}`)
  }

  const levels = Math.round(Math.log2(size))
  const bitRev = new Uint32Array(size)
  for (let i = 0; i < size; i++) {
    let x = i
    let rev = 0
    for (let b = 0; b < levels; b++) {
      rev = (rev << 1) | (x & 1)
      x >>= 1
    }
    bitRev[i] = rev
  }

  const half = size >>> 1
  const cos = new Float64Array(half)
  const sin = new Float64Array(half)
  const twoPiOverN = (2 * Math.PI) / size
  for (let i = 0; i < half; i++) {
    const angle = twoPiOverN * i
    cos[i] = Math.cos(angle)
    sin[i] = Math.sin(angle)
  }

  const plan: FftPlan = { size, bitRev, cos, sin }
  PLAN_CACHE.set(size, plan)
  return plan
}

/**
 * In-place forward radix-2 Cooley-Tukey complex FFT.
 * Computes X[k] = sum_{n=0}^{N-1} x[n] * exp(-i * 2 * pi * k * n / N).
 */
export function fftComplex(re: Float64Array, im: Float64Array): void {
  const n = re.length
  if (im.length !== n) {
    throw new Error(`FFT real/imag length mismatch: ${n} vs ${im.length}`)
  }
  if (n <= 1) return

  const plan = getPlan(n)
  const bitRev = plan.bitRev
  const cosTable = plan.cos
  const sinTable = plan.sin

  for (let i = 0; i < n; i++) {
    const j = bitRev[i]
    if (j > i) {
      const tr = re[i]
      re[i] = re[j]
      re[j] = tr
      const ti = im[i]
      im[i] = im[j]
      im[j] = ti
    }
  }

  // Stage 1: size = 2 (wr = 1, wi = 0, zero multiplications)
  for (let i = 0; i < n; i += 2) {
    const i1 = i + 1
    const r0 = re[i]
    const im0 = im[i]
    const r1 = re[i1]
    const im1 = im[i1]
    re[i] = r0 + r1
    im[i] = im0 + im1
    re[i1] = r0 - r1
    im[i1] = im0 - im1
  }

  // Stage 2: size = 4 (twiddles: 1 and -i, zero multiplications)
  if (n >= 4) {
    for (let i = 0; i < n; i += 4) {
      const i1 = i + 1
      const i2 = i + 2
      const i3 = i + 3

      const r0 = re[i]
      const im0 = im[i]
      const r2 = re[i2]
      const im2 = im[i2]
      re[i] = r0 + r2
      im[i] = im0 + im2
      re[i2] = r0 - r2
      im[i2] = im0 - im2

      // (r3 + i*im3) * (-i) = im3 - i*r3
      const r1 = re[i1]
      const im1 = im[i1]
      const tpre = im[i3]
      const tpim = -re[i3]
      re[i1] = r1 + tpre
      im[i1] = im1 + tpim
      re[i3] = r1 - tpre
      im[i3] = im1 - tpim
    }
  }

  for (let size = 8; size <= n; size *= 2) {
    const halfSize = size >>> 1
    const tableStep = n / size
    for (let i = 0; i < n; i += size) {
      let k = 0
      const end = i + halfSize
      for (let j = i; j < end; j++) {
        const l = j + halfSize
        const wr = cosTable[k]
        const wi = -sinTable[k]
        const rl = re[l]
        const il = im[l]
        const tpre = rl * wr - il * wi
        const tpim = rl * wi + il * wr
        re[l] = re[j] - tpre
        im[l] = im[j] - tpim
        re[j] += tpre
        im[j] += tpim
        k += tableStep
      }
    }
  }
}

/**
 * In-place inverse radix-2 Cooley-Tukey complex FFT.
 * Computes x[n] = (1/N) * sum_{k=0}^{N-1} X[k] * exp(+i * 2 * pi * k * n / N).
 */
export function ifftComplex(re: Float64Array, im: Float64Array): void {
  const n = re.length
  if (im.length !== n) {
    throw new Error(`IFFT real/imag length mismatch: ${n} vs ${im.length}`)
  }
  if (n <= 1) return

  for (let i = 0; i < n; i++) {
    im[i] = -im[i]
  }
  fftComplex(re, im)
  const invN = 1 / n
  for (let i = 0; i < n; i++) {
    re[i] *= invN
    im[i] = -im[i] * invN
  }
}

/**
 * Forward FFT of a real-valued array, zero-padded to reOut.length (must be power of 2).
 */
export function fftReal(
  input: Float32Array | Float64Array,
  reOut: Float64Array,
  imOut: Float64Array,
): void {
  const n = reOut.length
  const copyLen = Math.min(input.length, n)
  for (let i = 0; i < copyLen; i++) {
    reOut[i] = input[i]
  }
  for (let i = copyLen; i < n; i++) {
    reOut[i] = 0
  }
  imOut.fill(0)
  fftComplex(reOut, imOut)
}

/**
 * Inverse FFT of a conjugate-symmetric spectrum (length N, power of 2 >= 4)
 * into a real output array of length N, using a single N/2-point complex IFFT.
 * Caller provides reusable scratch buffers zRe, zIm of length N/2 for zero allocation.
 */
export function ifftRealHermitian(
  specRe: Float64Array,
  specIm: Float64Array,
  zRe: Float64Array,
  zIm: Float64Array,
  realOut: Float64Array,
): void {
  const n = specRe.length
  const m = n >>> 1
  const plan = getPlan(n)
  const cosTable = plan.cos
  const sinTable = plan.sin

  for (let k = 0; k < m; k++) {
    const mk = m - k
    const xr = specRe[k]
    const xi = specIm[k]
    const yr = specRe[mk]
    const yi = -specIm[mk]

    const er = 0.5 * (xr + yr)
    const ei = 0.5 * (xi + yi)
    const dr = 0.5 * (xr - yr)
    const di = 0.5 * (xi - yi)

    const c = cosTable[k]
    const s = sinTable[k]
    const or = dr * c - di * s
    const oi = dr * s + di * c

    zRe[k] = er - oi
    zIm[k] = ei + or
  }

  ifftComplex(zRe, zIm)

  for (let i = 0; i < m; i++) {
    const idx = i << 1
    realOut[idx] = zRe[i]
    realOut[idx + 1] = zIm[i]
  }
}

