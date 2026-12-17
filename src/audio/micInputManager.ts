import { clamp } from '../shared/musicTheory'
import type {
  AudioInputConfig,
  AudioInputDeviceInfo,
  InputChannelMode,
  MicDiagnosticsState,
  MicPermissionStatus,
} from '../shared/types'

export type MicLeaseKind = 'preview' | 'record' | 'tuner'

const STORAGE_KEY = 'inton.audioInputConfig.v1'
const BLUETOOTH_LABEL_REGEX = /airpods|bluetooth|hands-free|headset|wh-1000|bose|beats|buds/i
const SILENT_ZERO_THRESHOLD = 1e-7
const SIGNAL_DETECT_THRESHOLD = 0.001 // -60 dBFS
const SILENT_ZERO_WINDOW_MS = 2000
const DEVICE_CHANGE_DEBOUNCE_MS = 250

const VALID_CHANNEL_MODES: ReadonlySet<string> = new Set<InputChannelMode>([
  'ch1',
  'ch2',
  'ch3',
  'ch4',
  'ch5',
  'ch6',
  'ch7',
  'ch8',
  'mix12',
])

export function detectBluetoothHfp(
  trackSampleRate: number | undefined,
  deviceLabel: string,
  outputLatencySec: number,
): boolean {
  const lowSampleRate = (trackSampleRate ?? 48000) <= 24000
  const bluetoothName = BLUETOOTH_LABEL_REGEX.test(deviceLabel)
  const highLatency = Number.isFinite(outputLatencySec) && outputLatencySec > 0.08
  return lowSampleRate || bluetoothName || highLatency
}

export type AudioSessionMode = 'auto' | 'playback' | 'play-and-record'

export function setNavigatorAudioSessionType(sessionType: AudioSessionMode): void {
  try {
    const nav =
      typeof navigator !== 'undefined'
        ? (navigator as unknown as { audioSession?: { type: string } })
        : null
    if (nav?.audioSession && 'type' in nav.audioSession) {
      if (nav.audioSession.type !== sessionType) {
        nav.audioSession.type = sessionType
      }
    }
  } catch {
    // Ignore unsupported audioSession APIs
  }
}

export function ensureCaptureAudioSession(): void {
  setNavigatorAudioSessionType('play-and-record')
}

function isAudioSessionCategoryError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return /audiosession/i.test(msg) && /compat|capture|category/i.test(msg)
}

export function detectIsIOSDevice(
  userAgent: string,
  platform: string,
  maxTouchPoints: number,
): boolean {
  return (
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (platform === 'MacIntel' && maxTouchPoints > 1)
  )
}

function loadPersistedConfig(): AudioInputConfig {
  const fallback: AudioInputConfig = {
    deviceId: '',
    deviceLabel: '',
    channelMode: 'ch1',
    latencyOffsetMs: 0,
  }
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<AudioInputConfig>
    const channelMode: InputChannelMode =
      typeof parsed.channelMode === 'string' && VALID_CHANNEL_MODES.has(parsed.channelMode)
        ? (parsed.channelMode as InputChannelMode)
        : 'ch1'
    return {
      deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : '',
      deviceLabel: typeof parsed.deviceLabel === 'string' ? parsed.deviceLabel : '',
      channelMode,
      latencyOffsetMs:
        typeof parsed.latencyOffsetMs === 'number'
          ? Math.round(clamp(parsed.latencyOffsetMs, -250, 250))
          : 0,
    }
  } catch {
    return fallback
  }
}

function persistConfig(config: AudioInputConfig): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config))
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try {
      track.onmute = null
      track.onunmute = null
      track.onended = null
      track.stop()
    } catch {
      // Ignore already stopped tracks
    }
  }
}

function getSelectedChannelIndices(channelMode: InputChannelMode, channelCount: number): number[] {
  if (channelMode === 'mix12') {
    return channelCount >= 2 ? [0, 1] : [0]
  }
  if (channelMode.startsWith('ch')) {
    const idx = Number.parseInt(channelMode.slice(2), 10) - 1
    if (Number.isFinite(idx) && idx >= 0) return [idx]
  }
  return [0]
}

export class MicInputManager {
  private config: AudioInputConfig = loadPersistedConfig()
  private leases = new Set<MicLeaseKind>()
  private activeStream: MediaStream | null = null
  private pendingOpen: Promise<MediaStream | null> | null = null
  private openGen = 0
  private hasProbedLabels = false

  private outputLatencySec = 0
  private contextSampleRate = 48000
  private trackSampleRate: number | undefined = undefined
  private zeroSinceMs: number | null = null

  private deviceChangeTimer: ReturnType<typeof setTimeout> | null = null
  private readonly boundDeviceChange: () => void

  private diagnosticsListeners = new Set<(state: MicDiagnosticsState) => void>()
  private onTrackEndedCallback: (() => void) | null = null
  private onDevicesChangedCallback: (() => void) | null = null
  private onStreamReplacedCallback: ((stream: MediaStream | null) => void) | null = null

  private diagnostics: MicDiagnosticsState
  private readonly isIOS: boolean

  constructor() {
    this.isIOS =
      typeof navigator !== 'undefined' &&
      detectIsIOSDevice(
        navigator.userAgent ?? '',
        navigator.platform ?? '',
        navigator.maxTouchPoints ?? 0,
      )
    const isMacOS =
      typeof window !== 'undefined' && Boolean(window.intonApi && window.intonApi.platform === 'darwin')
    const isDev = typeof window !== 'undefined' && Boolean(window.intonApi?.isDev)

    this.diagnostics = {
      permissionStatus: isMacOS ? 'not-determined' : 'granted',
      isMacOS,
      isDev,
      sampleRate: 48000,
      detectedChannels: 1,
      activeDeviceId: this.config.deviceId,
      activeDeviceLabel: this.config.deviceLabel || 'System Default',
      devices: [],
      isBluetoothWarning: false,
      silentZeroWarning: 'none',
      suggestedChannelIndex: null,
      isTrackMuted: false,
      errorMessage: null,
    }

    this.boundDeviceChange = () => {
      if (this.deviceChangeTimer !== null) {
        clearTimeout(this.deviceChangeTimer)
      }
      this.deviceChangeTimer = setTimeout(() => {
        this.deviceChangeTimer = null
        void this.handleDeviceChange()
      }, DEVICE_CHANGE_DEBOUNCE_MS)
    }

    if (
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.addEventListener === 'function'
    ) {
      navigator.mediaDevices.addEventListener('devicechange', this.boundDeviceChange)
    }
  }

  setOnTrackEnded(cb: (() => void) | null): void {
    this.onTrackEndedCallback = cb
  }

  setOnDevicesChanged(cb: (() => void) | null): void {
    this.onDevicesChangedCallback = cb
  }

  setOnStreamReplaced(cb: ((stream: MediaStream | null) => void) | null): void {
    this.onStreamReplacedCallback = cb
  }

  getConfig(): AudioInputConfig {
    return { ...this.config }
  }

  getDiagnostics(): MicDiagnosticsState {
    return {
      ...this.diagnostics,
      devices: this.diagnostics.devices.map((d) => ({ ...d })),
    }
  }

  subscribeDiagnostics(cb: (state: MicDiagnosticsState) => void): () => void {
    this.diagnosticsListeners.add(cb)
    cb(this.getDiagnostics())
    return () => {
      this.diagnosticsListeners.delete(cb)
    }
  }

  private emitDiagnostics(): void {
    const snapshot = this.getDiagnostics()
    for (const cb of this.diagnosticsListeners) {
      try {
        cb(snapshot)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private updateDiagnostics(patch: Partial<MicDiagnosticsState>): void {
    this.diagnostics = { ...this.diagnostics, ...patch }
    this.emitDiagnostics()
  }

  hasAnyLease(): boolean {
    return this.leases.size > 0
  }

  hasActiveStream(): boolean {
    return (
      this.activeStream !== null &&
      this.activeStream.getAudioTracks().some((t) => t.readyState === 'live')
    )
  }

  getActiveStream(): MediaStream | null {
    return this.hasActiveStream() ? this.activeStream : null
  }

  updateAudioContextStats(sampleRate: number, outputLatencySec: number): void {
    if (Number.isFinite(sampleRate) && sampleRate > 0) {
      this.contextSampleRate = Math.round(sampleRate)
    }
    if (Number.isFinite(outputLatencySec) && outputLatencySec >= 0) {
      this.outputLatencySec = outputLatencySec
    }
    const isBluetoothWarning = detectBluetoothHfp(
      this.trackSampleRate,
      this.diagnostics.activeDeviceLabel,
      this.outputLatencySec,
    )
    this.updateDiagnostics({
      sampleRate: this.trackSampleRate ?? this.contextSampleRate,
      isBluetoothWarning,
    })
  }

  async refreshPermissionStatus(): Promise<MicPermissionStatus> {
    if (typeof window !== 'undefined' && window.intonApi?.getMicPermissionStatus) {
      try {
        const status = await window.intonApi.getMicPermissionStatus()
        this.updateDiagnostics({ permissionStatus: status })
        return status
      } catch {
        return this.diagnostics.permissionStatus
      }
    }
    return this.diagnostics.permissionStatus
  }

  async requestPermissionAndRefresh(): Promise<void> {
    if (typeof window !== 'undefined' && window.intonApi?.requestMicPermission) {
      try {
        const res = await window.intonApi.requestMicPermission()
        this.updateDiagnostics({
          permissionStatus: res.status,
          errorMessage: res.granted
            ? null
            : 'Microphone permission is required to record. Enable Inton in macOS Privacy & Security → Microphone.',
        })
      } catch (err) {
        this.updateDiagnostics({
          errorMessage:
            err instanceof Error ? err.message : 'Failed to request microphone permission.',
        })
      }
    }
    await this.refreshDevices()
  }

  async refreshDevices(): Promise<void> {
    const status = await this.refreshPermissionStatus()

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return
    }

    let rawDevices = await navigator.mediaDevices.enumerateDevices()
    let audioInputs = rawDevices.filter((d) => d.kind === 'audioinput')

    // On macOS/Chromium, labels stay empty until one getUserMedia probe runs after TCC is granted.
    const needsLabelProbe =
      !this.hasProbedLabels &&
      status === 'granted' &&
      audioInputs.length > 0 &&
      audioInputs.every((d) => !d.label)

    if (needsLabelProbe && typeof navigator.mediaDevices.getUserMedia === 'function') {
      let probeStream: MediaStream | null = null
      try {
        ensureCaptureAudioSession()
        probeStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        })
        // Only mark labels probed when the probe actually succeeded
        this.hasProbedLabels = true
      } catch {
        // Ignore probe failures so future retries can re-probe once hardware/permission recovers
      } finally {
        stopMediaStream(probeStream)
        if (this.leases.size === 0 && !this.hasActiveStream()) {
          setNavigatorAudioSessionType('playback')
        }
      }
      rawDevices = await navigator.mediaDevices.enumerateDevices()
      audioInputs = rawDevices.filter((d) => d.kind === 'audioinput')
    }

    const devices: AudioInputDeviceInfo[] = audioInputs.map((d, idx) => ({
      deviceId: d.deviceId,
      label: d.label || (d.deviceId === 'default' ? 'System Default' : `Audio Input ${idx + 1}`),
    }))

    let errorMessage = this.diagnostics.errorMessage
    const isFallbackDeviceWarning = Boolean(errorMessage?.startsWith('Saved microphone "'))

    // Validate persisted { deviceId, deviceLabel } cleanly without silently swapping
    if (this.config.deviceId && this.config.deviceId !== 'default') {
      const exactMatch = devices.find((d) => d.deviceId === this.config.deviceId)
      if (exactMatch) {
        if (exactMatch.label && exactMatch.label !== this.config.deviceLabel) {
          this.config = { ...this.config, deviceLabel: exactMatch.label }
          persistConfig(this.config)
        }
        if (
          errorMessage?.includes('unplugged') ||
          errorMessage?.includes('disconnected') ||
          isFallbackDeviceWarning
        ) {
          errorMessage = null
        }
      } else {
        // Check if macOS rotated the deviceId for the exact same labeled device
        const labelMatch = this.config.deviceLabel
          ? devices.find((d) => d.label === this.config.deviceLabel)
          : undefined
        if (labelMatch) {
          this.config = { ...this.config, deviceId: labelMatch.deviceId }
          persistConfig(this.config)
          errorMessage = null
        } else if (devices.length > 0 && !isFallbackDeviceWarning) {
          // Preserve active fallback-device warning when openMediaStream() triggers refreshDevices()
          const savedName = this.config.deviceLabel || 'Saved microphone'
          errorMessage = `"${savedName}" is disconnected. Reconnect it or choose another input.`
        }
      }
    }

    this.updateDiagnostics({
      devices,
      errorMessage,
    })
  }

  private async handleDeviceChange(): Promise<void> {
    await this.refreshDevices()
    this.onDevicesChangedCallback?.()
  }

  async setConfig(patch: Partial<AudioInputConfig>): Promise<void> {
    const prevDeviceId = this.config.deviceId
    const wantsDeviceSwitch = patch.deviceId !== undefined && patch.deviceId !== prevDeviceId

    if (wantsDeviceSwitch && this.leases.has('record')) {
      this.updateDiagnostics({
        errorMessage: 'Stop recording before switching audio input devices.',
      })
      // Still allow non-disruptive updates (channelMode, latencyOffsetMs) without swapping stream
      const safePatch: Partial<AudioInputConfig> = { ...patch }
      delete safePatch.deviceId
      delete safePatch.deviceLabel
      if (safePatch.channelMode === undefined && safePatch.latencyOffsetMs === undefined) {
        return
      }
      patch = safePatch
    }

    const nextChannelMode: InputChannelMode =
      patch.channelMode && VALID_CHANNEL_MODES.has(patch.channelMode)
        ? patch.channelMode
        : this.config.channelMode

    let nextLabel = patch.deviceLabel ?? this.config.deviceLabel
    if (patch.deviceId !== undefined && patch.deviceLabel === undefined) {
      if (!patch.deviceId || patch.deviceId === 'default') {
        nextLabel = 'System Default'
      } else {
        const found = this.diagnostics.devices.find((d) => d.deviceId === patch.deviceId)
        if (found) nextLabel = found.label
      }
    }

    this.config = {
      deviceId: patch.deviceId !== undefined ? patch.deviceId : this.config.deviceId,
      deviceLabel: nextLabel,
      channelMode: nextChannelMode,
      latencyOffsetMs:
        patch.latencyOffsetMs !== undefined
          ? Math.round(clamp(patch.latencyOffsetMs, -250, 250))
          : this.config.latencyOffsetMs,
    }
    persistConfig(this.config)

    // Reset silent-zero timer whenever channel or device changes
    this.zeroSinceMs = null
    this.updateDiagnostics({
      silentZeroWarning: 'none',
      suggestedChannelIndex: null,
      activeDeviceId: this.config.deviceId,
      activeDeviceLabel: this.config.deviceLabel || 'System Default',
    })

    // If device changed while a stream is leased, reopen stream cleanly on new device
    if (patch.deviceId !== undefined && patch.deviceId !== prevDeviceId && this.leases.size > 0) {
      await this.reopenActiveStream()
    }
  }

  private async reopenActiveStream(): Promise<void> {
    const gen = ++this.openGen
    const oldStream = this.activeStream
    this.activeStream = null
    stopMediaStream(oldStream)

    const openPromise = this.openMediaStream(gen)
    this.pendingOpen = openPromise

    try {
      const nextStream = await openPromise
      if (gen !== this.openGen || this.leases.size === 0) {
        stopMediaStream(nextStream)
        if (this.leases.size === 0) {
          this.activeStream = null
          this.onStreamReplacedCallback?.(null)
        }
        return
      }
      if (this.activeStream && this.activeStream !== nextStream) {
        stopMediaStream(this.activeStream)
      }
      this.activeStream = nextStream
      this.onStreamReplacedCallback?.(nextStream)
    } finally {
      if (this.pendingOpen === openPromise) {
        this.pendingOpen = null
      }
      if (this.leases.size === 0) {
        this.forceStopStream()
      }
    }
  }

  private async openMediaStream(gen: number): Promise<MediaStream | null> {
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      this.updateDiagnostics({
        errorMessage:
          'Microphone recording requires HTTPS (or localhost). Open Inton over HTTPS in your browser.',
      })
      return null
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      this.updateDiagnostics({
        errorMessage: 'Web Audio microphone capture is unavailable in this environment.',
      })
      return null
    }

    // Ensure macOS permission status is fresh
    const status = await this.refreshPermissionStatus()
    if (gen !== this.openGen || this.leases.size === 0) return null

    if (
      this.diagnostics.isMacOS &&
      (status === 'not-determined' || status === 'unknown') &&
      window.intonApi?.requestMicPermission
    ) {
      const req = await window.intonApi.requestMicPermission()
      this.updateDiagnostics({ permissionStatus: req.status })
      if (!req.granted) {
        this.updateDiagnostics({
          errorMessage: 'Microphone access was denied. Enable Inton in macOS Privacy & Security → Microphone.',
        })
        return null
      }
    } else if (this.diagnostics.isMacOS && (status === 'denied' || status === 'restricted')) {
      this.updateDiagnostics({
        errorMessage:
          'Microphone permission is denied. Open macOS Privacy & Security → Microphone and relaunch Inton.',
      })
      return null
    }

    if (gen !== this.openGen || this.leases.size === 0) return null

    const baseFlags: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    }

    const wantsExplicitDevice = Boolean(this.config.deviceId && this.config.deviceId !== 'default')

    const tryAcquire = async (constraints: MediaTrackConstraints): Promise<MediaStream> => {
      ensureCaptureAudioSession()
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: constraints })
      } catch (err) {
        if (isAudioSessionCategoryError(err)) {
          // iOS Safari can reject capture if an earlier 'playback' category transition hadn't settled;
          // reset to 'auto' so WebKit negotiates capture cleanly, then retry once.
          setNavigatorAudioSessionType('auto')
          return await navigator.mediaDevices.getUserMedia({ audio: constraints })
        }
        throw err
      }
    }

    let stream: MediaStream | null = null
    let fellBackToDefault = false

    try {
      const primary: MediaTrackConstraints = {
        ...baseFlags,
        channelCount: { ideal: 8 },
        ...(wantsExplicitDevice ? { deviceId: { exact: this.config.deviceId } } : {}),
      }
      stream = await tryAcquire(primary)
    } catch (err) {
      const errName = err instanceof DOMException || err instanceof Error ? err.name : ''
      if (errName === 'OverconstrainedError' || errName === 'NotFoundError') {
        // Retry 1: relax channelCount first while preserving explicit deviceId & all 3 false flags
        if (errName === 'OverconstrainedError') {
          try {
            stream = await tryAcquire({
              ...baseFlags,
              ...(wantsExplicitDevice ? { deviceId: { exact: this.config.deviceId } } : {}),
            })
          } catch {
            // Fall through to retry 2
          }
        }

        // Retry 2: relax deviceId & channelCount while ALWAYS preserving echoCancellation/NS/AGC = false
        if (!stream) {
          try {
            stream = await tryAcquire({ ...baseFlags })
            fellBackToDefault = wantsExplicitDevice
          } catch (fallbackErr) {
            const msg =
              fallbackErr instanceof Error
                ? fallbackErr.message
                : 'Unable to open audio input device.'
            this.updateDiagnostics({ errorMessage: msg })
            return null
          }
        }
      } else if (errName === 'NotAllowedError' || errName === 'SecurityError') {
        this.updateDiagnostics({
          permissionStatus: 'denied',
          errorMessage: this.isIOS
            ? 'Microphone access was denied. Enable Microphone in iOS Settings → Safari → Microphone (or tap aA in the address bar).'
            : this.diagnostics.isMacOS
              ? 'Microphone access blocked by macOS. Enable Inton in Privacy & Security → Microphone.'
              : 'Microphone access was denied. Allow microphone permission for this site in your browser settings.',
        })
        return null
      } else {
        const msg = err instanceof Error ? err.message : 'Unable to open microphone stream.'
        this.updateDiagnostics({ errorMessage: msg })
        return null
      }
    }

    if (!stream) return null

    // If superseded or all leases released while getUserMedia was pending, stop immediately
    if (gen !== this.openGen || this.leases.size === 0) {
      stopMediaStream(stream)
      return null
    }

    // Attach lifecycle handlers to the primary audio track
    const audioTrack = stream.getAudioTracks()[0]
    if (audioTrack) {
      const settings = audioTrack.getSettings()
      this.trackSampleRate = settings.sampleRate
      const label = audioTrack.label || this.config.deviceLabel || 'System Default'
      const deviceId = settings.deviceId || this.config.deviceId || 'default'

      const isBluetoothWarning = detectBluetoothHfp(
        this.trackSampleRate,
        label,
        this.outputLatencySec,
      )

      const warningMsg = fellBackToDefault
        ? `Saved microphone "${this.config.deviceLabel || this.config.deviceId}" is unavailable. Using "${label}".`
        : null

      this.updateDiagnostics({
        permissionStatus: 'granted',
        sampleRate: this.trackSampleRate ?? this.contextSampleRate,
        detectedChannels: Math.max(1, settings.channelCount ?? 1),
        activeDeviceId: deviceId,
        activeDeviceLabel: label,
        isBluetoothWarning,
        isTrackMuted: audioTrack.muted,
        errorMessage: warningMsg,
      })

      audioTrack.onmute = () => {
        this.updateDiagnostics({ isTrackMuted: true })
      }
      audioTrack.onunmute = () => {
        this.updateDiagnostics({ isTrackMuted: false })
      }
      audioTrack.onended = () => {
        if (this.activeStream === stream) {
          this.activeStream = null
        }
        this.updateDiagnostics({
          isTrackMuted: false,
          errorMessage: 'Audio input disconnected during capture.',
        })
        this.onTrackEndedCallback?.()
      }
    }

    // Refresh device list now that a live stream guarantees readable CoreAudio labels
    this.hasProbedLabels = true
    void this.refreshDevices()

    return stream
  }

  /**
   * Acquire a ref-counted microphone lease (`'preview'` or `'record'`).
   * Shares a single MediaStream across both leases without re-opening.
   */
  async acquireLease(lease: MicLeaseKind): Promise<MediaStream | null> {
    this.leases.add(lease)

    if (this.hasActiveStream() && !this.pendingOpen) {
      return this.activeStream
    }

    while (this.pendingOpen) {
      const inFlight = this.pendingOpen
      let stream: MediaStream | null = null
      try {
        stream = await inFlight
      } catch (err) {
        this.leases.delete(lease)
        if (this.leases.size === 0) {
          this.forceStopStream()
        }
        throw err
      }

      if (!this.leases.has(lease)) {
        if (this.leases.size === 0) {
          this.forceStopStream()
        }
        return null
      }

      if (this.pendingOpen && this.pendingOpen !== inFlight) {
        // Superseded by a newer reopenActiveStream(); await the latest promise
        continue
      }

      if (stream && this.hasActiveStream()) {
        return this.activeStream
      }

      this.leases.delete(lease)
      if (this.leases.size === 0) {
        this.forceStopStream()
      }
      return null
    }

    const gen = ++this.openGen
    const openPromise = this.openMediaStream(gen)
    this.pendingOpen = openPromise

    try {
      const stream = await openPromise

      if (gen !== this.openGen) {
        stopMediaStream(stream)
        if (!this.leases.has(lease)) {
          if (this.leases.size === 0) {
            this.forceStopStream()
          }
          return null
        }
        if (this.pendingOpen && this.pendingOpen !== openPromise) {
          return this.acquireLease(lease)
        }
        if (this.hasActiveStream()) {
          return this.activeStream
        }
        this.leases.delete(lease)
        if (this.leases.size === 0) {
          this.forceStopStream()
        }
        return null
      }

      if (!stream) {
        // Remove failed lease so it never locks the mic open or triggers secret reopens
        this.leases.delete(lease)
        if (this.leases.size === 0) {
          this.forceStopStream()
        }
        return null
      }

      if (!this.leases.has(lease)) {
        if (this.leases.size === 0) {
          stopMediaStream(stream)
          this.forceStopStream()
        } else {
          if (this.activeStream && this.activeStream !== stream) {
            stopMediaStream(this.activeStream)
          }
          this.activeStream = stream
        }
        return null
      }

      if (this.activeStream && this.activeStream !== stream) {
        stopMediaStream(this.activeStream)
      }
      this.activeStream = stream
      return stream
    } catch (err) {
      this.leases.delete(lease)
      if (this.leases.size === 0) {
        this.forceStopStream()
      }
      throw err
    } finally {
      if (this.pendingOpen === openPromise) {
        this.pendingOpen = null
      }
      if (this.leases.size === 0) {
        this.forceStopStream()
      }
    }
  }

  /**
   * Release a lease. When both `'preview'` and `'record'` leases reach 0,
   * all MediaStreamTracks are stopped immediately (clearing the macOS orange mic dot).
   */
  releaseLease(lease: MicLeaseKind): void {
    this.leases.delete(lease)
    if (this.leases.size === 0) {
      this.forceStopStream()
    }
  }

  private forceStopStream(): void {
    this.openGen++
    const stream = this.activeStream
    this.activeStream = null
    try {
      stopMediaStream(stream)
    } finally {
      this.zeroSinceMs = null
      this.updateDiagnostics({
        isTrackMuted: false,
        silentZeroWarning: 'none',
        suggestedChannelIndex: null,
      })
    }
  }

  /**
   * Feed per-channel worklet peak readings (~20 Hz) for dynamic channel count
   * and >2s digital-zero detection.
   */
  reportWorkletPeaks(
    channelCount: number,
    channelPeaks: readonly number[],
    channelMode: InputChannelMode,
    nowMs = performance.now(),
  ): void {
    const safeChannels = Math.max(1, channelCount)
    let dirty = false
    const patch: Partial<MicDiagnosticsState> = {}

    if (safeChannels !== this.diagnostics.detectedChannels) {
      patch.detectedChannels = safeChannels
      dirty = true
    }

    const selectedIndices = getSelectedChannelIndices(channelMode, safeChannels)
    let selectedPeak = 0
    for (const idx of selectedIndices) {
      const p = channelPeaks[idx] ?? 0
      if (p > selectedPeak) selectedPeak = p
    }

    if (selectedPeak <= SILENT_ZERO_THRESHOLD) {
      if (this.zeroSinceMs === null) {
        this.zeroSinceMs = nowMs
      } else if (nowMs - this.zeroSinceMs >= SILENT_ZERO_WINDOW_MS) {
        // Check if another discrete channel has real signal (> -60 dBFS)
        let bestOtherIdx: number | null = null
        let bestOtherPeak = SIGNAL_DETECT_THRESHOLD
        for (let ch = 0; ch < channelPeaks.length; ch++) {
          if (selectedIndices.includes(ch)) continue
          const p = channelPeaks[ch] ?? 0
          if (p > bestOtherPeak) {
            bestOtherPeak = p
            bestOtherIdx = ch
          }
        }

        if (bestOtherIdx !== null) {
          if (
            this.diagnostics.silentZeroWarning !== 'other-channel' ||
            this.diagnostics.suggestedChannelIndex !== bestOtherIdx
          ) {
            patch.silentZeroWarning = 'other-channel'
            patch.suggestedChannelIndex = bestOtherIdx
            dirty = true
          }
        } else {
          const allStrictZero = channelPeaks.every((p) => p <= SILENT_ZERO_THRESHOLD)
          if (allStrictZero && this.diagnostics.silentZeroWarning !== 'all-zero') {
            patch.silentZeroWarning = 'all-zero'
            patch.suggestedChannelIndex = null
            dirty = true
          }
        }
      }
    } else {
      this.zeroSinceMs = null
      if (
        this.diagnostics.silentZeroWarning !== 'none' ||
        this.diagnostics.suggestedChannelIndex !== null
      ) {
        patch.silentZeroWarning = 'none'
        patch.suggestedChannelIndex = null
        dirty = true
      }
    }

    if (dirty) {
      this.updateDiagnostics(patch)
    }
  }

  dispose(): void {
    if (this.deviceChangeTimer !== null) {
      clearTimeout(this.deviceChangeTimer)
      this.deviceChangeTimer = null
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.removeEventListener === 'function'
    ) {
      navigator.mediaDevices.removeEventListener('devicechange', this.boundDeviceChange)
    }
    this.leases.clear()
    this.forceStopStream()
    this.diagnosticsListeners.clear()
  }
}
