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
  normalWorld,
  positionGeometry,
  uv,
  varying,
  color,
  dot,
  float,
  fract,
  step,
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
import { weatherState } from './WeatherState'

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
 * Light the sunlit ground throws back up, as a fraction of the albedo. It
 * reaches what the sky does not: the underside of a crown and the trunk.
 */
const leafGroundBounce = uniform(new THREE.Color(0, 0, 0))

export function setLeafGroundBounce(bounce: THREE.Color) {
  ;(leafGroundBounce.value as THREE.Color).copy(bounce)
}

/** How much of the sky's fill the underside of a crown gets, against its top. */
const LEAF_FILL_UNDERSIDE = 0.6
/**
 * How far the fill sees past the crown's own darkening. The inside of a crown
 * and the base of a sprig are painted dark into the leaf colour; in the sun
 * that gives the crown depth, but in shade, with only the fill to light it,
 * the same darkening takes the far side of a tree down to black. 0 leaves it
 * as painted, 1 would light the inside like the outside.
 */
const LEAF_FILL_OCCLUSION_RELIEF = 0.3
/**
 * Sunlight that comes through the crown and out of its far side, as a share
 * of the backlight radiance. Unlike the glow seen when looking into the sun,
 * this does not depend on where the camera is.
 */
const LEAF_THROUGH = 0.3
/**
 * Bark's share of the sky's fill and of the light off the ground. A trunk
 * stands under its own crown, so little of the sky reaches it and most of its
 * light in shade comes up off the sunlit ground: strong on a clear day, nearly
 * gone under cloud, when the needles around it are dark too. The ground's share
 * is well over 1 because bark is tinted dark (so that a trunk in the sun is
 * not a bright line) and would be black next to its own needles without it.
 */
const BARK_SKY_SHARE = 0.9
const BARK_GROUND_SHARE = 6.5

export const barkShadeLight = leafSkyFill.mul(BARK_SKY_SHARE).add(leafGroundBounce.mul(BARK_GROUND_SHARE))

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

/**
 * Snow on the crowns, mixed into the leaf colour by `weatherState.snowCover`.
 * It lies where a crown can hold it: on the parts that look up, at the outer
 * end of every sprig, more on some trees and leaves than on others. The rest
 * of the crown stays the colour it was, so a conifer is white boughs over dark
 * green and not a white cone.
 *
 * Albedo of the snow, linear. A leaf's is a few percent, so this is some
 * fifteen times brighter: plainly white beside the needles, short of burning
 * out in the sun. Very slightly blue.
 */
const SNOW_ALBEDO = [0.6, 0.63, 0.68] as const
/**
 * How much a part of the crown catches, by the way it faces: nothing where
 * the crown normal's height (0 straight down, 0.5 level, 1 straight up) is at
 * or under the first value, all of it from the second up. The side of a crown
 * is about 0.55–0.65.
 */
const SNOW_FACING_LOW = 0.15
const SNOW_FACING_HIGH = 0.85
/** Share of that the cards deep inside a crown catch, under the boughs above them. */
const SNOW_INSIDE = 0.55
/** What the base of a sprig holds, as a share of what its tip holds. */
const SNOW_SPRIG_BASE = 0.45
/**
 * Least a tree or a leaf holds, as a share of the most: the spread from one
 * tree to the next and, by the leaf map, from one needle to the next.
 */
const SNOW_UNEVEN = 0.72
/** How much of that spread is per leaf (the map's relief); the rest is per tree. */
const SNOW_LEAF_SHARE = 0.4
/**
 * The snow line. Every bit of a crown has a load of 0..1 (facing × sprig ×
 * spread, above); snow shows where the load is over a line that comes down
 * from 1 with no snow to this at full cover. Lower = more of the crown white:
 * at 0.3 the upper side of a crown is white from the middle of each sprig out,
 * half to two thirds of what is seen from above.
 */
const SNOW_FULL_LINE = 0.3
/** Width of the soft edge of the snow, in the same load units. */
const SNOW_EDGE = 0.2
/** The snow is fully opaque from this little cover on; below it fades in. */
const SNOW_ONSET_COVER = 0.12
/**
 * How much of the crown's own shading (dark inside and low down, light at the
 * tips) and of the leaf map's relief the snow keeps: enough to stay part of
 * the crown, not so much that it greys.
 */
const SNOW_CROWN_SHADE = 0.6
const SNOW_RELIEF = 0.3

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

/**
 * How much of each season it is: x spring, y summer, z autumn, w winter. They
 * sum to 1 and cross-fade when the season changes. Shared by everything that
 * follows the seasons (leaves, the ground's vegetation).
 */
export const seasonWeights = uniform(new THREE.Vector4(0, 1, 0, 0))
const seasonTarget = new THREE.Vector4(0, 1, 0, 0)
let seasonClock = -1
/** Seconds a change of season takes to show. */
const SEASON_FADE_SECONDS = 2.5

/** Advance shared season uniforms (idempotent per timestamp). */
export function updateTreeSeason(elapsedSeconds: number) {
  seasonCycle.update(elapsedSeconds)
  const season = seasonCycle.season
  seasonTarget.set(
    season === Season.Spring ? 1 : 0,
    season === Season.Summer ? 1 : 0,
    season === Season.Autumn ? 1 : 0,
    season === Season.Winter ? 1 : 0
  )
  if (seasonTarget.lengthSq() === 0) seasonTarget.set(0, 1, 0, 0)
  const weights = seasonWeights.value as THREE.Vector4
  // The first call, and any long pause, lands on the season at once.
  const dt = seasonClock < 0 ? Infinity : elapsedSeconds - seasonClock
  seasonClock = elapsedSeconds
  if (dt <= 0) return
  const step = dt > 5 ? 1 : Math.min(dt / SEASON_FADE_SECONDS, 1)
  // A fixed share of the remaining way would never arrive; move at a steady rate.
  const distance = Math.hypot(
    weights.x - seasonTarget.x,
    weights.y - seasonTarget.y,
    weights.z - seasonTarget.z,
    weights.w - seasonTarget.w
  )
  if (distance < 1e-4 || step >= 1) weights.copy(seasonTarget)
  else weights.lerp(seasonTarget, Math.min((step * Math.SQRT2) / distance, 1))
}

/**
 * Shader node: 1 where a broadleaf crown has dropped its leaves, by the cell
 * of the crown `position` (tree space) falls in. Some go in autumn, most are
 * gone in winter.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
export function leafDropped(position: any): any {
  const cell = position.mul(1.4).floor()
  const chance = fract(sin(dot(cell, vec3(12.9898, 78.233, 37.719))).mul(43758.5453))
  const gone = seasonWeights.z.mul(0.22).add(seasonWeights.w.mul(0.8))
  return step(chance, gone)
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
  let groundFacing: LooseNode = float(0)
  // Snow lies on what looks up. The meshlet crowns carry normals that point
  // out from the middle of the crown, so this is the top of a crown against
  // its underside; on plain cards it is the card's own facing.
  const facingUp = smoothstep(
    SNOW_FACING_LOW,
    SNOW_FACING_HIGH,
    normalLocal.y.mul(0.5).add(0.5).saturate()
  )
  let snowExposure: LooseNode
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
    const up = normalLocal.y.mul(0.5).add(0.5).saturate()
    skyFacing = varying(mix(float(LEAF_FILL_UNDERSIDE), float(1), up))
    groundFacing = varying(float(1).sub(up))
    // Less reaches the cards deep inside, under the boughs above them.
    snowExposure = varying(
      facingUp.mul(mix(float(SNOW_INSIDE), float(1), smoothstep(0.1, 0.85, outward)))
    )
  } else {
    snowExposure = varying(facingUp)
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
    const spring = seasonWeights.x
    const autumn = seasonWeights.z
    const winter = seasonWeights.w
    // A season colour is a hue at a brightness given relative to the summer
    // crown. The brightness is set apart from the hue because a fresh green or
    // an autumn gold, taken as it is, is several times brighter than a crown
    // and turns it lime or neon under the afternoon sun.
    const hueAt = (hex: number, luminance: LooseNode): LooseNode => {
      const c = new THREE.Color(hex)
      const own = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b
      return vec3(c.r / own, c.g / own, c.b / own).mul(luminance)
    }

    // Conifers keep their needles and stay green, but not the same green:
    // - spring: the new growth at the tip of every sprig is light and fresh;
    // - autumn: the old needles inside yellow, the crown leans olive;
    // - winter: darker and bluer, the green of a cold forest.
    const coniferLuma = dot(conifer, lumaWeights)
    const sprigTip = smoothstep(0.45, 1, uv().y)
    const needle = conifer.toVar()
    needle.assign(
      mix(needle, hueAt(0x8fb244, coniferLuma.mul(1.9)), spring.mul(mix(float(0.12), float(0.7), sprigTip)))
    )
    needle.assign(
      mix(
        needle,
        hueAt(0x8a7426, coniferLuma.mul(1.15)),
        autumn.mul(mix(float(0.5), float(0.18), sprigTip)).mul(mix(float(0.7), float(1.2), stand))
      )
    )
    needle.assign(mix(needle, hueAt(0x2d4a4c, coniferLuma.mul(0.72)), winter.mul(0.7)))

    // Broadleaves change outright.
    const summerColor = new THREE.Color(0x35502a)
    const summerLuminance = 0.2126 * summerColor.r + 0.7152 * summerColor.g + 0.0722 * summerColor.b
    const summerLeaf = color(summerColor)
    // Spring: light yellow-green, a little different from tree to tree.
    const springLeaf = mix(
      hueAt(0x55ad42, float(summerLuminance * 1.6)),
      hueAt(0x72c056, float(summerLuminance * 1.8)),
      perTree2
    )
    // Autumn: each tree its own way along gold, orange, russet. A few are late
    // and still yellow-green.
    const gold = hueAt(0xcfa233, float(summerLuminance * 2.1))
    const orange = hueAt(0xc27430, float(summerLuminance * 1.6))
    const russet = hueAt(0x94482c, float(summerLuminance * 1.1))
    const turnedLeaf = mix(
      mix(gold, orange, smoothstep(0.25, 0.5, perTree2)),
      russet,
      smoothstep(0.62, 0.85, perTree2)
    )
    const lateLeaf = hueAt(0x8f9a30, float(summerLuminance * 1.6))
    const autumnLeaf = mix(lateLeaf, turnedLeaf, smoothstep(0.14, 0.3, perTree))
    // Winter: what is left on the twigs is dry and brown.
    const winterLeaf = hueAt(0x625546, float(summerLuminance * 0.9))
    const broadleaf = summerLeaf
      .mul(seasonWeights.y)
      .add(springLeaf.mul(spring))
      .add(autumnLeaf.mul(autumn))
      .add(winterLeaf.mul(winter))

    const seasonal = mix(broadleaf, needle, evergreen).mul(detail).mul(leafTint).mul(crownShade)
    // The curated palette carries most of the colour; the (lifted) map albedo
    // only keeps a trace so the baked texture hue cannot take over.
    const amount = seasonalOn
      ? mix(float(0.82), float(1), seasonUniforms.uSeasonAmount)
      : float(0)
    const leaf = mix(base.rgb, seasonal, amount)

    // Snow. Each bit of the crown has a load: how much it would hold, from the
    // way it faces, how far out along its sprig it is, and an uneven share from
    // tree to tree and needle to needle. Snow shows where the load is over a
    // line that comes down as the cover builds, so the first snow whitens the
    // tips at the top of a crown and the last never reaches its underside.
    const cover = weatherState.snowCover
    const relief = rawDetail.sub(0.45).div(1.05)
    const uneven = mix(float(SNOW_UNEVEN), float(1), mix(perTree2, relief, SNOW_LEAF_SHARE))
    const load = snowExposure.mul(mix(float(SNOW_SPRIG_BASE), float(1), sprigTip)).mul(uneven)
    const snowLine = float(1).sub(cover.mul(1 - SNOW_FULL_LINE))
    // The load never passes 1, so without cover the line is out of reach; the
    // second factor makes that exactly nothing.
    const snow = smoothstep(snowLine, snowLine.add(SNOW_EDGE), load).mul(
      saturate(cover.div(SNOW_ONSET_COVER))
    )
    const snowColor = vec3(...SNOW_ALBEDO)
      .mul(crownShade.mul(SNOW_CROWN_SHADE).add(1 - SNOW_CROWN_SHADE))
      .mul(detail.mul(SNOW_RELIEF).add(1 - SNOW_RELIEF))
    return vec4(mix(leaf, snowColor, snow), base.a)
  })()
  material.colorNode = leafColor

  // Thin-leaf translucency: strongest when the camera looks toward the sun
  // through the canopy. Kept small and smooth so it reads as glow, not sparkle.
  material.emissiveNode = Fn(() => {
    const view = normalize(positionWorld.sub(cameraPosition))
    const forward = saturate(view.dot(leafBacklightDirection))
    const sss = pow(forward, 4).mul(0.35).add(pow(forward, 16).mul(0.4))
    // Lambert leaves take no light from the sky environment: this fill is all
    // the light a crown has in shadow, so it follows which way a face looks:
    // the sky from above, the lit ground from below.
    const ambient: LooseNode = leafSkyFill.mul(skyFacing).add(leafGroundBounce.mul(groundFacing))
    const fill: LooseNode = crownOcclusion
      ? ambient.mul(pow(max(crownOcclusion, 0.05), -LEAF_FILL_OCCLUSION_RELIEF))
      : ambient
    // The side of a crown turned from the sun still has the sun in it: what
    // came through the needles. Strongest straight opposite the sun.
    const away = saturate(normalWorld.dot(leafBacklightDirection).negate().mul(0.5).add(0.5))
    const through = away.mul(away).mul(LEAF_THROUGH)
    const lit = leafColor.rgb.mul(leafBacklightRadiance.mul(sss.add(through)).add(fill))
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
