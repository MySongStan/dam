import * as THREE from 'three/webgpu'
import {
  Break,
  Fn,
  If,
  Loop,
  abs,
  attribute,
  floor,
  mod,
  cameraFar,
  cameraNear,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cameraWorldMatrix,
  cos,
  diffuseColor,
  exp,
  float,
  fract,
  fwidth,
  length,
  materialEnvIntensity,
  max,
  min,
  mix,
  modelWorldMatrix,
  mrt,
  mx_cell_noise_float,
  mx_cell_noise_vec3,
  mx_noise_float,
  normalView,
  output,
  normalize,
  logarithmicDepthToViewZ,
  perspectiveDepthToViewZ,
  positionView,
  positionViewDirection,
  positionWorld,
  pow,
  property,
  reflect,
  saturate,
  screenUV,
  sin,
  smoothstep,
  texture,
  transformDirection,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
  viewportDepthTexture,
  viewportSharedTexture
} from 'three/tsl'
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh'
import { floodDepth, floodLevel, floodReach, setFloodLevel } from './ReservoirFlood'
import { weatherState } from './WeatherState'

/**
 * Water for the river and reservoir.
 *
 * The source model is a set of strips laid along the channel: uv.x runs from
 * one bank to the other, uv.y along the channel. Each strip is rebuilt here
 * as a fine grid that carries "stream coordinates" in meters: distance across
 * the channel and distance along it. Ripples are textured in those coordinates
 * and scroll along the second one, so the water flows down the channel and
 * follows its bends, and nothing ever has to be blended in and out.
 *
 * The surface is an ordinary lit material: the sky reflects in it, the sun
 * glints on it and terrain shadows fall across it. It reads the scene depth
 * to turn clear where the water is shallow, and traces its reflection through
 * the picture already on screen to mirror the banks and hills around it.
 *
 * It also takes the weather from `weatherState`: a closed-in sky greys the
 * water and what it mirrors, rain pits it with rings, wind steepens the ripples
 * and breaks whitecaps, snow freezes a rim along the banks, and the moon lays
 * a path of glitter on it at night. Each of these is nothing at all while its
 * weather value is 0.
 */

export interface ReservoirWaterOptions {
  /** Root of the loaded water model. Its strip meshes are replaced in place. */
  source: THREE.Object3D
  /** Two tileable tangent-space normal maps of ripples. */
  rippleMaps: [THREE.Texture, THREE.Texture]
  /**
   * Shader node for what stands between the water and the sky along a
   * world-space direction node, clouds for one: its radiance premultiplied by
   * its opacity in rgb, its opacity in a. It is reflected in front of the sky.
   */
  skyCover?: (direction: unknown) => unknown
  renderOrder?: number
  /**
   * Strips that run faster than the rest, by the name of their mesh: how many
   * times the common speed. A spillway chute is one.
   */
  rushStrips?: Record<string, number>
  /**
   * The renderer uses a reversed depth buffer. Its depth is 32-bit float, and
   * the copy of it the water reads must have the same format or the copy is
   * skipped and the water reads "far" everywhere.
   */
  reversedDepth?: boolean
  /**
   * The scene pass renders with a stencil buffer, so its depth texture is a
   * depth+stencil format (`depth32float-stencil8` when reversed). The copy the
   * water reads must match that format too, or it is skipped the same way.
   */
  stencilBuffer?: boolean
}

export interface ReservoirWaterParams {
  /** Colour of the light scattered back out of the water. */
  color: ReturnType<typeof uniform>
  /** Steepness of the ripples; 0 is a mirror. */
  rippleStrength: ReturnType<typeof uniform>
  /** Multiplier on the size of the ripples. */
  rippleScale: ReturnType<typeof uniform>
  /** Distance in meters over which the water hides what is under it. */
  clarity: ReturnType<typeof uniform>
}

/** Radiance of the night sky as the water mirrors it (the sky a little above the horizon). */
const NIGHT_SKY_MIRRORED = [0.011, 0.02, 0.046] as const
/** Written as the water's surface colour; any negative value marks water. */
export const WATER_SURFACE_MARK = -1
/** Light that comes back out of the water at night, from any angle. */
const NIGHT_WATER_BODY = [0.003, 0.0055, 0.0115] as const

/**
 * Depth classes of the raised pool, shallowest first: each runs from the limit
 * of the one before it (0 for the first) up to its own `limit` in metres.
 */
export const FLOOD_DEPTH_CLASSES: ReadonlyArray<{ limit: number; color: string; label: string }> = [
  { limit: 5, color: '#a9dccb', label: '0 – 5 m' },
  { limit: 10, color: '#74c3c0', label: '5 – 10 m' },
  { limit: 20, color: '#4a9fb6', label: '10 – 20 m' },
  { limit: 40, color: '#3a7ba6', label: '20 – 40 m' },
  { limit: Infinity, color: '#33608f', label: '40 m 以上' }
]
/** How much of the water's own colour is replaced by the depth colours. */
const DEPTH_COLOR_COVER = 0.92
/**
 * The depth colours are fixed colours, not lit surfaces: this brings them from
 * the swatch to what the scene's exposure turns back into about that swatch.
 */
const DEPTH_COLOR_SCALE = 0.26
/**
 * Share of the water's own brightness kept under a depth colour, so ripples,
 * cloud reflections and the time of day still show on the coloured lake.
 */
const DEPTH_WATER_SHADE = 0.4
/** How much darker a class gets from its shallow limit to its deep one. */
const DEPTH_BAND_SHADE = 0.12
/** Strength of the pale line drawn where one depth class meets the next. */
const DEPTH_LINE_STRENGTH = 0.28
/** How far a swatch is pulled to grey before it goes through the scene's tone curve. */
const DEPTH_SWATCH_GREY = 0.42

export interface ReservoirPoolInfo {
  /** World height of the river surface at the dam, where the pool starts. */
  base: number
  /** Highest rise above `base` the pool allows. */
  maxRise: number
  /** World x/z extent of the pool sheet. */
  bounds: THREE.Box2
  /** World x/z points on the water just above the dam. */
  seeds: THREE.Vector2[]
  /** The water model; not ground. */
  root: THREE.Object3D
}

export interface ReservoirWaterHandle {
  /** The water surfaces, one per strip of the source model. */
  meshes: THREE.Mesh[]
  params: ReservoirWaterParams
  /** Speed of the water along the channel, in m/s. */
  flowSpeed: number
  /** Whether the flow-direction arrows on the surface are drawn. */
  showFlow: boolean
  /**
   * When on, a narrower section runs faster. The direction stays downstream.
   * Off keeps the slider speed everywhere.
   */
  speedByWidth: boolean
  /** When on, a narrower section is a lighter colour. Off keeps the water colour. */
  colorByWidth: boolean
  /**
   * When on, the raised pool is painted by how deep the water stands over the
   * ground, in the classes of `FLOOD_DEPTH_CLASSES`. The river is unchanged.
   */
  showDepth: boolean
  /**
   * Whether the stream-coordinate UV debug overlay is drawn. The rebuilt water
   * has no artist UV; ripples use `stream` in metres (across, along).
   */
  showUv: boolean
  /**
   * Tells the water where the dam is (its world-space bounding box). The strip
   * that ends at the dam is the reservoir. Returns what the flood field
   * (`bakeFloodField`) needs to work out where a raised pool reaches, or null
   * when no strip ends near the box.
   */
  setDam: (box: THREE.Box3) => ReservoirPoolInfo | null
  /** Set once the flood field is baked; the level cannot rise before that. */
  floodReady: boolean
  /**
   * Metres the reservoir stands above the river surface at the dam, 0 to
   * `maxLevelRise`. Above 0 a level pool lies behind the dam: it covers the
   * valley floor as far as the flood field says the pool reaches, and the
   * river runs into it upstream.
   */
  levelRise: number
  /** Rise that brings the pool to a little under the dam crest; 0 until `floodReady`. */
  readonly maxLevelRise: number
  update: (deltaSeconds: number) => void
  dispose: () => void
}

/** Spacing of the rebuilt cross-sections along the channel, in meters. */
const ROW_SPACING = 10
/** Quads from bank to bank. */
const COLUMNS = 4

/**
 * The ripples are layers of the two ripple maps. Each layer has its own size
 * (`tile`, meters per repeat) and is turned by its own `angle` (degrees) from
 * the channel, so no two layers share a grid and their repeats never line up
 * into rows. All of them are carried down the channel, at `speed` times the
 * flow speed. `weight` scales the layer's tilt.
 */
const RIPPLE_LAYERS = [
  { map: 0, tile: 19, angle: 23, speed: 1, weight: 0.7 },
  { map: 1, tile: 47, angle: -37, speed: 0.75, weight: 0.9 },
  { map: 0, tile: 113, angle: 71, speed: 0.55, weight: 0.5 }
] as const
/**
 * Wind does not ruffle water evenly. The ripples are scaled by a factor that
 * wanders between these two over patches about GUST_SIZE meters across, which
 * drift down the channel at GUST_SPEED times the flow speed.
 */
const GUST_CALM = 0.35
const GUST_ROUGH = 1.25
const GUST_SIZE = 140
const GUST_SPEED = 0.4

/** Distance between arrow rows along the channel, in meters. */
const FLOW_ARROW_ALONG = 8
/** Distance between arrows across the channel, in meters. */
const FLOW_ARROW_ACROSS = 7
/** Length of one arrow, tail to tip, in meters. */
const FLOW_ARROW_LENGTH = 3.2
/** Length of the triangular head, in meters. */
const FLOW_ARROW_HEAD = 1.45
/** Half-width of the head at its base, in meters. */
const FLOW_ARROW_HEAD_HALF = 1.05
/** Half-width of the shaft, in meters. */
const FLOW_ARROW_SHAFT_HALF = 0.26
/** Softens the outline by about this many meters. */
const FLOW_ARROW_AA = 0.22
/** Arrows fade out inside this many meters of a bank. */
const FLOW_ARROW_BANK = 2.2
/** How opaque the arrows are when shown. */
const FLOW_ARROW_OPACITY = 0.92
/** Checker size for the stream-UV debug overlay, in metres. */
const UV_DEBUG_TILE = 20

/** The pool stops this far under the dam crest. */
const POOL_FREEBOARD = 8
/** The pool sheet reaches this far past the reservoir strip; the terrain cuts it to shape. */
const POOL_MARGIN = 1500
/** Quads along each side of the pool sheet. */
const POOL_SEGMENTS = 48
/**
 * How still the pool is: its ripples travel as on a channel this many times
 * the typical width (only with speed-by-width on).
 */
const POOL_STILLNESS = 2.5
/** A strip the pool has risen over fades out across this much height. */
const POOL_DROWN_FADE = 0.5

const WATER_IOR = 1.333
/** Reflectance of water seen straight on. */
const WATER_F0 = ((WATER_IOR - 1) / (WATER_IOR + 1)) ** 2
const ROUGHNESS = 0.1
/**
 * Far away the ripples are smaller than a pixel and average out to a mirror,
 * which would turn the sun's reflection into a single flickering pixel. Their
 * spread goes into the roughness instead.
 */
const FAR_ROUGHNESS = 0.3
const FAR_ROUGHNESS_START = 400
const FAR_ROUGHNESS_END = 5000
/** The water thins out over this many meters toward the edge of a strip, where the strip ends above the ground. */
const BANK_FADE = 4
/**
 * Where the water meets the ground the surface fades in over this much
 * vertical depth, so the shoreline is a soft wet edge instead of a cut line.
 */
const SHORE_FADE_DEPTH = 0.35
/**
 * Light that crosses the water loses red first, then green: clear mountain
 * water turns the bed jade, then teal, then deep blue-green. Coefficients per
 * metre of water at clarity 1, relative to blue (blue's own loss is the
 * clarity fade itself).
 */
const ABSORPTION_RELATIVE = [0.85, 0.16, 0.0] as const
/** Turquoise the water scatters back where it is a few metres deep. */
const SHALLOW_SCATTER = [0.045, 0.16, 0.15] as const
/** Vertical depth, metres, over which the scatter turns from shallow to deep. */
const SCATTER_DEPTH_NEAR = 0.6
const SCATTER_DEPTH_FAR = 9
/**
 * Screen-space refraction: the bed seen through the ripples is shifted by the
 * ripple tilt times this fraction of the screen, growing with depth up to
 * REFRACTION_DEPTH metres, and shrinking with distance to the camera.
 */
const REFRACTION_STRENGTH = 0.06
const REFRACTION_DEPTH = 3
const REFRACTION_DISTANCE = 250
/** Lapping foam along the shore: up to this vertical depth, at most this opaque. */
const FOAM_DEPTH = 0.45
const FOAM_OPACITY = 0.55
/** Size of the foam's broken patches along the shore, in metres. */
const FOAM_PATCH = 3.5
/** Foam is a matt, nearly white surface: this is what it reflects of the light on it. */
const FOAM_COLOR = [0.82, 0.86, 0.85] as const

/**
 * Under a sky the weather has closed in (`skyMist` 1) the light scattered out
 * of the water loses this share of its colour toward grey, and is this much as
 * bright: steel grey-green in place of turquoise.
 */
const OVERCAST_GREY = 0.65
const OVERCAST_SHADE = 0.75

/**
 * Raindrops raise rings on the water. Each grid is a layer of square cells of
 * `cell` metres on the world's x/z; every cell holds one drop at a time, at a
 * random place in it, whose ring spreads and dies over `life` seconds. Two
 * grids of unrelated sizes hide each other's rows.
 */
const RAIN_RING_GRIDS = [
  { cell: 2.0, life: 0.9 },
  { cell: 3.4, life: 1.4 }
] as const
/** A drop lands within this share of the cell's width around the cell's middle. */
const RAIN_RING_SCATTER = 0.3
/**
 * Radius a ring grows to and half-width of its wave, in cells. A ring must stay
 * inside its own cell: SCATTER / 2 + RADIUS + 2 × WIDTH may not pass 0.5.
 */
const RAIN_RING_RADIUS = 0.29
const RAIN_RING_WIDTH = 0.03
/** Steepest slope of a fresh ring (the ripples' own slope is around 0.3). */
const RAIN_RING_SLOPE = 0.45
/** A ring's crest is brighter than the water around it by up to this share. */
const RAIN_RING_GLINT = 0.5
/**
 * Rings are drawn at full strength up to the first distance from the camera
 * and are gone by the second, in metres: further off they are smaller than a
 * pixel and would only flicker.
 */
const RAIN_RING_NEAR = 50
const RAIN_RING_FAR = 170
/** What heavy rain adds to the roughness: far off, pitted water is a duller mirror. */
const RAIN_ROUGHNESS = 0.14
/**
 * Share of the banks' and hills' mirror image that heavy rain breaks up. What
 * is lost of it shows the sky instead, as on any ruffled water.
 */
const RAIN_MIRROR_LOSS = 0.5

/** A gale makes the ripples this much steeper, on top of `rippleStrength`. */
const WIND_RIPPLE = 0.7
/** What a gale adds to the roughness: steeper ripples smaller than a pixel. */
const WIND_ROUGHNESS = 0.08
/** Share of the banks' and hills' mirror image that a gale breaks up, as rain does. */
const WIND_MIRROR_LOSS = 0.3
/** Wind (0..1) at which the first whitecaps break. */
const WHITECAP_WIND = 0.45
/** Whitecaps fade in over this share of the way from WHITECAP_WIND to a gale, instead of popping. */
const WHITECAP_FADE_IN = 0.2
/**
 * Whitecaps are the tops of a noise field stretched across the wind: about
 * WIDTH metres per noise cell down the wind and LENGTH metres across it, so a
 * streak is roughly a third of each. The field travels down the wind at DRIFT
 * metres a second.
 */
const WHITECAP_WIDTH = 1.1
const WHITECAP_LENGTH = 6
const WHITECAP_DRIFT = 3
/**
 * A finer field of this size in metres (twice that across the wind) and this
 * weight tears the streaks' edges. It travels at LAG times the drift, so a
 * streak changes shape as it goes instead of sliding by like a print.
 */
const WHITECAP_BREAKUP_SIZE = 0.45
const WHITECAP_BREAKUP = 0.5
const WHITECAP_BREAKUP_LAG = 0.55
/**
 * Foam is where the field (-1..1) is above a level that sinks from ONSET, as
 * the first caps break, to GALE at wind 1, and is solid SOFT above that level.
 * With the breakup above, GALE 0.45 covers 7.4 % of the water (0.4 → 9.8 %,
 * 0.5 → 5.5 %, 0.6 → 2.6 %).
 */
const WHITECAP_LEVEL_ONSET = 0.85
const WHITECAP_LEVEL_GALE = 0.52
const WHITECAP_SOFT = 0.16
/** How much a whitecap hides of the water under it. */
const WHITECAP_OPACITY = 0.7
/**
 * Waves do not break in the shallows, where the shore foam is: whitecaps start
 * where the water is this deep, in metres, and are whole at twice that.
 */
const WHITECAP_MIN_DEPTH = 1
/**
 * Distances from the camera, in metres, over which first the torn edges and
 * then the whitecaps themselves fade out, as each gets smaller than a pixel.
 */
const WHITECAP_BREAKUP_NEAR = 200
const WHITECAP_BREAKUP_FAR = 700
const WHITECAP_NEAR = 1500
const WHITECAP_FAR = 3500

/**
 * With snow lying, ice and slush rim the banks: at full snow cover out to
 * where the water is ICE_DEPTH metres deep. The rim is not even: over patches
 * ICE_PATCH metres across it shrinks to as little as ICE_THIN of that depth.
 */
const ICE_DEPTH = 1.5
const ICE_PATCH = 7
const ICE_THIN = 0.35
/** The rim thins out to open water over the last part of its depth, from this share of it. */
const ICE_EDGE = 0.65
/** Snow cover (0..1) by which the rim, still narrow, is as solid as it gets. */
const ICE_SNOW_START = 0.08
/** Ice with snow and slush on it: white-grey, matt, and all but opaque. */
const ICE_COLOR = [0.72, 0.78, 0.82] as const
const ICE_OPACITY = 0.94
const ICE_ROUGHNESS = 0.7

/**
 * The moon on the water is two lobes around the mirror direction, each
 * `moonLight` times its GAIN at the centre. The PATH lobe is the wide streak
 * that unresolved ripples smear the moon into: at sharpness 90 it is half as
 * bright 14° from the mirror direction: with the moon 28° up and the camera
 * 300 m above the water, a path some 300 m wide and 900 m long. The SPARKLE
 * lobe is tight (5° at 700): single ripples near the camera flash through it,
 * and far off it is the bright core of the path. Neither goes through three's
 * lights, so the scene's moon light adds its own small highlight on top.
 */
const MOON_PATH_SHARPNESS = 90
const MOON_PATH_GAIN = 1
const MOON_SPARKLE_SHARPNESS = 700
const MOON_SPARKLE_GAIN = 3
/** Height of the moon (sine of its elevation) by which its path is at full strength; none at the horizon. */
const MOON_RISE = 0.06
/**
 * The strip is wider than the terrain. Where the depth behind the surface is
 * farther than this, there is no river bed, so the water is not drawn.
 */
const BED_CLIP_NEAR = 60
const BED_CLIP_FAR = 110

/**
 * The reflected ray is followed through the screen in steps that each grow by
 * this factor, starting at this fraction of the distance to the camera (about
 * two pixels). 30 steps reach roughly ten times that distance.
 */
const TRACE_STEPS = 30
const TRACE_FIRST_STEP = 0.004
const TRACE_GROWTH = 1.3
/** Halvings of the step in which the ray entered the scene, to pin down where. */
const TRACE_REFINEMENTS = 5
/**
 * A ray further behind the visible surface than this many of its own steps
 * did not enter that surface: it passed behind something nearer the camera.
 */
const TRACE_THICKNESS = 1.5
/** Reflections fade out over this fraction of the screen toward its edges, where the picture ends. */
const TRACE_EDGE_FADE = 0.05
/**
 * Share of the ripples' tilt that bends the traced ray. One pixel of distant
 * water holds many ripples and reflects their average; bending the single ray
 * of that pixel by a single ripple makes the reflection sparkle instead.
 */
const TRACE_RIPPLE = 0.3

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShaderNode = any

/**
 * Environment lighting whose reflection can be replaced: the sky is all the
 * scene's environment knows, and `reflection` turns the sky's reflection into
 * the reflection of whatever the surface actually faces.
 */
class ReflectingEnvironmentNode extends THREE.EnvironmentNode {
  private readonly reflection: (sky: ShaderNode) => ShaderNode

  constructor(envNode: THREE.Node, reflection: (sky: ShaderNode) => ShaderNode) {
    super(envNode)
    this.reflection = reflection
  }

  override setup(builder: THREE.NodeBuilder): undefined {
    super.setup(builder)
    const radiance = (builder.context as { radiance: ShaderNode }).radiance
    radiance.assign(this.reflection(radiance))
  }
}

class WaterMaterial extends THREE.MeshPhysicalNodeMaterial {
  /** Turns the reflection of the sky into what the water reflects. */
  reflection: ((sky: ShaderNode) => ShaderNode) | null = null

  override setupEnvironment(builder: THREE.NodeBuilder): THREE.EnvironmentNode | null {
    const { reflection } = this
    const envNode = (builder as unknown as { environmentNode: THREE.Node | null }).environmentNode
    if (!reflection || !envNode) return super.setupEnvironment(builder)
    return new ReflectingEnvironmentNode(envNode, reflection)
  }
}

interface CrossSection {
  left: THREE.Vector3
  right: THREE.Vector3
}

/**
 * Spread each section's width over about 200 m, twice, so a pinch becomes a
 * long ramp instead of a step in colour and speed.
 */
function smoothChannelWidths(widths: number[]): number[] {
  const radius = 12
  let current = widths.slice()
  for (let pass = 0; pass < 2; pass += 1) {
    const next = current.slice()
    for (let i = 0; i < current.length; i += 1) {
      let sum = 0
      let weight = 0
      for (let k = -radius; k <= radius; k += 1) {
        const sample = current[Math.min(current.length - 1, Math.max(0, i + k))]
        const influence = radius + 1 - Math.abs(k)
        sum += sample * influence
        weight += influence
      }
      next[i] = sum / weight
    }
    current = next
  }
  return current
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 1
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))
  return sorted[index]
}

/**
 * Reads the bank-to-bank cross-sections of a strip, ordered downstream.
 * Returns null when the mesh is not such a strip.
 */
function readCrossSections(mesh: THREE.Mesh, toRoot: THREE.Matrix4): CrossSection[] | null {
  const position = mesh.geometry.getAttribute('position')
  const uv = mesh.geometry.getAttribute('uv')
  if (!position || !uv) return null

  // Vertices that share uv.y form one cross-section; its ends are the banks.
  const ends = new Map<number, { left: number; right: number }>()
  for (let i = 0; i < position.count; i++) {
    const station = Math.round(uv.getY(i) * 1000)
    const end = ends.get(station)
    if (!end) {
      ends.set(station, { left: i, right: i })
    } else {
      if (uv.getX(i) < uv.getX(end.left)) end.left = i
      if (uv.getX(i) > uv.getX(end.right)) end.right = i
    }
  }

  const sections: CrossSection[] = []
  for (const station of [...ends.keys()].sort((a, b) => a - b)) {
    const { left, right } = ends.get(station)!
    if (uv.getX(right) - uv.getX(left) < 0.5) continue
    sections.push({
      left: new THREE.Vector3().fromBufferAttribute(position, left).applyMatrix4(toRoot),
      right: new THREE.Vector3().fromBufferAttribute(position, right).applyMatrix4(toRoot)
    })
  }
  if (sections.length < 2) return null

  // Water runs downhill.
  const first = sections[0]
  const last = sections[sections.length - 1]
  if (first.left.y + first.right.y < last.left.y + last.right.y) sections.reverse()
  return sections
}

/**
 * The `pool` attribute: x is 1 on the level pool behind the dam and 0 on the
 * strips; y is how many times the common speed the strip runs at (see
 * `rushStrips`). The two share one attribute because a pipeline takes no more
 * than eight vertex buffers, and the water already uses that many.
 */
function poolAttribute(pools: Float32Array): THREE.BufferAttribute {
  const packed = new Float32Array(pools.length * 2)
  for (let i = 0; i < pools.length; i++) {
    packed[i * 2] = pools[i]
    packed[i * 2 + 1] = 1
  }
  return new THREE.BufferAttribute(packed, 2)
}

/**
 * Rebuilds a strip as a grid of closely spaced cross-sections on smooth bank
 * curves. The source quads are up to 350 m wide and 200 m long, and texture
 * coordinates interpolated across those bend visibly at every diagonal.
 */
function buildStreamGeometry(sections: CrossSection[]): THREE.BufferGeometry {
  const leftBank = new THREE.CatmullRomCurve3(
    sections.map((section) => section.left),
    false,
    'centripetal'
  )
  const rightBank = new THREE.CatmullRomCurve3(
    sections.map((section) => section.right),
    false,
    'centripetal'
  )

  const lastSection = sections.length - 1
  const stations: number[] = []
  for (let i = 0; i < lastSection; i++) {
    const span = Math.max(
      sections[i].left.distanceTo(sections[i + 1].left),
      sections[i].right.distanceTo(sections[i + 1].right)
    )
    const pieces = Math.max(1, Math.ceil(span / ROW_SPACING))
    for (let j = 0; j < pieces; j++) stations.push((i + j / pieces) / lastSection)
  }
  stations.push(1)

  const lefts = stations.map((station) => leftBank.getPoint(station))
  const rights = stations.map((station) => rightBank.getPoint(station))
  const centers = lefts.map((left, i) => left.clone().add(rights[i]).multiplyScalar(0.5))
  const lastRow = stations.length - 1

  // Horizontal direction of the channel at each row, pointing downstream.
  const flows: THREE.Vector3[] = []
  for (let i = 0; i <= lastRow; i++) {
    const flow = centers[Math.min(i + 1, lastRow)].clone().sub(centers[Math.max(i - 1, 0)])
    flow.y = 0
    if (flow.lengthSq() < 1e-8) flow.copy(flows[i - 1] ?? new THREE.Vector3(1, 0, 0))
    flows.push(flow.normalize())
  }

  // The across coordinate must grow toward `flow x up`, so that it, the along
  // coordinate and up make the right-handed frame the normal maps expect.
  // Which bank that is depends on how the strip was authored.
  let handedness = 0
  for (let i = 0; i <= lastRow; i++) {
    handedness += (rights[i].x - lefts[i].x) * -flows[i].z + (rights[i].z - lefts[i].z) * flows[i].x
  }
  const side = handedness >= 0 ? 1 : -1

  const vertexCount = (lastRow + 1) * (COLUMNS + 1)
  const positions = new Float32Array(vertexCount * 3)
  const streams = new Float32Array(vertexCount * 2)
  const flowDirs = new Float32Array(vertexCount * 3)
  const banks = new Float32Array(vertexCount)
  const channelWidths = new Float32Array(vertexCount)
  const flowTravels = new Float32Array(vertexCount)
  // 0 on every strip; 1 on the level pool behind the dam (see `setDam`).
  const pools = new Float32Array(vertexCount)
  const widths = smoothChannelWidths(lefts.map((left, i) => Math.max(left.distanceTo(rights[i]), 1)))
  /** Conventional UV: x = bank-to-bank 0..1, y = downstream 0..1. */
  const uvs = new Float32Array(vertexCount * 2)

  const point = new THREE.Vector3()
  let along = 0
  let travel = 0
  for (let i = 0; i <= lastRow; i++) {
    if (i > 0) {
      const step = centers[i].distanceTo(centers[i - 1])
      along += step
      travel += ((widths[i - 1] + widths[i]) * 0.5) * step
    }
    const width = widths[i]
    for (let j = 0; j <= COLUMNS; j++) {
      const fraction = j / COLUMNS
      const vertex = i * (COLUMNS + 1) + j
      point.lerpVectors(lefts[i], rights[i], fraction)
      positions.set([point.x, point.y, point.z], vertex * 3)
      streams.set([side * (fraction - 0.5) * width, along], vertex * 2)
      flowDirs.set([flows[i].x, 0, flows[i].z], vertex * 3)
      banks[vertex] = (0.5 - Math.abs(fraction - 0.5)) * width
      channelWidths[vertex] = width
      flowTravels[vertex] = travel
      // y filled after the total length is known.
      uvs.set([fraction, along], vertex * 2)
    }
  }
  const totalAlong = Math.max(along, 1e-6)
  for (let i = 0; i < vertexCount; i++) uvs[i * 2 + 1] /= totalAlong

  const indices: number[] = []
  for (let i = 0; i < lastRow; i++) {
    for (let j = 0; j < COLUMNS; j++) {
      const a = i * (COLUMNS + 1) + j
      const b = a + 1
      const c = a + COLUMNS + 1
      const d = c + 1
      // Wound to face up.
      if (side > 0) indices.push(a, b, c, b, d, c)
      else indices.push(a, c, b, b, c, d)
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geometry.setAttribute('stream', new THREE.BufferAttribute(streams, 2))
  geometry.setAttribute('flowDir', new THREE.BufferAttribute(flowDirs, 3))
  geometry.setAttribute('bank', new THREE.BufferAttribute(banks, 1))
  geometry.setAttribute('channelWidth', new THREE.BufferAttribute(channelWidths, 1))
  geometry.setAttribute('flowTravel', new THREE.BufferAttribute(flowTravels, 1))
  geometry.setAttribute('pool', poolAttribute(pools))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

function disposeSourceMesh(mesh: THREE.Mesh) {
  mesh.removeFromParent()
  mesh.geometry.dispose()
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if ((value as THREE.Texture | null)?.isTexture) (value as THREE.Texture).dispose()
    }
    material.dispose()
  }
}

export function createReservoirWater(options: ReservoirWaterOptions): ReservoirWaterHandle {
  const { source, rippleMaps } = options

  const color = uniform(new THREE.Color('#1d4b4f'))
  const rippleStrength = uniform(0.5)
  const rippleScale = uniform(1)
  const clarity = uniform(1.5)
  const layers = RIPPLE_LAYERS.map((layer) => ({
    ...layer,
    radians: THREE.MathUtils.degToRad(layer.angle)
  }))

  const material = new WaterMaterial()
  material.transparent = true
  material.depthWrite = false
  material.metalness = 0
  material.ior = WATER_IOR

  const stream: ShaderNode = attribute('stream', 'vec2')
  const bank: ShaderNode = attribute('bank', 'float')
  // See `poolAttribute`.
  const poolAndRush: ShaderNode = attribute('pool', 'vec2')
  const flowWorld: ShaderNode = varying(modelWorldMatrix.mul(vec4(attribute('flowDir', 'vec3'), 0)).xyz)

  const turn = (vector: ShaderNode, radians: number): ShaderNode => {
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    return vec2(vector.x.mul(cos).sub(vector.y.mul(sin)), vector.x.mul(sin).add(vector.y.mul(cos)))
  }

  /**
   * Metres a crest has been carried at the slider speed. With speed-by-width,
   * the along coordinate is the width integral, whose slope stays positive, so
   * the current keeps pointing downstream and only its speed changes.
   */
  const widthRef = uniform(1)
  const flowTime = uniform(0)
  /** 0: one speed. 1: narrower runs faster, still downstream. */
  const speedByWidth = uniform(1)
  /** 0: the water colour. 1: lighter where the strip is narrower. */
  const colorByWidth = uniform(1)
  const alongAt = (speedScale: number): ShaderNode => {
    const carried = attribute('flowTravel', 'float').div(max(widthRef, float(1)))
    const along = mix(stream.y, carried, speedByWidth)
    const rush: ShaderNode = poolAndRush.y
    return along.sub(flowTime.mul(speedScale).mul(rush))
  }

  /** Slope of the ripples, as x across and y along the channel. */
  const rippleSlope = (): ShaderNode => {
    let slope: ShaderNode = vec2(0)
    for (const layer of layers) {
      const moving = vec2(stream.x, alongAt(layer.speed))
      const uv = turn(moving, layer.radians).div(rippleScale.mul(layer.tile))
      const tilt = texture(rippleMaps[layer.map], uv).xy.mul(2).sub(1)
      // The map tilts along its own axes: turn that back to the channel's.
      slope = slope.add(turn(tilt, -layer.radians).mul(layer.weight))
    }
    const gust = vec2(stream.x, alongAt(GUST_SPEED)).div(GUST_SIZE)
    const patch = mx_noise_float(vec3(gust, 0))
    return slope.mul(mix(GUST_CALM, GUST_ROUGH, smoothstep(-0.5, 0.5, patch)))
  }

  // The scene without the water, which is drawn after everything solid.
  // Its format must mirror what the scene pass's render target picks.
  const sceneDepthTexture = new THREE.DepthTexture(1, 1)
  if (options.stencilBuffer) {
    sceneDepthTexture.format = THREE.DepthStencilFormat
    sceneDepthTexture.type = options.reversedDepth ? THREE.FloatType : THREE.UnsignedInt248Type
  } else if (options.reversedDepth) {
    sceneDepthTexture.type = THREE.FloatType
  }
  // The third argument (own depth texture) exists at runtime; the typings stop at two.
  const sceneDepth: ShaderNode = (
    viewportDepthTexture as unknown as (uv: unknown, level: null, depth: THREE.DepthTexture) => ShaderNode
  )(screenUV, null, sceneDepthTexture)
  /** View-space z of the scene (perspective or logarithmic depth buffer). */
  const depthSampleToViewZ = Fn(([depth]: [ShaderNode], builder: { renderer: { logarithmicDepthBuffer?: boolean } }) => {
    if (builder.renderer.logarithmicDepthBuffer === true) {
      return logarithmicDepthToViewZ(depth, cameraNear, cameraFar)
    }
    return perspectiveDepthToViewZ(depth, cameraNear, cameraFar)
  })
  const sceneViewZ = (uv?: ShaderNode): ShaderNode =>
    depthSampleToViewZ((uv ? sceneDepth.sample(uv).level(0) : sceneDepth).r)
  /** Metres of water along the line of sight, never negative. */
  const waterPath = (): ShaderNode =>
    max(
      positionView.z.sub(sceneViewZ()).mul(length(positionView).div(positionView.z.negate())),
      0
    )
  /** 1 on the river bed, 0 where the strip hangs past the terrain. */
  const overBed = (): ShaderNode => smoothstep(BED_CLIP_FAR, BED_CLIP_NEAR, waterPath())

  // 1 on the level pool behind the dam (see `setDam`), 0 on the strips.
  const onPool: ShaderNode = poolAndRush.x
  /** 1 paints the pool by depth class. */
  const depthTint = uniform(0)

  // Same discharge through the strip: a narrower section runs faster.
  // The ramp ends are filled from the mesh once the strips are built, far
  // enough apart that the blend stays a gradient along the channel.
  const widthSlow = uniform(1)
  const widthFast = uniform(1)
  const fastness = () =>
    float(1).sub(smoothstep(widthFast, widthSlow, attribute('channelWidth', 'float')))
  const fastColor = mix(color, vec3(0.16, 0.5, 0.44), 0.88)
  const variedColor = mix(color.mul(0.55), fastColor, fastness())
  const bodyColor = mix(color, variedColor, colorByWidth)

  /** Cosine of the angle between the line of sight and straight up. */
  const cosViewUp = (): ShaderNode => max(normalize(cameraPosition.sub(positionWorld)).y, 0.02)
  /** Metres of water straight down under this point of the surface. */
  const verticalDepth = (): ShaderNode => waterPath().mul(cosViewUp())
  /** Schlick Fresnel of the level surface toward the camera. */
  const levelFresnel = (): ShaderNode =>
    float(WATER_F0).add(float(1 - WATER_F0).mul(pow(float(1).sub(cosViewUp()), 5)))

  /** Broken lapping foam where the water is only a hand deep. */
  const shoreFoam = (): ShaderNode => {
    const depth = verticalDepth()
    const band = smoothstep(0, FOAM_DEPTH * 0.25, depth).mul(smoothstep(FOAM_DEPTH, FOAM_DEPTH * 0.35, depth))
    const lap = mx_noise_float(vec3(stream.x.div(FOAM_PATCH), alongAt(0.25).div(FOAM_PATCH), flowTime.mul(0.05)))
    const broken = smoothstep(-0.15, 0.45, lap)
    // Far away the band is thinner than a pixel and would only shimmer.
    const near = smoothstep(900, 250, length(positionView))
    return band.mul(broken).mul(near).mul(FOAM_OPACITY)
  }

  /** A colour of the water body as it is under a sky the weather has closed in. */
  const overcast = (clear: ShaderNode): ShaderNode => {
    const grey = clear.dot(vec3(0.2126, 0.7152, 0.0722))
    const dull = mix(clear, vec3(grey), OVERCAST_GREY).mul(OVERCAST_SHADE)
    return mix(clear, dull, weatherState.skyMist)
  }

  /**
   * Rings spreading from raindrops, near the camera: in xy what they add to the
   * tilt of the surface along world x and z, in z how high above the water
   * their crests stand, 0 to 1.
   */
  const rainRings = (): ShaderNode => {
    let rings: ShaderNode = vec3(0)
    RAIN_RING_GRIDS.forEach((grid, index) => {
      // Shifted, so the lines of two grids never run together.
      const place = positionWorld.xz.div(grid.cell).add(index * 0.37)
      const cell = floor(place)
      // Every cell has its own clock, and each turn of it is a new drop.
      const clock = weatherState.time.div(grid.life).add(mx_cell_noise_float(cell))
      const age = fract(clock)
      // Where this drop lands (xy), and how heavy the rain must be for it to fall at all (z).
      const drop: ShaderNode = mx_cell_noise_vec3(vec3(cell, floor(clock))).toVar()
      const centre = drop.xy.sub(0.5).mul(RAIN_RING_SCATTER).add(0.5)
      const offset = fract(place).sub(centre)
      const distance = length(offset)
      // Position across the wave of the ring, 0 on its crest, in wave half-widths.
      const across = distance.sub(age.mul(RAIN_RING_RADIUS)).div(RAIN_RING_WIDTH)
      const envelope = exp(across.mul(across).negate())
      const falls = smoothstep(drop.z, drop.z.add(0.15), weatherState.rain.mul(1.15))
      // The splash rises at once; the ring flattens as it spreads.
      const fresh = smoothstep(0, 0.1, age).mul(age.oneMinus()).mul(age.oneMinus())
      const strength = envelope.mul(falls).mul(fresh)
      // A crest with a trough on either side: its height is cos, the surface
      // leans away from it by sin.
      const lean = offset.div(max(distance, 1e-4)).mul(sin(across.mul(2))).mul(RAIN_RING_SLOPE)
      const crest = max(cos(across.mul(2)), 0)
      rings = rings.add(vec3(lean, crest).mul(strength))
    })
    const near = smoothstep(RAIN_RING_NEAR, RAIN_RING_FAR, length(positionView)).oneMinus()
    return rings.mul(near)
  }

  /**
   * Whitecaps on open water in a strong wind: streaks of foam lying across the
   * wind and carried along with it.
   */
  const whitecaps = (): ShaderNode => {
    const wind = weatherState.windDirection.xz
    const downwind = positionWorld.xz.dot(wind).sub(weatherState.time.mul(WHITECAP_DRIFT))
    const lagging = positionWorld.xz
      .dot(wind)
      .sub(weatherState.time.mul(WHITECAP_DRIFT * WHITECAP_BREAKUP_LAG))
    const crosswind = positionWorld.z.mul(wind.x).sub(positionWorld.x.mul(wind.y))
    const distance = length(positionView)
    const streaks = mx_noise_float(vec2(downwind.div(WHITECAP_WIDTH), crosswind.div(WHITECAP_LENGTH)))
    const tears = mx_noise_float(
      vec2(lagging.div(WHITECAP_BREAKUP_SIZE), crosswind.div(WHITECAP_BREAKUP_SIZE * 2))
    )
    const torn = smoothstep(WHITECAP_BREAKUP_NEAR, WHITECAP_BREAKUP_FAR, distance).oneMinus()
    const field = streaks.add(tears.mul(torn).mul(WHITECAP_BREAKUP))
    // 0 until the first caps break, 1 in a gale.
    const blowing = smoothstep(WHITECAP_WIND, 1, weatherState.wind)
    const level = mix(WHITECAP_LEVEL_ONSET, WHITECAP_LEVEL_GALE, blowing)
    const foam = smoothstep(level, level.add(WHITECAP_SOFT), field)
    const open = smoothstep(WHITECAP_MIN_DEPTH, WHITECAP_MIN_DEPTH * 2, verticalDepth())
    const near = smoothstep(WHITECAP_NEAR, WHITECAP_FAR, distance).oneMinus()
    return foam
      .mul(smoothstep(0, WHITECAP_FADE_IN, blowing))
      .mul(open)
      .mul(near)
      .mul(WHITECAP_OPACITY)
  }

  /**
   * Ice and slush along the banks once snow lies: 0 on open water. It does not
   * travel with the current, so its broken edge is fixed to the ground.
   */
  const shoreIce = (): ShaderNode => {
    const patch = mx_noise_float(positionWorld.xz.div(ICE_PATCH))
    const reach = mix(ICE_THIN, 1, smoothstep(-0.5, 0.5, patch))
    // Kept above nothing, so the edge below has a width even with no snow.
    const limit = max(weatherState.snowCover.mul(ICE_DEPTH).mul(reach), 0.01)
    const frozen = smoothstep(limit.mul(ICE_EDGE), limit, verticalDepth()).oneMinus()
    return frozen.mul(smoothstep(0, ICE_SNOW_START, weatherState.snowCover)).mul(ICE_OPACITY)
  }

  // Light scattered inside the water body: turquoise where it is a few metres
  // deep, the water colour where it is deep; greyer under a closed-in sky.
  // Foam and ice are lit like any surface.
  material.colorNode = Fn(() => {
    const deepness = smoothstep(SCATTER_DEPTH_NEAR, SCATTER_DEPTH_FAR, verticalDepth())
    const shallow = mix(vec3(...SHALLOW_SCATTER), bodyColor, 0.45)
    const scatter = overcast(mix(shallow, bodyColor, deepness))
    const foam = vec3(...FOAM_COLOR)
    const foamed = mix(mix(scatter, foam, shoreFoam()), foam, whitecaps())
    return mix(foamed, vec3(...ICE_COLOR), shoreIce())
  })()

  // What lies under the water, bent by the ripples and tinted by the water it
  // crosses. It replaces the diffuse term in proportion to how much light
  // makes it back out; the reflection is added on top by the lighting model.
  material.backdropNode = Fn(() => {
    const depth = verticalDepth()
    const reachNear = float(1).div(float(1).add(length(positionView).div(REFRACTION_DISTANCE)))
    const bend = normalView.xy
      .mul(REFRACTION_STRENGTH)
      .mul(saturate(depth.div(REFRACTION_DEPTH)))
      .mul(reachNear)
    const bentUv = screenUV.add(vec2(bend.x, bend.y.negate())).toVar()
    // Only take the bent sample if what is there is still behind the water;
    // otherwise a bank or tree in front would smear into the water.
    const bentBehind = sceneViewZ(bentUv).lessThan(positionView.z)
    const uv = mix(screenUV, bentUv, bentBehind.select(float(1), float(0)))
    const bed = viewportSharedTexture(uv).level(float(0)).rgb
    const path = waterPath()
    const tint = exp(vec3(...ABSORPTION_RELATIVE).mul(path.div(clarity)).negate())
    return bed.mul(tint).mul(float(1).sub(levelFresnel()))
  })()
  material.backdropAlphaNode = Fn(() => {
    const seen = exp(waterPath().div(clarity).negate())
    // Foam and ice hide what is under them.
    return seen
      .mul(float(1).sub(shoreFoam()))
      .mul(whitecaps().oneMinus())
      .mul(shoreIce().oneMinus())
  })()

  // Water lies level whatever the strip under it does, so the ripples tilt
  // straight up rather than the normal of the mesh. Wind steepens them, rain
  // adds its rings, and ice lies flat.
  material.normalNode = Fn(() => {
    const slope = rippleSlope()
      .mul(rippleStrength)
      .mul(mix(float(1), mix(0.75, 1.45, fastness()), colorByWidth))
      .mul(weatherState.wind.mul(WIND_RIPPLE).add(1))
    const along: ShaderNode = normalize(flowWorld)
    const across = vec3(along.z.negate(), 0, along.x)
    const rings = rainRings()
    const tilt = across
      .mul(slope.x)
      .add(along.mul(slope.y))
      .add(vec3(rings.x, 0, rings.y))
    const normalWorld = normalize(vec3(0, 1, 0).add(tilt.mul(shoreIce().oneMinus())))
    return transformDirection(cameraViewMatrix, normalWorld)
  })()

  // Rain pits the surface and wind steepens ripples too small to see: both
  // show far off as a duller mirror. Ice is matt.
  material.roughnessNode = Fn(() => {
    const calm = mix(
      ROUGHNESS,
      FAR_ROUGHNESS,
      smoothstep(FAR_ROUGHNESS_START, FAR_ROUGHNESS_END, length(positionView))
    )
    const ruffled = calm
      .add(weatherState.rain.mul(RAIN_ROUGHNESS))
      .add(weatherState.wind.mul(WIND_ROUGHNESS))
    return mix(ruffled, ICE_ROUGHNESS, shoreIce())
  })()

  // The see-through part is drawn by the backdrop above, tinted by the water,
  // so the surface itself is solid except where it meets the shore or hangs
  // past the terrain at the edge of a strip.
  material.opacityNode = Fn(() => {
    // Where the raised pool reaches: not past the dam, not into the next valley.
    const reach = floodReach(positionWorld).toVar()
    // A strip is cut at its banks and where it hangs past the terrain, and is
    // under water where the pool has risen over it.
    const above = smoothstep(floodLevel.sub(POOL_DROWN_FADE), floodLevel, positionWorld.y)
    const strip = smoothstep(0, BANK_FADE, bank)
      .mul(overBed())
      .mul(mix(float(1), above, reach))
    // The pool sheet is far larger than the reservoir: the terrain rising
    // through it is its shore.
    return smoothstep(0, SHORE_FADE_DEPTH, verticalDepth()).mul(mix(strip, reach, onPool))
  })()

  // 1 where the water mirrors the scene, 0 where it mirrors the sky. The
  // reflection below sets it; the moon's path reads it.
  const mirroredScene: ShaderNode = property('float', 'waterMirroredScene')

  // The moon's path and the glint of rain rings are added to the lit water.
  // Then the depth classes of the raised pool are laid over the finished water,
  // so that neither the reflection nor the bed showing through the shallows
  // hides them.
  material.outputNode = Fn(() => {
    // The moon is mirrored where the rippled surface faces half-way between it
    // and the eye. Cloud hides it, and so does a hill mirrored in its place.
    const moonView = transformDirection(cameraViewMatrix, weatherState.moonDirection)
    const facing = saturate(normalView.dot(normalize(moonView.add(positionViewDirection))))
    const glitter = pow(facing, MOON_PATH_SHARPNESS)
      .mul(MOON_PATH_GAIN)
      .add(pow(facing, MOON_SPARKLE_SHARPNESS).mul(MOON_SPARKLE_GAIN))
    const moon = weatherState.moonLight
      .mul(glitter)
      .mul(weatherState.night)
      .mul(smoothstep(0, MOON_RISE, weatherState.moonDirection.y))
      .mul(weatherState.skyMist.oneMinus())
      .mul(mirroredScene.oneMinus())
    // The crest of a rain ring catches more of the sky than the water round it.
    // At night the water is not a black hole in the ground: what little light
    // there is comes back out of it, as it does off the land.
    const nightBody = vec3(...NIGHT_WATER_BODY).mul(weatherState.night)
    const water = output.rgb
      .mul(rainRings().z.mul(RAIN_RING_GLINT).add(1))
      .add(moon)
      .add(nightBody)
      .toVar()

    const depth = floodDepth(positionWorld).toVar()
    const edge = max(fwidth(depth), 0.05)
    // The scene's tone curve deepens and saturates a colour, so a swatch is
    // greyed a little first, to come out as itself.
    const swatch = (hex: string) => {
      const linear = new THREE.Color(hex)
      const grey = 0.2126 * linear.r + 0.7152 * linear.g + 0.0722 * linear.b
      linear.lerp(new THREE.Color(grey, grey, grey), DEPTH_SWATCH_GREY)
      return vec3(linear.r, linear.g, linear.b)
    }
    const classColor = swatch(FLOOD_DEPTH_CLASSES[0].color).toVar()
    // 0 at the shallow limit of the class the point is in → 1 at its deep limit.
    const within = depth.div(FLOOD_DEPTH_CLASSES[0].limit).toVar()
    // 1 on the line between two classes, about a pixel wide.
    const line = float(0).toVar()
    for (let i = 1; i < FLOOD_DEPTH_CLASSES.length; i++) {
      const from = FLOOD_DEPTH_CLASSES[i - 1].limit
      const limit = FLOOD_DEPTH_CLASSES[i].limit
      const span = Number.isFinite(limit) ? limit - from : from
      const entered = smoothstep(float(from).sub(edge), float(from).add(edge), depth)
      classColor.assign(mix(classColor, swatch(FLOOD_DEPTH_CLASSES[i].color), entered))
      within.assign(mix(within, depth.sub(from).div(span), entered))
      line.assign(max(line, smoothstep(edge.mul(1.8), edge.mul(0.6), abs(depth.sub(from)))))
    }
    const banded = classColor
      .mul(float(1).sub(saturate(within).mul(DEPTH_BAND_SHADE)))
      .mul(DEPTH_COLOR_SCALE)
    // The colour of the class, at a brightness part-way to the water's own.
    const luma = vec3(0.2126, 0.7152, 0.0722)
    const classLuma = banded.dot(luma).max(1e-4)
    const waterLuma = water.dot(luma)
    const shaded = banded.mul(
      mix(float(1), waterLuma.div(classLuma), DEPTH_WATER_SHADE).clamp(0.72, 1.7)
    )
    const lined = mix(shaded, shaded.mul(1.9).add(0.01), line.mul(DEPTH_LINE_STRENGTH))
    const cover = depthTint.mul(onPool).mul(floodReach(positionWorld)).mul(DEPTH_COLOR_COVER)
    return vec4(mix(water, lined, cover), output.a)
  })()

  // Lamp light after dark is added to the scene pass's surface colours. Water
  // is not a matt surface that would show it: it covers what is under it
  // there, so the lamps light the banks and not the lake.
  // Less than no colour: black ground has a surface colour of exactly 0, and
  // the passes that lay light, rain and snow on the ground must tell it from water.
  material.mrtNode = mrt({ diffuseColor: vec4(vec3(WATER_SURFACE_MARK), diffuseColor.a) })

  // Follows the mirrored line of sight across the screen until it goes behind
  // something that is drawn there, and reflects that instead of the sky.
  material.reflection = (sky) =>
    Fn(() => {
      const level = transformDirection(cameraViewMatrix, vec3(0, 1, 0))
      const normal = normalize(mix(level, normalView, TRACE_RIPPLE))
      const direction = reflect(positionViewDirection.negate(), normal).toVar()
      /** The point this far along the ray, and where it is on screen. */
      const along = (distance: ShaderNode) => {
        const point = positionView.add(direction.mul(distance)).toVar()
        const clip = cameraProjectionMatrix.mul(vec4(point, 1)).toVar()
        const uv = clip.xy.div(clip.w).mul(vec2(0.5, -0.5)).add(0.5).toVar()
        return { point, clip, uv }
      }

      // The ray enters the scene between `before` and `reach`.
      const before = float(0).toVar()
      const reach = length(positionView).mul(TRACE_FIRST_STEP).add(1).toVar()
      const found = float(0).toVar()
      Loop(TRACE_STEPS, () => {
        const { point, clip, uv } = along(reach)
        const offScreen = clip.w
          .lessThanEqual(0)
          .or(min(uv.x, uv.y).lessThan(0))
          .or(max(uv.x, uv.y).greaterThan(1))
        If(offScreen, () => {
          Break()
        })
        const behind = sceneViewZ(uv).sub(point.z).toVar()
        const thickness = reach.sub(before).mul(TRACE_THICKNESS).add(1)
        If(behind.greaterThan(0).and(behind.lessThan(thickness)), () => {
          found.assign(1)
          Break()
        })
        before.assign(reach)
        reach.mulAssign(TRACE_GROWTH)
      })
      If(found.greaterThan(0.5), () => {
        Loop(TRACE_REFINEMENTS, () => {
          const middle = before.add(reach).mul(0.5).toVar()
          const { point, uv } = along(middle)
          If(sceneViewZ(uv).greaterThan(point.z), () => {
            reach.assign(middle)
          }).Else(() => {
            before.assign(middle)
          })
        })
      })

      // Where the ray reaches the sky, whatever stands in front of the sky
      // there is reflected along with it.
      // The environment the scene is lit by is black at night; the night sky
      // itself is not, and the water mirrors it.
      let above: ShaderNode = sky.add(vec3(...NIGHT_SKY_MIRRORED).mul(weatherState.night))
      if (options.skyCover) {
        const cover: ShaderNode = options.skyCover(transformDirection(cameraWorldMatrix, direction))
        above = above.mul(cover.a.oneMinus()).add(cover.rgb.mul(materialEnvIntensity))
      }
      // Rain, snow and fog hide that sky behind their own grey, in the water as overhead.
      above = mix(above, weatherState.skyColor, weatherState.skyMist)

      const { uv } = along(reach)
      const edge = min(min(uv.x, uv.x.oneMinus()), min(uv.y, uv.y.oneMinus()))
      const weight = found.mul(smoothstep(0, TRACE_EDGE_FADE, edge))
      mirroredScene.assign(weight)
      // Water that rain or wind has ruffled holds less of a mirror image.
      const ruffled = saturate(
        weatherState.rain.mul(RAIN_MIRROR_LOSS).add(weatherState.wind.mul(WIND_MIRROR_LOSS))
      )
      return mix(above, viewportSharedTexture(uv).level(float(0)).rgb, weight.mul(ruffled.oneMinus()))
    })()

  // Small filled arrows tiled over the surface, pointing and scrolling downstream.
  // Odd rows sit half a column over, so the field reads as a pack of marks
  // rather than one repeating stripe down the middle.
  const flowMaterial = new THREE.NodeMaterial()
  flowMaterial.transparent = true
  flowMaterial.depthWrite = false
  flowMaterial.depthTest = true
  flowMaterial.fog = false
  flowMaterial.lights = false
  flowMaterial.polygonOffset = true
  flowMaterial.polygonOffsetFactor = -2
  flowMaterial.polygonOffsetUnits = -2
  flowMaterial.colorNode = mix(
    vec3(0.55, 0.98, 1),
    mix(vec3(0.07, 0.26, 0.3), vec3(0.78, 1, 1), fastness()),
    colorByWidth
  )
  flowMaterial.opacityNode = Fn(() => {
    const along = alongAt(1)
    const row = floor(along.div(FLOW_ARROW_ALONG))
    const stagger = mod(row, 2).mul(FLOW_ARROW_ACROSS * 0.5)
    const lx = fract(stream.x.add(stagger).div(FLOW_ARROW_ACROSS))
      .mul(FLOW_ARROW_ACROSS)
      .sub(FLOW_ARROW_ACROSS * 0.5)
    const ly = fract(along.div(FLOW_ARROW_ALONG)).mul(FLOW_ARROW_ALONG)
    const ay = ly.sub((FLOW_ARROW_ALONG - FLOW_ARROW_LENGTH) * 0.5)
    const shaftEnd = FLOW_ARROW_LENGTH - FLOW_ARROW_HEAD
    const shaftDist = max(
      max(ay.mul(-1), ay.sub(shaftEnd)),
      abs(lx).sub(FLOW_ARROW_SHAFT_HALF)
    )
    const headT = ay.sub(shaftEnd).div(FLOW_ARROW_HEAD)
    const headHalf = float(FLOW_ARROW_HEAD_HALF).mul(float(1).sub(headT))
    const headDist = max(max(headT.mul(-1), headT.sub(1)), abs(lx).sub(headHalf))
    const dist = min(shaftDist, headDist)
    const ink = float(1).sub(smoothstep(float(-FLOW_ARROW_AA), float(FLOW_ARROW_AA), dist))
    const clearOfBank = smoothstep(float(0), float(0.8), bank.sub(FLOW_ARROW_BANK))
    const strength = mix(float(1), mix(0.45, 1, fastness()), colorByWidth)
    return ink.mul(clearOfBank).mul(strength).mul(FLOW_ARROW_OPACITY)
  })()

  // Stream coordinates as a UV checker: red = across, green = along (metres).
  const uvMaterial = new THREE.NodeMaterial()
  uvMaterial.transparent = false
  uvMaterial.depthWrite = true
  uvMaterial.depthTest = true
  uvMaterial.fog = false
  uvMaterial.lights = false
  uvMaterial.polygonOffset = true
  uvMaterial.polygonOffsetFactor = -4
  uvMaterial.polygonOffsetUnits = -4
  uvMaterial.colorNode = Fn(() => {
    const u = stream.x.div(UV_DEBUG_TILE)
    const v = stream.y.div(UV_DEBUG_TILE)
    const check = abs(mod(floor(u).add(floor(v)), 2))
    const tint = vec3(fract(u), fract(v), float(0.2))
    return mix(tint, tint.mul(0.35), check)
  })()

  source.updateWorldMatrix(true, true)
  const rootInverse = source.matrixWorld.clone().invert()
  const strips: THREE.Mesh[] = []
  source.traverse((object) => {
    if ((object as THREE.Mesh).isMesh) strips.push(object as THREE.Mesh)
  })

  const meshes: THREE.Mesh[] = []
  const flowMeshes: THREE.Mesh[] = []
  const uvMeshes: THREE.Mesh[] = []
  const waterOrder = options.renderOrder ?? 0
  for (const strip of strips) {
    const sections = readCrossSections(strip, rootInverse.clone().multiply(strip.matrixWorld))
    if (!sections) {
      console.warn(`水面网格 ${strip.name} 不是沿河道铺设的条带，保留原样。`)
      continue
    }
    const geometry = buildStreamGeometry(sections)
    // Tree placement ray-casts against the water thousands of times.
    geometry.boundsTree = new MeshBVH(geometry)

    const mesh = new THREE.Mesh(geometry, material)
    mesh.name = strip.parent?.name || strip.name
    const rush = options.rushStrips?.[mesh.name]
    if (rush !== undefined) {
      const pool = geometry.getAttribute('pool')
      for (let i = 0; i < pool.count; i++) pool.setY(i, rush)
    }
    mesh.raycast = acceleratedRaycast
    mesh.renderOrder = waterOrder
    mesh.castShadow = false
    mesh.receiveShadow = true
    disposeSourceMesh(strip)
    source.add(mesh)
    meshes.push(mesh)

    const flowMesh = new THREE.Mesh(geometry, flowMaterial)
    flowMesh.name = `${mesh.name}_flow`
    flowMesh.renderOrder = waterOrder + 1
    flowMesh.castShadow = false
    flowMesh.receiveShadow = false
    flowMesh.frustumCulled = true
    // Starts off: the GUI turns it on when someone wants to see the flow.
    flowMesh.visible = false
    source.add(flowMesh)
    flowMeshes.push(flowMesh)

    const uvMesh = new THREE.Mesh(geometry, uvMaterial)
    uvMesh.name = `${mesh.name}_uv`
    uvMesh.renderOrder = waterOrder + 2
    uvMesh.castShadow = false
    uvMesh.receiveShadow = false
    uvMesh.frustumCulled = true
    uvMesh.visible = false
    source.add(uvMesh)
    uvMeshes.push(uvMesh)
  }

  const widthSamples: number[] = []
  for (const mesh of meshes) {
    const attr = mesh.geometry.getAttribute('channelWidth')
    if (!attr) continue
    for (let i = 0; i < attr.count; i += COLUMNS + 1) widthSamples.push(attr.getX(i))
  }
  widthSamples.sort((a, b) => a - b)
  const midWidth = Math.max(percentile(widthSamples, 0.5), 1)
  let slowWidth = percentile(widthSamples, 0.92)
  let fastWidth = percentile(widthSamples, 0.08)
  if (!(slowWidth > fastWidth * 1.12)) {
    slowWidth = midWidth * 1.45
    fastWidth = midWidth * 0.62
  }
  widthSlow.value = slowWidth
  widthFast.value = fastWidth
  widthRef.value = midWidth
  console.info(
    `河道面宽 ${fastWidth.toFixed(0)}–${slowWidth.toFixed(0)} m 渐变到快–慢，基准 ${midWidth.toFixed(0)} m（${widthSamples.length} 个断面）`
  )

  // --- Level pool behind the dam ------------------------------------------
  let poolMesh: THREE.Mesh | null = null
  let poolBase = 0
  let maxLevelRise = 0
  let levelRise = 0
  let floodReady = false
  const poolFromRoot = new THREE.Matrix4()
  const applyLevelRise = () => {
    if (!poolMesh) return
    poolMesh.visible = levelRise > 0
    setFloodLevel(levelRise > 0 ? poolBase + levelRise : null)
    // The sheet's vertices are in world space; undo the root's transform.
    poolMesh.matrix.copy(poolFromRoot).multiply(new THREE.Matrix4().makeTranslation(0, levelRise, 0))
    poolMesh.matrixWorldNeedsUpdate = true
  }

  const setDam = (box: THREE.Box3): ReservoirPoolInfo | null => {
    if (box.isEmpty()) return null
    source.updateWorldMatrix(true, true)
    const damCentre = box.getCenter(new THREE.Vector3())
    const reach = Math.max(box.max.x - box.min.x, box.max.z - box.min.z)
    const rowSize = COLUMNS + 1

    // The reservoir is the strip whose downstream end is at the dam; if a
    // tail-water strip ends there too, the reservoir is the higher one.
    let reservoir: THREE.Mesh | null = null
    const end = new THREE.Vector3()
    const scratch = new THREE.Vector3()
    for (const mesh of meshes) {
      const position = mesh.geometry.getAttribute('position')
      const lastRow = position.count - rowSize
      const candidate = new THREE.Vector3()
        .fromBufferAttribute(position, lastRow)
        .add(scratch.fromBufferAttribute(position, lastRow + COLUMNS))
        .multiplyScalar(0.5)
        .applyMatrix4(mesh.matrixWorld)
      if (Math.hypot(candidate.x - damCentre.x, candidate.z - damCentre.z) > reach) continue
      if (!reservoir || candidate.y > end.y) {
        reservoir = mesh
        end.copy(candidate)
      }
    }
    if (!reservoir) return null

    const position = reservoir.geometry.getAttribute('position')
    const lastRow = position.count - rowSize
    const downstream = new THREE.Vector3()
      .fromBufferAttribute(reservoir.geometry.getAttribute('flowDir'), lastRow)
      .transformDirection(reservoir.matrixWorld)
    downstream.y = 0
    downstream.normalize()
    const across = new THREE.Vector3(-downstream.z, 0, downstream.x)

    poolBase = end.y
    maxLevelRise = Math.max(box.max.y - POOL_FREEBOARD - poolBase, 0)

    // A sheet over every part of the reservoir the full pool can reach.
    const top = poolBase + maxLevelRise
    const bounds = new THREE.Box2()
    // The pool starts on the last stretch of river before the dam.
    const seeds: THREE.Vector2[] = []
    for (let i = 0; i < position.count; i++) {
      scratch.fromBufferAttribute(position, i).applyMatrix4(reservoir.matrixWorld)
      if (scratch.y <= top) bounds.expandByPoint(new THREE.Vector2(scratch.x, scratch.z))
      const column = i % rowSize
      if (scratch.y <= poolBase + 0.5 && column > 0 && column < COLUMNS) {
        seeds.push(new THREE.Vector2(scratch.x, scratch.z))
      }
    }
    bounds.expandByScalar(POOL_MARGIN)

    const side = POOL_SEGMENTS + 1
    const count = side * side
    const positions = new Float32Array(count * 3)
    const streams = new Float32Array(count * 2)
    const flowDirs = new Float32Array(count * 3)
    const banks = new Float32Array(count).fill(1e4)
    const channelWidths = new Float32Array(count).fill(Number(widthSlow.value) * 2)
    const flowTravels = new Float32Array(count)
    const pools = new Float32Array(count).fill(1)
    const uvs = new Float32Array(count * 2)
    const rootInverse = source.matrixWorld.clone().invert()
    const stillWidth = Number(widthRef.value) * POOL_STILLNESS
    for (let i = 0; i < side; i++) {
      for (let j = 0; j < side; j++) {
        const vertex = i * side + j
        const x = THREE.MathUtils.lerp(bounds.min.x, bounds.max.x, j / POOL_SEGMENTS)
        const z = THREE.MathUtils.lerp(bounds.min.y, bounds.max.y, i / POOL_SEGMENTS)
        positions.set([x, poolBase, z], vertex * 3)
        const offsetX = x - end.x
        const offsetZ = z - end.z
        const along = offsetX * downstream.x + offsetZ * downstream.z
        streams.set([offsetX * across.x + offsetZ * across.z, along], vertex * 2)
        // World space, like the positions: the sheet's world matrix is a plain lift.
        flowDirs.set([downstream.x, 0, downstream.z], vertex * 3)
        flowTravels[vertex] = along * stillWidth
        uvs.set([j / POOL_SEGMENTS, i / POOL_SEGMENTS], vertex * 2)
      }
    }
    const indices: number[] = []
    for (let i = 0; i < POOL_SEGMENTS; i++) {
      for (let j = 0; j < POOL_SEGMENTS; j++) {
        const a = i * side + j
        const b = a + 1
        const c = a + side
        const d = c + 1
        // Wound to face up (x to the right, z toward the viewer).
        indices.push(a, c, b, b, c, d)
      }
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geometry.setAttribute('stream', new THREE.BufferAttribute(streams, 2))
    geometry.setAttribute('flowDir', new THREE.BufferAttribute(flowDirs, 3))
    geometry.setAttribute('bank', new THREE.BufferAttribute(banks, 1))
    geometry.setAttribute('channelWidth', new THREE.BufferAttribute(channelWidths, 1))
    geometry.setAttribute('flowTravel', new THREE.BufferAttribute(flowTravels, 1))
    geometry.setAttribute('pool', poolAttribute(pools))
    geometry.setIndex(indices)
    geometry.computeVertexNormals()
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()

    if (poolMesh) {
      poolMesh.removeFromParent()
      poolMesh.geometry.dispose()
    }
    poolMesh = new THREE.Mesh(geometry, material)
    poolMesh.name = `${reservoir.name}_pool`
    poolMesh.renderOrder = waterOrder
    poolMesh.castShadow = false
    poolMesh.receiveShadow = true
    poolMesh.matrixAutoUpdate = false
    // It moves with the level, and the sheet is far larger than the lake.
    poolMesh.frustumCulled = false
    poolFromRoot.copy(rootInverse)
    source.add(poolMesh)
    floodReady = false
    levelRise = 0
    applyLevelRise()
    console.info(
      `库区水面 ${reservoir.name}：坝前水位 ${poolBase.toFixed(1)} m，最多可上涨 ${maxLevelRise.toFixed(1)} m`
    )
    return { base: poolBase, maxRise: maxLevelRise, bounds, seeds, root: source }
  }

  const handle: ReservoirWaterHandle = {
    meshes,
    params: { color, rippleStrength, rippleScale, clarity },
    setDam,
    get levelRise() {
      return levelRise
    },
    set levelRise(value: number) {
      const limit = floodReady ? maxLevelRise : 0
      levelRise = THREE.MathUtils.clamp(Number.isFinite(value) ? value : 0, 0, limit)
      applyLevelRise()
    },
    get maxLevelRise() {
      return floodReady ? maxLevelRise : 0
    },
    get floodReady() {
      return floodReady
    },
    set floodReady(value: boolean) {
      floodReady = value
      if (!value) levelRise = 0
      applyLevelRise()
    },
    flowSpeed: 5,
    get speedByWidth() {
      return Number(speedByWidth.value) > 0.5
    },
    set speedByWidth(value: boolean) {
      speedByWidth.value = value ? 1 : 0
    },
    get colorByWidth() {
      return Number(colorByWidth.value) > 0.5
    },
    set colorByWidth(value: boolean) {
      colorByWidth.value = value ? 1 : 0
    },
    get showDepth() {
      return Number(depthTint.value) > 0.5
    },
    set showDepth(value: boolean) {
      depthTint.value = value ? 1 : 0
    },
    get showFlow() {
      return flowMeshes[0]?.visible ?? false
    },
    set showFlow(value) {
      for (const mesh of flowMeshes) mesh.visible = value
    },
    get showUv() {
      return uvMeshes[0]?.visible ?? false
    },
    set showUv(value) {
      for (const mesh of uvMeshes) mesh.visible = value
    },
    update(deltaSeconds) {
      flowTime.value = Number(flowTime.value) + handle.flowSpeed * deltaSeconds
    },
    dispose() {
      for (const mesh of flowMeshes) mesh.removeFromParent()
      flowMeshes.length = 0
      for (const mesh of uvMeshes) mesh.removeFromParent()
      uvMeshes.length = 0
      for (const mesh of meshes) {
        mesh.removeFromParent()
        mesh.geometry.dispose()
      }
      meshes.length = 0
      if (poolMesh) {
        poolMesh.removeFromParent()
        poolMesh.geometry.dispose()
        poolMesh = null
      }
      setFloodLevel(null)
      material.dispose()
      flowMaterial.dispose()
      uvMaterial.dispose()
      sceneDepthTexture.dispose()
    }
  }
  return handle
}
