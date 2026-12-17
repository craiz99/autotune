import { afterEach, describe, expect, it, vi } from 'vitest'
import { AudioEngine } from '@audio/audioEngine'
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

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.dispose()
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
})
