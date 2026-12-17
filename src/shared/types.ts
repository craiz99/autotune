export type ScaleId =
  | 'major'
  | 'naturalMinor'
  | 'harmonicMinor'
  | 'dorian'
  | 'mixolydian'
  | 'majorPentatonic'
  | 'minorPentatonic'

export type NoteClass = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11

export type PitchMode = 'chromatic' | 'scale' | 'custom'

export type PitchPresetId = 'subtle' | 'natural' | 'hard'

export type TimeSignature = '4/4' | '3/4' | '6/8'

export type TrackKind = 'vocal' | 'backing'

export type HpfMode = 'off' | '80' | '120'

export type InputChannelMode =
  | 'ch1'
  | 'ch2'
  | 'ch3'
  | 'ch4'
  | 'ch5'
  | 'ch6'
  | 'ch7'
  | 'ch8'
  | 'mix12'

export const MIN_CLIP_DURATION_SEC = 0.05
export const PROJECT_SCHEMA_VERSION = 1
export const ASSET_ID_REGEX = /^[a-z0-9-]{8,64}$/

export interface PitchSettings {
  enabled: boolean
  bypassed: boolean
  mode: PitchMode
  useProjectKey: boolean
  overrideKey: NoteClass
  overrideScale: ScaleId
  /** Length-12 boolean array indexed by NoteClass (0=C .. 11=B). At least one must be true. */
  customNotes: boolean[]
  /** 0..1 (default 0.55) */
  strength: number
  /** 0..300 ms (default 80; 0 = instant hard-tune) */
  glideMs: number
  /** 0..1 natural vibrato preservation (default 0.70) */
  vibratoPreserve: number
  /** 0..80 cents synthetic musical vibrato depth (default 0) */
  addVibratoDepthCents: number
  /** 4.0..7.5 Hz synthetic vibrato rate (default 5.5) */
  addVibratoRateHz: number
  /** 0..500 ms sustained-note onset delay before vibrato blooms (default 220) */
  addVibratoOnsetMs: number
}

export interface ToneSettings {
  bypassed: boolean
  hpf: HpfMode
  /** -6..+6 dB low shelf @ 220 Hz */
  warmthDb: number
  /** -6..+6 dB peaking @ 3000 Hz Q=1.1 */
  presenceDb: number
  /** -6..+6 dB high shelf @ 10000 Hz */
  airDb: number
  /** 0..1 gentle vocal compression (0 = unity bypass) */
  compress: number
  /** 0..1 room reverb send amount */
  room: number
}

export interface Clip {
  id: string
  assetId: string
  name: string
  /** Position on the project timeline in seconds (>= 0) */
  timelineStart: number
  /** Offset into the underlying audio asset in seconds (>= 0) */
  trimStart: number
  /** Audible duration in seconds (>= MIN_CLIP_DURATION_SEC) */
  duration: number
}

export interface AssetMeta {
  id: string
  name: string
  sampleRate: number
  numberOfChannels: number
  duration: number
  sourceKind: 'recorded' | 'imported' | 'demo'
}

export interface NoteTargetOverride {
  /** Asset-relative start time in seconds (midpoint-bounded, inclusive) */
  startSec: number
  /** Asset-relative end time in seconds (midpoint-bounded, exclusive) */
  endSec: number
  /** Desired integer MIDI target note */
  targetMidi: number
}

export interface BaseNoteSegment {
  startFrame: number
  endFrame: number
  /** Asset-relative midpoint-bounded start time in seconds */
  startSec: number
  /** Asset-relative midpoint-bounded end time in seconds */
  endSec: number
  meanRawMidi: number
  meanSlowMidi: number
}

export interface DetectedNoteEvent extends BaseNoteSegment {
  autoTargetMidi: number
  overrideMidi: number | null
  effectiveTargetMidi: number
}

export interface Track {
  id: string
  name: string
  kind: TrackKind
  /** Linear gain 0..1.5 (1.0 = 0 dB) */
  volume: number
  /** -1 (L) .. +1 (R) */
  pan: number
  muted: boolean
  solo: boolean
  recordArmed: boolean
  clips: Clip[]
  pitch: PitchSettings
  tone: ToneSettings
  /** Per-asset non-destructive manual note-target overrides (backward-compatible with schema v1) */
  noteOverrides?: Record<string, NoteTargetOverride[]>
}

export interface Project {
  schemaVersion: 1
  id: string
  name: string
  bpm: number
  timeSignature: TimeSignature
  projectKey: NoteClass
  projectScale: ScaleId
  metronomeEnabled: boolean
  countInEnabled: boolean
  latencyOffsetMs: number
  tracks: Track[]
  assets: Record<string, AssetMeta>
}

export interface EffectivePitchParams {
  enabled: boolean
  bypassed: boolean
  noteMask: boolean[]
  strength: number
  glideMs: number
  vibratoPreserve: number
  addVibratoDepthCents: number
  addVibratoRateHz: number
  addVibratoOnsetMs: number
  noteOverrides?: NoteTargetOverride[]
}

export interface VoicedSegment {
  startFrame: number
  endFrame: number
  startSample: number
  endSample: number
  /** Slice bounds [markStart, markEnd) inside PitchAnalysisResult.analysisMarks */
  markStart?: number
  markEnd?: number
}

export interface PitchAnalysisResult {
  sampleRate: number
  hopSamples: number
  windowSamples: number
  frameCentersSec: Float32Array
  /** Continuous MIDI note per frame; NaN when unvoiced */
  rawMidi: Float32Array
  /** Scale-independent bilateral slow pitch center per frame; NaN when unvoiced */
  slowMidi?: Float32Array
  /** Scale-independent acoustic base note segments computed once during analysis */
  baseNotes?: BaseNoteSegment[]
  /** 1 = voiced, 0 = unvoiced */
  voiced: Uint8Array
  voicingConfidence: Float32Array
  rms: Float32Array
  /** Glottal epoch analysis marks in fractional samples */
  analysisMarks: Float64Array
  voicedSegments: VoicedSegment[]
}

export interface PitchContourOutput {
  frameCentersSec: Float32Array
  rawMidi: Float32Array
  correctedMidi: Float32Array
  targetMidi: Float32Array
  voiced: Uint8Array
  effectiveNoteMask: boolean[]
  /** Resolved musical note events with auto vs. manual override target MIDI */
  detectedNotes?: DetectedNoteEvent[]
}

export type MicPermissionStatus =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown'
  | 'unsupported'

export interface AudioInputConfig {
  deviceId: string
  deviceLabel: string
  channelMode: InputChannelMode
  latencyOffsetMs: number
}

export interface AudioInputDeviceInfo {
  deviceId: string
  label: string
}

export interface MicDiagnosticsState {
  permissionStatus: MicPermissionStatus
  isMacOS: boolean
  isDev: boolean
  sampleRate: number
  detectedChannels: number
  activeDeviceId: string
  activeDeviceLabel: string
  devices: AudioInputDeviceInfo[]
  isBluetoothWarning: boolean
  silentZeroWarning: 'none' | 'other-channel' | 'all-zero'
  suggestedChannelIndex: number | null
  isTrackMuted: boolean
  errorMessage: string | null
}

export type ExportFormat = 'wav' | 'mp3'

export type Mp3BitrateKbps = 192 | 256 | 320

export interface ExportWavOptions {
  sampleRate: 44100 | 48000
  bitDepth: 16 | 24
  normalize: boolean
  targetPeakDbfs: number
  filename: string
}

export interface ExportAudioOptions extends ExportWavOptions {
  format: ExportFormat
  mp3BitrateKbps: Mp3BitrateKbps
}

export interface ImportedAudioFilePayload {
  name: string
  data: ArrayBuffer
}

export type TunerScaleMode = 'chromatic' | 'key'

export type TunerFeelMode = 'fast' | 'smooth'

export type TunerIntonationStatus = 'flat' | 'in-tune' | 'sharp'

export interface LivePitchFrame {
  /** Detected fundamental frequency in Hz; 0 when unvoiced */
  hz: number
  /** Continuous MIDI note relative to A4 = 440 Hz; NaN when unvoiced */
  midi440: number
  /** 0..1 voicing periodicity confidence */
  confidence: number
  voiced: boolean
  rms: number
}

export type MenuAction =
  | 'new-project'
  | 'new-vocal-layer'
  | 'open-project'
  | 'save-project'
  | 'save-project-as'
  | 'save-before-close'
  | 'import-audio'
  | 'export-wav'
  | 'load-demo'
  | 'toggle-tuner'
  | 'undo'
  | 'redo'

export interface ExternalOpenRequest {
  requestId: string
  filename: string
}

export interface OpenProjectResult {
  saveRequested?: boolean
  canceled: boolean
  transferId?: string
  projectJson?: string
  projectName?: string
  assetSizes?: Record<string, number>
  error?: string
}

export interface IntonApi {
  readonly platform: string
  readonly isDev: boolean
  getMicPermissionStatus(): Promise<MicPermissionStatus>
  requestMicPermission(): Promise<{ granted: boolean; status: MicPermissionStatus }>
  openMicPrivacySettings(): Promise<void>
  relaunchApp(): Promise<void>
  resetActiveProject(): Promise<void>
  openAudioFileDialog(): Promise<{
    canceled: boolean
    files?: ImportedAudioFilePayload[]
    name?: string
    data?: ArrayBuffer
    warning?: string
    error?: string
  }>
  openExternalUrl(req: { url: string }): Promise<{ ok: boolean; error?: string }>
  beginSaveProject(req: {
    projectJson: string
    saveAs: boolean
    suggestedName: string
    requiredAssetIds: string[]
  }): Promise<{
    canceled: boolean
    transferId?: string
    assetIdsToUpload?: string[]
    error?: string
  }>
  writeProjectAssetChunk(req: {
    transferId: string
    assetId: string
    data: Uint8Array
  }): Promise<{ ok: boolean; error?: string }>
  commitProjectSave(req: {
    transferId: string
  }): Promise<{ ok: boolean; savedName?: string; persistedAssetIds?: string[]; error?: string }>
  openProject(): Promise<OpenProjectResult>
  commitProjectOpen(req: { transferId: string }): Promise<{ ok: boolean; error?: string }>
  consumePendingOpenFile(): Promise<ExternalOpenRequest | null>
  acceptExternalOpen(req: { requestId: string }): Promise<OpenProjectResult>
  rejectExternalOpen(req: { requestId: string }): Promise<void>
  readProjectAssetChunk(req: {
    transferId: string
    assetId: string
    offset: number
    length: number
  }): Promise<{ data: Uint8Array; done: boolean }>
  closeProjectTransfer(req: { transferId: string }): Promise<void>
  beginExportWav(req: { defaultFilename: string; format?: ExportFormat }): Promise<{
    canceled: boolean
    transferId?: string
    error?: string
  }>
  writeExportWavChunk(req: { transferId: string; data: Uint8Array }): Promise<{ ok: boolean; error?: string }>
  commitExportWav(req: { transferId: string }): Promise<{ ok: boolean; savedName?: string; error?: string }>
  setDirtyState(dirty: boolean, recording: boolean): Promise<void>
  finishCloseSave(saved: boolean): Promise<void>
  onMenuAction(cb: (action: MenuAction) => void): () => void
  onPowerEvent(cb: (event: 'suspend' | 'resume') => void): () => void
  onExternalOpenRequest(cb: (req: ExternalOpenRequest) => void): () => void
}

declare global {
  interface Window {
    intonApi?: IntonApi
  }
}

export function createDefaultPitchSettings(kind: TrackKind = 'vocal'): PitchSettings {
  return {
    enabled: kind === 'vocal',
    bypassed: false,
    mode: 'scale',
    useProjectKey: true,
    overrideKey: 0,
    overrideScale: 'major',
    customNotes: [true, false, true, false, true, true, false, true, false, true, false, true],
    strength: 0.55,
    glideMs: 80,
    vibratoPreserve: 0.7,
    addVibratoDepthCents: 0,
    addVibratoRateHz: 5.5,
    addVibratoOnsetMs: 220,
  }
}

export function createDefaultToneSettings(kind: TrackKind = 'vocal'): ToneSettings {
  return {
    bypassed: false,
    hpf: kind === 'vocal' ? '80' : 'off',
    warmthDb: 0,
    presenceDb: 0,
    airDb: 0,
    compress: 0,
    room: 0,
  }
}
