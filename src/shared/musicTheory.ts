import type { EffectivePitchParams, NoteClass, PitchSettings, Project, ScaleId, Track } from './types'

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

export function getEffectivePitchParams(
  project: Pick<Project, 'projectKey' | 'projectScale'>,
  track: Pick<Track, 'pitch'>,
): EffectivePitchParams {
  const p = track.pitch
  return {
    enabled: p.enabled,
    bypassed: p.bypassed,
    noteMask: getEffectiveNoteMask(project.projectKey, project.projectScale, p),
    strength: clamp(p.strength, 0, 1),
    glideMs: clamp(p.glideMs, 10, 300),
    vibratoPreserve: clamp(p.vibratoPreserve, 0, 1),
    addVibratoDepthCents: clamp(p.addVibratoDepthCents, 0, 80),
    addVibratoRateHz: clamp(p.addVibratoRateHz, 4.0, 7.5),
    addVibratoOnsetMs: clamp(p.addVibratoOnsetMs, 0, 500),
  }
}

export function isPitchProcessingActive(params: EffectivePitchParams): boolean {
  if (!params.enabled || params.bypassed) return false
  return params.strength > 0 || params.addVibratoDepthCents > 0
}

export function hashPitchSettings(params: EffectivePitchParams): string {
  if (!isPitchProcessingActive(params)) {
    return 'dry'
  }
  const maskBits = params.noteMask.map((b) => (b ? '1' : '0')).join('')
  return [
    maskBits,
    Math.round(params.strength * 1000),
    Math.round(params.glideMs * 10),
    Math.round(params.vibratoPreserve * 1000),
    Math.round(params.addVibratoDepthCents * 10),
    Math.round(params.addVibratoRateHz * 100),
    Math.round(params.addVibratoOnsetMs),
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
