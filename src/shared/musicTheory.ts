import type {
  EffectivePitchParams,
  NoteClass,
  NoteTargetOverride,
  PitchPresetId,
  PitchSettings,
  Project,
  ScaleId,
  Track,
  TunerIntonationStatus,
  TunerScaleMode,
} from './types'

export interface PitchPresetDefinition {
  id: PitchPresetId
  label: string
  patch: Pick<PitchSettings, 'strength' | 'glideMs' | 'vibratoPreserve'> &
    Partial<Pick<PitchSettings, 'addVibratoDepthCents'>>
}

export const PITCH_PRESETS: readonly PitchPresetDefinition[] = [
  {
    id: 'subtle',
    label: 'SUBTLE',
    patch: { strength: 0.35, glideMs: 140, vibratoPreserve: 0.85 },
  },
  {
    id: 'natural',
    label: 'NATURAL',
    patch: { strength: 0.6, glideMs: 80, vibratoPreserve: 0.7 },
  },
  {
    id: 'hard',
    label: 'HARD',
    patch: { strength: 1.0, glideMs: 0, vibratoPreserve: 0, addVibratoDepthCents: 0 },
  },
] as const

export function getActivePitchPreset(
  pitch: Pick<PitchSettings, 'strength' | 'glideMs' | 'vibratoPreserve' | 'addVibratoDepthCents'>,
): PitchPresetId | null {
  for (const preset of PITCH_PRESETS) {
    const p = preset.patch
    if (
      Math.abs(pitch.strength - p.strength) <= 0.005 &&
      Math.abs(pitch.glideMs - p.glideMs) <= 0.5 &&
      Math.abs(pitch.vibratoPreserve - p.vibratoPreserve) <= 0.005 &&
      (p.addVibratoDepthCents === undefined ||
        Math.abs(pitch.addVibratoDepthCents - p.addVibratoDepthCents) <= 0.5)
    ) {
      return preset.id
    }
  }
  return null
}

export const NOTE_NAMES: readonly string[] = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
] as const

export interface ScaleDefinition {
  id: ScaleId
  label: string
  intervals: readonly number[]
}

export const SCALE_DEFINITIONS: readonly ScaleDefinition[] = [
  { id: 'major', label: 'Major', intervals: [0, 2, 4, 5, 7, 9, 11] },
  { id: 'naturalMinor', label: 'Natural Minor', intervals: [0, 2, 3, 5, 7, 8, 10] },
  { id: 'harmonicMinor', label: 'Harmonic Minor', intervals: [0, 2, 3, 5, 7, 8, 11] },
  { id: 'dorian', label: 'Dorian', intervals: [0, 2, 3, 5, 7, 9, 10] },
  { id: 'mixolydian', label: 'Mixolydian', intervals: [0, 2, 4, 5, 7, 9, 10] },
  { id: 'majorPentatonic', label: 'Major Pentatonic', intervals: [0, 2, 4, 7, 9] },
  { id: 'minorPentatonic', label: 'Minor Pentatonic', intervals: [0, 3, 5, 7, 10] },
] as const

const SCALE_MAP: Record<ScaleId, readonly number[]> = Object.fromEntries(
  SCALE_DEFINITIONS.map((s) => [s.id, s.intervals]),
) as Record<ScaleId, readonly number[]>

export function getScaleLabel(scaleId: ScaleId): string {
  return SCALE_DEFINITIONS.find((s) => s.id === scaleId)?.label ?? 'Major'
}

export function buildScaleMask(rootKey: NoteClass, scaleId: ScaleId): boolean[] {
  const mask = new Array<boolean>(12).fill(false)
  const intervals = SCALE_MAP[scaleId] ?? SCALE_MAP.major
  for (const interval of intervals) {
    mask[((rootKey + interval) % 12 + 12) % 12] = true
  }
  return mask
}

export function ensureNonEmptyMask(mask: readonly boolean[] | undefined): boolean[] {
  if (!mask || mask.length !== 12) {
    return new Array<boolean>(12).fill(true)
  }
  const copy = mask.map(Boolean)
  if (!copy.some(Boolean)) {
    return new Array<boolean>(12).fill(true)
  }
  return copy
}

export function getEffectiveNoteMask(
  projectKey: NoteClass,
  projectScale: ScaleId,
  pitch: PitchSettings,
): boolean[] {
  if (pitch.mode === 'chromatic') {
    return new Array<boolean>(12).fill(true)
  }
  if (pitch.mode === 'custom') {
    return ensureNonEmptyMask(pitch.customNotes)
  }
  const key = pitch.useProjectKey ? projectKey : pitch.overrideKey
  const scale = pitch.useProjectKey ? projectScale : pitch.overrideScale
  return buildScaleMask(key, scale)
}

export function canonicalizeNoteOverrides(
  raw: readonly NoteTargetOverride[] | undefined,
): NoteTargetOverride[] {
  if (!raw || raw.length === 0) return []
  const cleaned: NoteTargetOverride[] = []
  for (const ov of raw) {
    if (
      !Number.isFinite(ov.startSec) ||
      !Number.isFinite(ov.endSec) ||
      !Number.isFinite(ov.targetMidi)
    ) {
      continue
    }
    const startSec = Math.max(0, Math.round(ov.startSec * 1000) / 1000)
    const endSec = Math.max(startSec, Math.round(ov.endSec * 1000) / 1000)
    if (endSec <= startSec) continue
    cleaned.push({
      startSec,
      endSec,
      targetMidi: Math.round(clamp(ov.targetMidi, 24, 108)),
    })
  }
  cleaned.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  // Deduplicate/prevent overlaps defensively
  const nonOverlapping: NoteTargetOverride[] = []
  for (const ov of cleaned) {
    const prev = nonOverlapping[nonOverlapping.length - 1]
    if (prev && ov.startSec < prev.endSec) {
      nonOverlapping[nonOverlapping.length - 1] = ov
    } else {
      nonOverlapping.push(ov)
    }
  }
  return nonOverlapping
}

export function getEffectivePitchParams(
  project: Pick<Project, 'projectKey' | 'projectScale'>,
  track: Pick<Track, 'pitch' | 'noteOverrides'>,
  assetId?: string,
): EffectivePitchParams {
  const p = track.pitch
  const rawOverrides = assetId ? track.noteOverrides?.[assetId] : undefined
  return {
    enabled: p.enabled,
    bypassed: p.bypassed,
    noteMask: getEffectiveNoteMask(project.projectKey, project.projectScale, p),
    strength: clamp(p.strength, 0, 1),
    glideMs: clamp(p.glideMs, 0, 300),
    vibratoPreserve: clamp(p.vibratoPreserve, 0, 1),
    addVibratoDepthCents: clamp(p.addVibratoDepthCents, 0, 80),
    addVibratoRateHz: clamp(p.addVibratoRateHz, 4.0, 7.5),
    addVibratoOnsetMs: clamp(p.addVibratoOnsetMs, 0, 500),
    noteOverrides: canonicalizeNoteOverrides(rawOverrides),
  }
}

export function isPitchProcessingActive(params: EffectivePitchParams): boolean {
  if (!params.enabled || params.bypassed) return false
  const hasOverrides = (params.noteOverrides?.length ?? 0) > 0
  return params.strength > 0 || params.addVibratoDepthCents > 0 || hasOverrides
}

export function isDryPitchHash(hash: string): boolean {
  return hash === 'dry' || hash.startsWith('dry:')
}

export function hashPitchSettings(params: EffectivePitchParams): string {
  const maskBits = params.noteMask.map((b) => (b ? '1' : '0')).join('')
  const overrides = canonicalizeNoteOverrides(params.noteOverrides)
  const ovPart =
    overrides.length > 0
      ? overrides
          .map((o) => `${Math.round(o.startSec * 1000)}-${Math.round(o.endSec * 1000)}=${o.targetMidi}`)
          .join(',')
      : ''
  if (!isPitchProcessingActive(params)) {
    return ovPart ? `dry:${maskBits}:${ovPart}` : `dry:${maskBits}`
  }
  return [
    maskBits,
    Math.round(params.strength * 1000),
    Math.round(params.glideMs * 10),
    Math.round(params.vibratoPreserve * 1000),
    Math.round(params.addVibratoDepthCents * 10),
    Math.round(params.addVibratoRateHz * 100),
    Math.round(params.addVibratoOnsetMs),
    ovPart,
  ].join(':')
}

export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

export function hzToMidi(hz: number): number {
  if (!Number.isFinite(hz) || hz <= 0) return Number.NaN
  return 69 + 12 * Math.log2(hz / 440)
}

export function midiToNoteName(midi: number): string {
  if (!Number.isFinite(midi)) return '--'
  const rounded = Math.round(midi)
  const noteClass = ((rounded % 12) + 12) % 12
  const octave = Math.floor(rounded / 12) - 1
  return `${NOTE_NAMES[noteClass]}${octave}`
}

/**
 * Find the nearest allowed integer MIDI note to `midi`, with optional ±hysteresisCents
 * bias toward `prevTargetMidi` to prevent boundary chatter when singing near a midpoint.
 */
export function findNearestAllowedMidi(
  midi: number,
  rawMask: readonly boolean[],
  prevTargetMidi: number | null = null,
  hysteresisCents = 15,
): number {
  const mask = ensureNonEmptyMask(rawMask)
  const center = Math.round(midi)
  let bestNote = center
  let bestDist = Number.POSITIVE_INFINITY

  // Search ±12 semitones around rounded MIDI (guaranteed to find an allowed note since mask is non-empty)
  for (let delta = -12; delta <= 12; delta++) {
    const candidate = center + delta
    const pc = ((candidate % 12) + 12) % 12
    if (!mask[pc]) continue
    const dist = Math.abs(candidate - midi)
    if (dist < bestDist - 1e-9) {
      bestDist = dist
      bestNote = candidate
    }
  }

  if (prevTargetMidi !== null && Number.isFinite(prevTargetMidi)) {
    const prevPc = ((Math.round(prevTargetMidi) % 12) + 12) % 12
    if (mask[prevPc]) {
      const prevDist = Math.abs(prevTargetMidi - midi)
      const hysteresisSt = hysteresisCents / 100
      if (bestDist >= prevDist - hysteresisSt) {
        return prevTargetMidi
      }
    }
  }

  return bestNote
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

export const TUNER_REF_A4_MIN_HZ = 432
export const TUNER_REF_A4_MAX_HZ = 448
export const TUNER_DEFAULT_REF_A4_HZ = 440
export const TUNER_IN_TUNE_CENTS = 8

export interface TunerEvaluationOptions {
  refA4Hz?: number
  scaleMode: TunerScaleMode
  projectKey: NoteClass
  projectScale: ScaleId
  prevTargetMidi?: number | null
  inTuneThresholdCents?: number
}

export interface TunerEvaluation {
  hz: number
  midi: number
  targetMidi: number
  targetNoteName: string
  noteLetter: string
  octave: number
  chromaticMidi: number
  chromaticNoteName: string
  cents: number
  status: TunerIntonationStatus
  inProjectKey: boolean
}

export function clampTunerRefA4Hz(refA4Hz: number): number {
  if (!Number.isFinite(refA4Hz)) return TUNER_DEFAULT_REF_A4_HZ
  return Math.round(clamp(refA4Hz, TUNER_REF_A4_MIN_HZ, TUNER_REF_A4_MAX_HZ))
}

export function hzToMidiWithRef(hz: number, refA4Hz = TUNER_DEFAULT_REF_A4_HZ): number {
  if (!Number.isFinite(hz) || hz <= 0) return Number.NaN
  const safeRef =
    Number.isFinite(refA4Hz) && refA4Hz > 0
      ? clamp(refA4Hz, TUNER_REF_A4_MIN_HZ, TUNER_REF_A4_MAX_HZ)
      : TUNER_DEFAULT_REF_A4_HZ
  return 69 + 12 * Math.log2(hz / safeRef)
}

export function resolveTunerTargetMidi(
  midi: number,
  scaleMode: TunerScaleMode,
  scaleMask: readonly boolean[],
  prevTargetMidi: number | null = null,
): number {
  return scaleMode === 'key'
    ? findNearestAllowedMidi(midi, scaleMask, prevTargetMidi, 12)
    : Math.round(midi)
}

export interface TunerTraceSampleInput {
  ts: number
  hz: number
  voiced: boolean
}

export interface ResolvedTunerTracePoint {
  ts: number
  hz: number
  midi: number
  targetMidi: number
  cents: number
  status: TunerIntonationStatus
  voiced: boolean
  connectedToPrev: boolean
}

export function resolveTunerTraceSeries(
  samples: readonly TunerTraceSampleInput[],
  options: Omit<TunerEvaluationOptions, 'prevTargetMidi'>,
): ResolvedTunerTracePoint[] {
  const refA4 = options.refA4Hz ?? TUNER_DEFAULT_REF_A4_HZ
  const threshold = options.inTuneThresholdCents ?? TUNER_IN_TUNE_CENTS
  const scaleMask = buildScaleMask(options.projectKey, options.projectScale)

  const resolved: ResolvedTunerTracePoint[] = []
  let prevTargetMidi: number | null = null
  let prevMidi = Number.NaN

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    if (!s.voiced || !Number.isFinite(s.hz) || s.hz <= 0) {
      prevTargetMidi = null
      prevMidi = Number.NaN
      resolved.push({
        ts: s.ts,
        hz: 0,
        midi: Number.NaN,
        targetMidi: Number.NaN,
        cents: 0,
        status: 'in-tune',
        voiced: false,
        connectedToPrev: false,
      })
      continue
    }

    const midi = hzToMidiWithRef(s.hz, refA4)
    if (!Number.isFinite(midi)) {
      prevTargetMidi = null
      prevMidi = Number.NaN
      resolved.push({
        ts: s.ts,
        hz: 0,
        midi: Number.NaN,
        targetMidi: Number.NaN,
        cents: 0,
        status: 'in-tune',
        voiced: false,
        connectedToPrev: false,
      })
      continue
    }

    const targetMidi = resolveTunerTargetMidi(midi, options.scaleMode, scaleMask, prevTargetMidi)
    const cents = (midi - targetMidi) * 100
    const status: TunerIntonationStatus =
      Math.abs(cents) <= threshold ? 'in-tune' : cents < 0 ? 'flat' : 'sharp'
    const connectedToPrev =
      prevTargetMidi !== null &&
      prevTargetMidi === targetMidi &&
      Number.isFinite(prevMidi) &&
      Math.abs(midi - prevMidi) < 0.75

    resolved.push({
      ts: s.ts,
      hz: s.hz,
      midi,
      targetMidi,
      cents,
      status,
      voiced: true,
      connectedToPrev,
    })

    prevTargetMidi = targetMidi
    prevMidi = midi
  }

  return resolved
}

export function evaluateTunerPitch(
  hz: number,
  options: TunerEvaluationOptions,
): TunerEvaluation | null {
  if (!Number.isFinite(hz) || hz <= 0) return null
  const refA4 = options.refA4Hz ?? TUNER_DEFAULT_REF_A4_HZ
  const midi = hzToMidiWithRef(hz, refA4)
  if (!Number.isFinite(midi)) return null

  const scaleMask = buildScaleMask(options.projectKey, options.projectScale)
  const chromaticMidi = Math.round(midi)
  const chromaticPc = ((chromaticMidi % 12) + 12) % 12
  const inProjectKey = Boolean(scaleMask[chromaticPc])

  const targetMidi = resolveTunerTargetMidi(
    midi,
    options.scaleMode,
    scaleMask,
    options.prevTargetMidi ?? null,
  )

  const targetPc = ((targetMidi % 12) + 12) % 12
  const noteLetter = NOTE_NAMES[targetPc] ?? 'C'
  const octave = Math.floor(targetMidi / 12) - 1
  const targetNoteName = `${noteLetter}${octave}`
  const chromaticNoteName = midiToNoteName(chromaticMidi)

  const cents = (midi - targetMidi) * 100
  const threshold = options.inTuneThresholdCents ?? TUNER_IN_TUNE_CENTS
  const status: TunerIntonationStatus =
    Math.abs(cents) <= threshold ? 'in-tune' : cents < 0 ? 'flat' : 'sharp'

  return {
    hz,
    midi,
    targetMidi,
    targetNoteName,
    noteLetter,
    octave,
    chromaticMidi,
    chromaticNoteName,
    cents,
    status,
    inProjectKey,
  }
}
