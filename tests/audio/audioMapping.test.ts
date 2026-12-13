import { describe, expect, it, vi } from 'vitest'
import { computeLatencyCompensation } from '../../src/audio/audioEngine'
import { getMetronomeGrid, MetronomeScheduler } from '../../src/audio/metronome'
import { MicInputManager } from '../../src/audio/micInputManager'
import { dbToLinear, mapCompressorParams } from '../../src/audio/trackStrip'
import { getEffectivePitchParams, hashPitchSettings } from '../../src/shared/musicTheory'
import { createDefaultPitchSettings } from '../../src/shared/types'
import type { EffectivePitchParams, Project, Track } from '../../src/shared/types'

describe('mapCompressorParams', () => {
  it('maps amount=0 to strict unity bypass', () => {
    const p = mapCompressorParams(0)
    expect(p.threshold).toBe(0)
    expect(p.ratio).toBe(1)
    expect(p.makeupGainLinear).toBe(1.0)
  })

  it('scales smoothly up to amount=1 (-28 dB threshold, 5:1 ratio) with calibrated Chromium auto-makeup compensation', () => {
    const mid = mapCompressorParams(0.5)
    const full = mapCompressorParams(1.0)

    expect(mid.threshold).toBeCloseTo(-14, 5)
    expect(mid.ratio).toBeCloseTo(3.0, 5)
    const midExpectedGr = 14 * (1 - 1 / 3)
    expect(mid.makeupGainLinear).toBeCloseTo(dbToLinear(-0.3 * midExpectedGr), 5)

    expect(full.threshold).toBeCloseTo(-28, 5)
    expect(full.ratio).toBeCloseTo(5.0, 5)
    const fullExpectedGr = 28 * (1 - 1 / 5)
    expect(full.makeupGainLinear).toBeCloseTo(dbToLinear(-0.3 * fullExpectedGr), 5)

    expect(full.threshold).toBeLessThan(mid.threshold)
    expect(full.ratio).toBeGreaterThan(mid.ratio)
    // Compensates Blink's internal auto-makeup so Tone Bypass stays loudness-matched (<= 1.0)
    expect(mid.makeupGainLinear).toBeLessThan(1.0)
    expect(full.makeupGainLinear).toBeLessThan(mid.makeupGainLinear)
    expect(full.makeupGainLinear).toBeGreaterThan(0)
  })

  it('clamps out-of-range compressor inputs safely', () => {
    expect(mapCompressorParams(-0.5)).toEqual(mapCompressorParams(0))
    expect(mapCompressorParams(2.5)).toEqual(mapCompressorParams(1))
  })
})

describe('getMetronomeGrid', () => {
  it('computes 4/4 as 4 quarter-note pulses with accent on pulse 0', () => {
    const grid = getMetronomeGrid(120, '4/4')
    expect(grid.pulsesPerBar).toBe(4)
    expect(grid.pulseDurationSec).toBeCloseTo(0.5, 6)
    expect(grid.barDurationSec).toBeCloseTo(2.0, 6)
    expect(grid.accentPulses).toEqual([0])
  })

  it('computes 3/4 as 3 quarter-note pulses with accent on pulse 0', () => {
    const grid = getMetronomeGrid(120, '3/4')
    expect(grid.pulsesPerBar).toBe(3)
    expect(grid.pulseDurationSec).toBeCloseTo(0.5, 6)
    expect(grid.barDurationSec).toBeCloseTo(1.5, 6)
    expect(grid.accentPulses).toEqual([0])
  })

  it('computes 6/8 as 6 eighth-note pulses with accents on pulses 0 and 3', () => {
    const grid = getMetronomeGrid(120, '6/8')
    expect(grid.pulsesPerBar).toBe(6)
    expect(grid.pulseDurationSec).toBeCloseTo(0.25, 6)
    expect(grid.barDurationSec).toBeCloseTo(1.5, 6)
    expect(grid.accentPulses).toEqual([0, 3])
  })
})

describe('MetronomeScheduler count-in isolation and clock alignment', () => {
  function createMockAudioContext(currentTime = 1.0) {
    const createdOscs: Array<{
      startTimes: number[]
      stopTimes: number[]
      disconnected: boolean
      onended: (() => void) | null
    }> = []

    const mockCtx = {
      currentTime,
      destination: {},
      createOscillator() {
        const rec = {
          type: 'triangle',
          frequency: { setValueAtTime: vi.fn() },
          startTimes: [] as number[],
          stopTimes: [] as number[],
          disconnected: false,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect() {
            this.disconnected = true
          },
          start(t: number) {
            this.startTimes.push(t)
          },
          stop(t: number) {
            this.stopTimes.push(t)
          },
        }
        createdOscs.push(rec)
        return rec
      },
      createGain() {
        return {
          gain: {
            value: 0.2,
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }
      },
    }
    return { mockCtx: mockCtx as unknown as AudioContext, createdOscs }
  }

  it('keeps count-in clicks alive across start() and stopLoop(), and defers disconnect on stopAll()', () => {
    const { mockCtx, createdOscs } = createMockAudioContext(1.0)
    const scheduler = new MetronomeScheduler()

    const { recordStartAudioTime } = scheduler.scheduleCountIn(mockCtx, 1.05, 120, '4/4')
    expect(recordStartAudioTime).toBeCloseTo(3.05, 6)
    expect(createdOscs).toHaveLength(4)

    // Calling stopLoop() or start() must NOT stop or disconnect the 4 count-in oscillators
    scheduler.stopLoop()
    expect(createdOscs.every((o) => o.stopTimes.length === 1 && !o.disconnected)).toBe(true)

    scheduler.start(mockCtx, recordStartAudioTime, 0, 120, '4/4', 0)
    expect(createdOscs.slice(0, 4).every((o) => o.stopTimes.length === 1 && !o.disconnected)).toBe(true)

    // Explicit stopAll() schedules fade-stop and defers disconnect to onended (not synchronous!)
    scheduler.stopAll()
    expect(createdOscs[0].stopTimes.length).toBe(2)
    expect(createdOscs[0].disconnected).toBe(false)
    createdOscs[0].onended?.()
    expect(createdOscs[0].disconnected).toBe(true)
  })

  it('aligns playback metronome clicks directly to originAudioTime with zero 20ms drift', () => {
    const { mockCtx, createdOscs } = createMockAudioContext(2.0)
    const scheduler = new MetronomeScheduler()
    const originAudioTime = 2.04 // PLAYBACK_LOOKAHEAD_SEC = 0.04

    scheduler.start(mockCtx, originAudioTime, 0, 120, '4/4', 0)
    expect(createdOscs.length).toBeGreaterThanOrEqual(1)
    expect(createdOscs[0].startTimes[0]).toBeCloseTo(originAudioTime, 6)
    scheduler.stopAll()
  })
})

describe('MicInputManager leases, 8ch capture, and mid-record guard', () => {
  function makeMockStream(channels = 8) {
    let stopped = false
    const track = {
      readyState: 'live',
      label: 'Test 8ch Interface',
      muted: false,
      onmute: null as (() => void) | null,
      onunmute: null as (() => void) | null,
      onended: null as (() => void) | null,
      getSettings: () => ({ sampleRate: 48000, channelCount: channels, deviceId: 'dev-1' }),
      stop() {
        stopped = true
        this.readyState = 'ended'
      },
    }
    const stream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream
    return { stream, isStopped: () => stopped }
  }

  it('releases failed lease cleanly on getUserMedia denial and requests channelCount ideal 8 with OverconstrainedError fallback', async () => {
    const constraintsSeen: Array<MediaTrackConstraints> = []
    const mock = makeMockStream(8)

    const origNav = globalThis.navigator
    const getUserMedia = vi.fn(async (opts: { audio: MediaTrackConstraints }) => {
      constraintsSeen.push(opts.audio)
      if (constraintsSeen.length === 1) {
        const err = new Error('Permission denied')
        err.name = 'NotAllowedError'
        throw err
      }
      if (constraintsSeen.length === 2) {
        const err = new Error('Overconstrained')
        err.name = 'OverconstrainedError'
        throw err
      }
      return mock.stream
    })

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        platform: 'Linux',
        mediaDevices: {
          getUserMedia,
          enumerateDevices: vi.fn(async () => []),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      },
      configurable: true,
    })

    try {
      const mgr = new MicInputManager()
      // First acquire fails -> 'record' lease must NOT stay stuck!
      const denied = await mgr.acquireLease('record')
      expect(denied).toBeNull()
      expect(mgr.hasActiveStream()).toBe(false)

      // Next acquire requests channelCount: { ideal: 8 }, then retries without channelCount on OverconstrainedError
      // while ALWAYS preserving echoCancellation/noiseSuppression/autoGainControl = false
      const acquired = await mgr.acquireLease('preview')
      expect(acquired).toBe(mock.stream)
      expect(constraintsSeen[1]).toMatchObject({
        channelCount: { ideal: 8 },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      })
      expect(constraintsSeen[2]).toMatchObject({
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      })
      expect(constraintsSeen[2].channelCount).toBeUndefined()

      // Releasing only 'preview' must stop the stream immediately (proving failed 'record' lease was removed!)
      mgr.releaseLease('preview')
      expect(mock.isStopped()).toBe(true)
      expect(mgr.hasActiveStream()).toBe(false)

      mgr.dispose()
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true })
    }
  })

  it('blocks device switches while a record lease is active', async () => {
    const mock = makeMockStream(2)
    const origNav = globalThis.navigator
    const getUserMedia = vi.fn(async () => mock.stream)

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        platform: 'Linux',
        mediaDevices: {
          getUserMedia,
          enumerateDevices: vi.fn(async () => []),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      },
      configurable: true,
    })

    try {
      const mgr = new MicInputManager()
      const stream = await mgr.acquireLease('record')
      expect(stream).toBe(mock.stream)

      await mgr.setConfig({ deviceId: 'other-device' })
      // Stream must NOT be stopped or reopened while recording
      expect(mock.isStopped()).toBe(false)
      expect(getUserMedia).toHaveBeenCalledTimes(1)
      expect(mgr.getDiagnostics().errorMessage).toMatch(/Stop recording before switching/i)

      mgr.releaseLease('record')
      expect(mock.isStopped()).toBe(true)
      mgr.dispose()
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true })
    }
  })
})

describe('computeLatencyCompensation', () => {
  it('shifts timelineStart earlier with trimStart=0 when recording starts after totalLatencySec', () => {
    const res = computeLatencyCompensation(2.5, 0.032)
    expect(res.timelineStart).toBeCloseTo(2.468, 6)
    expect(res.trimStart).toBe(0)
  })

  it('clamps timelineStart to 0 and shifts latency head into trimStart when recording from t=0', () => {
    const res = computeLatencyCompensation(0, 0.028)
    expect(res.timelineStart).toBe(0)
    expect(res.trimStart).toBeCloseTo(0.028, 6)
  })

  it('handles partial overlap across t=0 cleanly', () => {
    const res = computeLatencyCompensation(0.01, 0.035)
    expect(res.timelineStart).toBe(0)
    expect(res.trimStart).toBeCloseTo(0.025, 6)
  })

  it('supports negative manual latency offset without negative timelineStart or trimStart', () => {
    const res = computeLatencyCompensation(0, -0.015)
    expect(res.timelineStart).toBeCloseTo(0.015, 6)
    expect(res.trimStart).toBe(0)
  })
})

describe('hashPitchSettings uniqueness', () => {
  const baseProject: Pick<Project, 'projectKey' | 'projectScale'> = {
    projectKey: 0,
    projectScale: 'major',
  }

  function makeParams(overrides: Partial<EffectivePitchParams> = {}): EffectivePitchParams {
    const track: Pick<Track, 'pitch'> = {
      pitch: {
        ...createDefaultPitchSettings('vocal'),
        strength: 0.6,
        glideMs: 80,
        vibratoPreserve: 0.7,
        addVibratoDepthCents: 25,
        addVibratoRateHz: 5.5,
        addVibratoOnsetMs: 220,
      },
    }
    return {
      ...getEffectivePitchParams(baseProject, track),
      ...overrides,
    }
  }

  it('returns "dry" when pitch processing is disabled, bypassed, or both strength and vibrato depth are 0', () => {
    expect(hashPitchSettings(makeParams({ enabled: false }))).toBe('dry')
    expect(hashPitchSettings(makeParams({ bypassed: true }))).toBe('dry')
    expect(hashPitchSettings(makeParams({ strength: 0, addVibratoDepthCents: 0 }))).toBe('dry')
  })

  it('produces distinct hashes when added vibrato is active even if strength is 0', () => {
    const hVibOnly = hashPitchSettings(makeParams({ strength: 0, addVibratoDepthCents: 30 }))
    expect(hVibOnly).not.toBe('dry')
  })

  it('produces unique hashes for every pitch and added-vibrato parameter dimension', () => {
    const base = makeParams()
    const baseHash = hashPitchSettings(base)

    const altMask = [...base.noteMask]
    altMask[1] = !altMask[1]

    const variants: Array<[string, EffectivePitchParams]> = [
      ['noteMask', { ...base, noteMask: altMask }],
      ['strength', { ...base, strength: 0.65 }],
      ['glideMs', { ...base, glideMs: 95 }],
      ['vibratoPreserve', { ...base, vibratoPreserve: 0.5 }],
      ['addVibratoDepthCents', { ...base, addVibratoDepthCents: 35 }],
      ['addVibratoRateHz', { ...base, addVibratoRateHz: 6.0 }],
      ['addVibratoOnsetMs', { ...base, addVibratoOnsetMs: 280 }],
    ]

    const hashes = new Set<string>([baseHash])
    for (const [label, variant] of variants) {
      const h = hashPitchSettings(variant)
      expect(h, `${label} should change pitch settings hash`).not.toBe(baseHash)
      expect(hashes.has(h), `${label} hash collided with another variant`).toBe(false)
      hashes.add(h)
    }
  })
})
