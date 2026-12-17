import { generateDemoSession } from '../dsp/demoVocalSynth'
import { generateRoomIR } from '../dsp/impulseResponse'
import {
  getEffectivePitchParams,
  hashPitchSettings,
  isDryPitchHash,
  isPitchProcessingActive,
  midiToHz,
  midiToNoteName,
} from '../shared/musicTheory'
import { classifyStemFilename, sortStemImportBatch } from '../shared/stemClassifier'
import {
  MIN_CLIP_DURATION_SEC,
  PROJECT_SCHEMA_VERSION,
} from '../shared/types'
import type {
  AssetMeta,
  AudioInputConfig,
  Clip,
  EffectivePitchParams,
  ExportAudioOptions,
  ExportWavOptions,
  ExternalOpenRequest,
  MicDiagnosticsState,
  OpenProjectResult,
  PitchContourOutput,
  Project,
  Track,
  TrackKind,
} from '../shared/types'
import { validateProjectAudio, WEB_ARCHIVE_BYTES } from '../shared/projectAudio'
import { decodeWav, encodeWav } from '../shared/wavCodec'
import { createStoreZip, readStoreZip } from '../shared/zipStore'
import {
  createTrack,
  generateId,
  getReferencedAssetIds,
  isTrackAudible,
  useDawStore,
} from '../store/dawStore'
import type { ImportedTrackEntry } from '../store/dawStore'
import { AudioBufferPool } from './audioBufferPool'
import { MetronomeScheduler } from './metronome'
import {
  detectIsIOSDevice,
  MicInputManager,
  setNavigatorAudioSessionType,
  type AudioSessionMode,
} from './micInputManager'
import { ExportBuffers } from './exportBuffers'
import { exportProjectToAudio } from './offlineExport'
import type { PitchWorkerRequest, PitchWorkerResponse } from './pitchWorker'
import { buildMasterGraph, buildTrackStripGraph } from './trackStrip'
import type { MasterGraph, TrackStripGraph } from './trackStrip'
import {
  defaultWebSessionStore,
  type WebAutosaveStatus,
  type WebSessionStorageAdapter,
} from './webSessionStore'

export const LIVE_TUNER_TRACE_CAPACITY = 720

export interface LiveTunerTelemetry {
  active: boolean
  voiced: boolean
  hz: number
  midi440: number
  confidence: number
  rms: number
  lastVoicedAtMs: number
  lastVoicedHz: number
  lastVoicedMidi440: number
  /** Preallocated fixed-size circular ring buffer for ~3.5 s live scrolling pitch trace */
  traceTimestamps: Float64Array
  traceHz: Float32Array
  traceVoiced: Uint8Array
  traceWriteIdx: number
  traceCount: number
}

export interface AudioTelemetry {
  playheadSec: number
  trackPeaks: Map<string, number>
  trackGainReductionDb: Map<string, number>
  masterPeakL: number
  masterPeakR: number
  inputChannelPeaks: number[]
  liveCentsDeviation: number | null
  liveDetectedNote: string
  liveTuner: LiveTunerTelemetry
  liveRecordingPeaks: number[]
  liveRecordingStartSec: number
  liveRecordingDurationSec: number
  liveRecordingTrackId: string | null
  isAudioActive: boolean
  isScrubbing: boolean
}

export interface LatencyCompensationResult {
  timelineStart: number
  trimStart: number
}

/**
 * Pure recording latency compensation helper exported for testing.
 * When `recordStartSongTime - totalLatencySec < 0` (e.g. recording from `t = 0`),
 * clamps `timelineStart = 0` and trims the latency head via `trimStart = totalLatencySec - recordStartSongTime`.
 */
export function computeLatencyCompensation(
  recordStartSongTime: number,
  totalLatencySec: number,
): LatencyCompensationResult {
  const safeStart = Math.max(0, Number.isFinite(recordStartSongTime) ? recordStartSongTime : 0)
  const safeLatency = Number.isFinite(totalLatencySec) ? totalLatencySec : 0
  const compensated = safeStart - safeLatency
  if (compensated < 0) {
    return {
      timelineStart: 0,
      trimStart: -compensated,
    }
  }
  return {
    timelineStart: compensated,
    trimStart: 0,
  }
}

type PlaybackSourceRole = 'normal' | 'lr-dry' | 'lr-wet'

interface ActivePlaybackSource {
  trackId: string
  clipId: string
  assetId: string
  role: PlaybackSourceRole
  clip: Clip
  src: AudioBufferSourceNode
  gain: GainNode
}

interface ActiveAuditionVoice {
  osc1: OscillatorNode
  osc2: OscillatorNode
  gain1: GainNode
  gain2: GainNode
  envGain: GainNode
  cleanupTimer: ReturnType<typeof setTimeout> | null
  canceling: boolean
  cleaned: boolean
  cleanup: () => void
}

type RecorderWorkletEvent =
  | { type: 'peaks'; channelCount: number; channelPeaks: number[] }
  | {
      type: 'pitch'
      hz: number
      midi440: number
      confidence: number
      voiced: boolean
      rms: number
    }
  | { type: 'chunk'; samples: Float32Array; peak: number }
  | { type: 'stopped' }

const PLAYBACK_LOOKAHEAD_SEC = 0.04
const EDGE_MICRO_FADE_SEC = 0.005
const HOTSWAP_CROSSFADE_SEC = 0.015
const IPC_CHUNK_BYTES = 4 * 1024 * 1024 // 4 MB
const PITCH_DEBOUNCE_MS = 50
const CONTEXT_WATCHDOG_MS = 150
const CONTEXT_WATCHDOG_POLL_MS = 25

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function concatFloat32Chunks(chunks: Float32Array[], totalLength: number): Float32Array {
  const merged = new Float32Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

function findNearestFrameIndex(frameCentersSec: Float32Array, timeSec: number): number {
  const len = frameCentersSec.length
  if (len === 0) return -1
  let lo = 0
  let hi = len - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (frameCentersSec[mid] < timeSec) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  if (lo > 0 && Math.abs(frameCentersSec[lo - 1] - timeSec) < Math.abs(frameCentersSec[lo] - timeSec)) {
    return lo - 1
  }
  return lo
}

export class AudioEngine {
  readonly telemetry: AudioTelemetry = {
    playheadSec: 0,
    trackPeaks: new Map<string, number>(),
    trackGainReductionDb: new Map<string, number>(),
    masterPeakL: 0,
    masterPeakR: 0,
    inputChannelPeaks: [0, 0],
    liveCentsDeviation: null,
    liveDetectedNote: '--',
    liveTuner: {
      active: false,
      voiced: false,
      hz: 0,
      midi440: Number.NaN,
      confidence: 0,
      rms: 0,
      lastVoicedAtMs: 0,
      lastVoicedHz: 0,
      lastVoicedMidi440: Number.NaN,
      traceTimestamps: new Float64Array(LIVE_TUNER_TRACE_CAPACITY),
      traceHz: new Float32Array(LIVE_TUNER_TRACE_CAPACITY),
      traceVoiced: new Uint8Array(LIVE_TUNER_TRACE_CAPACITY),
      traceWriteIdx: 0,
      traceCount: 0,
    },
    liveRecordingPeaks: [],
    liveRecordingStartSec: 0,
    liveRecordingDurationSec: 0,
    liveRecordingTrackId: null,
    isAudioActive: false,
    isScrubbing: false,
  }

  private readonly bufferPool = new AudioBufferPool()
  private readonly micManager = new MicInputManager()
  private readonly metronome = new MetronomeScheduler()

  private initialized = false
  private ctx: AudioContext | null = null
  private workletLoadedCtx: AudioContext | null = null
  private masterGraph: MasterGraph | null = null
  private sharedRoomIR: AudioBuffer | null = null
  private trackStrips = new Map<string, TrackStripGraph>()

  // Mic capture Web Audio nodes
  private micSourceNode: MediaStreamAudioSourceNode | null = null
  private recorderWorkletNode: AudioWorkletNode | null = null
  private silentSinkGain: GainNode | null = null
  private connectedMicStream: MediaStream | null = null

  // Playback & Scrubbing state
  private activeSources = new Set<ActivePlaybackSource>()
  private originSongSec = 0
  private originAudioTime = 0
  private lastMetronomeKey = ''
  private transportGen = 0
  private contextInitPromise: Promise<AudioContext> | null = null
  private scrubWasPlaying = false

  // Soft Reference Pitch Audition state
  private auditionGen = 0
  private activeAuditionVoices = new Set<ActiveAuditionVoice>()

  // Recording state
  private isStartingRecord = false
  private isStoppingRecord = false
  private recordedChunks: Float32Array[] = []
  private recordedSampleCount = 0
  private recordingTrackId: string | null = null
  private recordStartSongSec = 0
  private recordStartAudioTime = 0
  private stopFlushResolver: (() => void) | null = null

  // Pitch Worker state
  private pitchWorker: Worker | null = null
  private workerRespawnCount = 0
  private nextJobId = 1
  private keyRevisions = new Map<string, number>() // `${trackId}:${assetId}` -> revision
  private trackDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private renderingKeys = new Map<string, number>() // `${trackId}:${assetId}` -> revision
  private lastSubmittedHash = new Map<string, string>() // `${trackId}:${assetId}` -> pitchHash
  private lastCompletedHash = new Map<string, string>() // `${trackId}:${assetId}` -> pitchHash
  private pendingJobs = new Map<number, { trackId: string; assetId: string; revision: number; resolve: () => void }>()
  private inFlightKeyJobs = new Map<string, number>() // `${trackId}:${assetId}` -> jobId
  private queuedRenderKeys = new Set<string>() // `${trackId}:${assetId}` pending coalesced dispatch
  private analyzedWorkerAssets = new Set<string>() // `${assetId}:${Math.round(sampleRate)}`
  private pitchUpdateSubscribers = new Set<() => void>()

  // Store & lifecycle subscriptions
  private unsubscribeStore: (() => void) | null = null
  private unsubscribePower: (() => void) | null = null
  private telemetryRafId: number | null = null
  private previewLeaseActive = false
  private tunerLeaseActive = false
  private tunerLeaseGen = 0
  private openOperationInFlight = false
  private sessionGen = 0
  private handledExternalRequestIds = new Set<string>()

  getSessionGeneration(): number {
    return this.sessionGen
  }

  // Zero-install Web App IndexedDB session persistence (strictly disabled in Electron desktop)
  private webSessionStore: WebSessionStorageAdapter = defaultWebSessionStore
  private webAutosaveStatus: WebAutosaveStatus = 'idle'
  private webAutosaveListeners = new Set<(status: WebAutosaveStatus) => void>()
  private webAutosaveTimer: ReturnType<typeof setTimeout> | null = null
  private webAutosaveGen = 0
  private webSessionRestoring = false
  private webUserHasMutated = false
  private webRestoredOnce = false
  private boundVisibilityChange: (() => void) | null = null

  private isWebOnlyMode(): boolean {
    return typeof window !== 'undefined' && !window.intonApi
  }

  getWebAutosaveStatus(): WebAutosaveStatus {
    return this.webAutosaveStatus
  }

  subscribeWebAutosaveStatus(cb: (status: WebAutosaveStatus) => void): () => void {
    this.webAutosaveListeners.add(cb)
    cb(this.webAutosaveStatus)
    return () => {
      this.webAutosaveListeners.delete(cb)
    }
  }

  private setWebAutosaveStatus(status: WebAutosaveStatus): void {
    if (this.webAutosaveStatus === status) return
    this.webAutosaveStatus = status
    for (const cb of this.webAutosaveListeners) {
      try {
        cb(status)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private scheduleWebSessionAutosave(): void {
    if (!this.isWebOnlyMode() || this.webSessionRestoring) return
    if (this.webAutosaveTimer !== null) {
      clearTimeout(this.webAutosaveTimer)
    }
    this.webAutosaveTimer = setTimeout(() => {
      this.webAutosaveTimer = null
      void this.flushWebSessionAutosave()
    }, 900)
  }

  private async flushWebSessionAutosave(): Promise<void> {
    if (!this.initialized || !this.isWebOnlyMode() || this.webSessionRestoring) return
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.telemetry.isScrubbing) {
      this.scheduleWebSessionAutosave()
      return
    }

    const gen = ++this.webAutosaveGen
    const projectSnapshot = state.project
    // Keep this snapshot's audio alive while any earlier writes finish.
    const sources = new Map(Object.keys(projectSnapshot.assets).map((id) =>
      [id, this.bufferPool.getDryBuffer(id)] as const,
    ))
    this.setWebAutosaveStatus('saving')
    try {
      await this.webSessionStore.save(projectSnapshot, (id) => sources.get(id) ?? null)
      if (gen === this.webAutosaveGen && this.initialized) {
        this.setWebAutosaveStatus('saved')
      }
    } catch (err) {
      if (gen === this.webAutosaveGen && this.initialized) {
        this.setWebAutosaveStatus('error')
        useDawStore.getState().setActiveBanner({
          type: 'warning',
          message: `Autosave failed. ${err instanceof Error ? err.message : ''} Save a .inton archive to back up your session.`,
        })
      }
    }
  }

  private async restoreWebSession(): Promise<boolean> {
    if (!this.isWebOnlyMode() || this.webRestoredOnce) return false
    this.webRestoredOnce = true
    try {
      const saved = await this.webSessionStore.load()
      if (!saved) return false
      const preState = useDawStore.getState()
      if (
        !this.initialized ||
        this.webUserHasMutated ||
        this.openOperationInFlight ||
        preState.isRecording ||
        preState.isCountingIn ||
        preState.isExportModalOpen ||
        preState.isImportModalOpen
      ) {
        return false
      }

      const ctx = await this.ensureAudioContextCreated()
      const loadedBuffers = new Map<string, AudioBuffer>()
      for (const [assetId, stored] of saved.assets.entries()) {
        const numFrames = stored.channels[0]?.length ?? 0
        if (numFrames <= 0) continue
        const buf = ctx.createBuffer(stored.channels.length, numFrames, stored.sampleRate)
        for (let ch = 0; ch < stored.channels.length; ch++) {
          buf.getChannelData(ch).set(stored.channels[ch])
        }
        loadedBuffers.set(assetId, buf)
      }

      // Re-check user mutation after async context/buffer prep
      const postState = useDawStore.getState()
      if (
        !this.initialized ||
        this.webUserHasMutated ||
        this.openOperationInFlight ||
        postState.isRecording ||
        postState.isCountingIn ||
        postState.isExportModalOpen ||
        postState.isImportModalOpen
      ) {
        return false
      }

      this.webSessionRestoring = true
      try {
        const assetIds = Array.from(loadedBuffers.keys())
        validateProjectAudio(saved.project, loadedBuffers)
        const loaded = useDawStore.getState().loadProject(saved.project, assetIds)
        if (!loaded) return false
        this.sessionGen++
        this.resetPitchRenderState()
        this.bufferPool.clearAll()
        for (const [assetId, buf] of loadedBuffers.entries()) {
          this.bufferPool.setDryBuffer(assetId, buf)
        }
        this.telemetry.playheadSec = 0
        this.syncTracksWithStore()
        this.schedulePitchRendersForProject(true)
        this.setWebAutosaveStatus('saved')

        const hasAudioOrLayers =
          assetIds.length > 0 ||
          saved.project.tracks.length > 1 ||
          saved.project.tracks.some((t) => t.clips.length > 0)
        if (hasAudioOrLayers) {
          // Restored audio may exist only in IndexedDB, with no archive backup.
          useDawStore.getState().setDirty(true)
          useDawStore.getState().setActiveBanner({
            type: 'info',
            message: 'Restored previous browser session.',
          })
        }
        return true
      } finally {
        this.webSessionRestoring = false
      }
    } catch {
      return false
    }
  }

  confirmReplacement: (downloaded?: boolean) => Promise<'save' | 'discard' | 'cancel'> = async () => 'cancel'

  private async replaceSession(action: () => Promise<void>): Promise<void> {
    this.init()
    const state = useDawStore.getState()
    if (
      this.openOperationInFlight || this.saving || state.isRecording ||
      state.isCountingIn || state.isExportModalOpen || state.isImportModalOpen || this.isStartingRecord
    ) return
    this.openOperationInFlight = true
    try {
      if (state.isDirty) {
        const choice = await this.confirmReplacement()
        if (choice === 'cancel' || state.project !== useDawStore.getState().project) return
        if (choice === 'save' && !(await this.saveProject(false, true))) return
      }
      const current = useDawStore.getState()
      if (
        current.isRecording ||
        current.isCountingIn ||
        current.isExportModalOpen ||
        current.isImportModalOpen
      ) return
      await action()
    } catch (err) {
      state.setActiveBanner({ type: 'error', message: err instanceof Error ? err.message : 'Could not replace session.' })
    } finally {
      this.openOperationInFlight = false
    }
  }

  newProjectAndClearWebSession(): Promise<void> {
    return this.replaceSession(() => this.clearSession())
  }

  private async clearSession(): Promise<void> {
    const state = useDawStore.getState()
    this.sessionGen++
    this.webUserHasMutated = true
    this.webAutosaveGen++
    if (this.webAutosaveTimer !== null) {
      clearTimeout(this.webAutosaveTimer)
      this.webAutosaveTimer = null
    }

    this.stop()
    this.resetPitchRenderState()
    this.webSessionRestoring = true
    try {
      state.newProject()
      this.bufferPool.clearAll()
      this.syncTracksWithStore()
    } finally {
      this.webSessionRestoring = false
    }

    if (window.intonApi?.resetActiveProject) {
      await window.intonApi.resetActiveProject().catch(() => undefined)
    } else {
      try {
        await this.webSessionStore.clear()
        this.setWebAutosaveStatus('idle')
      } catch {
        this.setWebAutosaveStatus('error')
        state.setActiveBanner({ type: 'warning', message: 'Could not clear the previous browser session.' })
      }
    }
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true

    this.initPitchWorker()

    this.bufferPool.setEvictCallback((assetIds) => {
      for (const assetId of assetIds) {
        const prefix = `${assetId}:`
        for (const cachedKey of this.analyzedWorkerAssets) {
          if (cachedKey.startsWith(prefix)) {
            this.analyzedWorkerAssets.delete(cachedKey)
          }
        }
      }
      if (this.pitchWorker && assetIds.length > 0) {
        const req: PitchWorkerRequest = { type: 'evict', assetIds }
        this.pitchWorker.postMessage(req)
      }
    })

    this.micManager.setOnTrackEnded(() => {
      if (useDawStore.getState().isRecording || useDawStore.getState().isCountingIn) {
        void this.stopRecording()
      } else {
        this.disconnectMicNodes()
      }
    })

    this.micManager.setOnDevicesChanged(() => {
      if (this.ctx) {
        void this.verifyContextHealth()
      }
    })

    this.micManager.setOnStreamReplaced((stream) => {
      if (stream && this.ctx) {
        this.attachMicStreamToGraph(stream)
      } else {
        this.disconnectMicNodes()
      }
    })

    // Sync store latencyOffsetMs from persisted mic config if non-zero
    const persistedCfg = this.micManager.getConfig()
    if (persistedCfg.latencyOffsetMs !== 0 && useDawStore.getState().project.latencyOffsetMs === 0) {
      useDawStore.setState((s) => ({
        project: { ...s.project, latencyOffsetMs: persistedCfg.latencyOffsetMs },
      }))
    }

    this.unsubscribeStore = useDawStore.subscribe((state, prevState) => {
      const recording = state.isRecording || state.isCountingIn
      if (state.isDirty !== prevState.isDirty || recording !== (prevState.isRecording || prevState.isCountingIn)) {
        void window.intonApi?.setDirtyState(state.isDirty, recording)
      }

      if (state.project !== prevState.project) {
        this.syncTracksWithStore()
        this.reconcilePlayingClipsWithStore(prevState.project, state.project)
        this.syncMetronomeWithStore()
        this.schedulePitchRendersForProject()
        if (!this.webSessionRestoring) {
          this.webUserHasMutated = true
          this.scheduleWebSessionAutosave()
        }
      }

      if (state.lrCompareTrackId !== prevState.lrCompareTrackId) {
        this.syncTracksWithStore()
        this.reconcileLrComparePlayback(prevState.lrCompareTrackId, state.lrCompareTrackId)
      }

      if (
        state.project !== prevState.project ||
        state.past !== prevState.past ||
        state.future !== prevState.future ||
        state.activeTransactionSnapshot !== prevState.activeTransactionSnapshot
      ) {
        const referenced = getReferencedAssetIds(state)
        this.bufferPool.garbageCollect(referenced)
      }
    })

    if (typeof window !== 'undefined' && window.intonApi?.onPowerEvent) {
      this.unsubscribePower = window.intonApi.onPowerEvent((event) => {
        if (event === 'resume' && this.ctx) {
          void this.verifyContextHealth()
        }
      })
    }

    if (this.isWebOnlyMode() && typeof document !== 'undefined') {
      this.boundVisibilityChange = () => {
        if (document.visibilityState === 'hidden' && this.webAutosaveTimer !== null) {
          clearTimeout(this.webAutosaveTimer)
          this.webAutosaveTimer = null
          void this.flushWebSessionAutosave()
        }
      }
      document.addEventListener('visibilitychange', this.boundVisibilityChange)
      void this.restoreWebSession()
    }

    void this.micManager.refreshDevices()
  }

  dispose(): void {
    this.transportGen++
    this.sessionGen++
    this.webAutosaveGen++
    if (this.webAutosaveTimer !== null) {
      clearTimeout(this.webAutosaveTimer)
      this.webAutosaveTimer = null
    }
    if (this.boundVisibilityChange && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.boundVisibilityChange)
      this.boundVisibilityChange = null
    }
    this.contextInitPromise = null
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false
    this.stopTelemetryPump()
    this.stopAllSources()
    this.stopAllAuditionVoices(false)
    this.metronome.stopAll()

    for (const timer of this.trackDebounceTimers.values()) {
      clearTimeout(timer)
    }
    this.trackDebounceTimers.clear()

    for (const pending of this.pendingJobs.values()) {
      pending.resolve()
    }
    this.pendingJobs.clear()
    this.inFlightKeyJobs.clear()
    this.queuedRenderKeys.clear()
    this.analyzedWorkerAssets.clear()
    this.renderingKeys.clear()
    this.keyRevisions.clear()

    this.unsubscribeStore?.()
    this.unsubscribeStore = null
    this.unsubscribePower?.()
    this.unsubscribePower = null

    this.previewLeaseActive = false
    this.tunerLeaseActive = false
    this.tunerLeaseGen++
    this.resetLiveTunerTelemetry()
    this.disconnectMicNodes()
    this.micManager.dispose()
    this.teardownAudioGraph()

    if (this.pitchWorker) {
      this.pitchWorker.terminate()
      this.pitchWorker = null
    }

    this.bufferPool.clearAll()
    this.pitchUpdateSubscribers.clear()
    this.webAutosaveListeners.clear()
    this.openOperationInFlight = false
    this.handledExternalRequestIds.clear()
    this.webSessionRestoring = false
    this.webUserHasMutated = false
    this.webRestoredOnce = false
    this.initialized = false
  }

  private initPitchWorker(): void {
    if (typeof Worker === 'undefined') return
    try {
      const worker = new Worker(new URL('./pitchWorker.ts', import.meta.url), {
        type: 'module',
      })
      this.pitchWorker = worker
      worker.onmessage = (event: MessageEvent<PitchWorkerResponse>) => {
        if (this.pitchWorker !== worker) return
        this.handleWorkerMessage(event.data)
      }
      worker.onerror = (err) => {
        this.exportBuffers?.fail(err.message)
        console.error('[Inton] pitchWorker error:', err.message)
        // Fail-fast: drain all pendingJobs so WAV export never hangs 60s
        for (const pending of this.pendingJobs.values()) {
          pending.resolve()
        }
        this.pendingJobs.clear()
        this.inFlightKeyJobs.clear()
        this.queuedRenderKeys.clear()
        this.renderingKeys.clear()
        this.analyzedWorkerAssets.clear()
        this.lastSubmittedHash.clear()
        this.notifyPitchUpdateSubscribers()

        if (this.pitchWorker === worker) {
          worker.terminate()
          this.pitchWorker = null
          if (this.initialized && this.workerRespawnCount < 3) {
            this.workerRespawnCount++
            this.initPitchWorker()
          }
        }
      }
    } catch (err) {
      console.error('[Inton] Failed to initialize pitchWorker:', err)
    }
  }

  private teardownAudioGraph(): void {
    this.stopAllAuditionVoices(false)
    for (const strip of this.trackStrips.values()) {
      strip.disconnect()
    }
    this.trackStrips.clear()
    this.masterGraph?.disconnect()
    this.masterGraph = null
    this.sharedRoomIR = null
    this.workletLoadedCtx = null

    if (this.ctx) {
      const oldCtx = this.ctx
      this.ctx = null
      void oldCtx.close().catch(() => undefined)
    }
  }

  private createRoomIrBuffer(ctx: AudioContext): AudioBuffer {
    const [irL, irR] = generateRoomIR(ctx.sampleRate)
    const buf = ctx.createBuffer(2, irL.length, ctx.sampleRate)
    buf.getChannelData(0).set(irL)
    buf.getChannelData(1).set(irR)
    return buf
  }

  private configureAudioSession(sessionType: AudioSessionMode): void {
    setNavigatorAudioSessionType(sessionType)
  }

  private hasActiveCaptureIntent(): boolean {
    const state = useDawStore.getState()
    return (
      this.previewLeaseActive ||
      this.tunerLeaseActive ||
      this.isStartingRecord ||
      state.isRecording ||
      state.isCountingIn ||
      this.micManager.hasAnyLease() ||
      this.micManager.hasActiveStream()
    )
  }

  private createAudioContextGraph(): AudioContext {
    const AudioCtxCtor =
      typeof window !== 'undefined'
        ? (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : AudioContext
    if (!AudioCtxCtor) {
      throw new Error('Web Audio API is unavailable in this browser.')
    }
    const ctx = new AudioCtxCtor({ latencyHint: 'interactive' })
    this.ctx = ctx
    this.sharedRoomIR = this.createRoomIrBuffer(ctx)
    this.masterGraph = buildMasterGraph(ctx, true)
    this.syncTracksWithStore()
    this.micManager.updateAudioContextStats(ctx.sampleRate, ctx.outputLatency ?? 0)
    return ctx
  }

  /**
   * Synchronous gesture-entry unlock for iOS / iPadOS Safari so AudioContext creation/resume
   * happens inside the direct user tap handler before any `await`.
   * Pass `'play-and-record'` on mic/tuner/record taps; never downgrades an active capture session.
   */
  unlockAudioSync(sessionType: 'playback' | 'play-and-record' = 'playback'): void {
    this.init()
    if (typeof window === 'undefined') return
    const desiredSession: AudioSessionMode =
      sessionType === 'play-and-record' || this.hasActiveCaptureIntent()
        ? 'play-and-record'
        : 'playback'
    this.configureAudioSession(desiredSession)
    if (!this.ctx || this.ctx.state === 'closed') {
      try {
        this.createAudioContextGraph()
      } catch {
        return
      }
    }
    const st = this.ctx ? (this.ctx.state as string) : ''
    if (this.ctx && (st === 'suspended' || st === 'interrupted')) {
      void this.ctx.resume().catch(() => undefined)
    }
  }

  private async ensureAudioContextCreated(): Promise<AudioContext> {
    if (this.contextInitPromise) {
      return this.contextInitPromise
    }
    if (!this.ctx || this.ctx.state === 'closed') {
      return this.createAudioContextGraph()
    }
    return this.ctx
  }

  /**
   * 150ms `AudioContext.currentTime` advance watchdog serialized through `contextInitPromise`
   * so concurrent calls never race or leak parallel AudioContexts.
   * On non-Electron browsers (e.g. iPadOS Safari), skips destructive close/recreate after `await`
   * so user-gesture audio unlock is preserved.
   */
  private async ensureRunningContext(): Promise<AudioContext> {
    if (this.contextInitPromise) {
      return this.contextInitPromise
    }

    const initRun = (async (): Promise<AudioContext> => {
      let ctx = await this.ensureAudioContextCreated()
      const stateStr = ctx.state as string
      if (stateStr === 'suspended' || stateStr === 'interrupted') {
        await ctx.resume()
      }

      const isElectronDesktop = typeof window !== 'undefined' && Boolean(window.intonApi)
      if (isElectronDesktop) {
        const healthy = await this.checkCurrentTimeAdvances(ctx)
        if (!healthy) {
          ctx = await this.rebuildAudioContextInternal()
        }
      } else if ((ctx.state as string) !== 'running') {
        await ctx.resume().catch(() => undefined)
      }

      this.micManager.updateAudioContextStats(ctx.sampleRate, ctx.outputLatency ?? 0)
      return ctx
    })().finally(() => {
      if (this.contextInitPromise === initRun) {
        this.contextInitPromise = null
      }
    })

    this.contextInitPromise = initRun
    return initRun
  }

  private async checkCurrentTimeAdvances(ctx: AudioContext): Promise<boolean> {
    if (ctx.state !== 'running') return false
    const t0 = ctx.currentTime
    const deadline = performance.now() + CONTEXT_WATCHDOG_MS
    while (performance.now() < deadline) {
      await sleep(CONTEXT_WATCHDOG_POLL_MS)
      if (String(ctx.state) === 'closed') return false
      if (ctx.currentTime > t0) return true
    }
    return ctx.currentTime > t0
  }

  private async verifyContextHealth(): Promise<void> {
    if (this.contextInitPromise) return
    if (!this.ctx || this.ctx.state !== 'running') return
    if (typeof window === 'undefined' || !window.intonApi) return
    const healthy = await this.checkCurrentTimeAdvances(this.ctx)
    if (!healthy && !this.contextInitPromise) {
      await this.rebuildAudioContext()
    }
  }

  private async rebuildAudioContext(): Promise<AudioContext> {
    if (this.contextInitPromise) {
      return this.contextInitPromise
    }
    const rebuildRun = this.rebuildAudioContextInternal().finally(() => {
      if (this.contextInitPromise === rebuildRun) {
        this.contextInitPromise = null
      }
    })
    this.contextInitPromise = rebuildRun
    return rebuildRun
  }

  private async rebuildAudioContextInternal(): Promise<AudioContext> {
    const stateBefore = useDawStore.getState()
    const wasPlaying =
      stateBefore.isPlaying &&
      !stateBefore.isRecording &&
      !stateBefore.isCountingIn &&
      !this.telemetry.isScrubbing
    const resumeSongSec = this.telemetry.playheadSec

    this.stopAllSources()
    this.stopAllAuditionVoices(false)
    this.metronome.stopAll()
    this.disconnectMicNodes()
    this.teardownAudioGraph()

    const ctx = this.createAudioContextGraph()
    const st = ctx.state as string
    if (st === 'suspended' || st === 'interrupted') {
      await ctx.resume()
    }
    await this.ensureRecorderWorkletLoaded(ctx)

    const stream = this.micManager.getActiveStream()
    if (stream) {
      this.attachMicStreamToGraph(stream)
    }

    const stateAfter = useDawStore.getState()
    if (
      wasPlaying &&
      stateAfter.isPlaying &&
      !stateAfter.isRecording &&
      !stateAfter.isCountingIn &&
      !this.telemetry.isScrubbing
    ) {
      this.originSongSec = resumeSongSec
      this.originAudioTime = ctx.currentTime + PLAYBACK_LOOKAHEAD_SEC
      this.scheduleAllClips(this.originSongSec, this.originAudioTime)
      this.syncMetronomeWithStore(true)
    }

    return ctx
  }

  private async ensureRecorderWorkletLoaded(ctx: AudioContext): Promise<void> {
    if (this.workletLoadedCtx === ctx) return
    if (!ctx.audioWorklet) {
      throw new Error('AudioWorklet is unavailable in this browser context.')
    }
    const baseHref =
      typeof document !== 'undefined' && document.baseURI
        ? document.baseURI
        : typeof window !== 'undefined'
          ? window.location.href
          : 'http://localhost/'
    const workletUrl = new URL('./worklets/recorderWorklet.js', baseHref).href
    await ctx.audioWorklet.addModule(workletUrl)
    this.workletLoadedCtx = ctx
  }

  private isTrackInLrCompare(trackId: string): boolean {
    const { project, lrCompareTrackId } = useDawStore.getState()
    return (
      lrCompareTrackId !== null &&
      lrCompareTrackId === trackId &&
      project.tracks.some((t) => t.id === trackId)
    )
  }

  syncTracksWithStore(): void {
    if (!this.ctx || !this.masterGraph) return
    const { project, lrCompareTrackId } = useDawStore.getState()
    const validIds = new Set<string>()
    const hasValidLrCompare =
      lrCompareTrackId !== null && project.tracks.some((t) => t.id === lrCompareTrackId)

    for (const track of project.tracks) {
      validIds.add(track.id)
      const isLrCompareTrack = hasValidLrCompare && track.id === lrCompareTrackId
      // Live L/R Compare auto-solos the compared track without mutating project Mute/Solo or WAV export
      const audible = hasValidLrCompare
        ? isLrCompareTrack && !track.muted
        : isTrackAudible(project.tracks, track)

      let strip = this.trackStrips.get(track.id)
      if (!strip) {
        strip = buildTrackStripGraph(
          this.ctx,
          {
            volume: track.volume,
            pan: track.pan,
            audible,
            tone: track.tone,
          },
          this.sharedRoomIR,
          true,
        )
        strip.setLrCompareMode(isLrCompareTrack, true)
        strip.output.connect(this.masterGraph.input)
        this.trackStrips.set(track.id, strip)
      } else {
        strip.updateTone(track.tone, false)
        strip.updateMix(track.volume, track.pan, audible, false)
        strip.setLrCompareMode(isLrCompareTrack, false)
      }
    }

    for (const [trackId, strip] of this.trackStrips.entries()) {
      if (!validIds.has(trackId)) {
        strip.disconnect()
        this.trackStrips.delete(trackId)
        this.telemetry.trackPeaks.delete(trackId)
        this.telemetry.trackGainReductionDb.delete(trackId)
        this.bufferPool.deleteTrackContours(trackId)
        const prefix = `${trackId}:`
        for (const k of this.keyRevisions.keys()) {
          if (k.startsWith(prefix)) {
            this.keyRevisions.delete(k)
          }
        }
      }
    }
  }

  private syncMetronomeWithStore(forceRestart = false): void {
    const state = useDawStore.getState()
    if (!state.isPlaying || !this.ctx || this.telemetry.isScrubbing) {
      this.metronome.stopAll()
      this.lastMetronomeKey = ''
      return
    }
    if (!state.project.metronomeEnabled) {
      // Stop only the recurring loop; NEVER kill in-flight count-in clicks!
      this.metronome.stopLoop()
      this.lastMetronomeKey = ''
      return
    }

    const key = `${state.project.bpm}:${state.project.timeSignature}`
    if (!forceRestart && key === this.lastMetronomeKey) return
    this.lastMetronomeKey = key

    if (state.isRecording && this.ctx.currentTime < this.recordStartAudioTime) {
      // Wait until record start point after count-in (exact shared origin)
      this.metronome.start(
        this.ctx,
        this.recordStartAudioTime,
        this.recordStartSongSec,
        state.project.bpm,
        state.project.timeSignature,
        this.recordStartSongSec,
      )
    } else {
      // Share exact same audio clock origin as scheduled clips (zero 20ms drift)
      const currentSongSec = this.getCurrentSongTime()
      this.metronome.start(
        this.ctx,
        this.originAudioTime,
        this.originSongSec,
        state.project.bpm,
        state.project.timeSignature,
        currentSongSec,
      )
    }
  }

  private getCurrentSongTime(): number {
    if (this.telemetry.isScrubbing) return this.telemetry.playheadSec
    if (!this.ctx) return this.telemetry.playheadSec
    const state = useDawStore.getState()
    if (!state.isPlaying) return state.playheadSec
    if (state.isRecording && this.ctx.currentTime < this.recordStartAudioTime) {
      return this.recordStartSongSec
    }
    return Math.max(0, this.originSongSec + (this.ctx.currentTime - this.originAudioTime))
  }

  private resolvePlaybackBufferForProject(
    project: Project,
    track: Track,
    assetId: string,
  ): AudioBuffer | null {
    const dry = this.bufferPool.getDryBuffer(assetId)
    if (!dry) return null

    const params = getEffectivePitchParams(project, track, assetId)
    if (!isPitchProcessingActive(params)) {
      return dry
    }

    const pitchHash = hashPitchSettings(params)
    const rendered = this.bufferPool.getRenderedBuffer(assetId, dry.sampleRate, pitchHash)
    return rendered ?? dry
  }

  private resolvePlaybackBuffer(track: Track, assetId: string): AudioBuffer | null {
    return this.resolvePlaybackBufferForProject(useDawStore.getState().project, track, assetId)
  }

  private fadeAndDisconnectSource(
    record: ActivePlaybackSource,
    fadeStartAudioTime: number,
    fadeSec: number,
  ): void {
    this.activeSources.delete(record)
    const now = this.ctx?.currentTime ?? 0
    const safeStart = Math.max(now, fadeStartAudioTime)
    const stopTime = safeStart + fadeSec + 0.002

    let disconnected = false
    const cleanup = () => {
      if (disconnected) return
      disconnected = true
      try {
        record.src.disconnect()
        record.gain.disconnect()
      } catch {
        // Ignore already-disconnected nodes
      }
    }

    try {
      record.src.onended = cleanup
      record.gain.gain.cancelScheduledValues(safeStart)
      record.gain.gain.setValueAtTime(record.gain.gain.value, safeStart)
      record.gain.gain.linearRampToValueAtTime(0, safeStart + fadeSec)
      record.src.stop(stopTime)
      const fallbackMs = Math.max(25, Math.ceil((stopTime - now) * 1000) + 25)
      setTimeout(cleanup, fallbackMs)
    } catch {
      cleanup()
    }
  }

  private clipsEqual(a: readonly Clip[], b: readonly Clip[]): boolean {
    if (a === b) return true
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      const ca = a[i]
      const cb = b[i]
      if (
        ca.id !== cb.id ||
        ca.assetId !== cb.assetId ||
        ca.timelineStart !== cb.timelineStart ||
        ca.trimStart !== cb.trimStart ||
        ca.duration !== cb.duration
      ) {
        return false
      }
    }
    return true
  }

  private reconcilePlayingClipsWithStore(prevProject: Project, nextProject: Project): void {
    const state = useDawStore.getState()
    if (
      !this.ctx ||
      !state.isPlaying ||
      state.isRecording ||
      state.isCountingIn ||
      this.telemetry.isScrubbing
    ) {
      return
    }

    const now = this.ctx.currentTime
    const prevById = new Map<string, Track>()
    for (const t of prevProject.tracks) {
      prevById.set(t.id, t)
    }
    const nextIds = new Set<string>(nextProject.tracks.map((t) => t.id))

    // Stop sources for removed tracks
    for (const rec of Array.from(this.activeSources)) {
      if (!nextIds.has(rec.trackId)) {
        this.fadeAndDisconnectSource(rec, now, 0.004)
      }
    }

    const reschedAt = Math.max(this.originAudioTime, now + 0.01)
    const reschedSongSec = Math.max(
      this.originSongSec,
      this.originSongSec + (reschedAt - this.originAudioTime),
    )

    // Reschedule any track whose clips changed (add/move/trim/split/delete/undo/redo)
    for (const track of nextProject.tracks) {
      const prevTrack = prevById.get(track.id)
      if (prevTrack && this.clipsEqual(prevTrack.clips, track.clips)) {
        continue
      }
      for (const rec of Array.from(this.activeSources)) {
        if (rec.trackId === track.id) {
          this.fadeAndDisconnectSource(rec, now, 0.004)
        }
      }
      const strip = this.trackStrips.get(track.id)
      if (!strip) continue
      for (const clip of track.clips) {
        this.scheduleClipSource(track, clip, strip, reschedSongSec, reschedAt)
      }
    }
  }

  private scheduleSingleSource(
    trackId: string,
    clip: Clip,
    buffer: AudioBuffer,
    destination: AudioNode,
    role: PlaybackSourceRole,
    gainScale: number,
    when: number,
    offset: number,
    duration: number,
    fadeInSec?: number,
  ): void {
    if (!this.ctx) return

    const src = this.ctx.createBufferSource()
    src.buffer = buffer

    const clipGain = this.ctx.createGain()
    const fadeIn =
      fadeInSec !== undefined
        ? Math.min(fadeInSec, duration * 0.4)
        : Math.min(EDGE_MICRO_FADE_SEC, duration * 0.25)
    const fadeOut = Math.min(EDGE_MICRO_FADE_SEC, duration * 0.25)
    clipGain.gain.setValueAtTime(0, when)
    clipGain.gain.linearRampToValueAtTime(gainScale, when + fadeIn)
    clipGain.gain.setValueAtTime(gainScale, Math.max(when + fadeIn, when + duration - fadeOut))
    clipGain.gain.linearRampToValueAtTime(0, when + duration)

    src.connect(clipGain)
    clipGain.connect(destination)

    const record: ActivePlaybackSource = {
      trackId,
      clipId: clip.id,
      assetId: clip.assetId,
      role,
      clip,
      src,
      gain: clipGain,
    }
    this.activeSources.add(record)

    src.onended = () => {
      this.activeSources.delete(record)
      try {
        src.disconnect()
        clipGain.disconnect()
      } catch {
        // Ignore
      }
    }

    src.start(when, offset, duration)
  }

  private scheduleClipSource(
    track: Track,
    clip: Clip,
    strip: TrackStripGraph,
    fromSongSec: number,
    startAudioTime: number,
    fadeInOverrideSec?: number,
  ): void {
    if (!this.ctx) return

    const clipStart = clip.timelineStart
    const clipEnd = clip.timelineStart + clip.duration
    if (clipEnd <= fromSongSec + 0.001) return

    let when: number
    let offset: number
    let duration: number

    if (clipStart >= fromSongSec) {
      when = startAudioTime + (clipStart - fromSongSec)
      offset = clip.trimStart
      duration = clip.duration
    } else {
      const elapsed = fromSongSec - clipStart
      when = startAudioTime
      offset = clip.trimStart + elapsed
      duration = clip.duration - elapsed
    }

    const fadeIn = clipStart >= fromSongSec ? undefined : fadeInOverrideSec

    if (this.isTrackInLrCompare(track.id)) {
      const dry = this.bufferPool.getDryBuffer(clip.assetId)
      const wet = this.resolvePlaybackBuffer(track, clip.assetId) ?? dry
      if (!dry || !wet) return

      const maxAvailable = Math.min(dry.duration, wet.duration) - offset
      if (maxAvailable <= 0.001) return
      const clampedDur = Math.min(duration, maxAvailable)
      if (clampedDur <= 0.001) return

      // Mono inputs gain +3.01 dB through StereoPannerNode(0) once merged to stereo;
      // scale by 1/sqrt(2) for exact 0.0 dB loudness-neutral L/R comparison.
      const dryScale = dry.numberOfChannels === 1 ? Math.SQRT1_2 : 1.0
      const wetScale = wet.numberOfChannels === 1 ? Math.SQRT1_2 : 1.0

      this.scheduleSingleSource(
        track.id,
        clip,
        dry,
        strip.lrCompareInputL,
        'lr-dry',
        dryScale,
        when,
        offset,
        clampedDur,
        fadeIn,
      )
      this.scheduleSingleSource(
        track.id,
        clip,
        wet,
        strip.lrCompareInputR,
        'lr-wet',
        wetScale,
        when,
        offset,
        clampedDur,
        fadeIn,
      )
      return
    }

    const buffer = this.resolvePlaybackBuffer(track, clip.assetId)
    if (!buffer) return

    const maxAvailable = buffer.duration - offset
    if (maxAvailable <= 0.001) return
    const clampedDur = Math.min(duration, maxAvailable)
    if (clampedDur <= 0.001) return

    this.scheduleSingleSource(
      track.id,
      clip,
      buffer,
      strip.input,
      'normal',
      1.0,
      when,
      offset,
      clampedDur,
      fadeIn,
    )
  }

  private reconcileLrComparePlayback(
    prevTrackId: string | null,
    nextTrackId: string | null,
  ): void {
    const state = useDawStore.getState()
    if (
      !this.ctx ||
      !state.isPlaying ||
      state.isRecording ||
      state.isCountingIn ||
      this.telemetry.isScrubbing
    ) {
      return
    }

    const affected = new Set<string>()
    if (prevTrackId) affected.add(prevTrackId)
    if (nextTrackId) affected.add(nextTrackId)
    if (affected.size === 0) return

    const now = this.ctx.currentTime
    const swapAt = Math.max(this.originAudioTime, now + 0.005)
    const swapSongSec = Math.max(
      this.originSongSec,
      this.originSongSec + (swapAt - this.originAudioTime),
    )

    for (const trackId of affected) {
      for (const rec of Array.from(this.activeSources)) {
        if (rec.trackId === trackId) {
          this.fadeAndDisconnectSource(rec, swapAt, HOTSWAP_CROSSFADE_SEC)
        }
      }
      const track = state.project.tracks.find((t) => t.id === trackId)
      const strip = this.trackStrips.get(trackId)
      if (!track || !strip) continue
      for (const clip of track.clips) {
        this.scheduleClipSource(track, clip, strip, swapSongSec, swapAt, HOTSWAP_CROSSFADE_SEC)
      }
    }
  }

  private scheduleAllClips(fromSongSec: number, startAudioTime: number): void {
    this.stopAllSources()
    this.syncTracksWithStore()
    const { project } = useDawStore.getState()

    // Schedule ALL tracks (muted tracks run at gain=0 so live Mute/Solo toggles ramp in cleanly!)
    for (const track of project.tracks) {
      const strip = this.trackStrips.get(track.id)
      if (!strip) continue
      for (const clip of track.clips) {
        this.scheduleClipSource(track, clip, strip, fromSongSec, startAudioTime)
      }
    }
  }

  private stopAllSources(): void {
    const now = this.ctx?.currentTime ?? 0
    for (const record of Array.from(this.activeSources)) {
      this.fadeAndDisconnectSource(record, now, 0.004)
    }
  }

  /**
   * 15ms crossfade hot-swap when pitchWorker finishes rendering a clip while live playback is running.
   * When L/R Compare is active on `trackId`, ONLY swaps `'lr-wet'` (Right channel) so `'lr-dry'` (Left) stays untouched.
   */
  private hotSwapPlayingSources(trackId: string, assetId: string, nextBuffer: AudioBuffer): void {
    const state = useDawStore.getState()
    if (
      !this.ctx ||
      !state.isPlaying ||
      state.isRecording ||
      state.isCountingIn ||
      this.telemetry.isScrubbing
    ) {
      return
    }
    const strip = this.trackStrips.get(trackId)
    if (!strip) return

    const track = state.project.tracks.find((t) => t.id === trackId)
    if (!track) return
    const currentClipsById = new Map<string, Clip>(track.clips.map((c) => [c.id, c]))

    const now = this.ctx.currentTime
    const swapAt = Math.max(this.originAudioTime, now + 0.005)
    const swapSongSec = this.originSongSec + (swapAt - this.originAudioTime)

    const isLrTrack = this.isTrackInLrCompare(trackId)
    const targetRole: PlaybackSourceRole = isLrTrack ? 'lr-wet' : 'normal'
    const destination: AudioNode = isLrTrack ? strip.lrCompareInputR : strip.input
    const gainScale = isLrTrack && nextBuffer.numberOfChannels === 1 ? Math.SQRT1_2 : 1.0

    const matching = Array.from(this.activeSources).filter(
      (s) => s.trackId === trackId && s.assetId === assetId && s.role === targetRole,
    )

    for (const oldRec of matching) {
      // Always use the latest clip from store; never resurrect deleted clips from stale snapshots
      const clip = currentClipsById.get(oldRec.clipId)
      if (!clip || clip.assetId !== assetId) {
        this.fadeAndDisconnectSource(oldRec, swapAt, 0.004)
        continue
      }

      const clipStart = clip.timelineStart
      const clipEnd = clipStart + clip.duration
      if (clipEnd <= swapSongSec + HOTSWAP_CROSSFADE_SEC + 0.005) continue

      let newWhen: number
      let newOffset: number
      let newDuration: number

      if (clipStart > swapSongSec) {
        newWhen = this.originAudioTime + (clipStart - this.originSongSec)
        newOffset = clip.trimStart
        newDuration = clip.duration
      } else {
        const elapsed = swapSongSec - clipStart
        newWhen = swapAt
        newOffset = clip.trimStart + elapsed
        newDuration = clip.duration - elapsed
      }

      const maxAvail = nextBuffer.duration - newOffset
      if (maxAvail <= 0.005) continue
      newDuration = Math.min(newDuration, maxAvail)
      if (newDuration <= 0.005) continue

      const fadeIn =
        clipStart > swapSongSec
          ? Math.min(EDGE_MICRO_FADE_SEC, newDuration * 0.25)
          : Math.min(HOTSWAP_CROSSFADE_SEC, newDuration * 0.4)

      this.scheduleSingleSource(
        trackId,
        clip,
        nextBuffer,
        destination,
        targetRole,
        gainScale,
        newWhen,
        newOffset,
        newDuration,
        fadeIn,
      )

      // Smoothly crossfade out old source over 15ms, stop, and disconnect via onended
      this.fadeAndDisconnectSource(oldRec, swapAt, HOTSWAP_CROSSFADE_SEC)
    }
  }

  async play(): Promise<void> {
    this.init()
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) return

    if (this.telemetry.isScrubbing) {
      const scrubbedSec = Math.max(
        0,
        Number.isFinite(this.telemetry.playheadSec) ? this.telemetry.playheadSec : 0,
      )
      state.setPlayheadSec(scrubbedSec)
    }
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false

    const myGen = ++this.transportGen
    const ctx = await this.ensureRunningContext()
    const latestState = useDawStore.getState()
    if (
      myGen !== this.transportGen ||
      this.telemetry.isScrubbing ||
      latestState.isRecording ||
      latestState.isCountingIn
    ) {
      return
    }

    this.originSongSec = Math.max(0, latestState.playheadSec)
    this.originAudioTime = ctx.currentTime + PLAYBACK_LOOKAHEAD_SEC

    this.scheduleAllClips(this.originSongSec, this.originAudioTime)

    latestState.setPlaying(true)
    this.telemetry.playheadSec = this.originSongSec
    this.syncMetronomeWithStore(true)
    this.updateActiveFlagAndPump()
  }

  pause(): void {
    this.transportGen++
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) {
      void this.stopRecording()
      return
    }
    const currentSec = this.getCurrentSongTime()
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false
    this.stopAllSources()
    this.metronome.stopAll()
    this.lastMetronomeKey = ''

    this.telemetry.playheadSec = currentSec
    state.setPlayheadSec(currentSec)
    state.setPlaying(false)
    this.resetOutputMeters()
    this.updateActiveFlagAndPump()
  }

  stop(): void {
    this.transportGen++
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) {
      void this.stopRecording()
      return
    }
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false
    this.stopAllSources()
    this.metronome.stopAll()
    this.lastMetronomeKey = ''

    this.telemetry.playheadSec = 0
    state.setPlayheadSec(0)
    state.setPlaying(false)
    this.resetOutputMeters()
    this.updateActiveFlagAndPump()
  }

  seek(sec: number): void {
    const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0)
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn) return

    this.telemetry.playheadSec = clamped
    state.setPlayheadSec(clamped)

    if (state.isPlaying && this.ctx && !this.telemetry.isScrubbing) {
      this.originSongSec = clamped
      this.originAudioTime = this.ctx.currentTime + PLAYBACK_LOOKAHEAD_SEC
      this.scheduleAllClips(this.originSongSec, this.originAudioTime)
      this.syncMetronomeWithStore(true)
    }
  }

  // --- Zero-Glitch Scrubbing API ---

  beginScrub(): void {
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) return
    if (this.telemetry.isScrubbing) return

    this.scrubWasPlaying = state.isPlaying
    this.telemetry.isScrubbing = true
    this.transportGen++

    if (this.scrubWasPlaying) {
      this.stopAllSources()
      this.metronome.stopAll()
      this.lastMetronomeKey = ''
      this.resetOutputMeters()
    }
  }

  scrubTo(sec: number): void {
    if (!this.telemetry.isScrubbing) return
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) return
    const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0)
    this.telemetry.playheadSec = clamped
  }

  endScrub(finalSec: number): void {
    if (!this.telemetry.isScrubbing) return
    const wasPlaying = this.scrubWasPlaying
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false

    const clamped = Math.max(
      0,
      Number.isFinite(finalSec) ? finalSec : this.telemetry.playheadSec,
    )
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) return

    this.telemetry.playheadSec = clamped
    state.setPlayheadSec(clamped)

    if (wasPlaying && state.isPlaying) {
      if (this.ctx && this.ctx.state === 'running') {
        this.originSongSec = clamped
        this.originAudioTime = this.ctx.currentTime + PLAYBACK_LOOKAHEAD_SEC
        this.scheduleAllClips(this.originSongSec, this.originAudioTime)
        this.syncMetronomeWithStore(true)
        this.updateActiveFlagAndPump()
      } else {
        void this.play()
      }
    }
  }

  // --- Soft Reference Pitch Audition API ---

  warmUpAudition(): void {
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) return
    if (this.ctx && this.ctx.state === 'running' && !this.contextInitPromise) return
    void this.ensureRunningContext().catch(() => undefined)
  }

  auditionPitchMidi(midi: number): void {
    const state = useDawStore.getState()
    if (state.isRecording || state.isCountingIn || this.isStartingRecord) return
    if (!Number.isFinite(midi)) return

    const gen = ++this.auditionGen
    if (this.ctx && this.ctx.state === 'running' && !this.contextInitPromise) {
      this.fireAuditionVoice(this.ctx, midi)
      return
    }

    void this.ensureRunningContext()
      .then((ctx) => {
        if (gen !== this.auditionGen) return
        const latest = useDawStore.getState()
        if (latest.isRecording || latest.isCountingIn || this.isStartingRecord) return
        if (this.ctx !== ctx || ctx.state !== 'running') return
        this.fireAuditionVoice(ctx, midi)
      })
      .catch(() => undefined)
  }

  private cancelAuditionVoice(
    voice: ActiveAuditionVoice,
    ctx: AudioContext | null,
    smooth: boolean,
  ): void {
    if (voice.cleaned) {
      this.activeAuditionVoices.delete(voice)
      return
    }

    if (!smooth || !ctx || ctx.state === 'closed') {
      voice.cleanup()
      return
    }

    // Keep already-fading voices tracked in activeAuditionVoices until cleanup() runs
    if (voice.canceling) return
    voice.canceling = true

    const now = ctx.currentTime
    const fadeSec = 0.005
    const stopAt = now + 0.007
    try {
      const param = voice.envGain.gain
      if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now)
      } else {
        param.cancelScheduledValues(now)
        param.setValueAtTime(param.value, now)
      }
      param.linearRampToValueAtTime(0, now + fadeSec)
    } catch {
      voice.cleanup()
      return
    }

    // Isolate osc.stop(stopAt) calls so an InvalidStateError never aborts the 5ms ramp
    try {
      voice.osc1.stop(stopAt)
    } catch {
      // Ignore already-stopped or previously scheduled oscillator stop
    }
    try {
      voice.osc2.stop(stopAt)
    } catch {
      // Ignore already-stopped or previously scheduled oscillator stop
    }

    if (voice.cleanupTimer !== null) {
      clearTimeout(voice.cleanupTimer)
    }
    voice.cleanupTimer = setTimeout(() => {
      voice.cleanup()
    }, 30)
  }

  private stopAllAuditionVoices(smooth = false): void {
    this.auditionGen++
    const ctx = this.ctx
    for (const voice of Array.from(this.activeAuditionVoices)) {
      this.cancelAuditionVoice(voice, ctx, smooth)
    }
  }

  private fireAuditionVoice(ctx: AudioContext, midi: number): void {
    // Smoothly crossfade-cancel any active previous audition voice
    for (const voice of Array.from(this.activeAuditionVoices)) {
      this.cancelAuditionVoice(voice, ctx, true)
    }

    const freq = midiToHz(midi)
    if (!Number.isFinite(freq) || freq <= 0) return

    const now = ctx.currentTime
    const osc1 = ctx.createOscillator()
    osc1.type = 'sine'
    osc1.frequency.setValueAtTime(freq, now)

    const osc2 = ctx.createOscillator()
    osc2.type = 'sine'
    osc2.frequency.setValueAtTime(freq * 2, now)

    const gain1 = ctx.createGain()
    gain1.gain.setValueAtTime(0.83, now)

    const gain2 = ctx.createGain()
    gain2.gain.setValueAtTime(0.166, now)

    const envGain = ctx.createGain()
    const attackEnd = now + 0.008
    const decayEnd = attackEnd + 0.14
    const tailEnd = decayEnd + 0.005
    const stopAt = tailEnd + 0.002

    envGain.gain.setValueAtTime(0, now)
    envGain.gain.linearRampToValueAtTime(0.126, attackEnd)
    envGain.gain.exponentialRampToValueAtTime(0.0001, decayEnd)
    envGain.gain.linearRampToValueAtTime(0, tailEnd)

    osc1.connect(gain1)
    osc2.connect(gain2)
    gain1.connect(envGain)
    gain2.connect(envGain)
    envGain.connect(ctx.destination)

    const voice: ActiveAuditionVoice = {
      osc1,
      osc2,
      gain1,
      gain2,
      envGain,
      cleanupTimer: null,
      canceling: false,
      cleaned: false,
      cleanup: () => {
        if (voice.cleaned) return
        voice.cleaned = true
        voice.canceling = true
        this.activeAuditionVoices.delete(voice)
        if (voice.cleanupTimer !== null) {
          clearTimeout(voice.cleanupTimer)
          voice.cleanupTimer = null
        }
        try {
          osc1.stop()
        } catch {
          // Ignore already-stopped oscillator
        }
        try {
          osc2.stop()
        } catch {
          // Ignore already-stopped oscillator
        }
        try {
          osc1.disconnect()
        } catch {
          // Ignore
        }
        try {
          osc2.disconnect()
        } catch {
          // Ignore
        }
        try {
          gain1.disconnect()
        } catch {
          // Ignore
        }
        try {
          gain2.disconnect()
        } catch {
          // Ignore
        }
        try {
          envGain.disconnect()
        } catch {
          // Ignore
        }
      },
    }

    this.activeAuditionVoices.add(voice)
    osc1.onended = () => {
      voice.cleanup()
    }
    voice.cleanupTimer = setTimeout(
      () => {
        voice.cleanup()
      },
      Math.ceil((stopAt - now) * 1000) + 50,
    )

    osc1.start(now)
    osc2.start(now)
    osc1.stop(stopAt)
    osc2.stop(stopAt)
  }

  // --- Mic Capture Graph & Recording ---

  private attachMicStreamToGraph(stream: MediaStream): void {
    if (!this.ctx) return
    if (this.connectedMicStream === stream && this.recorderWorkletNode && this.micSourceNode) {
      this.recorderWorkletNode.port.postMessage({ type: 'tuner', enabled: this.tunerLeaseActive })
      this.telemetry.liveTuner.active = this.tunerLeaseActive
      return
    }

    this.disconnectMicNodes()

    const micSource = this.ctx.createMediaStreamSource(stream)
    // Preserve discrete multi-channel CoreAudio routing (ch1..ch8) without stereo speaker downmix
    micSource.channelInterpretation = 'discrete'
    const workletNode = new AudioWorkletNode(this.ctx, 'inton-recorder-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCountMode: 'max',
      channelInterpretation: 'discrete',
    })

    // Silent sink keeps AudioWorklet pulling quanta without audible speaker feedback
    const silentSink = this.ctx.createGain()
    silentSink.gain.setValueAtTime(0, this.ctx.currentTime)

    workletNode.port.onmessage = (event: MessageEvent<RecorderWorkletEvent>) => {
      this.handleRecorderWorkletMessage(event.data)
    }

    const cfg = this.micManager.getConfig()
    workletNode.port.postMessage({ type: 'channel', channelMode: cfg.channelMode })
    workletNode.port.postMessage({ type: 'tuner', enabled: this.tunerLeaseActive })

    micSource.connect(workletNode)
    workletNode.connect(silentSink)
    silentSink.connect(this.ctx.destination)

    this.micSourceNode = micSource
    this.recorderWorkletNode = workletNode
    this.silentSinkGain = silentSink
    this.connectedMicStream = stream
    this.telemetry.liveTuner.active = this.tunerLeaseActive
  }

  private resetLiveTunerTelemetry(): void {
    const lt = this.telemetry.liveTuner
    lt.active = false
    lt.voiced = false
    lt.hz = 0
    lt.midi440 = Number.NaN
    lt.confidence = 0
    lt.rms = 0
    lt.lastVoicedAtMs = 0
    lt.lastVoicedHz = 0
    lt.lastVoicedMidi440 = Number.NaN
    lt.traceWriteIdx = 0
    lt.traceCount = 0
  }

  private disconnectMicNodes(): void {
    try {
      this.micSourceNode?.disconnect()
    } catch {
      // Ignore
    }
    try {
      if (this.recorderWorkletNode) {
        this.recorderWorkletNode.port.onmessage = null
        this.recorderWorkletNode.disconnect()
      }
    } catch {
      // Ignore
    }
    try {
      this.silentSinkGain?.disconnect()
    } catch {
      // Ignore
    }
    this.micSourceNode = null
    this.recorderWorkletNode = null
    this.silentSinkGain = null
    this.connectedMicStream = null
    this.telemetry.inputChannelPeaks = [0, 0]
    this.resetLiveTunerTelemetry()
  }

  private handleRecorderWorkletMessage(msg: RecorderWorkletEvent): void {
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'peaks') {
      this.telemetry.inputChannelPeaks = msg.channelPeaks
      this.micManager.reportWorkletPeaks(
        msg.channelCount,
        msg.channelPeaks,
        this.micManager.getConfig().channelMode,
      )
      return
    }

    if (msg.type === 'pitch') {
      if (!this.tunerLeaseActive) return
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const lt = this.telemetry.liveTuner
      lt.active = true
      lt.voiced = Boolean(msg.voiced)
      lt.hz = msg.voiced && Number.isFinite(msg.hz) ? msg.hz : 0
      lt.midi440 = msg.voiced && Number.isFinite(msg.midi440) ? msg.midi440 : Number.NaN
      lt.confidence = Number.isFinite(msg.confidence) ? msg.confidence : 0
      lt.rms = Number.isFinite(msg.rms) ? msg.rms : 0
      if (lt.voiced && lt.hz > 0) {
        lt.lastVoicedAtMs = nowMs
        lt.lastVoicedHz = lt.hz
        lt.lastVoicedMidi440 = lt.midi440
      }

      const writeIdx = lt.traceWriteIdx
      lt.traceTimestamps[writeIdx] = nowMs
      lt.traceHz[writeIdx] = lt.voiced ? lt.hz : 0
      lt.traceVoiced[writeIdx] = lt.voiced ? 1 : 0
      lt.traceWriteIdx = (writeIdx + 1) % LIVE_TUNER_TRACE_CAPACITY
      if (lt.traceCount < LIVE_TUNER_TRACE_CAPACITY) {
        lt.traceCount++
      }
      return
    }

    if (msg.type === 'chunk') {
      this.recordedChunks.push(msg.samples)
      this.recordedSampleCount += msg.samples.length
      this.telemetry.liveRecordingPeaks.push(msg.peak)
      return
    }

    if (msg.type === 'stopped') {
      const resolve = this.stopFlushResolver
      this.stopFlushResolver = null
      resolve?.()
    }
  }

  async acquireMicPreview(): Promise<void> {
    this.init()
    this.previewLeaseActive = true
    this.configureAudioSession('play-and-record')
    try {
      const ctx = await this.ensureRunningContext()
      await this.ensureRecorderWorkletLoaded(ctx)
      const stream = await this.micManager.acquireLease('preview')
      if (!stream) {
        this.previewLeaseActive = false
        if (!this.micManager.hasActiveStream()) {
          this.disconnectMicNodes()
        }
        if (!this.hasActiveCaptureIntent()) {
          this.configureAudioSession('playback')
        }
        return
      }
      if (!this.previewLeaseActive) {
        this.micManager.releaseLease('preview')
        if (!this.micManager.hasActiveStream()) {
          this.disconnectMicNodes()
        }
        if (!this.hasActiveCaptureIntent()) {
          this.configureAudioSession('playback')
        }
        return
      }
      this.attachMicStreamToGraph(stream)
    } catch (err) {
      this.previewLeaseActive = false
      this.micManager.releaseLease('preview')
      if (!this.micManager.hasActiveStream()) {
        this.disconnectMicNodes()
      }
      if (!this.hasActiveCaptureIntent()) {
        this.configureAudioSession('playback')
      }
      const message = err instanceof Error ? err.message : 'Unable to start microphone preview.'
      useDawStore.getState().setActiveBanner({ type: 'error', message })
    } finally {
      this.updateActiveFlagAndPump()
    }
  }

  releaseMicPreview(): void {
    this.previewLeaseActive = false
    this.micManager.releaseLease('preview')
    if (!this.micManager.hasActiveStream()) {
      this.disconnectMicNodes()
    }
    if (!this.hasActiveCaptureIntent()) {
      this.configureAudioSession('playback')
    }
    this.updateActiveFlagAndPump()
  }

  async acquireMicTuner(): Promise<void> {
    this.init()
    const gen = ++this.tunerLeaseGen
    this.tunerLeaseActive = true
    this.configureAudioSession('play-and-record')
    this.resetLiveTunerTelemetry()
    this.telemetry.liveTuner.active = true
    let leaseRequested = false
    try {
      const ctx = await this.ensureRunningContext()
      if (gen !== this.tunerLeaseGen || !this.tunerLeaseActive) {
        return
      }
      await this.ensureRecorderWorkletLoaded(ctx)
      if (gen !== this.tunerLeaseGen || !this.tunerLeaseActive) {
        return
      }
      leaseRequested = true
      const stream = await this.micManager.acquireLease('tuner')
      if (gen !== this.tunerLeaseGen || !this.tunerLeaseActive) {
        if (!this.tunerLeaseActive) {
          this.micManager.releaseLease('tuner')
          this.resetLiveTunerTelemetry()
          if (!this.micManager.hasActiveStream()) {
            this.disconnectMicNodes()
          }
          if (!this.hasActiveCaptureIntent()) {
            this.configureAudioSession('playback')
          }
        }
        return
      }
      if (!stream) {
        this.tunerLeaseActive = false
        this.resetLiveTunerTelemetry()
        if (!this.micManager.hasActiveStream()) {
          this.disconnectMicNodes()
        }
        if (!this.hasActiveCaptureIntent()) {
          this.configureAudioSession('playback')
        }
        return
      }
      this.attachMicStreamToGraph(stream)
    } catch (err) {
      if (gen !== this.tunerLeaseGen) {
        if (leaseRequested && !this.tunerLeaseActive) {
          this.micManager.releaseLease('tuner')
          if (!this.micManager.hasActiveStream()) {
            this.disconnectMicNodes()
          }
          if (!this.hasActiveCaptureIntent()) {
            this.configureAudioSession('playback')
          }
        }
        return
      }
      this.tunerLeaseActive = false
      if (leaseRequested) {
        this.micManager.releaseLease('tuner')
      }
      this.resetLiveTunerTelemetry()
      if (!this.micManager.hasActiveStream()) {
        this.disconnectMicNodes()
      }
      if (!this.hasActiveCaptureIntent()) {
        this.configureAudioSession('playback')
      }
      const message = err instanceof Error ? err.message : 'Unable to start live pitch tuner.'
      useDawStore.getState().setActiveBanner({ type: 'error', message })
    } finally {
      this.updateActiveFlagAndPump()
    }
  }

  releaseMicTuner(): void {
    this.tunerLeaseGen++
    this.tunerLeaseActive = false
    this.resetLiveTunerTelemetry()
    if (this.recorderWorkletNode) {
      try {
        this.recorderWorkletNode.port.postMessage({ type: 'tuner', enabled: false })
      } catch {
        // Ignore if port already closed
      }
    }
    this.micManager.releaseLease('tuner')
    if (!this.micManager.hasActiveStream()) {
      this.disconnectMicNodes()
    }
    if (!this.hasActiveCaptureIntent()) {
      this.configureAudioSession('playback')
    }
    this.updateActiveFlagAndPump()
  }

  async refreshMicDevices(): Promise<void> {
    await this.micManager.refreshDevices()
  }

  async setInputConfig(patch: Partial<AudioInputConfig>): Promise<void> {
    const state = useDawStore.getState()
    const currentDeviceId = this.micManager.getConfig().deviceId
    const wantsDeviceSwitch =
      patch.deviceId !== undefined && patch.deviceId !== currentDeviceId

    if (wantsDeviceSwitch && (state.isRecording || state.isCountingIn || this.isStartingRecord)) {
      state.setActiveBanner({
        type: 'warning',
        message: 'Stop recording before switching audio input devices.',
      })
      const safePatch: Partial<AudioInputConfig> = { ...patch }
      delete safePatch.deviceId
      delete safePatch.deviceLabel
      if (safePatch.channelMode === undefined && safePatch.latencyOffsetMs === undefined) {
        return
      }
      patch = safePatch
    }

    await this.micManager.setConfig(patch)
    const cfg = this.micManager.getConfig()
    if (this.recorderWorkletNode) {
      this.recorderWorkletNode.port.postMessage({
        type: 'channel',
        channelMode: cfg.channelMode,
      })
    }
    if (patch.latencyOffsetMs !== undefined) {
      useDawStore.getState().setLatencyOffsetMs(cfg.latencyOffsetMs)
    }
  }

  getInputConfig(): AudioInputConfig {
    return this.micManager.getConfig()
  }

  getMicDiagnostics(): MicDiagnosticsState {
    return this.micManager.getDiagnostics()
  }

  subscribeDiagnostics(cb: (s: MicDiagnosticsState) => void): () => void {
    return this.micManager.subscribeDiagnostics(cb)
  }

  async requestMicPermissionAndRefresh(): Promise<void> {
    await this.micManager.requestPermissionAndRefresh()
  }

  async startRecording(): Promise<void> {
    this.init()
    const store = useDawStore.getState()
    if (this.openOperationInFlight || this.isStartingRecord || this.isStoppingRecord || store.isRecording || store.isCountingIn) {
      return
    }
    if (store.lrCompareTrackId !== null) {
      store.setLrCompareTrackId(null)
    }
    this.configureAudioSession('play-and-record')

    const myGen = ++this.transportGen
    this.isStartingRecord = true
    const wasScrubbing = this.telemetry.isScrubbing
    const wasScrubbingWhilePlaying = wasScrubbing && this.scrubWasPlaying
    if (wasScrubbing) {
      const scrubbedSec = Math.max(
        0,
        Number.isFinite(this.telemetry.playheadSec) ? this.telemetry.playheadSec : 0,
      )
      store.setPlayheadSec(scrubbedSec)
    }
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false
    if (wasScrubbingWhilePlaying) {
      store.setPlaying(false)
      this.updateActiveFlagAndPump()
    }
    this.stopAllAuditionVoices(false)
    let acquiredRecordLease = false

    try {
      // Find record-armed track; if none armed, arm selected track or first vocal track
      let armedTrack = store.project.tracks.find((t) => t.recordArmed)
      if (!armedTrack) {
        const candidate =
          store.project.tracks.find((t) => t.id === store.selectedTrackId) ??
          store.project.tracks.find((t) => t.kind === 'vocal') ??
          store.project.tracks[0]
        if (!candidate) {
          store.setActiveBanner({
            type: 'warning',
            message: 'Add a vocal track before recording.',
          })
          return
        }
        store.setTrackRecordArmed(candidate.id, true)
        armedTrack = useDawStore.getState().project.tracks.find((t) => t.id === candidate.id)
      }
      if (!armedTrack) return
      const targetTrackId = armedTrack.id

      const ctx = await this.ensureRunningContext()
      if (myGen !== this.transportGen) return

      await this.ensureRecorderWorkletLoaded(ctx)
      if (myGen !== this.transportGen) return

      const stream = await this.micManager.acquireLease('record')
      if (!stream) {
        const diag = this.micManager.getDiagnostics()
        useDawStore.getState().setActiveBanner({
          type: 'error',
          message:
            diag.errorMessage ??
            'Microphone access is unavailable. Check macOS Privacy & Security → Microphone.',
        })
        return
      }
      acquiredRecordLease = true

      // Re-validate transport generation and track existence after async TCC/getUserMedia awaits
      const latestState = useDawStore.getState()
      const validatedTrack =
        latestState.project.tracks.find((t) => t.id === targetTrackId) ??
        latestState.project.tracks.find((t) => t.recordArmed)
      if (myGen !== this.transportGen || !validatedTrack) {
        this.micManager.releaseLease('record')
        acquiredRecordLease = false
        if (!this.micManager.hasActiveStream()) {
          this.disconnectMicNodes()
        }
        return
      }

      this.attachMicStreamToGraph(stream)
      if (!this.recorderWorkletNode) {
        throw new Error('Recorder AudioWorklet failed to initialize.')
      }

      // Stop any prior playback before rolling into recording
      this.stopAllSources()
      this.metronome.stopAll()
      this.lastMetronomeKey = ''

      const project = latestState.project
      this.recordingTrackId = validatedTrack.id
      this.recordStartSongSec = Math.max(0, latestState.playheadSec)
      this.recordedChunks = []
      this.recordedSampleCount = 0

      const baseStartAudioTime = ctx.currentTime + 0.05
      if (project.countInEnabled) {
        const { recordStartAudioTime } = this.metronome.scheduleCountIn(
          ctx,
          baseStartAudioTime,
          project.bpm,
          project.timeSignature,
        )
        this.recordStartAudioTime = recordStartAudioTime
        latestState.setCountingIn(true)
      } else {
        this.recordStartAudioTime = baseStartAudioTime
        latestState.setCountingIn(false)
      }

      this.originSongSec = this.recordStartSongSec
      this.originAudioTime = this.recordStartAudioTime

      // Schedule playback of existing backing/vocal tracks synchronized to record start
      this.scheduleAllClips(this.recordStartSongSec, this.recordStartAudioTime)

      // Initialize live recording telemetry
      this.telemetry.playheadSec = this.recordStartSongSec
      this.telemetry.liveRecordingPeaks = []
      this.telemetry.liveRecordingStartSec = this.recordStartSongSec
      this.telemetry.liveRecordingDurationSec = 0
      this.telemetry.liveRecordingTrackId = validatedTrack.id

      // Start sample-accurate worklet capture
      this.recorderWorkletNode.port.postMessage({
        type: 'channel',
        channelMode: this.micManager.getConfig().channelMode,
      })
      this.recorderWorkletNode.port.postMessage({
        type: 'start',
        startAudioTime: this.recordStartAudioTime,
      })

      latestState.setRecording(true)
      latestState.setPlaying(true)
      this.syncMetronomeWithStore(true)
      this.updateActiveFlagAndPump()
    } catch (err) {
      if (acquiredRecordLease) {
        this.micManager.releaseLease('record')
        if (!this.micManager.hasActiveStream()) {
          this.disconnectMicNodes()
        }
      }
      const message = err instanceof Error ? err.message : 'Failed to start recording.'
      useDawStore.getState().setActiveBanner({ type: 'error', message })
      useDawStore.getState().setRecording(false)
      useDawStore.getState().setCountingIn(false)
      useDawStore.getState().setPlaying(false)
      this.updateActiveFlagAndPump()
    } finally {
      this.isStartingRecord = false
    }
  }

  private stopping: Promise<boolean> | null = null

  private stopAndCommit(): Promise<boolean> {
    if (!this.stopping) {
      this.stopping = this.finishRecording().finally(() => { this.stopping = null })
    }
    return this.stopping
  }

  async stopRecording(): Promise<void> {
    await this.stopAndCommit()
  }

  async saveBeforeClose(): Promise<boolean> {
    const state = useDawStore.getState()
    if (this.openOperationInFlight || this.saving) return false
    if (this.stopping || state.isRecording || state.isCountingIn) {
      if (!(await this.stopAndCommit())) {
        state.setActiveBanner({ type: 'warning', message: 'Could not confirm the entire take. Review the recording before closing.' })
        return false
      }
    }
    return this.saveProject(false)
  }

  private async finishRecording(): Promise<boolean> {
    this.transportGen++
    const store = useDawStore.getState()
    if (!store.isRecording && !store.isCountingIn) return true
    this.isStoppingRecord = true
    let complete = true
    let inserted = false

    try {
      this.stopAllSources()
      this.metronome.stopAll()
      this.lastMetronomeKey = ''

      // Flush partial audio buffer from recorderWorklet cleanly with safety timeout
      if (this.recorderWorkletNode) {
        const flushed = new Promise<void>((resolve) => {
          const timeoutId = setTimeout(() => {
            if (this.stopFlushResolver) {
              this.stopFlushResolver = null
              complete = false
              resolve()
            }
          }, 400)
          this.stopFlushResolver = () => {
            clearTimeout(timeoutId)
            resolve()
          }
        })
        this.recorderWorkletNode.port.postMessage({ type: 'stop' })
        await flushed
      }

      const ctx = this.ctx
      const sampleRate = ctx?.sampleRate ?? 48000
      const totalSamples = this.recordedSampleCount
      const trackId = this.recordingTrackId

      if (ctx && trackId && totalSamples > 0) {
        const monoSamples = concatFloat32Chunks(this.recordedChunks, totalSamples)
        const baseLatency = (ctx.baseLatency ?? 0) + (ctx.outputLatency ?? 0)
        const manualOffsetSec = (useDawStore.getState().project.latencyOffsetMs ?? 0) / 1000
        const totalLatencySec = baseLatency + manualOffsetSec

        const { timelineStart, trimStart } = computeLatencyCompensation(
          this.recordStartSongSec,
          totalLatencySec,
        )

        const rawDurationSec = totalSamples / sampleRate
        const audibleDuration = rawDurationSec - trimStart

        if (audibleDuration >= MIN_CLIP_DURATION_SEC) {
          const audioBuffer = ctx.createBuffer(1, totalSamples, sampleRate)
          audioBuffer.getChannelData(0).set(monoSamples)

          const assetId = generateId()
          this.bufferPool.setDryBuffer(assetId, audioBuffer)

          const takeNumber =
            (useDawStore.getState().project.tracks.find((t) => t.id === trackId)?.clips.length ??
              0) + 1
          const clipName = `Take ${takeNumber}`

          const assetMeta: AssetMeta = {
            id: assetId,
            name: clipName,
            sampleRate,
            numberOfChannels: 1,
            duration: rawDurationSec,
            sourceKind: 'recorded',
          }

          const clip: Clip = {
            id: generateId(),
            assetId,
            name: clipName,
            timelineStart,
            trimStart,
            duration: audibleDuration,
          }

          const committed = useDawStore.getState().commitRecordedClip(trackId, assetMeta, clip)
          if (committed) {
            inserted = true
            this.telemetry.playheadSec = timelineStart + audibleDuration
            useDawStore.getState().setPlayheadSec(this.telemetry.playheadSec)
            this.schedulePitchRendersForProject(true)
          } else {
            // Evict dry buffer immediately if commitRecordedClip rejected the clip
            this.bufferPool.garbageCollect(getReferencedAssetIds(useDawStore.getState()))
          }
        } else {
          useDawStore.getState().setRecording(false)
          useDawStore.getState().setCountingIn(false)
        }
      } else {
        useDawStore.getState().setRecording(false)
        useDawStore.getState().setCountingIn(false)
      }
      return complete && (inserted || (store.isCountingIn && totalSamples === 0))
    } finally {
      this.recordedChunks = []
      this.recordedSampleCount = 0
      this.recordingTrackId = null
      this.telemetry.liveRecordingTrackId = null
      this.telemetry.liveRecordingPeaks = []
      this.telemetry.liveRecordingDurationSec = 0

      useDawStore.getState().setPlaying(false)
      useDawStore.getState().setRecording(false)
      useDawStore.getState().setCountingIn(false)

      // Guaranteed mic lease release & track.stop() in finally
      this.micManager.releaseLease('record')
      if (!this.micManager.hasActiveStream()) {
        this.disconnectMicNodes()
      }
      if (!this.hasActiveCaptureIntent()) {
        this.configureAudioSession('playback')
      }

      this.resetOutputMeters()
      this.isStoppingRecord = false
      this.updateActiveFlagAndPump()
    }
  }

  // --- Pitch Worker Orchestration ---

  private trackAssetKey(trackId: string, assetId: string): string {
    return `${trackId}:${assetId}`
  }

  private handleDisabledBackingTrack(track: Track): void {
    const { project } = useDawStore.getState()
    const uniqueAssetIds = new Set<string>(track.clips.map((c) => c.assetId))
    let swappedAny = false

    for (const assetId of uniqueAssetIds) {
      const key = this.trackAssetKey(track.id, assetId)
      const prevSub = this.lastSubmittedHash.get(key)
      const prevDone = this.lastCompletedHash.get(key)
      const hadNonDry =
        (prevSub !== undefined && !isDryPitchHash(prevSub)) ||
        (prevDone !== undefined && !isDryPitchHash(prevDone)) ||
        this.renderingKeys.has(key) ||
        this.queuedRenderKeys.has(key)

      if (!hadNonDry) continue

      const nextRev = (this.keyRevisions.get(key) ?? 0) + 1
      this.keyRevisions.set(key, nextRev)
      const dryHash = hashPitchSettings(getEffectivePitchParams(project, track, assetId))
      this.lastSubmittedHash.set(key, dryHash)
      this.lastCompletedHash.set(key, dryHash)
      this.renderingKeys.delete(key)
      this.queuedRenderKeys.delete(key)

      const dry = this.bufferPool.getDryBuffer(assetId)
      if (
        dry &&
        useDawStore.getState().isPlaying &&
        !useDawStore.getState().isRecording &&
        !this.telemetry.isScrubbing
      ) {
        this.hotSwapPlayingSources(track.id, assetId, dry)
      }
      swappedAny = true
    }

    if (swappedAny) {
      this.notifyPitchUpdateSubscribers()
    }
  }

  private schedulePitchRendersForProject(immediate = false): void {
    const { project } = useDawStore.getState()
    for (const track of project.tracks) {
      if (track.clips.length === 0) continue
      // Skip pitch analysis on backing tracks unless user explicitly enabled pitch correction,
      // but if pitch was previously enabled and just got disabled, hot-swap back to dry!
      if (track.kind === 'backing' && !track.pitch.enabled) {
        this.handleDisabledBackingTrack(track)
        continue
      }

      const uniqueAssetIds = new Set<string>(track.clips.map((c) => c.assetId))

      let needsWork = false
      for (const assetId of uniqueAssetIds) {
        if (!this.bufferPool.hasDryBuffer(assetId)) continue
        const params = getEffectivePitchParams(project, track, assetId)
        const pitchHash = hashPitchSettings(params)
        const key = this.trackAssetKey(track.id, assetId)
        const hasContour = this.bufferPool.getPitchContour(track.id, assetId) !== null
        const dry = this.bufferPool.getDryBuffer(assetId)
        const hasRendered =
          isDryPitchHash(pitchHash) ||
          (dry !== null &&
            this.bufferPool.getRenderedBuffer(assetId, dry.sampleRate, pitchHash) !== null)
        if (!hasContour || !hasRendered || this.lastSubmittedHash.get(key) !== pitchHash) {
          needsWork = true
          break
        }
      }

      if (!needsWork) continue

      const existingTimer = this.trackDebounceTimers.get(track.id)
      if (existingTimer) {
        clearTimeout(existingTimer)
        this.trackDebounceTimers.delete(track.id)
      }

      if (immediate) {
        this.dispatchTrackPitchRender(track.id)
      } else {
        const timer = setTimeout(() => {
          this.trackDebounceTimers.delete(track.id)
          this.dispatchTrackPitchRender(track.id)
        }, PITCH_DEBOUNCE_MS)
        this.trackDebounceTimers.set(track.id, timer)
      }
    }
  }

  private resetPitchRenderState(): void {
    for (const timer of this.trackDebounceTimers.values()) {
      clearTimeout(timer)
    }
    this.trackDebounceTimers.clear()

    for (const pending of this.pendingJobs.values()) {
      pending.resolve()
    }
    this.pendingJobs.clear()
    this.inFlightKeyJobs.clear()
    this.queuedRenderKeys.clear()
    this.renderingKeys.clear()
    this.lastSubmittedHash.clear()
    this.lastCompletedHash.clear()
    this.analyzedWorkerAssets.clear()
  }

  private dispatchAssetPitchRender(
    trackId: string,
    assetId: string,
    forceFullPcm = false,
  ): void {
    if (!this.pitchWorker) return
    const { project } = useDawStore.getState()
    const track = project.tracks.find((t) => t.id === trackId)
    if (!track || track.clips.length === 0) return
    if (track.kind === 'backing' && !track.pitch.enabled) {
      this.handleDisabledBackingTrack(track)
      return
    }
    if (!track.clips.some((c) => c.assetId === assetId)) return

    const dry = this.bufferPool.getDryBuffer(assetId)
    if (!dry) return

    const params: EffectivePitchParams = getEffectivePitchParams(project, track, assetId)
    const pitchHash = hashPitchSettings(params)
    const isDry = isDryPitchHash(pitchHash)
    const key = this.trackAssetKey(trackId, assetId)

    const existingContour = this.bufferPool.getPitchContour(trackId, assetId)
    const existingRendered = isDry
      ? dry
      : this.bufferPool.getRenderedBuffer(assetId, dry.sampleRate, pitchHash)

    // Keep identical in-flight render untouched so editing Take 1 never drops Take 2
    if (this.inFlightKeyJobs.has(key) && this.lastSubmittedHash.get(key) === pitchHash) {
      return
    }

    // Fast path: already cached with exact same hash & contour and nothing stale in flight
    if (
      existingContour &&
      existingRendered &&
      this.lastCompletedHash.get(key) === pitchHash &&
      !this.inFlightKeyJobs.has(key)
    ) {
      const wasStale =
        this.lastSubmittedHash.get(key) !== pitchHash || this.renderingKeys.has(key)
      this.lastSubmittedHash.set(key, pitchHash)
      this.queuedRenderKeys.delete(key)
      this.renderingKeys.delete(key)
      if (wasStale) {
        if (
          useDawStore.getState().isPlaying &&
          !useDawStore.getState().isRecording &&
          !this.telemetry.isScrubbing
        ) {
          this.hotSwapPlayingSources(trackId, assetId, existingRendered)
        }
        this.notifyPitchUpdateSubscribers()
      }
      return
    }

    const revision = (this.keyRevisions.get(key) ?? 0) + 1
    this.keyRevisions.set(key, revision)

    // 1-in-flight coalescing per (trackId, assetId): avoid queuing duplicate full-PCM jobs
    if (this.inFlightKeyJobs.has(key)) {
      this.queuedRenderKeys.add(key)
      this.lastSubmittedHash.set(key, pitchHash)
      this.renderingKeys.set(key, revision)
      this.notifyPitchUpdateSubscribers()
      return
    }

    const analysisKey = `${assetId}:${Math.round(dry.sampleRate)}`
    const canSkipAudioRender = isDry || (!forceFullPcm && existingRendered !== null)
    const useContourOnly = canSkipAudioRender && this.analyzedWorkerAssets.has(analysisKey)
    let channels: Float32Array[] = []
    let transferables: Transferable[] = []

    if (!useContourOnly) {
      const copied = this.bufferPool.getDryChannelsCopy(assetId)
      if (!copied) return
      channels = copied
      transferables = copied.map((c) => c.buffer)
    }

    const jobId = this.nextJobId++
    this.lastSubmittedHash.set(key, pitchHash)
    this.renderingKeys.set(key, revision)
    this.inFlightKeyJobs.set(key, jobId)

    let resolveJob!: () => void
    const jobPromise = new Promise<void>((resolve) => {
      resolveJob = resolve
    })
    void jobPromise
    this.pendingJobs.set(jobId, { trackId, assetId, revision, resolve: resolveJob })

    const req: PitchWorkerRequest = {
      type: 'render',
      jobId,
      revision,
      trackId,
      assetId,
      sampleRate: dry.sampleRate,
      pitchHash,
      channels,
      params,
      contourOnly: useContourOnly,
    }
    this.pitchWorker.postMessage(req, transferables)
    this.notifyPitchUpdateSubscribers()
  }

  private dispatchTrackPitchRender(trackId: string): void {
    if (!this.pitchWorker) return
    const { project } = useDawStore.getState()
    const track = project.tracks.find((t) => t.id === trackId)
    if (!track || track.clips.length === 0) return
    if (track.kind === 'backing' && !track.pitch.enabled) {
      this.handleDisabledBackingTrack(track)
      return
    }

    const uniqueAssetIds = new Set<string>(track.clips.map((c) => c.assetId))
    for (const assetId of uniqueAssetIds) {
      this.dispatchAssetPitchRender(trackId, assetId)
    }
  }

  private drainQueuedRender(trackId: string, assetId: string): void {
    const key = this.trackAssetKey(trackId, assetId)
    if (!this.queuedRenderKeys.has(key)) return
    this.queuedRenderKeys.delete(key)
    this.dispatchAssetPitchRender(trackId, assetId)
  }

  private handleWorkerMessage(msg: PitchWorkerResponse): void {
    if (!msg || typeof msg !== 'object') return

    // Gate on pendingJobs so stale pre-openProject/loadDemoSession responses can never
    // overwrite state or re-add evicted assetIds to analyzedWorkerAssets.
    const pending = this.pendingJobs.get(msg.jobId)
    if (!pending) return

    if (msg.type === 'error') {
      this.pendingJobs.delete(msg.jobId)
      const key = this.trackAssetKey(pending.trackId, pending.assetId)
      if (this.inFlightKeyJobs.get(key) === msg.jobId) {
        this.inFlightKeyJobs.delete(key)
      }
      // Evict assetId from analyzedWorkerAssets so retries resend full PCM channels
      const prefix = `${pending.assetId}:`
      for (const cachedKey of Array.from(this.analyzedWorkerAssets)) {
        if (cachedKey.startsWith(prefix)) {
          this.analyzedWorkerAssets.delete(cachedKey)
        }
      }
      // Only clear renderingKeys if this error belongs to the current revision
      const errRev = msg.revision ?? pending.revision
      if (this.renderingKeys.get(key) === errRev) {
        this.renderingKeys.delete(key)
      }
      // Clear lastSubmittedHash when no newer render is queued so retries work cleanly
      if (!this.queuedRenderKeys.has(key) && !this.inFlightKeyJobs.has(key)) {
        this.lastSubmittedHash.delete(key)
      }
      pending.resolve()
      this.drainQueuedRender(pending.trackId, pending.assetId)
      this.exportBuffers?.fail(msg.message, pending.assetId)
      console.error('[Inton] pitchWorker job failed:', msg.message)
      this.notifyPitchUpdateSubscribers()
      return
    }

    if (msg.type === 'rendered') {
      this.pendingJobs.delete(msg.jobId)

      const key = this.trackAssetKey(msg.trackId, msg.assetId)
      if (this.inFlightKeyJobs.get(key) === msg.jobId) {
        this.inFlightKeyJobs.delete(key)
      }

      // If dry buffer was evicted while worker was running, discard result without creating AudioContext
      const dry = this.bufferPool.getDryBuffer(msg.assetId)
      if (!dry) {
        this.queuedRenderKeys.delete(key)
        if (this.renderingKeys.get(key) === msg.revision) {
          this.renderingKeys.delete(key)
        }
        pending.resolve()
        return
      }

      this.analyzedWorkerAssets.add(`${msg.assetId}:${Math.round(msg.sampleRate)}`)

      // If a newer coalesced request arrived while this job was in flight, dispatch it immediately
      if (this.queuedRenderKeys.has(key)) {
        pending.resolve()
        this.drainQueuedRender(msg.trackId, msg.assetId)
        return
      }

      const latestRev = this.keyRevisions.get(key) ?? 0
      if (msg.revision < latestRev) {
        pending.resolve()
        return
      }

      const state = useDawStore.getState()
      const trackExists = state.project.tracks.some((t) => t.id === msg.trackId)
      if (!trackExists) {
        if (this.renderingKeys.get(key) === msg.revision) {
          this.renderingKeys.delete(key)
        }
        pending.resolve()
        return
      }

      let renderedBuffer: AudioBuffer | null = dry

      if (!isDryPitchHash(msg.pitchHash)) {
        if (msg.channels.length > 0) {
          const ctx = this.ctx ?? this.createAudioContextGraph()
          const numFrames = msg.channels[0].length
          const buf = ctx.createBuffer(msg.channels.length, numFrames, msg.sampleRate)
          for (let ch = 0; ch < msg.channels.length; ch++) {
            buf.getChannelData(ch).set(msg.channels[ch])
          }
          this.exportBuffers?.capture(msg.assetId, msg.pitchHash, buf)
          this.bufferPool.setRenderedBuffer(msg.assetId, msg.sampleRate, msg.pitchHash, buf)
          renderedBuffer = buf
        } else {
          const cached = this.bufferPool.getRenderedBuffer(
            msg.assetId,
            msg.sampleRate,
            msg.pitchHash,
          )
          if (!cached) {
            // Rendered buffer was LRU-evicted while this contourOnly job was in flight:
            // re-dispatch a full PCM render instead of recording lastCompletedHash & hot-swapping dry.
            this.bufferPool.setPitchContour(msg.trackId, msg.assetId, msg.contour)
            this.lastSubmittedHash.delete(key)
            if (this.lastCompletedHash.get(key) === msg.pitchHash) {
              this.lastCompletedHash.delete(key)
            }
            if (this.renderingKeys.get(key) === msg.revision) {
              this.renderingKeys.delete(key)
            }
            this.dispatchAssetPitchRender(msg.trackId, msg.assetId, true)
            pending.resolve()
            this.notifyPitchUpdateSubscribers()
            return
          }
          renderedBuffer = cached
        }
      }

      this.bufferPool.setPitchContour(msg.trackId, msg.assetId, msg.contour)
      this.lastCompletedHash.set(key, msg.pitchHash)
      if (this.renderingKeys.get(key) === msg.revision) {
        this.renderingKeys.delete(key)
      }

      if (
        renderedBuffer &&
        state.isPlaying &&
        !state.isRecording &&
        !state.isCountingIn &&
        !this.telemetry.isScrubbing
      ) {
        this.hotSwapPlayingSources(msg.trackId, msg.assetId, renderedBuffer)
      }

      pending.resolve()
      this.notifyPitchUpdateSubscribers()
    }
  }

  private exportBuffers: ExportBuffers | null = null

  private async prepareExportBuffers(project: Project): Promise<ExportBuffers> {
    if (this.exportBuffers) throw new Error('An export is already preparing audio.')
    const buffers = new ExportBuffers(project, this.bufferPool)
    this.exportBuffers = buffers
    try {
      // Flush any debounced render timers immediately
      const pendingTrackIds = Array.from(this.trackDebounceTimers.keys())
      for (const trackId of pendingTrackIds) {
        const timer = this.trackDebounceTimers.get(trackId)
        if (timer) clearTimeout(timer)
        this.trackDebounceTimers.delete(trackId)
        this.dispatchTrackPitchRender(trackId)
      }

      this.schedulePitchRendersForProject(true)

      await buffers.wait(() => this.pendingJobs.size > 0 || this.queuedRenderKeys.size > 0)
      return buffers
    } finally {
      this.exportBuffers = null
    }
  }

  getWaveformPeaks(assetId: string, bins = 400): Float32Array | null {
    return this.bufferPool.getWaveformPeaks(assetId, bins)
  }

  getTrackPitchContour(trackId: string, assetId: string): PitchContourOutput | null {
    return this.bufferPool.getPitchContour(trackId, assetId)
  }

  subscribePitchUpdates(cb: () => void): () => void {
    this.pitchUpdateSubscribers.add(cb)
    return () => {
      this.pitchUpdateSubscribers.delete(cb)
    }
  }

  private notifyPitchUpdateSubscribers(): void {
    for (const cb of this.pitchUpdateSubscribers) {
      try {
        cb()
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  isAssetRendering(trackId: string, assetId: string): boolean {
    return this.renderingKeys.has(this.trackAssetKey(trackId, assetId))
  }

  // --- Telemetry Pump (only runs while audio/mic is active) ---

  private resetOutputMeters(): void {
    for (const key of this.telemetry.trackPeaks.keys()) {
      this.telemetry.trackPeaks.set(key, 0)
    }
    for (const key of this.telemetry.trackGainReductionDb.keys()) {
      this.telemetry.trackGainReductionDb.set(key, 0)
    }
    this.telemetry.masterPeakL = 0
    this.telemetry.masterPeakR = 0
    this.telemetry.liveCentsDeviation = null
    this.telemetry.liveDetectedNote = '--'
  }

  private updateActiveFlagAndPump(): void {
    const state = useDawStore.getState()
    const active =
      state.isPlaying ||
      state.isRecording ||
      this.previewLeaseActive ||
      this.tunerLeaseActive ||
      this.micManager.hasActiveStream()
    this.telemetry.isAudioActive = active
    if (active) {
      this.startTelemetryPump()
    } else {
      this.stopTelemetryPump()
    }
  }

  private startTelemetryPump(): void {
    if (this.telemetryRafId !== null || typeof requestAnimationFrame === 'undefined') return
    const tick = () => {
      this.telemetryRafId = null
      this.sampleTelemetryFrame()
      if (this.telemetry.isAudioActive) {
        this.telemetryRafId = requestAnimationFrame(tick)
      }
    }
    this.telemetryRafId = requestAnimationFrame(tick)
  }

  private stopTelemetryPump(): void {
    if (this.telemetryRafId !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.telemetryRafId)
      this.telemetryRafId = null
    }
  }

  private sampleTelemetryFrame(): void {
    const state = useDawStore.getState()
    const ctx = this.ctx
    const playingLive = state.isPlaying && !this.telemetry.isScrubbing

    if (playingLive && ctx) {
      if (state.isRecording) {
        if (ctx.currentTime >= this.recordStartAudioTime) {
          if (state.isCountingIn) {
            state.setCountingIn(false)
          }
          const elapsed = Math.max(0, ctx.currentTime - this.recordStartAudioTime)
          this.telemetry.liveRecordingDurationSec = elapsed
          this.telemetry.playheadSec = this.recordStartSongSec + elapsed
        } else {
          this.telemetry.liveRecordingDurationSec = 0
          this.telemetry.playheadSec = this.recordStartSongSec
        }
      } else {
        this.telemetry.playheadSec = Math.max(
          0,
          this.originSongSec + (ctx.currentTime - this.originAudioTime),
        )
      }
    }

    for (const [trackId, strip] of this.trackStrips.entries()) {
      this.telemetry.trackPeaks.set(trackId, playingLive ? strip.getPeakLevel() : 0)
      this.telemetry.trackGainReductionDb.set(
        trackId,
        playingLive ? strip.getGainReductionDb() : 0,
      )
    }

    if (this.masterGraph && playingLive) {
      const { left, right } = this.masterGraph.getPeaks()
      this.telemetry.masterPeakL = left
      this.telemetry.masterPeakR = right
    } else {
      this.telemetry.masterPeakL = 0
      this.telemetry.masterPeakR = 0
    }

    // Update live pitch readout from selected (or first vocal) track's active clip contour
    if (playingLive && !state.isRecording) {
      const track =
        state.project.tracks.find((t) => t.id === state.selectedTrackId) ??
        state.project.tracks.find((t) => t.kind === 'vocal') ??
        null
      const playhead = this.telemetry.playheadSec
      let foundNote = '--'
      let foundCents: number | null = null

      if (track) {
        const activeClip = track.clips.find(
          (c) => playhead >= c.timelineStart && playhead <= c.timelineStart + c.duration,
        )
        if (activeClip) {
          const contour = this.bufferPool.getPitchContour(track.id, activeClip.assetId)
          if (contour && contour.frameCentersSec.length > 0) {
            const assetTime = activeClip.trimStart + (playhead - activeClip.timelineStart)
            const frameIdx = findNearestFrameIndex(contour.frameCentersSec, assetTime)
            if (frameIdx >= 0 && contour.voiced[frameIdx] === 1) {
              const params = getEffectivePitchParams(state.project, track, activeClip.assetId)
              const activeMidi = isPitchProcessingActive(params)
                ? contour.correctedMidi[frameIdx]
                : contour.rawMidi[frameIdx]
              if (Number.isFinite(activeMidi)) {
                const nearestInt = Math.round(activeMidi)
                foundCents = Math.round((activeMidi - nearestInt) * 100)
                foundNote = midiToNoteName(activeMidi)
              }
            }
          }
        }
      }

      this.telemetry.liveCentsDeviation = foundCents
      this.telemetry.liveDetectedNote = foundNote
    } else {
      this.telemetry.liveCentsDeviation = null
      this.telemetry.liveDetectedNote = '--'
    }
  }

  // --- Audio Import, Demo Session, Project Save/Open, Export WAV ---

  private async decodeArrayBufferToAudioBuffer(
    ctx: AudioContext,
    arrayBuffer: ArrayBuffer,
  ): Promise<AudioBuffer> {
    try {
      return await ctx.decodeAudioData(arrayBuffer.slice(0))
    } catch (webAudioErr) {
      // Fallback to pure-TS WAV decoder for 24-bit/32-bit WAVs if Web Audio rejects them
      try {
        const decoded = decodeWav(new Uint8Array(arrayBuffer))
        const numFrames = decoded.channels[0]?.length ?? 0
        const buf = ctx.createBuffer(decoded.channels.length, numFrames, decoded.sampleRate)
        for (let ch = 0; ch < decoded.channels.length; ch++) {
          buf.getChannelData(ch).set(decoded.channels[ch])
        }
        return buf
      } catch {
        throw webAudioErr
      }
    }
  }

  async importAudioBuffers(
    items: readonly { name: string; arrayBuffer: ArrayBuffer; kind?: TrackKind }[],
    options?: { expectedSessionGen?: number; preSkipped?: readonly string[] },
  ): Promise<{
    importedCount: number
    failed: { name: string; reason: string }[]
    aborted?: boolean
  }> {
    this.init()
    const expectedSessionGen = options?.expectedSessionGen ?? this.sessionGen
    const startProjectId = useDawStore.getState().project.id
    const preSkipped = options?.preSkipped ?? []

    const isStale = () =>
      this.sessionGen !== expectedSessionGen ||
      useDawStore.getState().project.id !== startProjectId

    if (items.length === 0 || isStale()) {
      return { importedCount: 0, failed: [], ...(isStale() ? { aborted: true } : {}) }
    }

    const ctx = await this.ensureAudioContextCreated()
    if (isStale()) return { importedCount: 0, failed: [], aborted: true }

    const failed: { name: string; reason: string }[] = []
    const decodedItems: {
      name: string
      kind: TrackKind
      assetId: string
      buffer: AudioBuffer
      meta: AssetMeta
    }[] = []

    for (const item of items) {
      if (isStale()) return { importedCount: 0, failed: [], aborted: true }
      try {
        const audioBuffer = await this.decodeArrayBufferToAudioBuffer(ctx, item.arrayBuffer)
        if (isStale()) return { importedCount: 0, failed: [], aborted: true }
        if (audioBuffer.duration < MIN_CLIP_DURATION_SEC) {
          failed.push({
            name: item.name,
            reason: `shorter than ${MIN_CLIP_DURATION_SEC}s`,
          })
          continue
        }
        const assetId = generateId()
        const kind: TrackKind = item.kind ?? classifyStemFilename(item.name)
        const meta: AssetMeta = {
          id: assetId,
          name: item.name,
          sampleRate: audioBuffer.sampleRate,
          numberOfChannels: audioBuffer.numberOfChannels,
          duration: audioBuffer.duration,
          sourceKind: 'imported',
        }
        decodedItems.push({ name: item.name, kind, assetId, buffer: audioBuffer, meta })
      } catch (err) {
        if (isStale()) return { importedCount: 0, failed: [], aborted: true }
        failed.push({
          name: item.name,
          reason: err instanceof Error ? err.message : 'unsupported or corrupt audio file',
        })
      }
    }

    if (isStale()) return { importedCount: 0, failed: [], aborted: true }

    const allSkippedMessages = [
      ...preSkipped,
      ...failed.map((f) => `${f.name}: ${f.reason}`),
    ]

    if (decodedItems.length === 0) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message:
          allSkippedMessages.length > 0
            ? `Import failed: ${allSkippedMessages.join('; ')}`
            : 'No valid audio files could be imported.',
      })
      return { importedCount: 0, failed }
    }

    const preCommitState = useDawStore.getState()
    if (preCommitState.isRecording || preCommitState.isCountingIn) {
      return { importedCount: 0, failed, aborted: true }
    }

    const ordered = sortStemImportBatch(decodedItems)
    for (const entry of ordered) {
      this.bufferPool.setDryBuffer(entry.assetId, entry.buffer)
    }

    const storeEntries: ImportedTrackEntry[] = ordered.map((entry) => ({
      asset: entry.meta,
      kind: entry.kind,
      timelineStart: 0,
      name: entry.name,
    }))

    const added = useDawStore.getState().addImportedTracks(storeEntries)
    if (added.length === 0) {
      // Evict orphaned dry buffers immediately if store rejected the import (e.g. recording/count-in)
      this.bufferPool.garbageCollect(getReferencedAssetIds(useDawStore.getState()))
      return { importedCount: 0, failed, aborted: true }
    }

    const vocalCount = added.filter((t) => t.kind === 'vocal').length
    const backingCount = added.length - vocalCount
    const summaryParts: string[] = []
    if (vocalCount > 0) summaryParts.push(`${vocalCount} vocal`)
    if (backingCount > 0) summaryParts.push(`${backingCount} backing`)

    if (allSkippedMessages.length > 0) {
      useDawStore.getState().setActiveBanner({
        type: 'warning',
        message: `Imported ${added.length} track${added.length === 1 ? '' : 's'} (${summaryParts.join(', ')}). Skipped: ${allSkippedMessages.join('; ')}.`,
      })
    } else if (added.length > 1 || vocalCount > 0) {
      useDawStore.getState().setActiveBanner({
        type: 'info',
        message: `Imported ${added.length} track${added.length === 1 ? '' : 's'} (${summaryParts.join(', ')}). Pitch Correction starts OFF until enabled.`,
      })
    }

    return { importedCount: added.length, failed }
  }

  async importAudioBuffer(
    name: string,
    arrayBuffer: ArrayBuffer,
    kind?: TrackKind,
  ): Promise<void> {
    await this.importAudioBuffers([{ name, arrayBuffer, kind }])
  }

  loadDemoSession(): Promise<void> {
    return this.replaceSession(() => this.installDemoSession())
  }

  private async installDemoSession(): Promise<void> {
    const previous = useDawStore.getState().project
    const ctx = await this.ensureAudioContextCreated()
    const demo = generateDemoSession(ctx.sampleRate)

    const vocalBuffer = ctx.createBuffer(
      demo.vocalChannels.length,
      demo.vocalChannels[0].length,
      demo.sampleRate,
    )
    for (let ch = 0; ch < demo.vocalChannels.length; ch++) {
      vocalBuffer.getChannelData(ch).set(demo.vocalChannels[ch])
    }

    const padBuffer = ctx.createBuffer(
      demo.padChannels.length,
      demo.padChannels[0].length,
      demo.sampleRate,
    )
    for (let ch = 0; ch < demo.padChannels.length; ch++) {
      padBuffer.getChannelData(ch).set(demo.padChannels[ch])
    }

    const vocalAssetId = generateId()
    const padAssetId = generateId()

    const vocalTrack = createTrack('vocal', '01 LEAD VOCAL', true)
    vocalTrack.pitch.enabled = true
    vocalTrack.pitch.mode = 'scale'
    vocalTrack.pitch.useProjectKey = true
    vocalTrack.pitch.strength = 0.65
    vocalTrack.pitch.glideMs = 80
    vocalTrack.pitch.vibratoPreserve = 0.7
    vocalTrack.pitch.addVibratoDepthCents = 25
    vocalTrack.pitch.addVibratoRateHz = 5.5
    vocalTrack.pitch.addVibratoOnsetMs = 220
    vocalTrack.tone.hpf = '80'
    vocalTrack.tone.warmthDb = 1.5
    vocalTrack.tone.presenceDb = 1.5
    vocalTrack.tone.airDb = 1.0
    vocalTrack.tone.compress = 0.25
    vocalTrack.tone.room = 0.18

    const vocalClip: Clip = {
      id: generateId(),
      assetId: vocalAssetId,
      name: 'Demo Vocal Take',
      timelineStart: 0,
      trimStart: 0,
      duration: vocalBuffer.duration,
    }
    vocalTrack.clips = [vocalClip]

    const padTrack = createTrack('backing', '02 BACKING PAD', false)
    padTrack.volume = 0.72
    padTrack.pitch.enabled = false
    padTrack.tone.hpf = 'off'

    const padClip: Clip = {
      id: generateId(),
      assetId: padAssetId,
      name: 'C Major Pad',
      timelineStart: 0,
      trimStart: 0,
      duration: padBuffer.duration,
    }
    padTrack.clips = [padClip]

    const demoProject: Project = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: generateId(),
      name: 'Inton Demo Session',
      bpm: demo.bpm,
      timeSignature: '4/4',
      projectKey: 0, // C
      projectScale: 'major',
      metronomeEnabled: false,
      countInEnabled: true,
      latencyOffsetMs: this.micManager.getConfig().latencyOffsetMs,
      tracks: [vocalTrack, padTrack],
      assets: {
        [vocalAssetId]: {
          id: vocalAssetId,
          name: 'Demo Vocal Take',
          sampleRate: vocalBuffer.sampleRate,
          numberOfChannels: vocalBuffer.numberOfChannels,
          duration: vocalBuffer.duration,
          sourceKind: 'demo',
        },
        [padAssetId]: {
          id: padAssetId,
          name: 'C Major Pad',
          sampleRate: padBuffer.sampleRate,
          numberOfChannels: padBuffer.numberOfChannels,
          duration: padBuffer.duration,
          sourceKind: 'demo',
        },
      },
    }

    this.checkReplacement(previous)
    this.sessionGen++
    this.stop()
    this.telemetry.isScrubbing = false
    this.scrubWasPlaying = false
    this.resetPitchRenderState()
    this.bufferPool.clearAll()
    this.bufferPool.setDryBuffer(vocalAssetId, vocalBuffer)
    this.bufferPool.setDryBuffer(padAssetId, padBuffer)

    useDawStore.getState().loadProject(demoProject, [])
    await window.intonApi?.resetActiveProject()
    useDawStore.getState().selectClip(vocalTrack.id, vocalClip.id)
    this.telemetry.playheadSec = 0
    this.syncTracksWithStore()
    this.schedulePitchRendersForProject(true)
  }

  private triggerBrowserDownload(bytes: Uint8Array, filename: string, mimeType: string): void {
    if (typeof document === 'undefined') return
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const blob = new Blob([copy.buffer], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.rel = 'noopener'
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    // Defer revoke by 10s so iOS / iPadOS Safari finishes reading the Blob before invalidation
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  private async deliverBrowserFile(
    bytes: Uint8Array,
    filename: string,
    mimeType: string,
  ): Promise<'shared' | 'downloaded' | 'canceled'> {
    const isIOS =
      typeof navigator !== 'undefined' &&
      detectIsIOSDevice(
        navigator.userAgent ?? '',
        navigator.platform ?? '',
        navigator.maxTouchPoints ?? 0,
      )

    if (
      isIOS &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function' &&
      typeof File !== 'undefined'
    ) {
      try {
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        const file = new File([copy.buffer], filename, { type: mimeType })
        const shareData: ShareData = { files: [file], title: filename }
        if (typeof navigator.canShare !== 'function' || navigator.canShare(shareData)) {
          await navigator.share(shareData)
          return 'shared'
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return 'canceled'
        }
        // Gesture activation may have expired during async render; fall back to direct download
      }
    }

    this.triggerBrowserDownload(bytes, filename, mimeType)
    return 'downloaded'
  }

  private async saveProjectInBrowser(): Promise<boolean> {
    try {
      const savedProjectRef = useDawStore.getState().project
      const requiredAssetIds = Object.keys(savedProjectRef.assets)
      const encoder = new TextEncoder()
      const entries = new Map<string, Uint8Array>()
      entries.set('project.json', encoder.encode(JSON.stringify(savedProjectRef, null, 2)))

      for (const assetId of requiredAssetIds) {
        const buffer = this.bufferPool.getDryBuffer(assetId)
        if (!buffer) {
          throw new Error(`Missing audio buffer for asset ${assetId}`)
        }
        const channels: Float32Array[] = []
        for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
          channels.push(buffer.getChannelData(ch))
        }
        entries.set(`assets/${assetId}.wav`, encodeWav(channels, buffer.sampleRate, 32))
      }

      const zipBytes = createStoreZip(entries, WEB_ARCHIVE_BYTES)
      const baseName =
        savedProjectRef.name.replace(/[/\\:*?"<>|]/g, '_').trim() || 'Untitled Session'
      const filename = baseName.toLowerCase().endsWith('.inton') ? baseName : `${baseName}.inton`
      const outcome = await this.deliverBrowserFile(zipBytes, filename, 'application/octet-stream')
      if (outcome === 'canceled') return false
      // Anchor downloads expose no completion or cancellation event to the page.
      if (outcome === 'downloaded' && this.openOperationInFlight) {
        if (await this.confirmReplacement(true) !== 'save') return false
      }

      const currentState = useDawStore.getState()
      if (currentState.project === savedProjectRef) {
        currentState.markProjectSaved(savedProjectRef.name, requiredAssetIds)
      }
      currentState.setActiveBanner({
        type: 'info',
        message: outcome === 'shared' ? `Shared ${filename}` : `Download requested for ${filename}`,
      })
      return currentState.project === savedProjectRef
    } catch (err) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to save project.',
      })
      return false
    }
  }

  private pickFileInBrowser(): Promise<File | null> {
    return new Promise((resolve) => {
      if (typeof document === 'undefined') {
        resolve(null)
        return
      }
      const input = document.createElement('input')
      input.type = 'file'
      // Intentionally omit `accept` so iPadOS Files never grays out custom `.inton` archives
      input.style.display = 'none'
      let settled = false
      let focusTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (file: File | null) => {
        if (settled) return
        settled = true
        if (focusTimer !== null) {
          clearTimeout(focusTimer)
          focusTimer = null
        }
        window.removeEventListener('focus', onWindowFocus)
        input.remove()
        resolve(file)
      }

      const onWindowFocus = () => {
        // Fallback for browsers (including Safari) that do not fire `cancel` when dismissing the picker
        focusTimer = setTimeout(() => {
          finish(input.files?.[0] ?? null)
        }, 500)
      }

      input.addEventListener('change', () => {
        finish(input.files?.[0] ?? null)
      })
      input.addEventListener('cancel', () => {
        finish(null)
      })
      window.addEventListener('focus', onWindowFocus)
      document.body.appendChild(input)
      input.click()
    })
  }

  private async openProjectInBrowser(previous: Project): Promise<void> {
    const file = await this.pickFileInBrowser()
    if (!file) return

    if (file.size > WEB_ARCHIVE_BYTES) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: 'Project file exceeds the 512 MB browser limit.',
      })
      return
    }

    try {
      const arrayBuf = await file.arrayBuffer()
      const bytes = new Uint8Array(arrayBuf)
      if (bytes.byteLength < 22) {
        throw new Error('Selected file is not a valid .inton project archive.')
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      if (view.getUint32(0, true) !== 0x04034b50) {
        throw new Error('Selected file is not a valid .inton project archive.')
      }

      const entryByName = readStoreZip(bytes, { maxTotalBytes: WEB_ARCHIVE_BYTES })
      const projectData = entryByName.get('project.json')
      if (!projectData) {
        throw new Error('Invalid .inton archive: missing project.json.')
      }

      const projectJson = new TextDecoder().decode(projectData)
      const parsed = JSON.parse(projectJson) as Project
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid .inton project file: malformed JSON root.')
      }
      if (parsed.schemaVersion !== PROJECT_SCHEMA_VERSION) {
        throw new Error(`Unsupported project version: ${String(parsed.schemaVersion)}`)
      }
      if (
        !Array.isArray(parsed.tracks) ||
        !parsed.tracks.every((t) => t !== null && typeof t === 'object' && Array.isArray(t.clips)) ||
        parsed.assets === null ||
        typeof parsed.assets !== 'object' ||
        Array.isArray(parsed.assets)
      ) {
        throw new Error('Invalid .inton project file: corrupted tracks or assets metadata.')
      }

      const preState = useDawStore.getState()
      if (
        preState.isRecording ||
        preState.isCountingIn ||
        preState.isExportModalOpen ||
        preState.isImportModalOpen
      ) {
        throw new Error('Stop recording or close open dialogs before opening another project.')
      }

      const ctx = await this.ensureAudioContextCreated()

      const loadedBuffers = new Map<string, AudioBuffer>()
      const assetIds = Object.keys(parsed.assets)
      for (const assetId of assetIds) {
        const wavData = entryByName.get(`assets/${assetId}.wav`)
        if (!wavData) {
          throw new Error(`Invalid .inton archive: missing assets/${assetId}.wav.`)
        }
        const decoded = decodeWav(wavData)
        const numFrames = decoded.channels[0]?.length ?? 0
        const buf = ctx.createBuffer(decoded.channels.length, numFrames, decoded.sampleRate)
        for (let ch = 0; ch < decoded.channels.length; ch++) {
          buf.getChannelData(ch).set(decoded.channels[ch])
        }
        loadedBuffers.set(assetId, buf)
      }

      const currentState = useDawStore.getState()
      if (
        currentState.isRecording ||
        currentState.isCountingIn ||
        currentState.isExportModalOpen ||
        currentState.isImportModalOpen
      ) {
        throw new Error('Stop recording or close open dialogs before opening another project.')
      }
      if (currentState.isPlaying) {
        this.stop()
      }

      const cleanFileName = file.name.replace(/\.inton$/i, '').trim()
      if (cleanFileName) {
        parsed.name = cleanFileName
      }

      this.checkReplacement(previous)
      validateProjectAudio(parsed, loadedBuffers)
      const loaded = useDawStore.getState().loadProject(parsed, assetIds)
      if (!loaded) {
        throw new Error('Stop recording before opening another project.')
      }

      this.sessionGen++
      this.telemetry.isScrubbing = false
      this.scrubWasPlaying = false
      this.resetPitchRenderState()
      this.bufferPool.clearAll()
      for (const [assetId, buf] of loadedBuffers.entries()) {
        this.bufferPool.setDryBuffer(assetId, buf)
      }

      this.telemetry.playheadSec = 0
      this.syncTracksWithStore()
      this.schedulePitchRendersForProject(true)
    } catch (err) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to open project file.',
      })
    }
  }

  private saving = false

  async saveProject(saveAs: boolean, duringReplacement = false): Promise<boolean> {
    if (this.saving || (this.openOperationInFlight && !duringReplacement)) return false
    this.saving = true
    try {
      return await this.writeProject(saveAs)
    } catch (err) {
      useDawStore.getState().setActiveBanner({
        type: 'error', message: err instanceof Error ? err.message : 'Failed to save project.',
      })
      return false
    } finally {
      this.saving = false
    }
  }

  private async writeProject(saveAs: boolean): Promise<boolean> {
    this.init()
    const api = window.intonApi
    if (!api) {
      return this.saveProjectInBrowser()
    }

    const savedProjectRef = useDawStore.getState().project
    const requiredAssetIds = Object.keys(savedProjectRef.assets)

    const beginRes = await api.beginSaveProject({
      projectJson: JSON.stringify(savedProjectRef, null, 2),
      saveAs,
      suggestedName: savedProjectRef.name,
      requiredAssetIds,
    })

    if (beginRes.canceled) return false
    if (beginRes.error || !beginRes.transferId) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: beginRes.error ?? 'Unable to begin saving project.',
      })
      return false
    }

    const transferId = beginRes.transferId
    try {
      const toUpload = beginRes.assetIdsToUpload ?? []
      for (const assetId of toUpload) {
        const buffer = this.bufferPool.getDryBuffer(assetId)
        if (!buffer) {
          throw new Error(`Missing audio buffer for asset ${assetId}`)
        }
        const channels: Float32Array[] = []
        for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
          channels.push(buffer.getChannelData(ch))
        }
        const wavBytes = encodeWav(channels, buffer.sampleRate, 32)
        for (let offset = 0; offset < wavBytes.byteLength; offset += IPC_CHUNK_BYTES) {
          const slice = wavBytes.subarray(
            offset,
            Math.min(wavBytes.byteLength, offset + IPC_CHUNK_BYTES),
          )
          const chunkRes = await api.writeProjectAssetChunk({
            transferId,
            assetId,
            data: slice,
          })
          if (!chunkRes.ok) {
            throw new Error(chunkRes.error ?? `Failed to upload asset ${assetId}`)
          }
        }
      }

      const commitRes = await api.commitProjectSave({ transferId })
      if (!commitRes.ok) {
        throw new Error(commitRes.error ?? 'Failed to commit project save.')
      }

      // Only clear isDirty if the project was NOT mutated while the save dialog/upload was open
      const currentState = useDawStore.getState()
      if (currentState.project === savedProjectRef) {
        currentState.markProjectSaved(commitRes.savedName, commitRes.persistedAssetIds)
      } else if (commitRes.persistedAssetIds) {
        currentState.setPersistedAssetIds(commitRes.persistedAssetIds)
      }
      return currentState.project === savedProjectRef
    } catch (err) {
      await api.closeProjectTransfer({ transferId }).catch(() => undefined)
      throw err
    }
  }

  private checkReplacement(previous: Project): void {
    const state = useDawStore.getState()
    if (
      state.project !== previous ||
      state.isCountingIn ||
      state.isRecording ||
      state.isExportModalOpen ||
      state.isImportModalOpen
    ) {
      throw new Error('The current session changed. Try opening the project again.')
    }
  }

  private async openProjectFromTransfer(openRes: OpenProjectResult, previous: Project): Promise<void> {
    const api = window.intonApi
    if (!api) return
    if (openRes.canceled) return
    if (openRes.error || !openRes.transferId || !openRes.projectJson) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: openRes.error ?? 'Failed to open project file.',
      })
      return
    }

    const transferId = openRes.transferId
    try {
      const parsed = JSON.parse(openRes.projectJson) as Project
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid .inton project file: malformed JSON root.')
      }
      if (parsed.schemaVersion !== PROJECT_SCHEMA_VERSION) {
        throw new Error(`Unsupported project version: ${String(parsed.schemaVersion)}`)
      }
      if (
        !Array.isArray(parsed.tracks) ||
        !parsed.tracks.every((t) => t !== null && typeof t === 'object' && Array.isArray(t.clips)) ||
        parsed.assets === null ||
        typeof parsed.assets !== 'object' ||
        Array.isArray(parsed.assets)
      ) {
        throw new Error('Invalid .inton project file: corrupted tracks or assets metadata.')
      }

      const preState = useDawStore.getState()
      if (
        preState.isRecording ||
        preState.isCountingIn ||
        preState.isExportModalOpen ||
        preState.isImportModalOpen
      ) {
        throw new Error('Stop recording or close open dialogs before opening another project.')
      }

      const ctx = await this.ensureAudioContextCreated()
      const assetSizes = openRes.assetSizes ?? {}
      const loadedBuffers = new Map<string, AudioBuffer>()

      for (const [assetId, expectedSize] of Object.entries(assetSizes)) {
        const chunks: Uint8Array[] = []
        let offset = 0
        let totalRead = 0
        while (true) {
          const res = await api.readProjectAssetChunk({
            transferId,
            assetId,
            offset,
            length: IPC_CHUNK_BYTES,
          })
          if (res.data.byteLength > 0) {
            chunks.push(res.data)
            offset += res.data.byteLength
            totalRead += res.data.byteLength
          }
          if (res.done || (expectedSize > 0 && totalRead >= expectedSize)) break
          if (res.data.byteLength === 0) break
        }

        const merged = new Uint8Array(totalRead)
        let writePos = 0
        for (const chunk of chunks) {
          merged.set(chunk, writePos)
          writePos += chunk.byteLength
        }

        const decoded = decodeWav(merged)
        const numFrames = decoded.channels[0]?.length ?? 0
        const buf = ctx.createBuffer(decoded.channels.length, numFrames, decoded.sampleRate)
        for (let ch = 0; ch < decoded.channels.length; ch++) {
          buf.getChannelData(ch).set(decoded.channels[ch])
        }
        loadedBuffers.set(assetId, buf)
      }

      // Re-check busy state right before mutating store or bufferPool (recording/dialog could start during async reads)
      const currentState = useDawStore.getState()
      if (
        currentState.isRecording ||
        currentState.isCountingIn ||
        currentState.isExportModalOpen ||
        currentState.isImportModalOpen
      ) {
        throw new Error('Stop recording or close open dialogs before opening another project.')
      }
      if (currentState.isPlaying) {
        this.stop()
      }

      if (openRes.projectName) {
        parsed.name = openRes.projectName
      }

      this.checkReplacement(previous)
      validateProjectAudio(parsed, loadedBuffers)
      const commitRes = await api.commitProjectOpen({ transferId })
      if (!commitRes.ok) {
        throw new Error(commitRes.error ?? 'Failed to finalize opened project.')
      }
      try {
        this.checkReplacement(previous)
      } catch (err) {
        // A last-moment edit must not be saved to the newly selected file.
        await api.resetActiveProject()
        throw err
      }
      const loaded = useDawStore.getState().loadProject(parsed, Object.keys(assetSizes))
      if (!loaded) {
        throw new Error('Stop recording before opening another project.')
      }

      this.sessionGen++
      this.telemetry.isScrubbing = false
      this.scrubWasPlaying = false
      this.resetPitchRenderState()
      this.bufferPool.clearAll()
      for (const [assetId, buf] of loadedBuffers.entries()) {
        this.bufferPool.setDryBuffer(assetId, buf)
      }

      this.telemetry.playheadSec = 0
      this.syncTracksWithStore()
      this.schedulePitchRendersForProject(true)
    } catch (err) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to load project.',
      })
    } finally {
      await api.closeProjectTransfer({ transferId }).catch(() => undefined)
    }
  }

  openProject(): Promise<void> {
    return this.replaceSession(async () => {
      const previous = useDawStore.getState().project
      const api = window.intonApi
      if (!api) return this.openProjectInBrowser(previous)
      await this.openProjectFromTransfer(await api.openProject(), previous)
    })
  }

  async handleExternalOpenRequest(req: ExternalOpenRequest): Promise<void> {
    this.init()
    const api = window.intonApi
    if (!api) return

    if (this.handledExternalRequestIds.has(req.requestId)) {
      return
    }

    if (this.openOperationInFlight || this.saving || this.isStartingRecord) {
      await api.rejectExternalOpen({ requestId: req.requestId }).catch(() => undefined)
      useDawStore.getState().setActiveBanner({
        type: 'warning',
        message: 'A project open operation is already in progress.',
      })
      return
    }

    this.handledExternalRequestIds.add(req.requestId)
    if (this.handledExternalRequestIds.size > 64) {
      const oldest = this.handledExternalRequestIds.values().next().value
      if (oldest !== undefined) {
        this.handledExternalRequestIds.delete(oldest)
      }
    }

    const s = useDawStore.getState()
    if (s.isRecording || s.isCountingIn || s.isExportModalOpen || s.isImportModalOpen) {
      await api.rejectExternalOpen({ requestId: req.requestId }).catch(() => undefined)
      useDawStore.getState().setActiveBanner({
        type: 'warning',
        message: 'Stop recording or close open dialogs before opening another project.',
      })
      return
    }

    this.openOperationInFlight = true
    try {
      let previous = s.project
      await api.setDirtyState(s.isDirty, false)
      let openRes = await api.acceptExternalOpen({ requestId: req.requestId })
      if (openRes.saveRequested) {
        if (previous !== useDawStore.getState().project || !(await this.saveProject(false, true))) {
          await api.rejectExternalOpen({ requestId: req.requestId })
          return
        }
        previous = useDawStore.getState().project
        openRes = await api.acceptExternalOpen({ requestId: req.requestId })
      }
      if (openRes.canceled) return

      const afterDialog = useDawStore.getState()
      if (
        afterDialog.isRecording ||
        afterDialog.isCountingIn ||
        afterDialog.isExportModalOpen ||
        afterDialog.isImportModalOpen
      ) {
        if (openRes.transferId) {
          await api.closeProjectTransfer({ transferId: openRes.transferId }).catch(() => undefined)
        }
        afterDialog.setActiveBanner({
          type: 'warning',
          message: 'Stop recording or close open dialogs before opening another project.',
        })
        return
      }

      if (afterDialog.isPlaying) {
        this.stop()
      }
      this.telemetry.isScrubbing = false
      this.scrubWasPlaying = false

      await this.openProjectFromTransfer(openRes, previous)
    } catch (err) {
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to open project file.',
      })
    } finally {
      this.openOperationInFlight = false
    }
  }

  async exportStereoWav(options: ExportWavOptions): Promise<void> {
    await this.exportStereoAudio({
      ...options,
      format: 'wav',
      mp3BitrateKbps: 320,
    })
  }

  async exportStereoAudio(options: ExportAudioOptions): Promise<void> {
    this.init()
    const api = window.intonApi
    const isMp3 = options.format === 'mp3'
    const ext = isMp3 ? '.mp3' : '.wav'
    const mimeType = isMp3 ? 'audio/mpeg' : 'audio/wav'
    const formatLabel = isMp3 ? `stereo MP3 (${options.mp3BitrateKbps} kbps)` : 'stereo WAV'

    let transferId: string | undefined
    if (api) {
      const beginRes = await api.beginExportWav({
        defaultFilename: options.filename,
        format: options.format,
      })
      if (beginRes.canceled) return
      if (beginRes.error || !beginRes.transferId) {
        useDawStore.getState().setActiveBanner({
          type: 'error',
          message: beginRes.error ?? 'Failed to open export destination.',
        })
        return
      }
      transferId = beginRes.transferId
    }

    try {
      const exportProject = useDawStore.getState().project
      const buffers = await this.prepareExportBuffers(exportProject)

      const encodedBytes = await exportProjectToAudio({
        project: exportProject,
        options,
        resolveClipBuffer: (clip) => buffers.resolve(clip),
      })

      if (api && transferId) {
        for (let offset = 0; offset < encodedBytes.byteLength; offset += IPC_CHUNK_BYTES) {
          const slice = encodedBytes.subarray(
            offset,
            Math.min(encodedBytes.byteLength, offset + IPC_CHUNK_BYTES),
          )
          const chunkRes = await api.writeExportWavChunk({
            transferId,
            data: slice,
          })
          if (!chunkRes.ok) {
            throw new Error(chunkRes.error ?? `Failed to write ${options.format.toUpperCase()} export chunk.`)
          }
        }

        const commitRes = await api.commitExportWav({ transferId })
        if (!commitRes.ok) {
          throw new Error(commitRes.error ?? `Failed to finalize ${options.format.toUpperCase()} export.`)
        }
        useDawStore.getState().setActiveBanner({
          type: 'info',
          message: `Exported ${formatLabel}: ${commitRes.savedName ?? options.filename}`,
        })
      } else if (typeof document !== 'undefined') {
        const filename = options.filename.toLowerCase().endsWith(ext)
          ? options.filename
          : `${options.filename}${ext}`
        const outcome = await this.deliverBrowserFile(encodedBytes, filename, mimeType)
        if (outcome === 'canceled') return
        useDawStore.getState().setActiveBanner({
          type: 'info',
          message:
            outcome === 'shared'
              ? `Shared ${formatLabel}: ${filename}`
              : `Exported ${formatLabel}: ${filename}`,
        })
      }
    } catch (err) {
      if (api && transferId) {
        await api.closeProjectTransfer({ transferId }).catch(() => undefined)
      }
      useDawStore.getState().setActiveBanner({
        type: 'error',
        message: err instanceof Error ? err.message : `${options.format.toUpperCase()} export failed.`,
      })
    }
  }
}

export const audioEngine = new AudioEngine()
