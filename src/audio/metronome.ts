import { clamp } from '../shared/musicTheory'
import type { TimeSignature } from '../shared/types'

export interface MetronomeGrid {
  pulsesPerBar: number
  pulseDurationSec: number
  barDurationSec: number
  accentPulses: number[]
}

/**
 * Pure metronome grid calculation exported for testing:
 * - `4/4`: 4 quarter notes/bar, accent on pulse 0
 * - `3/4`: 3 quarter notes/bar, accent on pulse 0
 * - `6/8`: 6 eighth notes/bar, accents on pulses 0 and 3
 */
export function getMetronomeGrid(bpm: number, timeSignature: TimeSignature): MetronomeGrid {
  const safeBpm = clamp(bpm, 40, 240)
  const quarterSec = 60 / safeBpm

  if (timeSignature === '3/4') {
    return {
      pulsesPerBar: 3,
      pulseDurationSec: quarterSec,
      barDurationSec: quarterSec * 3,
      accentPulses: [0],
    }
  }

  if (timeSignature === '6/8') {
    const eighthSec = quarterSec / 2
    return {
      pulsesPerBar: 6,
      pulseDurationSec: eighthSec,
      barDurationSec: eighthSec * 6,
      accentPulses: [0, 3],
    }
  }

  return {
    pulsesPerBar: 4,
    pulseDurationSec: quarterSec,
    barDurationSec: quarterSec * 4,
    accentPulses: [0],
  }
}

interface ActiveClickNode {
  osc: OscillatorNode
  gain: GainNode
}

const LOOKAHEAD_SEC = 0.12
const SCHEDULER_INTERVAL_MS = 25

/**
 * Sample-accurate lookahead metronome click synth connected directly to `ctx.destination`
 * (strictly excluded from `OfflineAudioContext` mixdown exports).
 */
export class MetronomeScheduler {
  private ctx: AudioContext | null = null
  private timerId: ReturnType<typeof setInterval> | null = null
  private loopNodes = new Set<ActiveClickNode>()
  private countInNodes = new Set<ActiveClickNode>()

  private originAudioTime = 0
  private originSongSec = 0
  private bpm = 96
  private timeSignature: TimeSignature = '4/4'
  private nextPulseIndex = 0
  private running = false

  private scheduleClick(
    ctx: AudioContext,
    atAudioTime: number,
    accentLevel: 0 | 1 | 2,
    bucket: Set<ActiveClickNode>,
  ): void {
    if (atAudioTime < ctx.currentTime - 0.02) return
    const safeTime = Math.max(ctx.currentTime, atAudioTime)

    const osc = ctx.createOscillator()
    const gain = ctx.createGain()

    // Crisp Swiss woodblock/click tone
    const freq = accentLevel === 2 ? 1560 : accentLevel === 1 ? 1180 : 920
    const peakGain = accentLevel === 2 ? 0.24 : accentLevel === 1 ? 0.17 : 0.12

    osc.type = 'triangle'
    osc.frequency.setValueAtTime(freq, safeTime)

    gain.gain.setValueAtTime(0.0001, safeTime)
    gain.gain.linearRampToValueAtTime(peakGain, safeTime + 0.0015)
    gain.gain.exponentialRampToValueAtTime(0.0001, safeTime + 0.022)

    osc.connect(gain)
    gain.connect(ctx.destination)

    const record: ActiveClickNode = { osc, gain }
    bucket.add(record)

    osc.onended = () => {
      bucket.delete(record)
      try {
        osc.disconnect()
        gain.disconnect()
      } catch {
        // Ignore already-disconnected nodes
      }
    }

    osc.start(safeTime)
    osc.stop(safeTime + 0.028)
  }

  private fadeOutAndStopBucket(bucket: Set<ActiveClickNode>): void {
    const now = this.ctx?.currentTime ?? 0
    const nodes = Array.from(bucket)
    bucket.clear()

    for (const node of nodes) {
      let disconnected = false
      const disconnectNodes = () => {
        if (disconnected) return
        disconnected = true
        try {
          node.osc.disconnect()
          node.gain.disconnect()
        } catch {
          // Ignore already-disconnected nodes
        }
      }

      try {
        node.osc.onended = disconnectNodes
        node.gain.gain.cancelScheduledValues(now)
        node.gain.gain.setValueAtTime(Math.max(0.0001, node.gain.gain.value), now)
        node.gain.gain.linearRampToValueAtTime(0.0001, now + 0.004)
        node.osc.stop(now + 0.006)
        setTimeout(disconnectNodes, 25)
      } catch {
        disconnectNodes()
      }
    }
  }

  /**
   * Schedule a 1-bar count-in starting at `startAudioTime`.
   * Returns total count-in duration and the exact `recordStartAudioTime`.
   */
  scheduleCountIn(
    ctx: AudioContext,
    startAudioTime: number,
    bpm: number,
    timeSignature: TimeSignature,
  ): { countInDurationSec: number; recordStartAudioTime: number } {
    this.ctx = ctx
    this.fadeOutAndStopBucket(this.countInNodes)
    const grid = getMetronomeGrid(bpm, timeSignature)
    for (let p = 0; p < grid.pulsesPerBar; p++) {
      const clickTime = startAudioTime + p * grid.pulseDurationSec
      const accentLevel: 0 | 1 | 2 =
        p === 0 ? 2 : grid.accentPulses.includes(p) ? 1 : 0
      this.scheduleClick(ctx, clickTime, accentLevel, this.countInNodes)
    }
    return {
      countInDurationSec: grid.barDurationSec,
      recordStartAudioTime: startAudioTime + grid.barDurationSec,
    }
  }

  start(
    ctx: AudioContext,
    originAudioTime: number,
    originSongSec: number,
    bpm: number,
    timeSignature: TimeSignature,
    fromSongSec?: number,
  ): void {
    // Only stop the recurring loop; never cancel in-flight count-in clicks
    this.stopLoop()
    this.ctx = ctx
    this.originAudioTime = originAudioTime
    this.originSongSec = Math.max(0, originSongSec)
    this.bpm = bpm
    this.timeSignature = timeSignature
    this.running = true

    const grid = getMetronomeGrid(bpm, timeSignature)
    const startFromSec = Math.max(
      this.originSongSec,
      Number.isFinite(fromSongSec) ? (fromSongSec as number) : this.originSongSec,
    )
    this.nextPulseIndex = Math.ceil(startFromSec / grid.pulseDurationSec - 1e-6)

    this.pump()
    this.timerId = setInterval(() => this.pump(), SCHEDULER_INTERVAL_MS)
  }

  private pump(): void {
    if (!this.running || !this.ctx) return

    const grid = getMetronomeGrid(this.bpm, this.timeSignature)
    const horizonAudioTime = this.ctx.currentTime + LOOKAHEAD_SEC

    while (true) {
      const pulseSongSec = this.nextPulseIndex * grid.pulseDurationSec
      const pulseAudioTime = this.originAudioTime + (pulseSongSec - this.originSongSec)
      if (pulseAudioTime > horizonAudioTime) break

      const pulseInBar =
        ((this.nextPulseIndex % grid.pulsesPerBar) + grid.pulsesPerBar) % grid.pulsesPerBar
      const accentLevel: 0 | 1 | 2 =
        pulseInBar === 0 ? 2 : grid.accentPulses.includes(pulseInBar) ? 1 : 0

      this.scheduleClick(this.ctx, pulseAudioTime, accentLevel, this.loopNodes)
      this.nextPulseIndex++
    }
  }

  /**
   * Stop only the recurring playback metronome loop without cancelling active count-in clicks.
   */
  stopLoop(): void {
    this.running = false
    if (this.timerId !== null) {
      clearInterval(this.timerId)
      this.timerId = null
    }
    this.fadeOutAndStopBucket(this.loopNodes)
  }

  /**
   * Stop both the recurring metronome loop and any scheduled count-in clicks.
   */
  stopAll(): void {
    this.stopLoop()
    this.fadeOutAndStopBucket(this.countInNodes)
    this.ctx = null
  }

  stop(): void {
    this.stopAll()
  }
}
