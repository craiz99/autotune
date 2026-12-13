import { clamp, midiToHz } from '../shared/musicTheory'

export type VowelId = 'a' | 'o' | 'i'

export interface FormantSpec {
  freqHz: number
  bwHz: number
}

export const VOWEL_FORMANTS: Record<VowelId, readonly [FormantSpec, FormantSpec, FormantSpec]> = {
  a: [
    { freqHz: 700, bwHz: 90 },
    { freqHz: 1200, bwHz: 110 },
    { freqHz: 2600, bwHz: 170 },
  ],
  o: [
    { freqHz: 450, bwHz: 75 },
    { freqHz: 850, bwHz: 100 },
    { freqHz: 2400, bwHz: 160 },
  ],
  i: [
    { freqHz: 300, bwHz: 60 },
    { freqHz: 2250, bwHz: 120 },
    { freqHz: 3000, bwHz: 180 },
  ],
}

interface ResonatorState {
  b0: number
  a1: number
  a2: number
  y1: number
  y2: number
}

function createResonator(freqHz: number, bwHz: number, sampleRate: number): ResonatorState {
  const f = clamp(freqHz, 60, sampleRate * 0.45)
  const bw = clamp(bwHz, 20, sampleRate * 0.2)
  const r = Math.exp((-Math.PI * bw) / sampleRate)
  const w0 = (2 * Math.PI * f) / sampleRate
  const a1 = -2 * r * Math.cos(w0)
  const a2 = r * r
  // Normalize peak gain at w0 to unity: |1 + a1*e^{-jw0} + a2*e^{-2jw0}| = (1 - r) * sqrt(1 + r^2 - 2r cos(2 w0))
  const b0 = (1 - r) * Math.sqrt(Math.max(1e-6, 1 + r * r - 2 * r * Math.cos(2 * w0)))
  return { b0, a1, a2, y1: 0, y2: 0 }
}

function stepResonator(state: ResonatorState, x: number): number {
  const y = state.b0 * x - state.a1 * state.y1 - state.a2 * state.y2
  state.y2 = state.y1
  state.y1 = y
  return y
}

export interface FormantVocalOptions {
  durationSec: number
  sampleRate: number
  /** Instantaneous F0 in Hz at time t (seconds) */
  f0AtSec: (tSec: number) => number
  /** Vowel or time-varying vowel selector */
  vowel?: VowelId | ((tSec: number) => VowelId)
  /** Peak/target output amplitude (default 0.45) */
  amplitude?: number
  /** Attack fade in seconds (default 0.015) */
  attackSec?: number
  /** Release fade in seconds (default 0.020) */
  releaseSec?: number
  /** Optional subtle breath air level (default 0) */
  breathLevel?: number
  /** Optional deterministic noise seed */
  seed?: number
}

function createPrng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Precompute k^{-1.5} weights for harmonics up to 512
const MAX_HARMONICS = 512
const HARMONIC_WEIGHTS = new Float64Array(MAX_HARMONICS + 1)
for (let k = 1; k <= MAX_HARMONICS; k++) {
  HARMONIC_WEIGHTS[k] = Math.pow(k, -1.5)
}

/**
 * Band-limited continuous-phase formant vocal synthesizer.
 * Generates glottal harmonic sum: sum_{k: k*f0 < 0.45*fs} k^{-1.5} * sin(k * phi(t))
 * passed through 3 cascaded 2-pole formant resonators (F1, F2, F3) with zero aliasing.
 */
export function synthesizeFormantVocal(options: FormantVocalOptions): Float32Array {
  const {
    durationSec,
    sampleRate,
    f0AtSec,
    vowel = 'a',
    amplitude = 0.45,
    attackSec = 0.015,
    releaseSec = 0.02,
    breathLevel = 0,
    seed = 0x51a7c3,
  } = options

  const numSamples = Math.max(0, Math.round(durationSec * sampleRate))
  const out = new Float32Array(numSamples)
  if (numSamples === 0) return out

  const getVowel = typeof vowel === 'function' ? vowel : () => vowel
  const initialSpecs = VOWEL_FORMANTS[getVowel(0)]
  const resonators: [ResonatorState, ResonatorState, ResonatorState] = [
    createResonator(initialSpecs[0].freqHz, initialSpecs[0].bwHz, sampleRate),
    createResonator(initialSpecs[1].freqHz, initialSpecs[1].bwHz, sampleRate),
    createResonator(initialSpecs[2].freqHz, initialSpecs[2].bwHz, sampleRate),
  ]

  // Smoothly interpolate formant targets if vowel changes over time
  const curF = [initialSpecs[0].freqHz, initialSpecs[1].freqHz, initialSpecs[2].freqHz]
  const curBw = [initialSpecs[0].bwHz, initialSpecs[1].bwHz, initialSpecs[2].bwHz]
  const isDynamicVowel = typeof vowel === 'function'
  const formantUpdateStep = Math.max(1, Math.round(sampleRate * 0.004))
  const formantSmooth = 1 - Math.exp(-0.004 / 0.035)

  const nyquistLimit = 0.45 * sampleRate
  const twoPiOverFs = (2 * Math.PI) / sampleRate
  const rand = createPrng(seed)

  let phi = 0
  let breathHpPrev = 0
  let peak = 0

  for (let n = 0; n < numSamples; n++) {
    const t = n / sampleRate

    if (isDynamicVowel && n > 0 && n % formantUpdateStep === 0) {
      const specs = VOWEL_FORMANTS[getVowel(t)]
      for (let rIdx = 0; rIdx < 3; rIdx++) {
        curF[rIdx] += formantSmooth * (specs[rIdx].freqHz - curF[rIdx])
        curBw[rIdx] += formantSmooth * (specs[rIdx].bwHz - curBw[rIdx])
        const next = createResonator(curF[rIdx], curBw[rIdx], sampleRate)
        resonators[rIdx].b0 = next.b0
        resonators[rIdx].a1 = next.a1
        resonators[rIdx].a2 = next.a2
      }
    }

    const f0 = clamp(f0AtSec(t), 45, nyquistLimit * 0.9)
    phi += twoPiOverFs * f0
    if (phi > 2 * Math.PI) {
      phi -= 2 * Math.PI * Math.floor(phi / (2 * Math.PI))
    }

    const maxK = Math.min(MAX_HARMONICS, Math.floor(nyquistLimit / f0))

    // Fast exact Chebyshev recurrence for sin(k * phi)
    const cosPhi = Math.cos(phi)
    const twoCosPhi = 2 * cosPhi
    let sPrev2 = 0 // sin(0)
    let sPrev1 = Math.sin(phi) // sin(1 * phi)
    let glottal = sPrev1 * HARMONIC_WEIGHTS[1]

    for (let k = 2; k <= maxK; k++) {
      const sCurr = twoCosPhi * sPrev1 - sPrev2
      glottal += sCurr * HARMONIC_WEIGHTS[k]
      sPrev2 = sPrev1
      sPrev1 = sCurr
    }

    if (breathLevel > 0) {
      const wn = rand() * 2 - 1
      const hp = wn - breathHpPrev
      breathHpPrev = wn
      glottal += breathLevel * hp
    }

    // Cascade 3 formant resonators
    let y = stepResonator(resonators[0], glottal)
    y = stepResonator(resonators[1], y)
    y = stepResonator(resonators[2], y)

    // Smooth amplitude envelope
    let env = 1
    if (attackSec > 0 && t < attackSec) {
      env *= 0.5 * (1 - Math.cos((Math.PI * t) / attackSec))
    }
    const rem = durationSec - t
    if (releaseSec > 0 && rem < releaseSec) {
      env *= 0.5 * (1 - Math.cos((Math.PI * Math.max(0, rem)) / releaseSec))
    }

    const sample = y * env
    out[n] = sample
    const absVal = Math.abs(sample)
    if (absVal > peak) peak = absVal
  }

  if (peak > 1e-8) {
    const scale = amplitude / peak
    for (let n = 0; n < numSamples; n++) {
      out[n] *= scale
    }
  }

  return out
}

export interface DemoSessionData {
  vocalChannels: Float32Array[]
  padChannels: Float32Array[]
  sampleRate: number
  bpm: number
}

/**
 * Generates a musical 4-note C Major demo take (96 BPM) for immediate auditioning:
 * - Lead Vocal: E4 (-28c, /a/) -> G4 (+25c, /o/) -> A4 (-30c, /i/) -> G4 (+18c, /a/ held 1.5s straight)
 * - Backing Pad: Warm detuned stereo C Major -> F Major -> C Major pad
 */
export function generateDemoSession(sampleRate = 48000): DemoSessionData {
  const bpm = 96
  const beatSec = 60 / bpm // 0.625s per beat
  const totalSec = 8 * beatSec // 5.0 seconds (2 full bars of 4/4)
  const numSamples = Math.round(totalSec * sampleRate)

  const vocal = new Float32Array(numSamples)

  interface DemoNote {
    startSec: number
    durSec: number
    midi: number
    driftCents: number
    vowel: VowelId
  }

  // 4-note C Major phrase with subtle ±18..30c pitch drift + 1.5s straight held final note
  const notes: DemoNote[] = [
    { startSec: 0.25, durSec: 0.72, midi: 64, driftCents: -28, vowel: 'a' }, // E4
    { startSec: 1.05, durSec: 0.72, midi: 67, driftCents: +25, vowel: 'o' }, // G4
    { startSec: 1.85, durSec: 0.72, midi: 69, driftCents: -30, vowel: 'i' }, // A4
    { startSec: 2.68, durSec: 1.55, midi: 67, driftCents: +22, vowel: 'a' }, // G4 straight held 1.55s
  ]

  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]
    const seg = synthesizeFormantVocal({
      durationSec: note.durSec,
      sampleRate,
      f0AtSec: (t) => {
        // Gentle human pitch drift curve around the off-pitch center
        const slowDrift =
          i === 3
            ? note.driftCents // straight held final note for added vibrato showcase
            : note.driftCents + 6 * Math.sin(2 * Math.PI * 0.9 * t)
        return midiToHz(note.midi + slowDrift / 100)
      },
      vowel: note.vowel,
      amplitude: 0.48,
      attackSec: 0.025,
      releaseSec: 0.04,
      breathLevel: 0.012,
      seed: 0x100 + i * 37,
    })

    const offset = Math.round(note.startSec * sampleRate)
    for (let n = 0; n < seg.length && offset + n < numSamples; n++) {
      vocal[offset + n] += seg[n]
    }
  }

  // Warm stereo C Major -> F Major -> C Major backing pad
  const padL = new Float32Array(numSamples)
  const padR = new Float32Array(numSamples)

  // Chord progression: Bar 1 = Cmaj7 (C3, G3, B3, E4), Beats 5-6 = Fmaj7 (F2, C3, A3, E4), Beats 7-8 = Cmaj9 (C3, G3, D4, E4)
  const padChords: ReadonlyArray<{ startSec: number; endSec: number; midis: readonly number[] }> = [
    { startSec: 0.0, endSec: 2.5, midis: [48, 55, 59, 64] },
    { startSec: 2.5, endSec: 3.75, midis: [41, 48, 57, 64] },
    { startSec: 3.75, endSec: totalSec, midis: [48, 55, 62, 64] },
  ]

  const crossfadeSec = 0.12
  for (const chord of padChords) {
    const startIdx = Math.max(0, Math.round((chord.startSec - crossfadeSec * 0.5) * sampleRate))
    const endIdx = Math.min(numSamples, Math.round((chord.endSec + crossfadeSec * 0.5) * sampleRate))
    const len = endIdx - startIdx
    if (len <= 0) continue

    const freqs = chord.midis.map((m) => midiToHz(m))
    const phasesL = new Float64Array(freqs.length)
    const phasesR = new Float64Array(freqs.length)
    const twoPiOverFs = (2 * Math.PI) / sampleRate

    for (let i = 0; i < len; i++) {
      const globalIdx = startIdx + i
      const tGlobal = globalIdx / sampleRate
      let env = 1
      const inDist = tGlobal - chord.startSec
      const outDist = chord.endSec - tGlobal
      if (inDist < crossfadeSec) {
        env *= 0.5 * (1 - Math.cos(Math.PI * clamp((inDist + crossfadeSec * 0.5) / (crossfadeSec * 1.5), 0, 1)))
      }
      if (outDist < crossfadeSec) {
        env *= 0.5 * (1 - Math.cos(Math.PI * clamp((outDist + crossfadeSec * 0.5) / (crossfadeSec * 1.5), 0, 1)))
      }

      let sumL = 0
      let sumR = 0
      for (let v = 0; v < freqs.length; v++) {
        // Subtle stereo chorus detune (±0.18%)
        const detune = (v % 2 === 0 ? 1 : -1) * 0.0018
        phasesL[v] += twoPiOverFs * freqs[v] * (1 + detune)
        phasesR[v] += twoPiOverFs * freqs[v] * (1 - detune)
        // Warm fundamental + gentle 2nd & 3rd harmonics
        sumL +=
          Math.sin(phasesL[v]) +
          0.22 * Math.sin(2 * phasesL[v]) +
          0.06 * Math.sin(3 * phasesL[v])
        sumR +=
          Math.sin(phasesR[v]) +
          0.22 * Math.sin(2 * phasesR[v]) +
          0.06 * Math.sin(3 * phasesR[v])
      }

      const norm = 0.065 * env
      padL[globalIdx] += sumL * norm
      padR[globalIdx] += sumR * norm
    }
  }

  // Smooth master fade-in/out on pad
  const padFade = Math.round(0.18 * sampleRate)
  for (let i = 0; i < padFade && i < numSamples; i++) {
    const w = 0.5 * (1 - Math.cos((Math.PI * i) / padFade))
    padL[i] *= w
    padR[i] *= w
    const endI = numSamples - 1 - i
    padL[endI] *= w
    padR[endI] *= w
  }

  return {
    vocalChannels: [vocal],
    padChannels: [padL, padR],
    sampleRate,
    bpm,
  }
}
