import type { TrackKind } from './types'

const NEGATED_VOCAL_PHRASES = [
  'no vocal',
  'no vocals',
  'no vox',
  'without vocal',
  'without vocals',
  'without vox',
  'minus vocal',
  'minus vocals',
  'minus vox',
  'non vocal',
  'non vocals',
] as const

const NEGATED_VOCAL_TOKENS = new Set<string>([
  'novocal',
  'novocals',
  'novox',
  'nonvocal',
  'nonvocals',
])

const BACKING_VOCAL_PHRASES = [
  'backing vocal',
  'backing vocals',
  'backing vox',
  'background vocal',
  'background vocals',
  'background vox',
] as const

const BACKING_VOCAL_TOKENS = new Set<string>(['bgv', 'bgvs', 'bvox'])

const BACKING_TOKENS = new Set<string>([
  'instrumental',
  'instrumentals',
  'inst',
  'instr',
  'karaoke',
  'backing',
  'accompaniment',
  'accomp',
  'drums',
  'drum',
  'bass',
  'other',
  'piano',
  'keys',
  'keyboard',
  'guitar',
  'guitars',
  'synth',
  'synths',
  'strings',
  'percussion',
  'perc',
  'beat',
  'beats',
  'music',
  'band',
  'orchestra',
  'pad',
  'pads',
])

const VOCAL_PHRASES = ['a capella', 'a cappella', 'lead vocal', 'lead vocals', 'lead vox'] as const

const VOCAL_TOKENS = new Set<string>([
  'vocal',
  'vocals',
  'vox',
  'acapella',
  'acappella',
  'voice',
  'voices',
  'singing',
  'singer',
  'choir',
  'harmony',
  'harmonies',
  'adlib',
  'adlibs',
  'lead',
])

function stripExtension(filename: string): string {
  const trimmed = filename.trim()
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const base = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed
  return base.replace(/\.[^.]+$/, '')
}

function tokenizeStemName(filename: string): string[] {
  const stem = stripExtension(filename)
  // Split camelCase boundaries (e.g. "LeadVocals" -> "Lead Vocals", "NoVocals" -> "No Vocals")
  const decamel = stem
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  return decamel
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length > 0)
}

function hasPhrase(tokens: readonly string[], phrases: readonly string[]): boolean {
  if (tokens.length === 0) return false
  const joined = ` ${tokens.join(' ')} `
  for (const phrase of phrases) {
    if (joined.includes(` ${phrase} `)) return true
  }
  return false
}

/**
 * Deterministically classify an imported audio/stem filename as `'vocal'` or `'backing'`.
 * Handles conventions from UVR5, Demucs, BandLab Splitter, Moises, LALAL.AI, and DAW exports.
 * Checks negated-vocal phrases (`no_vocals`, `without_vocals`) before vocal keywords so
 * instrumental stems like `Track (No Vocals).mp3` never misclassify as vocal tracks.
 */
export function classifyStemFilename(filename: string): TrackKind {
  const tokens = tokenizeStemName(filename)
  if (tokens.length === 0) return 'backing'

  // 1. Explicit negated vocals -> backing
  if (hasPhrase(tokens, NEGATED_VOCAL_PHRASES)) return 'backing'
  for (const tok of tokens) {
    if (NEGATED_VOCAL_TOKENS.has(tok)) return 'backing'
  }

  // 2. Explicit backing/background vocals -> vocal
  if (hasPhrase(tokens, BACKING_VOCAL_PHRASES)) return 'vocal'
  for (const tok of tokens) {
    if (BACKING_VOCAL_TOKENS.has(tok)) return 'vocal'
  }

  // 3. Explicit instrumental / non-vocal stem keywords -> backing
  for (const tok of tokens) {
    if (BACKING_TOKENS.has(tok)) return 'backing'
  }

  // 4. Explicit vocal keywords / phrases -> vocal
  if (hasPhrase(tokens, VOCAL_PHRASES)) return 'vocal'
  for (const tok of tokens) {
    if (VOCAL_TOKENS.has(tok)) return 'vocal'
  }

  // 5. Safe fallback for arbitrary audio files (e.g. full songs or unnamed stems)
  return 'backing'
}

/**
 * Order a multi-stem import batch with detected vocal tracks first, then backing tracks,
 * preserving relative order within each group.
 */
export function sortStemImportBatch<T extends { kind: TrackKind }>(items: readonly T[]): T[] {
  const vocals: T[] = []
  const backing: T[] = []
  for (const item of items) {
    if (item.kind === 'vocal') {
      vocals.push(item)
    } else {
      backing.push(item)
    }
  }
  return [...vocals, ...backing]
}

/**
 * Produce a clean uppercase track label from an imported filename.
 */
export function formatStemTrackName(filename: string, kind: TrackKind): string {
  const base = stripExtension(filename).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (base.length === 0) {
    return kind === 'vocal' ? 'VOCAL' : 'BACKING'
  }
  return base.toUpperCase()
}
