/**
 * Discharge through the gated intake of the spillway tunnel.
 *
 * The intake is a rectangular opening `width` wide with its sill at
 * `sillElevation`, closed by a gate that lifts up to `gateHeight`. Two regimes:
 *
 * - Weir flow: the water does not reach the gate's lower edge, so the gate
 *   does not hold it back and the intake runs like a broad-crested weir,
 *   Q = m · b · √(2g) · H^1.5.
 * - Orifice flow: the gate's lower edge is under water and the water runs out
 *   under it, Q = μ · b · e · √(2g·H), with μ = 0.60 − 0.176 · e/H (a plane
 *   gate on a flat sill).
 *
 * H is the head over the sill, e the height the gate is open. The discharge is
 * whichever of the two is smaller, so it is continuous where one regime gives
 * way to the other. The coefficients are textbook values; replace them with
 * the rating curve of the real structure where it is known.
 */

export interface SpillwayHydraulicsParams {
  /** Elevation of the intake sill, metres. */
  sillElevation: number
  /** Clear width of the intake, metres (all bays together). */
  width: number
  /** Height of the opening with the gate fully raised, metres. */
  gateHeight: number
  /** Discharge coefficient of the weir regime. */
  weirCoefficient: number
}

export const DEFAULT_SPILLWAY_HYDRAULICS: SpillwayHydraulicsParams = {
  sillElevation: 2118,
  width: 8,
  gateHeight: 8,
  weirCoefficient: 0.36
}

export type SpillwayRegime = 'closed' | 'dry' | 'weir' | 'orifice'

export interface SpillwayFlow {
  /** Discharge, m³/s. */
  discharge: number
  /** Head over the sill, metres (0 when the water is below it). */
  head: number
  /** Height the gate is open, metres. */
  opening: number
  regime: SpillwayRegime
  /** Mean speed through the opening, m/s. */
  velocity: number
}

const ROOT_2G = Math.sqrt(2 * 9.81)

/**
 * Discharge for reservoir level `level` (metres) with the gate open by
 * `share` of its full height (0..1).
 */
export function spillwayFlow(params: SpillwayHydraulicsParams, level: number, share: number): SpillwayFlow {
  const head = Math.max(level - params.sillElevation, 0)
  const opening = Math.min(Math.max(share, 0), 1) * params.gateHeight
  if (opening <= 1e-3) return { discharge: 0, head, opening: 0, regime: 'closed', velocity: 0 }
  if (head <= 1e-3) return { discharge: 0, head: 0, opening, regime: 'dry', velocity: 0 }
  const weir = params.weirCoefficient * params.width * ROOT_2G * head ** 1.5
  const ratio = Math.min(opening / head, 1)
  const mu = 0.6 - 0.176 * ratio
  const orifice = mu * params.width * opening * ROOT_2G * Math.sqrt(head)
  const underGate = head > opening && orifice < weir
  const discharge = underGate ? orifice : weir
  // Through the opening under the gate, or over the sill at the critical depth of the weir.
  const flowDepth = underGate ? opening : Math.max((2 / 3) * head, 1e-3)
  return {
    discharge,
    head,
    opening,
    regime: underGate ? 'orifice' : 'weir',
    velocity: discharge / (params.width * flowDepth)
  }
}

export const SPILLWAY_REGIME_LABELS: Record<SpillwayRegime, string> = {
  closed: '闸门关闭',
  dry: '水位低于堰顶',
  weir: '堰流',
  orifice: '孔流'
}
