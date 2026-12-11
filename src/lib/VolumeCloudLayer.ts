import * as THREE from 'three/webgpu'
import {
  Break,
  Continue,
  Fn,
  If,
  Loop,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  fract,
  length,
  max,
  min,
  mix,
  positionWorld,
  pow,
  screenCoordinate,
  select,
  smoothstep,
  texture,
  texture3D,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import { getSplitScalarIlluminance, type AtmosphereContext } from '@takram/three-atmosphere/webgpu'
import { weatherState } from './WeatherState'

export const VOLUME_CLOUD_LAYER = 2

export interface VolumeCloudTextures {
  shape: THREE.Data3DTexture
  detail: THREE.Data3DTexture
  weather: THREE.Texture
}

export interface VolumeCloudLayerOptions {
  /** Ray-march steps per pixel through clear air; clouds are sampled 5x finer. */
  steps?: number
  /** Shadow-ray steps toward the sun, taken only inside clouds. */
  lightSteps?: number
  /** Atmosphere that lights the scene; the clouds take sun and sky light from it. */
  atmosphere: AtmosphereContext
  textures: VolumeCloudTextures
  /** Size of the cloud slab in meters (x/z = horizontal extent, y = thickness). */
  size: THREE.Vector3
  /** World position of the slab center. */
  position: THREE.Vector3
}

export interface VolumeCloudLayerParams {
  /** How much of the sky the clouds fill, 0..1: 1 is overcast with a few holes. */
  coverage: ReturnType<typeof uniform>
  /** Extinction per meter at full density; higher = more opaque, harder edges. */
  density: ReturnType<typeof uniform>
  /** Strength of the small-scale erosion at the cloud edges, 0..1. */
  detail: ReturnType<typeof uniform>
  /** Multiplier on the physically derived cloud radiance. */
  brightness: ReturnType<typeof uniform>
  /** Strength of the bright rim on clouds seen against the sun; 0 turns it off. */
  silverLining: ReturnType<typeof uniform>
  /**
   * Light the clouds have at night, as a colour: radiance added to their sky
   * light, so that with the sun gone they show as faintly moonlit grey-blue
   * shapes instead of black cut-outs. A cloud top comes out about this bright
   * and a base a fifth of it; thin cloud right by the moon gains up to twice
   * this again (see NIGHT_MOON_RIM). Not scaled by `brightness`. Black (the default)
   * leaves the clouds exactly as they are by day; the scene sets it at night.
   */
  nightLight: ReturnType<typeof uniform>
}

export interface VolumeCloudLayerHandle {
  mesh: THREE.Mesh
  material: THREE.NodeMaterial
  /**
   * A second material for the same clouds, for drawing them to a target of
   * their own that has no scene depth to test against. `clip` maps a
   * world-space ray direction node to the distance at which that ray reaches
   * scene geometry; the march stops there when that is inside the cloud slab.
   * Geometry in front of the slab does not stop it: whoever blends the target
   * hides the clouds there, and the target stays complete, so it can be
   * accumulated over frames.
   *
   * `ditherPhase` (a float node, whole numbers) shifts the per-pixel dither;
   * stepping it every frame lets that accumulation average the grain away.
   */
  createClippedMaterial: (
    clip: (rayDirection: unknown) => unknown,
    ditherPhase?: unknown
  ) => THREE.NodeMaterial
  params: VolumeCloudLayerParams
  /** Wind in m/s: x/z drift the whole field, y scrolls the shape noise so clouds evolve. */
  wind: THREE.Vector3
  /**
   * Shader node for how much of the sun is visible from `origin` (a world-space
   * position node) through the cloud layer: 1 = clear, 0 = fully covered.
   */
  sunVisibility: (origin: unknown) => unknown
  /**
   * Shader node for the fraction of light that gets through the clouds along
   * the ray from `origin` in `direction` (world-space nodes, `direction`
   * normalized), using the same density as the rendered clouds: effectively 0
   * behind a solid cloud. Many samples per call: meant for a handful of pixels.
   */
  viewTransmittance: (origin: unknown, direction: unknown) => unknown
  /** `viewerHeight` is the world-space height of the camera the user looks through. */
  update: (deltaSeconds: number, viewerHeight: number) => void
  dispose: () => void
}

const SHAPE_SIZE = 128
const DETAIL_SIZE = 32

// World-space tiling of the noise, in meters. WEATHER_TILE is a multiple of the
// other two so the wind offset can wrap without a visible jump.
const WEATHER_TILE = 90000
const SHAPE_TILE = 6000
const DETAIL_TILE = 1000
/** Mip level of the weather map; smooths its per-texel spikes into rounded cells. */
const WEATHER_LEVEL = 1
/**
 * The weather map holds broad banks, about a tenth of the tile across, in blue
 * and cells a third of that size in alpha. This much of the cloud field comes
 * from the banks: clouds gather into decks with open sky between them.
 */
const BANK_WEIGHT = 0.5
/** 5th and 95th percentile of that blend, stretched to 0..1 so `coverage` cuts through it evenly. */
const WEATHER_LOW = 0.2
const WEATHER_HIGH = 0.75
/**
 * Most the weather can fill in. Short of 1, so the shape noise still carves
 * the inside of a deck and its underside, not only its edge.
 */
const MAX_COVER = 0.8
/**
 * From above, a deck that fills the sky from the ground hides the terrain
 * under it. Clouds thin to this share of `coverage` while the camera climbs
 * OVERVIEW_CLIMB meters above the top of the layer.
 */
const OVERVIEW_COVER = 0.65
const OVERVIEW_CLIMB = 4000
/**
 * The shape volume only spans about 0.62..0.93. This range is stretched to
 * 0..1, so it carves billows and hollows instead of barely denting the cover.
 */
const SHAPE_LOW = 0.5
const SHAPE_HIGH = 0.95

/** Longest distance marched through the slab; matters only for grazing rays. */
const MAX_MARCH = 40000
/** Steps inside a cloud are this many times shorter than the steps through clear air. */
const REFINEMENT = 5
/** Density at which a cloud reaches full extinction; lower = crisper silhouettes. */
const DENSITY_RAMP = 0.7
/** Cap on optical depth per step, so distant clouds soften instead of turning to grain. */
const MAX_STEP_DEPTH = 0.6
/**
 * Shadow-ray marches per pixel on a grazing ray. Past this, samples reuse the
 * last sunlight found, so a long ray cannot keep firing shadow marches.
 */
const MAX_LIGHT_MARCHES = 12
/**
 * Fine steps this long or longer are grazing rays through the slab. Samples
 * thinner than THIN_AMOUNT along those rays never go opaque, so they step
 * coarsely instead.
 *
 * Step length depends only on how steeply a ray crosses the slab, so anything
 * that switches at this length draws a level line across the clouds. Both
 * limits ease in over shorter steps instead.
 */
const LONG_STEP = 80
const THIN_AMOUNT = 0.2
/** Detail erosion fades out over this range, where steps are too coarse to resolve it. */
const DETAIL_FADE_NEAR = 8000
const DETAIL_FADE_FAR = 24000
/** First shadow-ray step in meters; each following step is 1.7x longer. */
const LIGHT_STEP = 50
const LIGHT_STEP_GROWTH = 1.7
/**
 * Gain on the scattering octaves, standing in for the high-order scattering they
 * leave out: makes a sunlit cloud about as bright as a white diffuse surface.
 */
const SCATTER_GAIN = 1.9
/**
 * Narrow forward-scattering lobe added to the first octave: the glowing rim of
 * a cloud that stands in front of the sun. It is next to nothing more than
 * about 30 degrees from the sun, so clouds elsewhere keep their look.
 */
const SILVER_LINING_ANISOTROPY = 0.85
const SILVER_LINING_WEIGHT = 0.35
/**
 * Moonlight through the thin parts of a cloud, as a multiple of `nightLight`
 * for an even spread of it over all directions: the pale rim of a cloud that
 * stands near the moon. NIGHT_MOON_ANISOTROPY is how tightly it gathers round
 * the moon (at 0.6: ten times the even spread at the moon, as much as it at
 * 60 degrees, next to nothing opposite). It takes no samples toward the moon,
 * so it follows where a cloud is in the sky and how thin it is there, not
 * which of its sides faces the moon. 0 turns it off.
 */
const NIGHT_MOON_RIM = 0.2
const NIGHT_MOON_ANISOTROPY = 0.6
/** Meters of full-density cloud that dim that rim light to 1/e: it only shows on the wisps and edges. */
const NIGHT_RIM_DEPTH = 60
/** Clouds dissolve into the sky behind them over this distance scale. */
const HAZE_DISTANCE = 60000
/** Low: most of the ground under a deck this size is in its shadow. */
const GROUND_ALBEDO = 0.08
/** Samples along the ray from a viewpoint to the sun, for `sunVisibility`. */
const SUN_VISIBILITY_STEPS = 32
/**
 * Extinction per meter for `sunVisibility`. Far below the real cloud density,
 * so the result fades as the sun slides behind a cloud instead of switching
 * off at the first sample that lands inside one.
 */
const SUN_VISIBILITY_EXTINCTION = 0.006
/**
 * Samples along a view ray for `viewTransmittance`. Many more than the cloud
 * march spends per pixel: it runs for the few hundred pixels of the sun disk,
 * and a single missed cloud there lets the whole disk shine through.
 */
const VIEW_TRANSMITTANCE_STEPS = 96

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShaderNode = any

function createData3D(data: Uint8Array, size: number): THREE.Data3DTexture {
  if (data.length !== size * size * size) {
    throw new Error(`Cloud texture size mismatch: expected ${size ** 3}, got ${data.length}`)
  }
  const texture = new THREE.Data3DTexture(data, size, size, size)
  texture.format = THREE.RedFormat
  texture.type = THREE.UnsignedByteType
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.wrapR = THREE.RepeatWrapping
  texture.unpackAlignment = 1
  texture.colorSpace = THREE.NoColorSpace
  texture.needsUpdate = true
  return texture
}

/**
 * Loads the @takram/three-clouds Perlin-Worley shape/detail volumes and the
 * local-weather map from /public/clouds.
 */
export async function loadVolumeCloudTextures(baseUrl = '/clouds'): Promise<VolumeCloudTextures> {
  const [shapeBuffer, detailBuffer, weather] = await Promise.all([
    fetch(`${baseUrl}/shape.bin`).then((response) => {
      if (!response.ok) throw new Error(`无法加载 ${baseUrl}/shape.bin`)
      return response.arrayBuffer()
    }),
    fetch(`${baseUrl}/shape_detail.bin`).then((response) => {
      if (!response.ok) throw new Error(`无法加载 ${baseUrl}/shape_detail.bin`)
      return response.arrayBuffer()
    }),
    new THREE.TextureLoader().loadAsync(`${baseUrl}/local_weather.png`)
  ])

  weather.wrapS = THREE.RepeatWrapping
  weather.wrapT = THREE.RepeatWrapping
  weather.minFilter = THREE.LinearMipmapLinearFilter
  weather.magFilter = THREE.LinearFilter
  weather.generateMipmaps = true
  weather.colorSpace = THREE.NoColorSpace
  weather.needsUpdate = true

  return {
    shape: createData3D(new Uint8Array(shapeBuffer), SHAPE_SIZE),
    detail: createData3D(new Uint8Array(detailBuffer), DETAIL_SIZE),
    weather
  }
}

/** Henyey-Greenstein phase function for a constant anisotropy `g`. */
function henyeyGreenstein(cosTheta: ShaderNode, g: number): ShaderNode {
  const g2 = g * g
  return float((1 - g2) / (4 * Math.PI)).div(pow(float(1 + g2).sub(cosTheta.mul(2 * g)), 1.5))
}

/**
 * Ray-marched layer of cloud banks inside a horizontal slab.
 *
 * Noise is sampled in world-space meters, extinction is integrated per meter
 * travelled, and the sun/sky light comes from the atmosphere model, so the
 * clouds keep their shape from any angle and follow the time of day.
 */
export function createVolumeCloudLayer(options: VolumeCloudLayerOptions): VolumeCloudLayerHandle {
  const steps = options.steps ?? 56
  const lightSteps = options.lightSteps ?? 5
  // Enough for a ray to cross the slab with about half of it inside clouds.
  const maxIterations = Math.round(steps * (1 + REFINEMENT) * 0.5)
  const { textures, size, position } = options
  const atmosphere = options.atmosphere as ShaderNode

  const geometry = new THREE.BoxGeometry(1, 1, 1)
  const material = new THREE.NodeMaterial()

  const halfSize = size.clone().multiplyScalar(0.5)
  const boxMin = uniform(position.clone().sub(halfSize))
  const boxMax = uniform(position.clone().add(halfSize))
  const center = uniform(position.clone())
  const bottom = position.y - halfSize.y
  const thickness = size.y
  const fadeRadius = Math.min(halfSize.x, halfSize.z)

  const windOffset = uniform(new THREE.Vector3(0, 0, 0))
  const wind = new THREE.Vector3(16, 2.5, 9)

  const coverage = uniform(0.8)
  const density = uniform(0.04)
  const detail = uniform(0.6)
  const brightness = uniform(1)
  const silverLining = uniform(1)
  const nightLight = uniform(new THREE.Color(0, 0, 0))
  /** 1 while the mesh is visible. Hidden clouds must not block the sun either. */
  const shown = uniform(1)

  const heightFraction = (pos: ShaderNode): ShaderNode => pos.y.sub(bottom).div(thickness)

  const top = bottom + thickness
  // Set from the viewer's height, not from whichever camera is drawing: the
  // clouds mirrored in the water have to be the ones in the sky.
  const overviewThinning = uniform(1)

  // Where clouds are: weather map against a rounded height profile (flat base,
  // domed top), faded toward the rim of the slab.
  const sampleCoverage = (pos: ShaderNode, height: ShaderNode): ShaderNode => {
    const x = pow(clamp(height, 0, 1), 0.35).mul(2).sub(1)
    const profile = float(1).sub(x.mul(x))
    const uv = pos.xz.sub(windOffset.xz).div(WEATHER_TILE)
    const sample = texture(textures.weather, uv, WEATHER_LEVEL)
    const weather = mix(sample.a, sample.b, BANK_WEIGHT)
      .sub(WEATHER_LOW)
      .div(WEATHER_HIGH - WEATHER_LOW)
    const threshold = float(1).sub(coverage.mul(overviewThinning).mul(profile))
    const rim = float(1).sub(
      smoothstep(fadeRadius * 0.55, fadeRadius, length(pos.xz.sub(center.xz)))
    )
    return clamp(weather.sub(threshold).div(0.6), 0, MAX_COVER).mul(rim)
  }

  // Carves billows out of the coverage with the Perlin-Worley volume.
  const sampleShape = (pos: ShaderNode, base: ShaderNode): ShaderNode => {
    const noise = texture3D(textures.shape, pos.sub(windOffset).div(SHAPE_TILE), 0).r
    const shape = clamp(noise.sub(SHAPE_LOW).div(SHAPE_HIGH - SHAPE_LOW), 0.05, 1)
    return clamp(base.sub(float(1).sub(shape)).div(shape), 0, 1)
  }

  // Erodes the edges: wispy at the base, puffy toward the top.
  const sampleDetail = (
    pos: ShaderNode,
    height: ShaderNode,
    shaped: ShaderNode,
    distance: ShaderNode
  ): ShaderNode => {
    const noise = texture3D(textures.detail, pos.sub(windOffset).div(DETAIL_TILE), 0).r
    const modifier = mix(pow(noise, 6), float(1).sub(noise), smoothstep(0.2, 0.4, height))
    const amount = detail.mul(
      float(1).sub(smoothstep(DETAIL_FADE_NEAR, DETAIL_FADE_FAR, distance))
    )
    const erosion = modifier.mul(amount)
    return clamp(shaped.sub(erosion).div(float(1).sub(erosion)), 0, 1)
  }

  // These clouds are optically thick close to their surface: reach full
  // extinction over a ramp so the noise reads as a silhouette, not a haze.
  const sharpen = (amount: ShaderNode): ShaderNode => smoothstep(0, DENSITY_RAMP, amount)

  // Distances along a ray at which it enters and leaves the slab; it misses
  // the slab when tFar <= tNear.
  const intersectSlab = (origin: ShaderNode, direction: ShaderNode) => {
    const inverseDirection = vec3(1).div(direction)
    const tA = boxMin.sub(origin).mul(inverseDirection)
    const tB = boxMax.sub(origin).mul(inverseDirection)
    const tMin = min(tA, tB)
    const tMax = max(tA, tB)
    return {
      tNear: max(max(tMin.x, tMin.y), max(tMin.z, 0)).toVar(),
      tFar: min(min(tMax.x, tMax.y), tMax.z).toVar()
    }
  }

  const sunVisibility = (origin: ShaderNode): ShaderNode =>
    Fn(() => {
      const direction = atmosphere.matrixECEFToWorld
        .mul(vec4(atmosphere.sunDirectionECEF, 0))
        .xyz.toVar()
      const { tNear, tFar } = intersectSlab(origin, direction)

      const depth = float(0).toVar()
      If(tFar.greaterThan(tNear).and(shown.greaterThan(0.5)), () => {
        const stepLength = min(tFar.sub(tNear), MAX_MARCH).div(SUN_VISIBILITY_STEPS).toVar()
        const travelled = tNear.add(stepLength.mul(0.5)).toVar()
        Loop(SUN_VISIBILITY_STEPS, () => {
          const pos = origin.add(direction.mul(travelled)).toVar()
          const base = sampleCoverage(pos, heightFraction(pos))
          depth.addAssign(sampleShape(pos, base).mul(stepLength))
          travelled.addAssign(stepLength)
        })
      })
      return exp(depth.mul(-SUN_VISIBILITY_EXTINCTION))
    })()

  const viewTransmittance = (origin: ShaderNode, direction: ShaderNode): ShaderNode =>
    Fn(() => {
      const { tNear, tFar } = intersectSlab(origin, direction)

      const depth = float(0).toVar()
      If(tFar.greaterThan(tNear).and(shown.greaterThan(0.5)), () => {
        const stepLength = min(tFar.sub(tNear), MAX_MARCH).div(VIEW_TRANSMITTANCE_STEPS).toVar()
        const along = stepLength.mul(0.5).toVar()
        Loop(VIEW_TRANSMITTANCE_STEPS, () => {
          const distance = tNear.add(along).toVar()
          const pos = origin.add(direction.mul(distance)).toVar()
          const height = heightFraction(pos).toVar()
          // Same fade as the cloud march, so both agree on where clouds end.
          const marchFade = float(1).sub(smoothstep(MAX_MARCH * 0.75, MAX_MARCH, along))
          const base = sampleCoverage(pos, height).mul(marchFade).toVar()
          const shaped = sampleShape(pos, base).toVar()
          depth.addAssign(sharpen(sampleDetail(pos, height, shaped, distance)).mul(stepLength))
          along.addAssign(stepLength)
        })
      })
      return exp(depth.mul(density).negate())
    })()

  // `clip` gives, for a world-space ray direction, the distance past which the
  // ray is behind scene geometry. It is only used where the clouds are drawn to
  // a target of their own with no depth buffer to test against.
  const buildColorNode = (
    clip: ((rayDirection: ShaderNode) => ShaderNode) | null,
    ditherPhase: ShaderNode | null = null
  ) => Fn(() => {
    const result = vec4(0).toVar()

    const rayOrigin = cameraPosition
    const rayDirection = positionWorld.sub(cameraPosition).normalize().toVar()

    const inverseDirection = vec3(1).div(rayDirection)
    const tA = boxMin.sub(rayOrigin).mul(inverseDirection)
    const tB = boxMax.sub(rayOrigin).mul(inverseDirection)
    const tMin = min(tA, tB)
    const tMax = max(tA, tB)
    const tNear = max(max(tMin.x, tMin.y), max(tMin.z, 0)).toVar()
    const tFar = min(min(tMax.x, tMax.y), tMax.z).toVar()
    if (clip) {
      const limit = clip(rayDirection).toVar()
      tFar.assign(select(limit.greaterThan(tNear), min(tFar, limit), tFar))
    }

    If(tFar.greaterThan(tNear), () => {
      // Sun and sky light at the cloud layer, from the same atmosphere that
      // lights the terrain. It barely varies across the slab: evaluate once.
      const { matrixWorldToECEF, matrixECEFToWorld, sunDirectionECEF, altitudeCorrectionECEF } =
        atmosphere
      const centerECEF = matrixWorldToECEF.mul(vec4(center, 1)).xyz.add(altitudeCorrectionECEF)
      const illuminance = (getSplitScalarIlluminance as ShaderNode)(
        centerECEF.mul(atmosphere.parametersNode.worldToUnit),
        sunDirectionECEF
      ).toConst()
      const sunLight = illuminance.get('direct').mul(brightness).toVar()
      // Integrated over the sphere; 1 / 4π is the isotropic phase function.
      // The night light joins it: at night it is all the sky light there is.
      const skyLight = illuminance
        .get('indirect')
        .mul(brightness.mul(1 / (4 * Math.PI)))
        .add(nightLight)
        .toVar()
      const sunDirection = matrixECEFToWorld.mul(vec4(sunDirectionECEF, 0)).xyz.toVar()
      // Light bounced off the terrain keeps the cloud bases from going black.
      const groundLight = sunLight
        .mul(max(sunDirection.y, 0))
        .add(skyLight.mul(2))
        .mul(GROUND_ALBEDO / (2 * Math.PI))
        .toVar()

      // Multiple scattering approximated as octaves of single scattering that
      // are progressively dimmer, less attenuated and more isotropic.
      const cosTheta = dot(rayDirection, sunDirection)
      const octaves = [0, 1, 2, 3].map((octave) => {
        const anisotropy = 0.5 ** octave
        let phase = mix(
          henyeyGreenstein(cosTheta, 0.7 * anisotropy),
          henyeyGreenstein(cosTheta, -0.2 * anisotropy),
          0.5
        )
        if (octave === 0) {
          phase = phase.add(
            henyeyGreenstein(cosTheta, SILVER_LINING_ANISOTROPY).mul(
              silverLining.mul(SILVER_LINING_WEIGHT)
            )
          )
        }
        return {
          phase: phase.mul(SCATTER_GAIN * 0.6 ** octave).toVar(),
          attenuation: 0.4 ** octave
        }
      })

      // Moonlight scattered forward through thin cloud, by how near the moon
      // the ray looks. Black by day, like the night light it is a share of.
      const moonRim = nightLight
        .mul(
          henyeyGreenstein(dot(rayDirection, weatherState.moonDirection), NIGHT_MOON_ANISOTROPY).mul(
            4 * Math.PI * NIGHT_MOON_RIM
          )
        )
        .toVar()

      const segment = min(tFar.sub(tNear), MAX_MARCH).toVar()
      const coarseStep = segment.div(steps).toVar()
      const fineStep = coarseStep.div(REFINEMENT).toVar()
      const extinctionScale = min(density, fineStep.reciprocal().mul(MAX_STEP_DEPTH)).toVar()
      // Per-pixel offset turns step banding into grain. Interleaved gradient
      // noise (Jimenez 2014) spreads it evenly between neighbours, so without
      // temporal accumulation it reads as a fine dither, not sand. Shifted by
      // 5.588238 pixels per frame, successive frames fill in each other's gaps.
      const ditherPixel = ditherPhase
        ? screenCoordinate.xy.add(ditherPhase.mul(5.588238))
        : screenCoordinate.xy
      const jitter = fract(
        float(52.9829189).mul(fract(dot(ditherPixel, vec2(0.06711056, 0.00583715))))
      )

      // Distance travelled inside the segment.
      const along = coarseStep.mul(jitter).toVar()
      // 1 while stepping finely through (or just past) a cloud.
      const refining = float(0).toVar()
      const clearSteps = float(0).toVar()

      const transmittance = float(1).toVar()
      const radiance = vec3(0).toVar()
      const depthSum = float(0).toVar()
      // Density at the previous fine step, for trapezoidal integration.
      const previousAmount = float(0).toVar()
      // After an empty sample, stay on coarse steps. Rewinding would step back
      // into the same gap, and a grazing ray would never get out of it.
      const holdCoarse = float(0).toVar()
      const lightMarches = float(0).toVar()
      // Short rays keep every shadow march. Grazing rays stop after a few,
      // which is the case that used to fill the sky and stall the GPU.
      const lightBudget = pow(max(fineStep.reciprocal().mul(LONG_STEP), 1), 2)
        .mul(MAX_LIGHT_MARCHES)
        .toVar()
      // Sunlight scattered toward the camera at the last sample that marched.
      const sunScatter = float(0).toVar()
      const thinLimit = max(
        smoothstep(LONG_STEP * 0.5, LONG_STEP, fineStep).mul(THIN_AMOUNT),
        0.001
      ).toVar()

      Loop(maxIterations, () => {
        If(along.greaterThanEqual(segment), () => {
          Break()
        })

        const distance = tNear.add(along).toVar()
        const pos = rayOrigin.add(rayDirection.mul(distance)).toVar()
        const height = heightFraction(pos).toVar()
        const marchFade = float(1).sub(smoothstep(MAX_MARCH * 0.75, MAX_MARCH, along))
        const base = sampleCoverage(pos, height).mul(marchFade).toVar()

        If(base.lessThanEqual(0.001), () => {
          previousAmount.assign(0)
          holdCoarse.assign(0)
          If(refining.greaterThan(0.5), () => {
            // Keep stepping finely for one coarse step past a cloud, then speed up.
            clearSteps.addAssign(1)
            If(clearSteps.greaterThanEqual(REFINEMENT), () => {
              refining.assign(0)
            })
            along.addAssign(fineStep)
          }).Else(() => {
            along.addAssign(coarseStep)
          })
          Continue()
        })

        // Coverage with the shape carved away is clear air. Refining through it
        // samples 3D noise for every fine step of a multi-kilometer ray.
        const shaped = sampleShape(pos, base).toVar()
        If(shaped.lessThanEqual(0.001), () => {
          previousAmount.assign(0)
          refining.assign(0)
          clearSteps.assign(0)
          holdCoarse.assign(1)
          along.addAssign(coarseStep)
          Continue()
        })

        If(refining.lessThan(0.5).and(holdCoarse.lessThan(0.5)), () => {
          // The cloud started somewhere inside the last coarse step: go back
          // and walk into it finely so its edge is not skipped.
          refining.assign(1)
          clearSteps.assign(0)
          holdCoarse.assign(0)
          along.assign(max(along.sub(coarseStep).add(fineStep), 0))
          Continue()
        })

        const amount = sharpen(sampleDetail(pos, height, shaped, distance)).toVar()
        // Empty, or a wisp on a grazing ray: stay on the coarse step. Fine
        // steps there never accumulate enough extinction to leave the loop.
        If(amount.lessThanEqual(thinLimit), () => {
          previousAmount.assign(0)
          refining.assign(0)
          clearSteps.assign(0)
          holdCoarse.assign(1)
          along.addAssign(coarseStep)
          Continue()
        })

        holdCoarse.assign(0)
        clearSteps.assign(0)
        along.addAssign(fineStep)
        // Averaging with the previous sample keeps a cloud's edge from jumping
        // by a whole step between neighbouring pixels.
        const stepAmount = amount.add(previousAmount).mul(0.5).toVar()
        previousAmount.assign(amount)

        If(stepAmount.greaterThan(0.001), () => {
          lightMarches.addAssign(1)
          If(lightMarches.lessThanEqual(lightBudget), () => {
            const sunDepth = float(0).toVar()
            const lightStep = float(LIGHT_STEP).toVar()
            const lightDistance = float(0).toVar()
            Loop(lightSteps, () => {
              const lightPos = pos
                .add(sunDirection.mul(lightDistance.add(lightStep.mul(0.5))))
                .toVar()
              const lightBase = sampleCoverage(lightPos, heightFraction(lightPos))
              sunDepth.addAssign(sharpen(sampleShape(lightPos, lightBase)).mul(lightStep))
              lightDistance.addAssign(lightStep)
              lightStep.mulAssign(LIGHT_STEP_GROWTH)
            })
            sunDepth.mulAssign(density)

            let scatter: ShaderNode = float(0)
            for (const { phase, attenuation } of octaves) {
              scatter = scatter.add(phase.mul(exp(sunDepth.mul(-attenuation))))
            }
            sunScatter.assign(scatter)
          })

          // Sky light reaches the top of a cloud, ground light the base.
          const clamped = clamp(height, 0, 1)
          const depthBelowTop = float(1).sub(clamped).mul(thickness * 0.05)
          const depthAboveBase = clamped.mul(thickness * 0.05)
          const local = amount.mul(density)
          const skyVisibility = mix(0.2, 1, exp(local.mul(depthBelowTop).negate()))
          const groundVisibility = exp(local.mul(depthAboveBase).negate())

          const source = sunLight
            .mul(sunScatter)
            .add(skyLight.mul(skyVisibility))
            .add(groundLight.mul(groundVisibility))
            .add(moonRim.mul(exp(local.mul(-NIGHT_RIM_DEPTH))))

          // Energy-conserving integration over the step.
          const stepTransmittance = exp(stepAmount.mul(extinctionScale).mul(fineStep).negate())
          const weight = transmittance.mul(float(1).sub(stepTransmittance)).toVar()
          radiance.addAssign(source.mul(weight))
          depthSum.addAssign(distance.mul(weight))
          transmittance.subAssign(weight)

          If(transmittance.lessThan(0.01), () => {
            Break()
          })
        })
      })

      const opacity = float(1).sub(transmittance).toVar()
      If(opacity.greaterThan(0.0001), () => {
        // Distant clouds fade into the sky behind them, like aerial haze.
        const haze = exp(depthSum.div(opacity).div(-HAZE_DISTANCE))
        const alpha = min(opacity.div(0.99), 1).mul(haze)
        result.assign(vec4(radiance.div(opacity), alpha))
      })
    })

    return result
  })()

  const configureMaterial = (target: THREE.NodeMaterial) => {
    target.side = THREE.BackSide
    target.transparent = true
    target.depthWrite = false
    // Scene fog is measured at the far side of the box, not at the cloud.
    target.fog = false
    target.premultipliedAlpha = true
  }
  configureMaterial(material)
  material.colorNode = buildColorNode(null)
  const extraMaterials: THREE.NodeMaterial[] = []

  const mesh = new THREE.Mesh(geometry, material)
  mesh.position.copy(position)
  mesh.scale.copy(size)
  mesh.layers.set(VOLUME_CLOUD_LAYER)
  mesh.castShadow = false
  mesh.receiveShadow = false
  mesh.frustumCulled = true
  mesh.renderOrder = 10

  return {
    mesh,
    material,
    params: { coverage, density, detail, brightness, silverLining, nightLight },
    wind,
    sunVisibility,
    viewTransmittance,
    createClippedMaterial: (clip, ditherPhase) => {
      const clipped = new THREE.NodeMaterial()
      configureMaterial(clipped)
      clipped.depthTest = false
      clipped.colorNode = buildColorNode(
        clip as (rayDirection: ShaderNode) => ShaderNode,
        (ditherPhase as ShaderNode) ?? null
      )
      extraMaterials.push(clipped)
      return clipped
    },
    update: (deltaSeconds: number, viewerHeight: number) => {
      shown.value = mesh.visible ? 1 : 0
      overviewThinning.value = THREE.MathUtils.lerp(
        1,
        OVERVIEW_COVER,
        THREE.MathUtils.smoothstep(viewerHeight, top, top + OVERVIEW_CLIMB)
      )
      const offset = windOffset.value as THREE.Vector3
      offset.x = (offset.x + deltaSeconds * wind.x) % WEATHER_TILE
      offset.y = (offset.y + deltaSeconds * wind.y) % SHAPE_TILE
      offset.z = (offset.z + deltaSeconds * wind.z) % WEATHER_TILE
    },
    dispose: () => {
      geometry.dispose()
      material.dispose()
      for (const extra of extraMaterials) extra.dispose()
      textures.shape.dispose()
      textures.detail.dispose()
      textures.weather.dispose()
    }
  }
}

