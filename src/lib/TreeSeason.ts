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
  normalLocal,
  positionGeometry,
  uv,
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

const measuredLeafLuminance = new WeakMap<object, number>()

/**
 * Mean linear luminance of the opaque texels of a leaf map, or null while its
 * image has not loaded. The leaf colour divides the map by this to get relief
 * around 1; a wrong mean brightens or darkens a whole species.
 */
export function measureLeafLuminance(map: THREE.Texture | null): number | null {
  const image = map?.image as (CanvasImageSource & { width?: number; height?: number; complete?: boolean }) | undefined
  if (!map || !image || image.complete === false || !image.width || !image.height) return null
  const cached = measuredLeafLuminance.get(image)
  if (cached !== undefined) return cached
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return null
  context.drawImage(image, 0, 0, size, size)
  const { data } = context.getImageData(0, 0, size, size)
  const toLinear = (value: number) => {
    const c = value / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  let sum = 0
  let weight = 0
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255
    if (alpha < 0.3) continue
    sum += (0.2126 * toLinear(data[i]) + 0.7152 * toLinear(data[i + 1]) + 0.0722 * toLinear(data[i + 2])) * alpha
    weight += alpha
  }
  if (weight <= 0) return null
  const mean = sum / weight
  measuredLeafLuminance.set(image, mean)
  return mean
}

/** Set the mean map luminance of a material that went through `applySeasonLeafColor`. */
export function setSeasonLeafMeanLuminance(material: THREE.Material, mean: number): boolean {
  const data = material.userData?.[SEASON_USERDATA] as SeasonLeafUserData | undefined
  if (!data || !(mean > 0)) return false
  data.meanLuminance.value = mean
  return true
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

  // Crown volume, evaluated per vertex. Three things give a crown its depth:
  // - it is darker inside than at the tips of its branches, and darker low
  //   down than at the top;
  // - each sprig is darker at its base than at its tip, which is what lets
  //   the eye pick the branches apart once the needles are too small to see;
  // - the sky lights it from above: the fill is stronger on faces that look up.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL node unions (varying / const) have no common typed form
  type LooseNode = any
  let crownOcclusion: LooseNode = null
  let crownShade: LooseNode = float(1)
  let skyFacing: LooseNode = float(1)
  if (options.crown) {
    const { minY, height, radius } = options.crown
    const h = positionGeometry.y.sub(minY).div(Math.max(height, 1e-3)).saturate()
    // Outline of the crown at this height: a cone for conifers, a ball otherwise.
    const outline: LooseNode = options.evergreen
      ? mix(float(1), float(0.16), h)
      : max(float(1).sub(h.mul(2).sub(1).pow(2)), 0.06).sqrt()
    const outward = length(positionGeometry.xz)
      .div(outline.mul(Math.max(radius, 1e-3)))
      .saturate()
    const inside = mix(float(0.5), float(1), smoothstep(0.1, 0.85, outward))
    const low = mix(float(0.66), float(1), smoothstep(0, 0.7, h))
    const occlusion = inside.mul(low)
    // uv.y runs from the base of a sprig (0) to its tip (1).
    const sprig = mix(float(0.62), float(1.2), smoothstep(0.05, 0.95, uv().y))
    crownOcclusion = varying(occlusion.mul(sprig))
    crownShade = varying(
      mix(vec3(0.95, 0.98, 1.03), vec3(1.02, 1.01, 0.97), h).mul(occlusion).mul(sprig)
    )
    skyFacing = varying(mix(float(0.45), float(1), normalLocal.y.mul(0.5).add(0.5).saturate()))
  }

  const leafColor = Fn(() => {
    // materialColor = material.color × map (incl. alpha) — same as ez-tree stock.
    const base = materialColor
    const lumaWeights = vec3(0.2126, 0.7152, 0.0722)
    const luma = dot(base.rgb, lumaWeights)
    // Texture luminance carries the needle / leaf structure. Up close it is
    // kept almost whole, or a card reads as a flat paper cut-out; with distance
    // it is narrowed, so individual cards do not sparkle into noise.
    const viewDistance = length(positionWorld.sub(cameraPosition))
    const rawDetail = clamp(luma.div(meanLuminance), 0.45, 1.5)
    const detail = mix(float(1), rawDetail, mix(float(0.9), float(0.4), smoothstep(120, 500, viewDistance)))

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

    // Evergreen forest: deep conifer greens. They stay on the green side of
    // olive: a warm afternoon sun already pushes them toward yellow, and an
    // olive albedo under that light turns lime.
    const deep = color(0x2c4322)
    const mid = color(0x3f5f2b)
    const olive = color(0x566630)
    const blueGreen = color(0x36563a)
    const conifer = mix(deep, mid, perTree).toVar()
    conifer.assign(mix(conifer, olive, smoothstep(0.45, 0.95, stand).mul(0.45)))
    conifer.assign(mix(conifer, blueGreen, smoothstep(0.55, 0.9, perTree2).mul(0.6)))
    // Value spread between neighbours, so a stand is not one flat tone.
    conifer.mulAssign(mix(float(0.84), float(1.1), perTree2))
    const ezNeedle = mix(seasonUniforms.uEvergreenColorA, seasonUniforms.uEvergreenColorB, blend)
    const ezNeedleLuma = dot(ezNeedle, lumaWeights).max(0.001)
    const coniferLuma = dot(conifer, lumaWeights)
    const needle = mix(conifer, ezNeedle.mul(coniferLuma.div(ezNeedleLuma)), 0.25)

    // Broadleaf: summer olive, and only some trees turn. The ez-tree autumn
    // palette is pure orange / gold, so it is desaturated and darkened into
    // muted russet / ochre before it is used as an accent.
    const summerColor = new THREE.Color(0x334a28)
    const summerLuminance = 0.2126 * summerColor.r + 0.7152 * summerColor.g + 0.0722 * summerColor.b
    const summerOlive = color(summerColor)
    const ezLeaf = mix(seasonUniforms.uLeafColorA, seasonUniforms.uLeafColorB, perTree2)
    const ezLeafLuma = dot(ezLeaf, lumaWeights).max(0.001)
    // Hue from the season palette, brightness from the summer leaf: the stock
    // autumn colours are several times brighter than a green crown, and a tree
    // half way between the two came out lime.
    const turnedLuma = float(summerLuminance * 1.3)
    const tamedLeaf = mix(vec3(ezLeafLuma), ezLeaf, 0.5).mul(turnedLuma.div(ezLeafLuma))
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
    // Lambert leaves take no light from the sky environment: this fill is all
    // the light a crown has in shadow, so it follows which way a face looks.
    const lit = leafColor.rgb.mul(leafBacklightRadiance.mul(sss).add(leafSkyFill.mul(skyFacing)))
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
