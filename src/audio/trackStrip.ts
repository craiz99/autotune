import { clamp } from '../shared/musicTheory'
import type { ToneSettings } from '../shared/types'

export interface CompressorParams {
  threshold: number
  ratio: number
  knee: number
  attack: number
  release: number
  makeupGainLinear: number
}

export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20)
}

/**
 * Pure compressor mapping exported for unit testing and shared by live & offline tone strips.
 * - `amount01 = 0` -> strict unity bypass (`threshold = 0`, `ratio = 1`, `makeupGainLinear = 1.0`)
 * - Smoothly scales up to `threshold = -28 dB`, `ratio = 5.0`
 * - Chromium/Blink's `DynamicsCompressorNode` applies non-optional internal auto-makeup
 *   (`pow(1 / full_range_gain, 0.6)` ≈ `+13.4 dB` at `amount01 = 1`), so `makeupGainLinear`
 *   applies calibrated attenuation (`dbToLinear(-0.3 * fullRangeGrDb)`) in `(0, 1.0]` to keep
 *   typical vocal loudness matched across Compress and Tone Bypass without +6 dB jumps.
 */
export function mapCompressorParams(amount01: number): CompressorParams {
  const a = clamp(amount01, 0, 1)
  if (a <= 0) {
    return {
      threshold: 0,
      ratio: 1,
      knee: 12,
      attack: 0.012,
      release: 0.14,
      makeupGainLinear: 1.0,
    }
  }
  const threshold = -28 * a
  const ratio = 1 + 4.0 * a
  const fullRangeGrDb = Math.abs(threshold) * (1 - 1 / ratio)
  return {
    threshold,
    ratio,
    knee: 12,
    attack: 0.012,
    release: 0.14,
    makeupGainLinear: dbToLinear(-0.3 * fullRangeGrDb),
  }
}

export interface TrackStripInit {
  volume: number
  pan: number
  audible: boolean
  tone: ToneSettings
}

export interface TrackStripGraph {
  readonly input: GainNode
  readonly lrCompareInputL: GainNode
  readonly lrCompareInputR: GainNode
  readonly output: GainNode
  readonly analyser: AnalyserNode | null
  updateTone(tone: ToneSettings, immediate?: boolean): void
  updateMix(volume: number, pan: number, audible: boolean, immediate?: boolean): void
  setLrCompareMode(active: boolean, immediate?: boolean): void
  getPeakLevel(): number
  getGainReductionDb(): number
  disconnect(): void
}

export interface MasterGraph {
  readonly input: GainNode
  readonly limiter: DynamicsCompressorNode
  readonly output: GainNode
  readonly analyserL: AnalyserNode | null
  readonly analyserR: AnalyserNode | null
  getPeaks(): { left: number; right: number }
  disconnect(): void
}

const RAMP_TAU_SEC = 0.005 // 15ms (~3 * tau) clickless smoothing
const MUTE_TAU_SEC = 0.0017 // ~5ms live mute/solo ramp

function setParamSmooth(
  param: AudioParam,
  value: number,
  ctx: BaseAudioContext,
  immediate: boolean,
  tau = RAMP_TAU_SEC,
): void {
  const now = ctx.currentTime
  if (immediate || (typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext)) {
    param.setValueAtTime(value, now)
  } else {
    param.setTargetAtTime(value, now, tau)
  }
}

/**
 * Shared single-path vocal Tone Strip graph used identically in live playback
 * and `OfflineAudioContext` export.
 */
export function buildTrackStripGraph(
  ctx: BaseAudioContext,
  settings: TrackStripInit,
  sharedRoomIR: AudioBuffer | null,
  withAnalyser: boolean,
): TrackStripGraph {
  const input = ctx.createGain()
  input.gain.setValueAtTime(1, 0)

  // Persistent L/R Compare split inputs: Dry -> L (channel 0), Wet -> R (channel 1)
  const lrCompareInputL = ctx.createGain()
  lrCompareInputL.gain.setValueAtTime(1, 0)
  lrCompareInputL.channelCount = 1
  lrCompareInputL.channelCountMode = 'explicit'
  lrCompareInputL.channelInterpretation = 'speakers'

  const lrCompareInputR = ctx.createGain()
  lrCompareInputR.gain.setValueAtTime(1, 0)
  lrCompareInputR.channelCount = 1
  lrCompareInputR.channelCountMode = 'explicit'
  lrCompareInputR.channelInterpretation = 'speakers'

  const lrCompareMerger = ctx.createChannelMerger(2)
  lrCompareInputL.connect(lrCompareMerger, 0, 0)
  lrCompareInputR.connect(lrCompareMerger, 0, 1)
  lrCompareMerger.connect(input)

  // Local HPF crossfade keeps a single audio topology so toggling HPF or A/B Bypass never clicks
  const hpfFilter = ctx.createBiquadFilter()
  hpfFilter.type = 'highpass'
  hpfFilter.Q.setValueAtTime(0.707, 0)
  hpfFilter.frequency.setValueAtTime(80, 0)

  const hpfWetGain = ctx.createGain()
  const hpfDryGain = ctx.createGain()

  const eqWarmth = ctx.createBiquadFilter()
  eqWarmth.type = 'lowshelf'
  eqWarmth.frequency.setValueAtTime(220, 0)

  const eqPresence = ctx.createBiquadFilter()
  eqPresence.type = 'peaking'
  eqPresence.frequency.setValueAtTime(3000, 0)
  eqPresence.Q.setValueAtTime(1.1, 0)

  const eqAir = ctx.createBiquadFilter()
  eqAir.type = 'highshelf'
  eqAir.frequency.setValueAtTime(10000, 0)

  const compressor = ctx.createDynamicsCompressor()
  const makeupGain = ctx.createGain()

  const roomDryGain = ctx.createGain()
  const roomWetGain = ctx.createGain()
  let convolver: ConvolverNode | null = null

  const panner = ctx.createStereoPanner()
  const volumeGain = ctx.createGain()
  const muteGain = ctx.createGain()

  let analyser: AnalyserNode | null = null
  let meterScratch: Float32Array<ArrayBuffer> | null = null

  // Connect HPF parallel local crossfade -> EQ chain -> Compressor -> Makeup
  input.connect(hpfFilter)
  hpfFilter.connect(hpfWetGain)
  hpfWetGain.connect(eqWarmth)

  input.connect(hpfDryGain)
  hpfDryGain.connect(eqWarmth)

  eqWarmth.connect(eqPresence)
  eqPresence.connect(eqAir)
  eqAir.connect(compressor)
  compressor.connect(makeupGain)

  // Send-style Room mix
  makeupGain.connect(roomDryGain)
  roomDryGain.connect(panner)

  if (sharedRoomIR) {
    convolver = ctx.createConvolver()
    convolver.normalize = false
    convolver.buffer = sharedRoomIR
    makeupGain.connect(convolver)
    convolver.connect(roomWetGain)
    roomWetGain.connect(panner)
  }

  panner.connect(volumeGain)
  volumeGain.connect(muteGain)

  if (withAnalyser) {
    analyser = ctx.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.2
    meterScratch = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
    muteGain.connect(analyser)
  }

  let lrCompareActive = false
  let lastTone: ToneSettings = settings.tone
  let lastMix = {
    volume: settings.volume,
    pan: settings.pan,
    audible: settings.audible,
  }

  const updateTone = (tone: ToneSettings, immediate = false): void => {
    lastTone = tone
    const bypassed = tone.bypassed
    const hpfActive = !bypassed && tone.hpf !== 'off'
    const hpfFreq = tone.hpf === '120' ? 120 : 80

    setParamSmooth(hpfFilter.frequency, hpfFreq, ctx, immediate)
    setParamSmooth(hpfWetGain.gain, hpfActive ? 1 : 0, ctx, immediate)
    setParamSmooth(hpfDryGain.gain, hpfActive ? 0 : 1, ctx, immediate)

    setParamSmooth(eqWarmth.gain, bypassed ? 0 : clamp(tone.warmthDb, -6, 6), ctx, immediate)
    setParamSmooth(eqPresence.gain, bypassed ? 0 : clamp(tone.presenceDb, -6, 6), ctx, immediate)
    setParamSmooth(eqAir.gain, bypassed ? 0 : clamp(tone.airDb, -6, 6), ctx, immediate)

    // In L/R Compare mode, ramp stereo-linked compressor to unity bypass and room wet to 0
    // so L (raw) and R (tuned) have zero stereo bleed or cross-ducking while keeping HPF+EQ intact.
    const comp = mapCompressorParams(bypassed || lrCompareActive ? 0 : tone.compress)
    setParamSmooth(compressor.threshold, comp.threshold, ctx, immediate)
    setParamSmooth(compressor.ratio, comp.ratio, ctx, immediate)
    setParamSmooth(compressor.knee, comp.knee, ctx, immediate)
    setParamSmooth(compressor.attack, comp.attack, ctx, immediate)
    setParamSmooth(compressor.release, comp.release, ctx, immediate)
    setParamSmooth(makeupGain.gain, comp.makeupGainLinear, ctx, immediate)

    const room = bypassed || lrCompareActive ? 0 : clamp(tone.room, 0, 1)
    setParamSmooth(roomDryGain.gain, 1.0 - 0.25 * room, ctx, immediate)
    setParamSmooth(roomWetGain.gain, room * 0.9, ctx, immediate)
  }

  const updateMix = (volume: number, pan: number, audible: boolean, immediate = false): void => {
    lastMix = { volume, pan, audible }
    setParamSmooth(volumeGain.gain, clamp(volume, 0, 1.5), ctx, immediate)
    setParamSmooth(panner.pan, lrCompareActive ? 0 : clamp(pan, -1, 1), ctx, immediate)
    setParamSmooth(muteGain.gain, audible ? 1 : 0, ctx, immediate, MUTE_TAU_SEC)
  }

  const setLrCompareMode = (active: boolean, immediate = false): void => {
    if (lrCompareActive === active && !immediate) return
    lrCompareActive = active
    updateTone(lastTone, immediate)
    updateMix(lastMix.volume, lastMix.pan, lastMix.audible, immediate)
  }

  // Initialize exact starting values at currentTime
  updateTone(settings.tone, true)
  updateMix(settings.volume, settings.pan, settings.audible, true)

  return {
    input,
    lrCompareInputL,
    lrCompareInputR,
    output: muteGain,
    analyser,
    updateTone,
    updateMix,
    setLrCompareMode,
    getPeakLevel(): number {
      if (!analyser || !meterScratch) return 0
      analyser.getFloatTimeDomainData(meterScratch)
      let peak = 0
      for (let i = 0; i < meterScratch.length; i++) {
        const abs = Math.abs(meterScratch[i])
        if (abs > peak) peak = abs
      }
      return peak
    },
    getGainReductionDb(): number {
      const gr = compressor.reduction
      return Number.isFinite(gr) ? Math.min(0, gr) : 0
    },
    disconnect(): void {
      try {
        lrCompareInputL.disconnect()
        lrCompareInputR.disconnect()
        lrCompareMerger.disconnect()
        input.disconnect()
        hpfFilter.disconnect()
        hpfWetGain.disconnect()
        hpfDryGain.disconnect()
        eqWarmth.disconnect()
        eqPresence.disconnect()
        eqAir.disconnect()
        compressor.disconnect()
        makeupGain.disconnect()
        roomDryGain.disconnect()
        roomWetGain.disconnect()
        convolver?.disconnect()
        panner.disconnect()
        volumeGain.disconnect()
        muteGain.disconnect()
        analyser?.disconnect()
      } catch {
        // Ignore already-disconnected node errors
      }
    },
  }
}

/**
 * Shared Master Bus graph used identically in live playback and `OfflineAudioContext` export.
 */
export function buildMasterGraph(ctx: BaseAudioContext, withAnalysers = false): MasterGraph {
  const input = ctx.createGain()
  input.gain.setValueAtTime(1, 0)

  const limiter = ctx.createDynamicsCompressor()
  limiter.threshold.setValueAtTime(-1.0, 0)
  limiter.knee.setValueAtTime(2.0, 0)
  limiter.ratio.setValueAtTime(20.0, 0)
  limiter.attack.setValueAtTime(0.002, 0)
  limiter.release.setValueAtTime(0.08, 0)

  const output = ctx.createGain()
  output.gain.setValueAtTime(1, 0)

  input.connect(limiter)
  limiter.connect(output)
  output.connect(ctx.destination)

  let splitter: ChannelSplitterNode | null = null
  let analyserL: AnalyserNode | null = null
  let analyserR: AnalyserNode | null = null
  let scratchL: Float32Array<ArrayBuffer> | null = null
  let scratchR: Float32Array<ArrayBuffer> | null = null

  if (withAnalysers) {
    splitter = ctx.createChannelSplitter(2)
    analyserL = ctx.createAnalyser()
    analyserR = ctx.createAnalyser()
    analyserL.fftSize = 256
    analyserR.fftSize = 256
    analyserL.smoothingTimeConstant = 0.2
    analyserR.smoothingTimeConstant = 0.2
    scratchL = new Float32Array(new ArrayBuffer(analyserL.fftSize * 4))
    scratchR = new Float32Array(new ArrayBuffer(analyserR.fftSize * 4))

    output.connect(splitter)
    splitter.connect(analyserL, 0)
    splitter.connect(analyserR, 1)
  }

  return {
    input,
    limiter,
    output,
    analyserL,
    analyserR,
    getPeaks(): { left: number; right: number } {
      if (!analyserL || !analyserR || !scratchL || !scratchR) {
        return { left: 0, right: 0 }
      }
      analyserL.getFloatTimeDomainData(scratchL)
      analyserR.getFloatTimeDomainData(scratchR)
      let left = 0
      let right = 0
      for (let i = 0; i < scratchL.length; i++) {
        const aL = Math.abs(scratchL[i])
        const aR = Math.abs(scratchR[i])
        if (aL > left) left = aL
        if (aR > right) right = aR
      }
      return { left, right }
    },
    disconnect(): void {
      try {
        input.disconnect()
        limiter.disconnect()
        output.disconnect()
        splitter?.disconnect()
        analyserL?.disconnect()
        analyserR?.disconnect()
      } catch {
        // Ignore already-disconnected node errors
      }
    },
  }
}
