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
  attribute,
  clamp,
  length,
  max,
  positionGeometry,
  varying,
  color,
  dot,
  float,
  materialColor,
  mix,
  mx_noise_float,
  cameraPosition,
  normalize,
  positionWorld,
  pow,
  saturate,
  sin,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/tsl'

export { Season, SEASON_LABELS, SEASONS, seasonCycle }

export type SeasonId = (typeof SEASONS)[number]

const SEASON_USERDATA = 'treeSeason'

/**
 * Shared foliage translucency (sun shining through leaves toward the camera).
 * Radiance defaults to black, so the term is inert until the scene feeds the
 * sun direction / colour with `setLeafBacklight` each frame.
 */
const leafBacklightDirection = uniform(new THREE.Vector3(0, 1, 0))
const leafBacklightRadiance = uniform(new THREE.Color(0, 0, 0))
/**
 * Sky fill for the canopy, as a fraction of the leaf albedo. Leaf cards in
 * self-shadow otherwise go near-black and the crowns read as dark holes.
 */
const leafSkyFill = uniform(new THREE.Color(0, 0, 0))

/** Linear colour × albedo added to every leaf (shadowed canopy fill). */
export function setLeafSkyFill(fill: THREE.Color) {
  ;(leafSkyFill.value as THREE.Color).copy(fill)
}

/**
 * Sky sheen for Lambert leaves: radiance added regardless of albedo. It stands
 * in for the rough specular sky reflection a PBR leaf gets, which lifts and
 * softens the canopy toward olive; without it Lambert crowns read too saturated.
 */
const leafSkySheen = uniform(new THREE.Color(0, 0, 0))

export function setLeafSkySheen(sheen: THREE.Color) {
  ;(leafSkySheen.value as THREE.Color).copy(sheen)
}

/**
 * @param directionToSun world-space unit vector pointing at the sun
 * @param radiance linear colour in the same units as the lit scene
 */
export function setLeafBacklight(directionToSun: THREE.Vector3, radiance: THREE.Color) {
  ;(leafBacklightDirection.value as THREE.Vector3).copy(directionToSun).normalize()
  ;(leafBacklightRadiance.value as THREE.Color).copy(radiance)
}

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
  /**
   * Per-tree variation as a vec2 node (x: per-tree value, y: stand-level patch,
   * both ~0.1–0.9). When given, it replaces the two 3D noise lookups per pixel,
   * which cost more than the rest of the leaf colour.
   */
  variation?: ReturnType<typeof attribute<'vec2'>>
  /** Add the sky sheen (for materials without a specular term, e.g. Lambert). */
  sheen?: boolean
  /**
   * Leaf extent in model space. When given, each crown is shaded as a volume:
   * darker low down and inside, lighter and slightly warmer at the top.
   * Evaluated per vertex.
   */
  crown?: { minY: number; height: number; radius: number }
}

type LeafNodeMaterial = THREE.MeshStandardNodeMaterial | THREE.MeshLambertNodeMaterial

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
  material: LeafNodeMaterial,
  options: SeasonLeafOptions
) {
  const tint = (options.leafTint ?? new THREE.Color(0xffffff)).clone()
  const meanLuminance = uniform(options.meanLuminance ?? 0.14)
  const seasonStrength = uniform(
    options.seasonal === false ? 0 : options.evergreen ? EVERGREEN_SEASON_STRENGTH : 1
  )
  const evergreen = uniform(options.evergreen ? 1 : 0)
  const leafTint = uniform(tint)
  const seasonalOn = options.seasonal !== false

  // Crown volume: occlusion grows toward the trunk and the lowest branches; the
  // sunlit top is a little warmer, the shaded skirt a little cooler.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL node unions (varying / const) have no common typed form
  type LooseNode = any
  let crownOcclusion: LooseNode = null
  let crownShade: LooseNode = float(1)
  if (options.crown) {
    const { minY, height, radius } = options.crown
    const h = positionGeometry.y.sub(minY).div(Math.max(height, 1e-3)).saturate()
    const r = length(positionGeometry.xz).div(Math.max(radius, 1e-3)).saturate()
    const occlusion = mix(float(0.5), float(1), smoothstep(0, 0.8, h)).mul(
      mix(float(0.7), float(1), max(r, h))
    )
    crownOcclusion = varying(occlusion)
    crownShade = varying(mix(vec3(0.92, 0.97, 1.04), vec3(1.05, 1.03, 0.93), h).mul(occlusion))
  }

  const leafColor = Fn(() => {
    // materialColor = material.color × map (incl. alpha) — same as ez-tree stock.
    const base = materialColor
    const lumaWeights = vec3(0.2126, 0.7152, 0.0722)
    const luma = dot(base.rgb, lumaWeights)
    // Texture luminance keeps the needle / leaf structure, but a narrow, softened
    // range stops individual cards from sparkling into high-frequency noise.
    const rawDetail = clamp(luma.div(meanLuminance), 0.6, 1.45)
    const detail = mix(float(1), rawDetail, 0.5)

    // ~per-tree variation (trees are ~9 m apart) and stand-level patches.
    let perTree, stand
    if (options.variation) {
      perTree = options.variation.x
      stand = options.variation.y
    } else {
      const xz = vec2(positionWorld.x, positionWorld.z)
      perTree = mx_noise_float(vec3(xz.mul(0.085), 7)).mul(0.5).add(0.5)
      stand = mx_noise_float(vec3(xz.mul(0.0045), 3)).mul(0.5).add(0.5)
    }
    // Second, decorrelated per-tree value without a third noise lookup.
    const perTree2 = sin(perTree.mul(9.0).add(stand.mul(5.0))).mul(0.5).add(0.5)
    const blend = clamp(perTree.mul(0.7).add(stand.mul(0.3)), 0, 1)

    // Evergreen forest: warm olive conifer greens that sit with the yellow-green
    // forest of the aerial photo under it (cold blue-greens read as stuck-on).
    const deep = color(0x31441c)
    const mid = color(0x445c25)
    const olive = color(0x5e6b32)
    const blueGreen = color(0x3f5532)
    const conifer = mix(deep, mid, perTree).toVar()
    conifer.assign(mix(conifer, olive, smoothstep(0.45, 0.95, stand).mul(0.55)))
    conifer.assign(mix(conifer, blueGreen, smoothstep(0.55, 0.9, perTree2).mul(0.6)))
    // Value spread between neighbours, so a stand is not one flat tone.
    conifer.mulAssign(mix(float(0.8), float(1.16), perTree2))
    const ezNeedle = mix(seasonUniforms.uEvergreenColorA, seasonUniforms.uEvergreenColorB, blend)
    const ezNeedleLuma = dot(ezNeedle, lumaWeights).max(0.001)
    const coniferLuma = dot(conifer, lumaWeights)
    const needle = mix(conifer, ezNeedle.mul(coniferLuma.div(ezNeedleLuma)), 0.25)

    // Broadleaf: summer olive, and only some trees turn. The ez-tree autumn
    // palette is pure orange / gold, so it is desaturated and darkened into
    // muted russet / ochre before it is used as an accent.
    const summerOlive = color(0x46622c)
    const ezLeaf = mix(seasonUniforms.uLeafColorA, seasonUniforms.uLeafColorB, perTree2)
    const ezLeafLuma = dot(ezLeaf, lumaWeights)
    const tamedLeaf = mix(vec3(ezLeafLuma), ezLeaf, 0.5).mul(0.68)
    // Only a few broadleaves turn; scattered orange crowns read as dead trees.
    const turned = smoothstep(0.62, 0.9, perTree)
    const broadleaf = mix(summerOlive, tamedLeaf, turned)

    const seasonal = mix(broadleaf, needle, evergreen).mul(detail).mul(leafTint).mul(crownShade)
    // The curated palette carries most of the colour; the (lifted) map albedo
    // only keeps a trace so the baked texture hue cannot take over.
    const amount = seasonalOn
      ? mix(float(0.82), float(1), seasonUniforms.uSeasonAmount)
      : float(0)
    return vec4(mix(base.rgb, seasonal, amount), base.a)
  })()
  material.colorNode = leafColor

  // Thin-leaf translucency: strongest when the camera looks toward the sun
  // through the canopy. Kept small and smooth so it reads as glow, not sparkle.
  material.emissiveNode = Fn(() => {
    const view = normalize(positionWorld.sub(cameraPosition))
    const forward = saturate(view.dot(leafBacklightDirection))
    const sss = pow(forward, 4).mul(0.35).add(pow(forward, 16).mul(0.4))
    const lit = leafColor.rgb.mul(leafBacklightRadiance.mul(sss).add(leafSkyFill))
    if (!options.sheen) return lit
    const sheen: LooseNode = crownOcclusion ? leafSkySheen.mul(crownOcclusion) : leafSkySheen
    return lit.add(sheen)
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
