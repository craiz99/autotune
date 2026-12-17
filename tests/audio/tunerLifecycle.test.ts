import { afterEach, describe, expect, it, vi } from 'vitest'
import { AudioEngine } from '@audio/audioEngine'
import { MicInputManager } from '@audio/micInputManager'
import { useDawStore } from '@store/dawStore'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('AudioEngine live tuner mic lease lifecycle', () => {
  const engines: AudioEngine[] = []
  const managers: MicInputManager[] = []
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.dispose()
    }
    while (managers.length > 0) {
      managers.pop()?.dispose()
    }
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc)
    } else {
      delete (globalThis as Record<string, unknown>).navigator
    }
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc)
    } else {
      delete (globalThis as Record<string, unknown>).window
    }
    useDawStore.getState().setActiveBanner(null)
  })

  it('does not request a mic lease if the tuner closes while the worklet is still loading', async () => {
    const engine = new AudioEngine()
    engines.push(engine)

    const fakeCtx = {} as AudioContext
    const workletDeferred = createDeferred<void>()
    const acquireLeaseSpy = vi.fn(async () => ({ id: 'unexpected-stream' }) as unknown as MediaStream)
    const releaseLeaseSpy = vi.fn()
    const attachSpy = vi.fn()

    const internal = engine as unknown as {
      init: () => void
      ensureRunningContext: () => Promise<AudioContext>
      ensureRecorderWorkletLoaded: (ctx: AudioContext) => Promise<void>
      attachMicStreamToGraph: (stream: MediaStream) => void
      micManager: {
        acquireLease: typeof acquireLeaseSpy
        releaseLease: typeof releaseLeaseSpy
        hasActiveStream: () => boolean
      }
    }

    internal.init = vi.fn()
    internal.ensureRunningContext = vi.fn(async () => fakeCtx)
    internal.ensureRecorderWorkletLoaded = vi.fn(() => workletDeferred.promise)
    internal.attachMicStreamToGraph = attachSpy
    internal.micManager.acquireLease = acquireLeaseSpy
    internal.micManager.releaseLease = releaseLeaseSpy
    internal.micManager.hasActiveStream = vi.fn(() => false)

    // Start opening the tuner; await stops at worklet loading
    const acquirePromise = engine.acquireMicTuner()
    await Promise.resolve()

    // User closes the tuner before the worklet finishes loading
    engine.releaseMicTuner()

    // Worklet finishes loading afterwards
    workletDeferred.resolve()
    await acquirePromise

    expect(acquireLeaseSpy).not.toHaveBeenCalled()
    expect(attachSpy).not.toHaveBeenCalled()
    expect(engine.telemetry.liveTuner.active).toBe(false)
    expect(useDawStore.getState().activeBanner).toBeNull()
  })

  it('ignores stale failures and completions when quickly closing and reopening the tuner', async () => {
    const engine = new AudioEngine()
    engines.push(engine)

    const fakeCtx = {} as AudioContext
    const fakeStream = { id: 'reopened-stream' } as unknown as MediaStream
    const firstWorkletDeferred = createDeferred<void>()
    let workletCallCount = 0

    const acquireLeaseSpy = vi.fn(async () => fakeStream)
    const releaseLeaseSpy = vi.fn()
    const attachSpy = vi.fn()

    const internal = engine as unknown as {
      init: () => void
      ensureRunningContext: () => Promise<AudioContext>
      ensureRecorderWorkletLoaded: (ctx: AudioContext) => Promise<void>
      attachMicStreamToGraph: (stream: MediaStream) => void
      micManager: {
        acquireLease: typeof acquireLeaseSpy
        releaseLease: typeof releaseLeaseSpy
        hasActiveStream: () => boolean
      }
    }

    internal.init = vi.fn()
    internal.ensureRunningContext = vi.fn(async () => fakeCtx)
    internal.ensureRecorderWorkletLoaded = vi.fn(() => {
      workletCallCount++
      return workletCallCount === 1 ? firstWorkletDeferred.promise : Promise.resolve()
    })
    internal.attachMicStreamToGraph = attachSpy
    internal.micManager.acquireLease = acquireLeaseSpy
    internal.micManager.releaseLease = releaseLeaseSpy
    internal.micManager.hasActiveStream = vi.fn(() => true)

    // Open #1 stalls on worklet load -> user closes -> user immediately reopens #2
    const firstAcquire = engine.acquireMicTuner()
    await Promise.resolve()
    engine.releaseMicTuner()

    const secondAcquire = engine.acquireMicTuner()
    await secondAcquire

    expect(acquireLeaseSpy).toHaveBeenCalledTimes(1)
    expect(attachSpy).toHaveBeenCalledWith(fakeStream)
    expect(engine.telemetry.liveTuner.active).toBe(true)

    const releaseCallsBeforeStaleError = releaseLeaseSpy.mock.calls.length

    // Stale open #1 rejects afterwards — must NOT clobber open #2's active lease or show a banner
    firstWorkletDeferred.reject(new Error('stale worklet load error'))
    await firstAcquire

    expect(releaseLeaseSpy.mock.calls.length).toBe(releaseCallsBeforeStaleError)
    expect(engine.telemetry.liveTuner.active).toBe(true)
    expect(useDawStore.getState().activeBanner).toBeNull()
  })

  it('sets iOS audioSession to play-and-record for tuner/preview and never downgrades while active', async () => {
    const audioSession = { type: 'playback' }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { audioSession, userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { isSecureContext: true },
    })

    const engine = new AudioEngine()
    engines.push(engine)

    const fakeCtx = {} as AudioContext
    const fakeStream = { id: 'ios-stream' } as unknown as MediaStream
    let seenSessionAtLease = ''

    const internal = engine as unknown as {
      init: () => void
      ensureRunningContext: () => Promise<AudioContext>
      ensureRecorderWorkletLoaded: (ctx: AudioContext) => Promise<void>
      attachMicStreamToGraph: (stream: MediaStream) => void
      micManager: {
        acquireLease: (kind: string) => Promise<MediaStream | null>
        releaseLease: (kind: string) => void
        hasAnyLease: () => boolean
        hasActiveStream: () => boolean
      }
    }

    const activeLeases = new Set<string>()
    internal.init = vi.fn()
    internal.ensureRunningContext = vi.fn(async () => fakeCtx)
    internal.ensureRecorderWorkletLoaded = vi.fn(async () => undefined)
    internal.attachMicStreamToGraph = vi.fn()
    internal.micManager.acquireLease = vi.fn(async (kind: string) => {
      seenSessionAtLease = audioSession.type
      activeLeases.add(kind)
      return fakeStream
    })
    internal.micManager.releaseLease = vi.fn((kind: string) => {
      activeLeases.delete(kind)
    })
    internal.micManager.hasAnyLease = () => activeLeases.size > 0
    internal.micManager.hasActiveStream = () => activeLeases.size > 0

    // Opening tuner must switch audioSession from 'playback' to 'play-and-record' BEFORE acquireLease
    await engine.acquireMicTuner()
    expect(seenSessionAtLease).toBe('play-and-record')
    expect(audioSession.type).toBe('play-and-record')

    // Calling unlockAudioSync() (e.g. tapping Play/UI) while tuner is open MUST NOT downgrade to 'playback'
    engine.unlockAudioSync()
    expect(audioSession.type).toBe('play-and-record')

    // Opening mic preview while tuner is active keeps 'play-and-record'
    await engine.acquireMicPreview()
    expect(audioSession.type).toBe('play-and-record')

    // Closing only preview while tuner is still active keeps 'play-and-record'
    engine.releaseMicPreview()
    expect(audioSession.type).toBe('play-and-record')

    // Closing the final capture lease restores 'playback'
    engine.releaseMicTuner()
    expect(audioSession.type).toBe('playback')
  })

  it('switches audioSession before getUserMedia and retries with auto on iOS AudioSession category error', async () => {
    const audioSession = { type: 'playback' }
    const observedSessionTypes: string[] = []
    let callCount = 0

    const fakeTrack = {
      readyState: 'live',
      muted: false,
      label: 'iPhone Microphone',
      getSettings: () => ({ sampleRate: 48000, channelCount: 1, deviceId: 'default' }),
      stop: vi.fn(),
      onmute: null,
      onunmute: null,
      onended: null,
    }
    const fakeStream = {
      getAudioTracks: () => [fakeTrack],
      getTracks: () => [fakeTrack],
    } as unknown as MediaStream

    const getUserMediaSpy = vi.fn(async () => {
      observedSessionTypes.push(audioSession.type)
      callCount++
      if (callCount === 1) {
        throw new Error('AudioSession category is not compatible with audio capture.')
      }
      return fakeStream
    })

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        audioSession,
        userAgent: 'iPhone',
        platform: 'iPhone',
        maxTouchPoints: 5,
        mediaDevices: {
          getUserMedia: getUserMediaSpy,
          enumerateDevices: vi.fn(async () => [
            { kind: 'audioinput', deviceId: 'default', label: 'iPhone Microphone' },
          ]),
        },
      },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { isSecureContext: true },
    })

    const micManager = new MicInputManager()
    managers.push(micManager)

    const stream = await micManager.acquireLease('record')
    expect(stream).toBe(fakeStream)
    // First attempt ran with 'play-and-record'; retry on WebKit AudioSession error fell back to 'auto'
    expect(observedSessionTypes).toEqual(['play-and-record', 'auto'])
    expect(micManager.getDiagnostics().errorMessage).toBeNull()

    micManager.releaseLease('record')
  })
})
