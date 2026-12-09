import * as THREE from 'three/webgpu'
import {
  EVERGREEN_SEASON_STRENGTH,
  Season,
  SEASON_LABELS,
  SEASONS,
  seasonCycle,
  seasonUniforms
} from '@dgreenheck/ez-tree'
import {
  Fn,
  clamp,
  dot,
  materialColor,
  mix,
  mx_noise_float,
  positionWorld,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/tsl'

export { Season, SEASON_LABELS, SEASONS, seasonCycle }

export type SeasonId = (typeof SEASONS)[number]

const SEASON_USERDATA = 'treeSeason'

export interface SeasonLeafOptions {
  /** Pine / needle canopy — mild green-only palette, no autumn orange. */
  evergreen: boolean
  /**
   * Multiplier on the seasonal palette only (keep near white).
   * Base albedo lift belongs on `material.color` so `materialColor` (= map × color) stays correct.
   */
  leafTint?: THREE.Color
  /** Mean linear luminance of the leaf map (ez-tree measures this once). */
  meanLuminance?: number
  /** Opt out of seasonal recolour for this material. */
  seasonal?: boolean
}

type SeasonLeafUserData = {
  leafTint: ReturnType<typeof uniform>
  seasonStrength: ReturnType<typeof uniform>
  evergreen: ReturnType<typeof uniform>
  meanLuminance: ReturnType<typeof uniform>
}

/**
 * Maps calendar day-of-year (1…365/366) onto a season id.
 * Rough meteorological bands in the northern hemisphere.
 */
export function dayOfYearToSeason(dayOfYear: number): SeasonId {
  const day = ((Math.floor(dayOfYear) % 366) + 366) % 366 || 1
  if (day >= 60 && day < 152) return Season.Spring
  if (day >= 152 && day < 244) return Season.Summer
  if (day >= 244 && day < 335) return Season.Autumn
  return Season.Winter
}

export function setTreeSeason(season: string, duration = 2) {
  seasonCycle.setSeason(season, { duration })
}

export function syncTreeSeasonFromDayOfYear(dayOfYear: number, duration = 1.5) {
  setTreeSeason(dayOfYearToSeason(dayOfYear), duration)
}

/** Advance shared season uniforms (idempotent per timestamp). */
export function updateTreeSeason(elapsedSeconds: number) {
  seasonCycle.update(elapsedSeconds)
}

/**
 * Read mean leaf luminance from a stock ez-tree leaf material, if present.
 */
export function readLeafMeanLuminance(material: THREE.Material | THREE.Material[]): number {
  const list = Array.isArray(material) ? material : [material]
  for (const item of list) {
    const value = (item as THREE.Material & { userData?: { uniforms?: { uLeafMeanLum?: { value: number } } } })
      .userData?.uniforms?.uLeafMeanLum?.value
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return 0.14
}

/**
 * Wire ez-tree's shared season palette into a custom leaf material colorNode.
 * Matches stock ez-tree: `materialColor` already includes map × color — do not sample the map again.
 */
export function applySeasonLeafColor(
  material: THREE.MeshStandardNodeMaterial,
  options: SeasonLeafOptions
) {
  const tint = (options.leafTint ?? new THREE.Color(0xffffff)).clone()
  const meanLuminance = uniform(options.meanLuminance ?? 0.14)
  const seasonStrength = uniform(
    options.seasonal === false ? 0 : options.evergreen ? EVERGREEN_SEASON_STRENGTH : 1
  )
  const evergreen = uniform(options.evergreen ? 1 : 0)
  const leafTint = uniform(tint)

  material.colorNode = Fn(() => {
    // materialColor = material.color × map (incl. alpha) — same as ez-tree stock.
    const base = materialColor
    const luma = dot(base.rgb, vec3(0.2126, 0.7152, 0.0722))
    const detail = clamp(luma.div(meanLuminance), 0.35, 2)
    const xz = vec2(positionWorld.x, positionWorld.z)
    const n1 = mx_noise_float(vec3(xz.mul(0.02), 0))
    const n2 = mx_noise_float(vec3(xz.mul(0.12), 1))
    const blend = clamp(n1.mul(0.45).add(n2.mul(0.2)).add(0.5), 0, 1)
    const deciduous = mix(seasonUniforms.uLeafColorA, seasonUniforms.uLeafColorB, blend)
    const needle = mix(seasonUniforms.uEvergreenColorA, seasonUniforms.uEvergreenColorB, blend)
    // Palette × texture luminance detail × mild tint (keep tint ~white for true autumn orange).
    const seasonal = mix(deciduous, needle, evergreen).mul(detail).mul(leafTint)
    const amount = seasonStrength.mul(seasonUniforms.uSeasonAmount)
    return vec4(mix(base.rgb, seasonal, amount), base.a)
  })()

  const seasonData: SeasonLeafUserData = {
    leafTint,
    seasonStrength,
    evergreen,
    meanLuminance
  }
  material.userData[SEASON_USERDATA] = seasonData
}

export function setSeasonLeafTint(material: THREE.Material, tint: THREE.Color): boolean {
  const data = material.userData?.[SEASON_USERDATA] as SeasonLeafUserData | undefined
  const value = data?.leafTint?.value as THREE.Color | undefined
  if (!value || !(value as THREE.Color).isColor) return false
  value.copy(tint)
  return true
}

export function isEvergreenPreset(preset: string): boolean {
  return /pine|evergreen|fir|spruce|cedar/i.test(preset)
}
