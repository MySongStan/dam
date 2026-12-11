import {
  Fn,
  cross,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  fract,
  getViewPosition,
  length,
  max,
  min,
  mix,
  mx_noise_float,
  pow,
  saturate,
  screenSize,
  screenUV,
  sin,
  smoothstep,
  step,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import { readSnowHold } from './RoadSurface'
import { weatherState } from './WeatherState'

/**
 * What the weather leaves on the ground: lying snow, wet ground, puddles, and
 * rain striking it.
 *
 * A screen pass over the finished, lit scene. For every pixel it has the lit
 * colour, the depth (so the place in the world, and from its neighbours the
 * way the surface faces) and the surface's own colour (so the light that
 * reached it can be told from the colour it has).
 *
 * Snow, puddles and sheen need to know which way the surface faces, and that
 * can only be trusted where the surface is smooth over a few pixels: terrain,
 * roads, the dam. Foliage is a jumble of leaf cards and gets none of them
 * here; trees take their snow in their own material. (Far away, where rough
 * ground is as much of a jumble as a canopy, snow alone lies on both.)
 *
 * Snow under a lamp is lit by the lamp in the lamp's own colour, and on a road
 * it leaves the wheel tracks bare: the road sheets say where (`RoadSurface.ts`).
 *
 * Cost per pixel: the centre of each of the three textures, four more depth
 * taps, one of the lamps' map, two noise calls and seven small hashes. Every texture read and
 * derivative is taken first, outside any branch; the only branches are the
 * ones that pick between two values already worked out.
 */

type ShaderNode = any // eslint-disable-line @typescript-eslint/no-explicit-any

/** The lamps lit after dark (`NightLights.ts`), as far as the snow has to know them. */
export interface GroundLamps {
  /** Lamp light that falls on a place in the world (vec3), before the colour of what it falls on. */
  light: (world: ShaderNode) => ShaderNode
  /** Light off a surface (vec3) eased toward the ceiling lamp light is held under. */
  ease: (lit: ShaderNode) => ShaderNode
}

// --- Reading the surface -------------------------------------------------------

/** Depth this close to the far end of its range is sky, not a surface. */
const SKY_DEPTH_EPSILON = 1e-7
/**
 * Pixels between the centre and each of the four depth taps of the wider
 * normal. More = smoother ground normals and a stricter test for smoothness,
 * but thin things (kerbs, rails) stop counting as surfaces.
 */
const WIDE_NORMAL_TAP_PIXELS = 3
/**
 * Either side of the centre, the two taps of one axis are averaged (a central
 * difference) when the steps to them are alike, and only the nearer one is
 * used when they are not, i.e. when the other lies across an edge. Ratio of
 * the shorter step to the longer at which averaging starts, and is complete.
 */
const WIDE_STEP_ALIKE_MIN = 0.3
const WIDE_STEP_ALIKE_FULL = 0.6
/**
 * A surface is smooth where the normal across one pixel and the normal across
 * `WIDE_NORMAL_TAP_PIXELS` agree. Cosine of the angle between them at which
 * the surface starts to count as smooth, and counts fully.
 */
const SMOOTH_AGREE_MIN = 0.6
const SMOOTH_AGREE_FULL = 0.9
/**
 * ...and where the step across one pixel is about as long as the wide step
 * per pixel: between leaf cards the two are unrelated, and this is what tells
 * foliage from ground far more than the angle above does. Ratio of the
 * shorter to the longer at which the surface starts to count as smooth, and
 * counts fully. Higher = fewer specks on trees, but rough ground seen from far
 * away at a low angle starts to fail too.
 */
const SMOOTH_STEP_RATIO_MIN = 0.25
const SMOOTH_STEP_RATIO_FULL = 0.45
/** Surface colour (red) at and below which a pixel is all water; see `WATER_SURFACE_MARK`. */
const WATER_MARK_FULL = -0.05

// --- The lie of the ground -----------------------------------------------------

/**
 * Size in metres of the broad unevenness of the ground: where snow settles
 * first and lasts, and which way puddles cluster.
 */
const PATCH_LARGE_METRES = 45
/** Size in metres of the fine unevenness: single puddles, the ragged edge of a snow patch. */
const PATCH_SMALL_METRES = 4
/**
 * Distance in metres over which the fine unevenness fades out of the snow
 * line: beyond it a pixel is larger than the detail and it would only flicker.
 */
const PATCH_SMALL_FADE_START = 700
const PATCH_SMALL_FADE_END = 2200

// --- Lying snow -----------------------------------------------------------------

/**
 * How much the unevenness of the ground staggers the snow. 0 = snow follows
 * the slope alone (a contour line); larger = level ground whitens in patches
 * over a longer stretch of `snowCover`, and the snow line on a slope wanders
 * further up and down.
 */
const SNOW_PATCHINESS = 0.35
/**
 * Bends `snowCover` before it is used: above 1 more of its range goes to the
 * first patches on level ground and less to the climb up the slopes. At 1.5
 * and the patchiness above, level ground is half white at `snowCover` 0.35
 * and all white at 0.5; a 30 degree slope follows at 0.6, 40 degrees at 0.8.
 */
const SNOW_BUILD_CURVE = 1.5
/** Share of that unevenness that is broad; the rest is fine. */
const SNOW_PATCH_LARGE_SHARE = 0.62
/** Stretches the noise so that its usual values fill the whole 0..1 range. */
const SNOW_PATCH_CONTRAST = 1.7
/**
 * The steepest slope that holds snow at full cover, as the upward part of its
 * normal (cosine of the slope angle; 0.62 is about 52 degrees). The noise
 * moves the line about 8 degrees either way.
 */
const SNOW_STEEPEST_UP = 0.5
/**
 * Far away, rough ground is no smoother from pixel to pixel than a canopy,
 * and holes in the snow of a distant hillside look worse than snow on distant
 * tree tops. From the first distance on, and fully by the second (metres),
 * what is not smooth takes snow all the same, as if it sloped by
 * `SNOW_ROUGH_UPNESS` (upward part of the normal; 0.85 is about 32 degrees,
 * which whitens at `snowCover` 0.5 to 0.75). Set both distances beyond the
 * far plane to keep snow strictly to smooth surfaces.
 */
const SNOW_ROUGH_FAR_START = 500
const SNOW_ROUGH_FAR_END = 1500
const SNOW_ROUGH_UPNESS = 0.85
/** Width of the edge of a snow patch, in units of `snowCover`. Smaller = crisper. */
const SNOW_EDGE = 0.07
/** How much a first dusting hides the ground. */
const SNOW_DUSTING_OPACITY = 0.72
/** How far `snowCover` must rise past the first dusting for the ground to be hidden entirely. */
const SNOW_DEEP = 0.3
/** Colour of snow in open light, and in shade (a little blue: it is lit by the sky alone). */
const SNOW_LIT_ALBEDO = [0.88, 0.89, 0.9] as const
const SNOW_SHADE_ALBEDO = [0.7, 0.79, 0.93] as const
/**
 * Snow counts as in shade when the light on it is below this multiple of the
 * weather sky's radiance, and as in the open above the second.
 */
const SNOW_SHADE_BELOW = 0.35
const SNOW_SHADE_ABOVE = 1.1
/**
 * Keeps the estimate of the light (lit colour / surface colour) steady where
 * the surface colour is dark: the darker it is against this, the more the
 * estimate leans on the weather sky instead.
 */
const SNOW_LIGHT_ALBEDO_GUARD = 0.05
/**
 * Snow is never lit by less than this share of the weather sky's radiance:
 * even in a shaded corner it has the light of the snow around it. Raise it if
 * snow comes out grey; at night the sky is dark and this does nothing.
 */
const SNOW_LIGHT_FLOOR = 0.4
/**
 * Snow is as it comes out up to the knee, then rolls off toward the ceiling,
 * which it never reaches. Scene radiance before exposure; the ceiling is kept
 * under the bloom threshold (0.22) so that snow does not glow.
 */
const SNOW_RADIANCE_KNEE = 0.1
const SNOW_RADIANCE_CEILING = 0.17
/**
 * How much of the lamp light that falls on snow it gives back, next to what
 * its whiteness alone would. Snow is twenty times lighter than asphalt, and at
 * full strength every lamp would stand in a burnt-out pool. The light keeps
 * the lamp's colour: under a sodium lamp snow is amber, not white.
 */
const SNOW_LAMP_SHARE = 0.4
/**
 * Snow that traffic has half cleared is slush: darker than clean snow by this
 * share where half of it is gone.
 */
const SLUSH_DARKEN = 0.45
/** How wet the road is where traffic has cleared the snow off it, 0..1 (as `wet` in rain). */
const TRACK_WET = 0.7
/** Size of a grain of the snow's surface, metres. */
const SNOW_GRAIN_METRES = 0.04
/** How much grains differ in brightness, as a share of the snow's own. */
const SNOW_GRAIN = 0.08
/** Extra brightness of a grain that catches the light, as a share of the snow's own. */
const SNOW_SPARKLE = 0.45
/** Share of grains that can catch the light at all. */
const SNOW_SPARKLE_SHARE = 0.1
/** Share of viewing directions from which such a grain does. */
const SNOW_SPARKLE_WIDTH = 0.12
/** How fast sparkles change as the view turns: cycles per radian. */
const SNOW_SPARKLE_TURNS = 40
/** Grain and sparkle are at full strength up to the first distance and gone by the second, metres. */
const SNOW_GRAIN_NEAR = 20
const SNOW_GRAIN_FAR = 70

// --- Wet ground -----------------------------------------------------------------

/** Brightness of soaked ground relative to dry. */
const WET_DARKEN = 0.8
/** Saturation of soaked ground relative to dry. */
const WET_SATURATION = 1.18
/** How much of the sky level wet ground (outside the puddles) mirrors at a grazing angle. */
const WET_SHEEN = 0.3
/** Upward part of the normal at which wet ground starts to show that sheen, and shows it fully. */
const WET_SHEEN_UP_MIN = 0.93
const WET_SHEEN_UP_FULL = 0.995
/** The sheen is at full strength up to the first distance and gone by the second, metres. */
const WET_SHEEN_FADE_START = 250
const WET_SHEEN_FADE_END = 700

// --- Puddles --------------------------------------------------------------------

/** `wet` at which the first puddles form, and at which they are as full as the hollows allow. */
const PUDDLE_WET_START = 0.2
const PUDDLE_WET_FULL = 0.6
/**
 * How deep a hollow must be to hold water (in units of the noise, about
 * -0.6..0.6) when the ground is barely wet, and when it is soaked. Lower =
 * more and larger puddles; at 0.1 about a third of level ground is under water.
 */
const PUDDLE_BRIM_DAMP = 0.5
const PUDDLE_BRIM_SOAKED = 0.3
/** Width of a puddle's edge, in the same units. */
const PUDDLE_EDGE = 0.05
/** Share of the fine unevenness in the shape of puddles; the rest is broad. */
const PUDDLE_SMALL_SHARE = 0.85
/** Upward part of the normal at which ground is level enough to hold some water, and a full puddle. */
const PUDDLE_UP_MIN = 0.975
const PUDDLE_UP_FULL = 0.996
/** Puddles are at full strength up to the first distance and gone by the second, metres. */
const PUDDLE_FADE_START = 250
const PUDDLE_FADE_END = 400
/** Brightness of the ground seen through the water relative to wet ground beside it. */
const PUDDLE_BED = 0.7
/** How much of the weather sky a puddle mirrors at a grazing angle (hills hide part of the sky). */
const PUDDLE_SKY = 0.6
/** Share of light water mirrors when looked straight down into. */
const PUDDLE_MIRROR_BASE = 0.02
/** How sharply the mirror rises toward a grazing angle. 5 is water; lower shows puddles from higher up. */
const PUDDLE_MIRROR_POWER = 5

// --- Rain on puddles ------------------------------------------------------------

/** One raindrop's ring at a time lives in each cell of this size, metres. A second, wider grid overlaps it. */
const RIPPLE_CELL_METRES = 0.7
/** Size of the second grid relative to the first. */
const RIPPLE_SECOND_SCALE = 1.57
/** Seconds a ring takes to spread and die. */
const RIPPLE_SECONDS = 0.9
/** The radius a ring reaches, as a share of its cell. */
const RIPPLE_REACH = 0.45
/** Width of the ring's crest, as a share of its cell. */
const RIPPLE_WIDTH = 0.07
/** Share of cells that hold a ring in heavy rain. */
const RIPPLE_DENSITY = 0.85
/** How steep the ring's wave is: the slope of the water at its crest. */
const RIPPLE_SLOPE = 0.3
/** Rings are at full strength up to the first distance and gone by the second, metres. */
const RIPPLE_FADE_START = 60
const RIPPLE_FADE_END = 150

// --- Rain on the ground ---------------------------------------------------------

/** One splash at a time lives in each cell of this size, metres. */
const SPLASH_CELL_METRES = 0.25
/** Seconds between one splash and the next in the same cell. */
const SPLASH_PERIOD_SECONDS = 1.4
/** Share of that period for which the splash is seen. */
const SPLASH_FLASH_SHARE = 0.09
/** Share of cells that splash each period in heavy rain. */
const SPLASH_DENSITY = 0.6
/** Radius a splash grows to, as a share of its cell. */
const SPLASH_RADIUS = 0.3
/** Brightness of a splash at its first moment, as a share of the weather sky's radiance. */
const SPLASH_BRIGHTNESS = 0.3
/** Upward part of the normal at which ground is level enough to show splashes, and shows them fully. */
const SPLASH_UP_MIN = 0.8
const SPLASH_UP_FULL = 0.93
/** Splashes are at full strength up to the first distance and gone by the second, metres. */
const SPLASH_FADE_START = 50
const SPLASH_FADE_END = 120

// --- Helpers --------------------------------------------------------------------

/** Cell grids repeat after this many cells, so that cell numbers stay small enough to hash well. */
const HASH_PERIOD = 1024
/** Keeps divisions and normalisations away from zero. */
const TINY = 1e-12

const luminance = (rgb: ShaderNode): ShaderNode => dot(rgb, vec3(0.2126, 0.7152, 0.0722))

/** 1 where the condition holds, 0 elsewhere. */
const flag = (condition: ShaderNode): ShaderNode => condition.select(float(1), float(0))

/** 1 up to `start`, falling to 0 at `end`. */
const fadeOut = (value: ShaderNode, start: ShaderNode | number, end: ShaderNode | number): ShaderNode =>
  float(1).sub(smoothstep(start, end, value))

/** Unit length, and zero rather than undefined for a vector of no length. */
const unit = (vector: ShaderNode): ShaderNode => vector.div(max(length(vector), TINY))

/** Three unrelated numbers in 0..1 for every whole-numbered vec3 (Hoskins' hash without sine). */
const hash3 = (cell: ShaderNode): ShaderNode => {
  const a: ShaderNode = fract(cell.add(0.5).mul(vec3(0.1031, 0.103, 0.0973))).toVar()
  a.addAssign(dot(a, a.yxz.add(33.33)))
  return fract(a.xxy.add(a.yxx).mul(a.zyx))
}

/**
 * Divides space into cells of `metres`: the number of the cell a place is in
 * (whole numbers, 0..HASH_PERIOD) and the place within it (0..1).
 */
const cellsOf = (place: ShaderNode, metres: number): { cell: ShaderNode; local: ShaderNode } => {
  const wrapped = fract(place.div(metres * HASH_PERIOD))
    .mul(HASH_PERIOD)
    .toVar()
  return { cell: floor(wrapped), local: fract(wrapped) }
}

/**
 * The life of the drop now falling in a cell: `age` runs 0 → 1 over `seconds`,
 * starting at a moment of the cell's own, and `fall` holds three numbers in
 * 0..1 that are new for every drop.
 */
const dropIn = (
  cell: ShaderNode,
  seconds: number,
  layer: number
): { age: ShaderNode; fall: ShaderNode } => {
  // Numbers past HASH_PERIOD in the third place: never the number of a drop.
  const own = hash3(vec3(cell, HASH_PERIOD + 11 + layer * 37))
  const cycle = weatherState.time.div(seconds).add(own.x).toVar()
  const drop = fract(floor(cycle).div(HASH_PERIOD)).mul(HASH_PERIOD)
  return { age: fract(cycle), fall: hash3(vec3(cell, drop)).toVar() }
}

/**
 * The slope (x, z) that the ring of one raindrop per cell gives the water at
 * `place` (level world coordinates, metres).
 */
const rippleSlope = (place: ShaderNode, metres: number, layer: number): ShaderNode => {
  const { cell, local } = cellsOf(place, metres)
  const { age, fall } = dropIn(cell, RIPPLE_SECONDS, layer)
  const from = local.sub(fall.xy.mul(0.5).add(0.25)).toVar()
  const reach = length(from).toVar()
  // Distance from the crest, in crest widths: one wave, dying off either side.
  const band = reach.sub(age.mul(RIPPLE_REACH)).div(RIPPLE_WIDTH).toVar()
  const wave = sin(band.mul(3)).mul(exp(band.mul(band).negate()))
  // The ring flattens as it spreads, and is gone before it meets the next cell.
  const life = float(1).sub(age)
  const falls = flag(fall.z.lessThan(weatherState.rain.mul(RIPPLE_DENSITY)))
  return from.div(max(reach, 1e-4)).mul(wave).mul(life.mul(life)).mul(falls)
}

export function createWeatherGround(options: {
  reversedDepth: boolean
  /** uniform mat4: the camera's world matrix */
  cameraWorld: ShaderNode
  /** uniform mat4: the camera's inverse projection */
  projectionInverse: ShaderNode
  /** uniform vec3: the camera's world position */
  eye: ShaderNode
}): {
  /**
   * `color`: lit scene (vec4 texture node; its alpha is 1 plus the luminance
   * of any lamp glow drawn over the surface). `depth`: scene depth texture
   * node. `diffuse`: surface colours (vec4 texture node; rgb is below 0 on
   * water, and holds a road's wheel tracks, see `readSnowHold`). `lamps`: the
   * lamps whose light `color` already holds, so that snow can be lit by them
   * in their own colour. Returns vec4.
   */
  apply: (color: ShaderNode, depth: ShaderNode, diffuse: ShaderNode, lamps?: GroundLamps) => ShaderNode
} {
  const { reversedDepth, cameraWorld, projectionInverse, eye } = options
  const { rain, wet, snowCover, skyColor } = weatherState

  const isSurfaceDepth = (d: ShaderNode): ShaderNode =>
    reversedDepth ? d.greaterThan(SKY_DEPTH_EPSILON) : d.lessThan(1 - SKY_DEPTH_EPSILON)
  /** Sky depth pulled just inside the range, so that a position made from it is far away but finite. */
  const offSky = (d: ShaderNode): ShaderNode =>
    reversedDepth ? max(d, SKY_DEPTH_EPSILON) : min(d, 1 - SKY_DEPTH_EPSILON)

  /**
   * The step of the surface per pixel along one screen axis, from the places
   * `WIDE_NORMAL_TAP_PIXELS` before and after the centre. Both sides together
   * where they are alike; where one lies across an edge, the other alone, so
   * that the ground right up to a silhouette keeps a normal.
   */
  const wideStep = (before: ShaderNode, centre: ShaderNode, after: ShaderNode): ShaderNode => {
    const back = centre.sub(before).toVar()
    const ahead = after.sub(centre).toVar()
    const backSq = dot(back, back).toVar()
    const aheadSq = dot(ahead, ahead).toVar()
    const nearer = mix(ahead, back, step(backSq, aheadSq))
    const alike = min(backSq, aheadSq).div(max(max(backSq, aheadSq), TINY))
    const both = smoothstep(WIDE_STEP_ALIKE_MIN ** 2, WIDE_STEP_ALIKE_FULL ** 2, alike)
    return mix(nearer, back.add(ahead).mul(0.5), both)
      .div(WIDE_NORMAL_TAP_PIXELS)
      .toVar()
  }

  /** 1 where two steps are about as long as each other. */
  const sameLength = (a: ShaderNode, b: ShaderNode): ShaderNode => {
    const aSq = dot(a, a)
    const bSq = dot(b, b)
    return smoothstep(
      SMOOTH_STEP_RATIO_MIN ** 2,
      SMOOTH_STEP_RATIO_FULL ** 2,
      min(aSq, bSq).div(max(max(aSq, bSq), TINY))
    )
  }

  return {
    apply(color, depth, diffuse, lamps) {
      return Fn(() => {
        // Everything read from a texture and every derivative is taken here,
        // into variables, before anything is chosen between.
        const scene = color.toVar()
        // Water marks itself with a surface colour below 0.
        const surfaceMark = diffuse.r.toVar()
        const written = max(diffuse.rgb, 0).toVar()
        // A road in snowfall writes, with its colour, where traffic keeps the snow off it.
        const surface = readSnowHold(written)
        const albedo = surface.albedo.toVar()
        const cleared = surface.hold.toVar()
        const centreDepth = depth.r.toVar()
        const isSurface = isSurfaceDepth(centreDepth)

        // --- Where the pixel is, and which way its surface faces (view space) ---
        const texel = vec2(WIDE_NORMAL_TAP_PIXELS).div(screenSize)
        const centre = getViewPosition(screenUV, offSky(centreDepth), projectionInverse).toVar()
        const tap = (x: number, y: number): ShaderNode => {
          const at = screenUV.add(texel.mul(vec2(x, y)))
          return getViewPosition(at, offSky(depth.sample(at).r), projectionInverse).toVar()
        }
        const left = tap(-1, 0)
        const right = tap(1, 0)
        const above = tap(0, -1)
        const below = tap(0, 1)

        const fineX = dFdx(centre).toVar()
        const fineY = dFdy(centre).toVar()
        const wideX = wideStep(left, centre, right)
        const wideY = wideStep(above, centre, below)

        // In view space the eye is at the origin.
        const toEyeView = unit(centre.negate()).toVar()
        const facingEye = (normal: ShaderNode): ShaderNode =>
          normal.mul(step(0, dot(normal, toEyeView)).mul(2).sub(1))
        // Across one pixel: exact on a flat face, but the same for a whole 2×2
        // block of pixels, and meaningless across an edge or between leaves.
        const fineNormal = facingEye(unit(cross(fineX, fineY)))
        // Across several pixels: the normal used from here on.
        const wideNormal = facingEye(unit(cross(wideX, wideY))).toVar()

        // Smooth = both tell the same story. Terrain, roads and the dam do;
        // foliage does not, nor does the odd pixel right on a silhouette, whose
        // 2×2 block has its other half on whatever is behind.
        const smoothSurface = smoothstep(
          SMOOTH_AGREE_MIN,
          SMOOTH_AGREE_FULL,
          dot(fineNormal, wideNormal)
        )
          .mul(sameLength(fineX, wideX))
          .mul(sameLength(fineY, wideY))
          .toVar()

        // --- The same in the world ---
        const world = cameraWorld.mul(vec4(centre, 1)).xyz.toVar()
        const normal = cameraWorld.mul(vec4(wideNormal, 0)).xyz.toVar()
        const toEye = unit(eye.sub(world)).toVar()
        const distance = length(centre).toVar()
        /** 1 on level ground, 0 on a wall. */
        const upness = normal.y

        const sceneLuma = luminance(scene.rgb).toVar()
        const albedoLuma = luminance(albedo).toVar()
        const skyLuma = luminance(skyColor).toVar()
        // The glow around a lamp is light in the air in front of the surface,
        // and left its luminance in the picture's alpha (on top of the 1 every
        // surface writes). That share of the pixel is not light on the ground:
        // snow is not lit by it, and it is still there over the snow.
        const glowShare = saturate(max(scene.a.sub(1), 0).div(max(sceneLuma, TINY))).toVar()
        const glow = scene.rgb.mul(glowShare)
        // The lamp light that falls here, and what the bare surface made of it.
        const lampLight = lamps ? lamps.light(world).toVar() : vec3(0)
        const lampOnBare = lamps ? luminance(lamps.ease(albedo.mul(lampLight))) : float(0)
        // Water and sprites have no surface colour: nothing lies on them.
        const solid = flag(isSurface).mul(smoothstep(WATER_MARK_FULL, 0, surfaceMark)).toVar()
        /** Ground whose facing can be trusted: what puddles, splashes and nearby snow go on. */
        const firm = solid.mul(smoothSurface).toVar()

        // --- The lie of the ground: low values are hollows ---
        // Snow gathers in the hollows first and puddles fill the same ones.
        const broad = mx_noise_float(world.div(PATCH_LARGE_METRES)).toVar()
        const fine = mx_noise_float(world.div(PATCH_SMALL_METRES)).toVar()

        // --- Lying snow ---
        // Every place needs a certain `snowCover` before snow stays on it:
        // more the steeper it is, and more or less with the lie of the ground,
        // so that the snow line is ragged instead of following a contour.
        const lie = broad
          .mul(SNOW_PATCH_LARGE_SHARE)
          .add(
            fine
              .mul(1 - SNOW_PATCH_LARGE_SHARE)
              .mul(fadeOut(distance, PATCH_SMALL_FADE_START, PATCH_SMALL_FADE_END))
          )
        const late = saturate(lie.mul(SNOW_PATCH_CONTRAST * 0.5).add(0.5))
        // Where the facing cannot be trusted, and far enough away for that to
        // be the rule, a middling slope is assumed instead.
        const snowUpness = mix(float(SNOW_ROUGH_UPNESS), upness, smoothSurface)
        const snowGround = solid.mul(
          max(smoothSurface, smoothstep(SNOW_ROUGH_FAR_START, SNOW_ROUGH_FAR_END, distance))
        )
        const slopeNeed = max(float(1).sub(snowUpness), 0).div(1 - SNOW_STEEPEST_UP)
        const need = slopeNeed.add(late.mul(SNOW_PATCHINESS))
        // How far past its need a place is: 0 at the edge of a patch. At full
        // cover the middle of the noise sits exactly on the steepest slope.
        const snowDepth = pow(snowCover, SNOW_BUILD_CURVE)
          .mul(1 + SNOW_PATCHINESS * 0.5)
          .sub(need)
          .toVar()
        const fallen = smoothstep(0, SNOW_EDGE, snowDepth)
          .mul(mix(float(SNOW_DUSTING_OPACITY), float(1), smoothstep(0, SNOW_DEEP, snowDepth)))
          .mul(snowGround)
          .toVar()
        // On a road, traffic has cleared part of what fell.
        const lying = fallen.mul(float(1).sub(cleared))
        const slush = cleared.mul(float(1).sub(cleared)).mul(4)

        // The light that reached the surface, from how bright it came out for
        // the colour it has. Where that colour is dark the ratio is unsteady,
        // and the estimate leans toward the light of the weather sky. Lamp
        // light is left out: it has a colour, and is added to the snow below.
        const light = max(sceneLuma.mul(float(1).sub(glowShare)).sub(lampOnBare), 0)
          .add(skyLuma.mul(SNOW_LIGHT_ALBEDO_GUARD))
          .div(albedoLuma.add(SNOW_LIGHT_ALBEDO_GUARD))
          .toVar()
        const shade = float(1)
          .sub(
            saturate(
              light
                .div(max(skyLuma, 1e-4))
                .sub(SNOW_SHADE_BELOW)
                .div(SNOW_SHADE_ABOVE - SNOW_SHADE_BELOW)
            )
          )
          .toVar()

        // Grain: each speck of the surface a little lighter or darker, and a
        // few that flash as the view turns past them. Near the camera only.
        const speck = hash3(cellsOf(world, SNOW_GRAIN_METRES).cell).toVar()
        const close = fadeOut(distance, SNOW_GRAIN_NEAR, SNOW_GRAIN_FAR).toVar()
        const grain = speck.x.sub(0.5).mul(SNOW_GRAIN).mul(close)
        const turn = dot(toEye, vec3(1, 0.7, 1.3)).mul(SNOW_SPARKLE_TURNS)
        const catches = smoothstep(
          1 - SNOW_SPARKLE_WIDTH,
          1,
          fract(speck.z.add(turn)).mul(2).sub(1).abs()
        )
        // Shaded snow has no light to flash back.
        const sparkle = flag(speck.y.greaterThan(1 - SNOW_SPARKLE_SHARE))
          .mul(catches)
          .mul(SNOW_SPARKLE)
          .mul(close)
          .mul(float(1).sub(shade))

        const snowPlain = mix(vec3(...SNOW_LIT_ALBEDO), vec3(...SNOW_SHADE_ALBEDO), shade)
          .mul(max(light, skyLuma.mul(SNOW_LIGHT_FLOOR)))
          .mul(float(1).add(grain).add(sparkle))
          .add(
            vec3(...SNOW_LIT_ALBEDO)
              .mul(lampLight)
              .mul(float(SNOW_LAMP_SHARE).mul(float(1).add(grain)))
          )
          .mul(float(1).sub(slush.mul(SLUSH_DARKEN)))
          .toVar()
        // Never blown out: past the knee the brightness rolls off toward the ceiling.
        const snowLuma = luminance(snowPlain).toVar()
        const shoulder = SNOW_RADIANCE_CEILING - SNOW_RADIANCE_KNEE
        const heldLuma = min(snowLuma, SNOW_RADIANCE_KNEE).add(
          float(1)
            .sub(exp(max(snowLuma.sub(SNOW_RADIANCE_KNEE), 0).div(-shoulder)))
            .mul(shoulder)
        )
        const snow = snowPlain.mul(heldLuma.div(max(snowLuma, TINY)))

        // --- Wet ground: darker and deeper in colour, on every surface ---
        // A road is as wet where traffic has cleared the snow off it.
        const soaked = max(wet.mul(solid), fallen.mul(cleared).mul(TRACK_WET)).toVar()
        const deepened = mix(vec3(sceneLuma), scene.rgb, WET_SATURATION)
          .max(0)
          .mul(mix(float(1), float(WET_DARKEN), soaked))
        const wetGround = mix(scene.rgb, deepened, soaked).toVar()
        // Level wet ground mirrors a little of the sky when seen at a low angle.
        const sheen = skyColor
          .mul(pow(saturate(float(1).sub(dot(normal, toEye))), 5))
          .mul(smoothstep(WET_SHEEN_UP_MIN, WET_SHEEN_UP_FULL, upness))
          .mul(fadeOut(distance, WET_SHEEN_FADE_START, WET_SHEEN_FADE_END))
          .mul(soaked)
          .mul(smoothSurface)
          .mul(WET_SHEEN)

        // --- Puddles: water standing in the hollows of level ground ---
        const hollow = fine
          .mul(PUDDLE_SMALL_SHARE)
          .add(broad.mul(1 - PUDDLE_SMALL_SHARE))
          .negate()
        // The wetter, the shallower a hollow needs to be to hold water.
        const brim = mix(float(PUDDLE_BRIM_DAMP), float(PUDDLE_BRIM_SOAKED), wet).toVar()
        const puddle = smoothstep(brim, brim.add(PUDDLE_EDGE), hollow)
          .mul(smoothstep(PUDDLE_WET_START, PUDDLE_WET_FULL, wet))
          .mul(smoothstep(PUDDLE_UP_MIN, PUDDLE_UP_FULL, upness))
          .mul(fadeOut(distance, PUDDLE_FADE_START, PUDDLE_FADE_END))
          .mul(firm)
          .toVar()

        // Rain rings tilt the water, which changes how much sky it mirrors.
        const level = world.xz
        const tilt = rippleSlope(level, RIPPLE_CELL_METRES, 0)
          .add(rippleSlope(level.add(vec2(3.7, 1.9)), RIPPLE_CELL_METRES * RIPPLE_SECOND_SCALE, 1))
          .mul(RIPPLE_SLOPE)
          .mul(fadeOut(distance, RIPPLE_FADE_START, RIPPLE_FADE_END))
          .toVar()
        // Standing water is level whatever the ground under it does.
        const water = unit(vec3(tilt.x.negate(), 1, tilt.y.negate()))
        // A mirror at a low angle, a dark window onto its bed from above.
        const mirror = pow(saturate(float(1).sub(dot(water, toEye))), PUDDLE_MIRROR_POWER)
          .mul(1 - PUDDLE_MIRROR_BASE)
          .add(PUDDLE_MIRROR_BASE)
        const puddled = mix(wetGround.mul(PUDDLE_BED), skyColor.mul(PUDDLE_SKY), mirror)

        // --- Rain striking the ground: a brief speck of spray, here and there ---
        const splashCells = cellsOf(level, SPLASH_CELL_METRES)
        const splashDrop = dropIn(splashCells.cell, SPLASH_PERIOD_SECONDS, 2)
        // 1 at the moment the drop lands, gone a moment later.
        const flash = saturate(float(1).sub(splashDrop.age.div(SPLASH_FLASH_SHARE))).toVar()
        const radius = mix(float(SPLASH_RADIUS), float(SPLASH_RADIUS * 0.5), flash).toVar()
        const spot = fadeOut(
          length(splashCells.local.sub(splashDrop.fall.xy.mul(0.4).add(0.3))),
          radius.mul(0.4),
          radius
        )
        const splash = skyColor
          .mul(SPLASH_BRIGHTNESS)
          .mul(spot)
          .mul(flash)
          .mul(flag(splashDrop.fall.z.lessThan(rain.mul(SPLASH_DENSITY))))
          .mul(smoothstep(SPLASH_UP_MIN, SPLASH_UP_FULL, upness))
          .mul(fadeOut(distance, SPLASH_FADE_START, SPLASH_FADE_END))
          .mul(firm)

        // --- Together: wet ground, puddles over it, spray on both, snow over all ---
        const rained = mix(wetGround.add(sheen), puddled, puddle).add(splash)
        const result = mix(rained, snow.add(glow), lying).toVar()

        // Exactly the scene as it came in on the sky and in clear weather.
        const weathered = isSurface.and(wet.add(snowCover).add(rain).greaterThan(0))
        return vec4(weathered.select(result, scene.rgb), scene.a)
      })()
    }
  }
}
