import type { FloodStorageTable } from './ReservoirFlood'
import { spillwayFlow, type SpillwayHydraulicsParams } from './SpillwayHydraulics'

/**
 * Flood routing through the reservoir: an inflow hydrograph comes in, the
 * spillway lets water out, and what is left over raises or lowers the pool,
 * by the water balance dV/dt = I − O stepped through time. The pool's volume
 * turns into a level by the level-volume curve read off the flood field.
 */

/** A design flood: a single-peaked inflow hydrograph. */
export interface FloodPreset {
  id: string
  name: string
  /** Peak inflow, m³/s. */
  peak: number
  /** Inflow before and long after the flood, m³/s. */
  baseFlow: number
  /** Hours from the start to the peak. */
  peakHour: number
  /** Hours the routing runs. */
  duration: number
  /** Steepness of the hydrograph; larger is a sharper peak. */
  shape: number
}

/** Placeholder design floods; replace them with the reservoir's own design floods. */
export const FLOOD_PRESETS: FloodPreset[] = [
  { id: 'p5', name: '20 年一遇', peak: 1000, baseFlow: 40, peakHour: 14, duration: 72, shape: 3 },
  { id: 'p1', name: '100 年一遇', peak: 1600, baseFlow: 40, peakHour: 14, duration: 72, shape: 3 },
  { id: 'design', name: '设计洪水（500 年一遇）', peak: 2250, baseFlow: 40, peakHour: 14, duration: 72, shape: 3 },
  { id: 'check', name: '校核洪水（2000 年一遇）', peak: 2480, baseFlow: 40, peakHour: 14, duration: 72, shape: 3 },
  { id: 'extreme', name: '超标准洪水', peak: 3000, baseFlow: 40, peakHour: 14, duration: 72, shape: 3 }
]

/** Inflow `hour` hours into the flood, m³/s: a gamma-shaped rise and fall. */
export function inflowAt(preset: FloodPreset, hour: number): number {
  if (hour <= 0) return preset.baseFlow
  const x = hour / preset.peakHour
  const shape = Math.pow(x * Math.exp(1 - x), preset.shape)
  return preset.baseFlow + (preset.peak - preset.baseFlow) * shape
}

/** Level ↔ volume of the pool. */
export interface StorageCurve {
  /** Volume above the base level at `level`, m³. */
  volumeAt: (level: number) => number
  /** Level at which the pool holds `volume`. */
  levelAt: (volume: number) => number
  /** Area of the water surface at `level`, m². */
  areaAt: (level: number) => number
}

/** Interpolates the table; above its top the pool keeps its top area, so it rises evenly. */
export function createStorageCurve(table: FloodStorageTable): StorageCurve {
  const { levels, areas, volumes } = table
  const last = levels.length - 1
  const step = levels[1] - levels[0]
  const topArea = Math.max(areas[last], 1)
  const index = (level: number) => Math.min(Math.max((level - levels[0]) / step, 0), last)
  return {
    volumeAt(level) {
      if (level >= levels[last]) return volumes[last] + (level - levels[last]) * topArea
      const t = index(level)
      const i = Math.min(Math.floor(t), last - 1)
      const f = t - i
      return volumes[i] + (volumes[i + 1] - volumes[i]) * f
    },
    levelAt(volume) {
      if (volume <= 0) return levels[0]
      if (volume >= volumes[last]) return levels[last] + (volume - volumes[last]) / topArea
      let lo = 0
      let hi = last
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1
        if (volumes[mid] <= volume) lo = mid
        else hi = mid
      }
      const span = volumes[hi] - volumes[lo]
      return levels[lo] + (span > 0 ? (volume - volumes[lo]) / span : 0) * step
    },
    areaAt(level) {
      if (level >= levels[last]) return topArea
      const t = index(level)
      const i = Math.min(Math.floor(t), last - 1)
      return areas[i] + (areas[i + 1] - areas[i]) * (t - i)
    }
  }
}

/** Gate opening (0..1) that lets out `target` m³/s at `level`, or fully open if it cannot. */
export function openingForDischarge(params: SpillwayHydraulicsParams, level: number, target: number): number {
  if (target <= 0) return 0
  if (spillwayFlow(params, level, 1).discharge <= target) return 1
  let lo = 0
  let hi = 1
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (spillwayFlow(params, level, mid).discharge < target) lo = mid
    else hi = mid
  }
  return hi
}

export type DispatchMode = 'manual' | 'auto'

export const DISPATCH_LABELS: Record<DispatchMode, string> = {
  manual: '手动（按面板开度）',
  auto: '自动（汛限水位控制）'
}

export interface RoutingSample {
  hour: number
  inflow: number
  outflow: number
  level: number
}

export interface FloodRoutingState {
  hour: number
  level: number
  inflow: number
  outflow: number
  /** Gate opening the routing used last, 0..1. */
  opening: number
  samples: RoutingSample[]
  peakInflow: number
  peakOutflow: number
  maxLevel: number
  maxLevelHour: number
  finished: boolean
}

export interface FloodRoutingOptions {
  preset: FloodPreset
  curve: StorageCurve
  hydraulics: SpillwayHydraulicsParams
  startLevel: number
  /** Level the automatic rule holds the pool at before the gate opens fully. */
  floodLimit: number
}

export interface FloodRoutingHandle {
  readonly state: FloodRoutingState
  readonly preset: FloodPreset
  /**
   * Runs `hours` of flood time. `manualOpening` is the gate opening (0..1) in
   * manual mode; the automatic rule picks its own.
   */
  step: (hours: number, mode: DispatchMode, manualOpening: number) => void
}

/** Longest step of the water balance, seconds of flood time. */
const MAX_STEP_SECONDS = 120
/** Hours between the samples kept for the chart. */
const SAMPLE_HOURS = 0.25
/** The automatic rule counts the pool as at the flood-limit level within this, metres. */
const HOLD_BAND = 0.05

/**
 * The automatic rule: below the flood-limit level the gate stays shut and the
 * pool fills; at it, the gate lets out what comes in; above it, the gate opens
 * fully until the pool is back down.
 */
function autoOpening(options: FloodRoutingOptions, level: number, inflow: number): number {
  if (level < options.floodLimit - HOLD_BAND) return 0
  if (level <= options.floodLimit + HOLD_BAND) return openingForDischarge(options.hydraulics, level, inflow)
  return 1
}

export function createFloodRouting(options: FloodRoutingOptions): FloodRoutingHandle {
  const { preset, curve, hydraulics } = options
  let volume = curve.volumeAt(options.startLevel)
  const startInflow = inflowAt(preset, 0)
  const state: FloodRoutingState = {
    hour: 0,
    level: options.startLevel,
    inflow: startInflow,
    outflow: 0,
    opening: 0,
    samples: [{ hour: 0, inflow: startInflow, outflow: 0, level: options.startLevel }],
    peakInflow: startInflow,
    peakOutflow: 0,
    maxLevel: options.startLevel,
    maxLevelHour: 0,
    finished: false
  }
  let nextSample = SAMPLE_HOURS

  const step = (hours: number, mode: DispatchMode, manualOpening: number) => {
    if (state.finished || !(hours > 0)) return
    let seconds = Math.min(hours, preset.duration - state.hour) * 3600
    while (seconds > 1e-6) {
      const dt = Math.min(seconds, MAX_STEP_SECONDS)
      const inflow = inflowAt(preset, state.hour + dt / 7200)
      const opening = mode === 'auto' ? autoOpening(options, state.level, inflow) : manualOpening
      const outflow = spillwayFlow(hydraulics, state.level, opening).discharge
      volume = Math.max(volume + (inflow - outflow) * dt, 0)
      state.level = curve.levelAt(volume)
      state.hour += dt / 3600
      state.inflow = inflow
      state.outflow = outflow
      state.opening = opening
      state.peakInflow = Math.max(state.peakInflow, inflow)
      state.peakOutflow = Math.max(state.peakOutflow, outflow)
      if (state.level > state.maxLevel) {
        state.maxLevel = state.level
        state.maxLevelHour = state.hour
      }
      if (state.hour >= nextSample - 1e-9) {
        state.samples.push({ hour: state.hour, inflow, outflow, level: state.level })
        nextSample += SAMPLE_HOURS
      }
      seconds -= dt
    }
    if (state.hour >= preset.duration - 1e-9) state.finished = true
  }

  return { state, preset, step }
}
