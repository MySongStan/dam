import {
  Fn,
  cross,
  dot,
  exp,
  float,
  floor,
  fract,
  length,
  max,
  mix,
  mx_noise_float,
  normalWorldGeometry,
  normalize,
  pow,
  saturate,
  sin,
  smoothstep,
  step,
  uniform,
  vec2,
  vec3
} from 'three/tsl'
import * as THREE from 'three/webgpu'
import { weatherState } from './WeatherState'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
type SkyNode = any

// All radiances here are before the scene's exposure (about 5) and its bloom.

/** The night sky at the horizon and overhead: a deep blue, lighter and bluer low down. */
const SKY_HORIZON = [0.014, 0.025, 0.056] as const
const SKY_ZENITH = [0.003, 0.0055, 0.015] as const
/** How fast the sky darkens above the horizon; under 1 keeps the light band low. */
const SKY_FALLOFF = 0.45
/** How much lighter the sky is straight toward the moon than away from it, as a share. */
const SKY_MOON_LIFT = 0.6

/**
 * Angular radius of the moon, radians (0.9°). The real one is 0.26°; at a 50°
 * field of view that is a dot, so it is drawn larger.
 */
const MOON_RADIUS = (0.9 * Math.PI) / 180
/**
 * Radiance of the sunlit face where the sun stands high over it: a light grey
 * in the picture, well under white, so that the patches of the face show.
 */
const MOON_RADIANCE = 0.13
/** Colour of the disc: ivory, against the blue of the sky. */
const MOON_COLOR = [1, 0.96, 0.88] as const
/** Brightness of the sunlit face where the sun is at its horizon, as a share of where it is overhead. */
const MOON_LIMB = 0.72
/** Width of the soft edge of the disc, as a share of its radius (about a pixel). */
const MOON_EDGE = 0.07
/** How much darker the maria (the grey patches of the face) are, as a share. */
const MOON_MARE = 0.5
/** Patches across the disc: 1 is one light-and-dark pair from rim to rim. */
const MOON_MARE_SCALE = 1
/** Where in the noise the face is taken from: picked for a few broad seas and a bright rim. */
const MOON_MARE_PLACE = [7.7, 4.2, 9.1] as const
/**
 * The moon is a ball lit from one side. The sunlit part comes up to its full
 * brightness over this much of the cosine of the sun's angle past the line
 * where its day ends: 1 would be a matt ball, near 0 a cut-out.
 */
const MOON_TERMINATOR = 0.3
/**
 * Radiance of the dark part of the disc under a new moon, lit by the earth;
 * it goes as the moon fills. Just enough to tell the dark limb from the sky.
 * The glow below lies over the dark part too, as it does over the sky round it.
 */
const MOON_EARTHSHINE = 0.004
const MOON_EARTHSHINE_COLOR = [0.7, 0.82, 1] as const
/**
 * The tight glow round the disc, the wide halo round that and the lift of the
 * whole sky on the moon's side are for a full moon; all three follow the
 * moon's light (see moonShine).
 * The glow: radiance at the rim, and the angle (radians) over which it falls to 1/e.
 */
const MOON_GLOW = 0.012
const MOON_GLOW_WIDTH = 0.014
/** The halo: radiance at the moon, and its 1/e angle (about 10°). */
const MOON_HALO = 0.012
const MOON_HALO_WIDTH = 0.17
/** Colour of the glow and the halo: moonlight scattered by the air. */
const MOON_HAZE_COLOR = [0.62, 0.76, 1] as const
/**
 * Stars are gone within the first angle (radians) of the moon and back in
 * full by the second under a full moon, by the third under a new one.
 */
const MOON_STAR_FADE_NEAR = 0.03
const MOON_STAR_FADE_FAR = 0.4
const MOON_STAR_FADE_NEW = 0.06

/** Days from one new moon to the next. */
const MOON_MONTH_DAYS = 29.53
/**
 * A day of the year (1 = January 1) on which the moon is new. Not the real
 * calendar's: the scene's moon keeps its own, set so that the date the scene
 * opens on has a moon a few days short of full.
 */
const MOON_NEW_DAY = 305.5
/** Power on the lit share of the disc that gives the moon's light: a half moon gives well under half a full one's. */
const MOON_SHINE_POWER = 1.5

/** The moon's phase on a day of the year: 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter, 1 new again. */
export function moonPhaseOnDay(dayOfYear: number): number {
  const months = (dayOfYear - MOON_NEW_DAY) / MOON_MONTH_DAYS
  return months - Math.floor(months)
}

/** Share of the moon's disc that is lit at a phase: 0 new, 1 full. */
export function moonLitShare(phase: number): number {
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * phase)
}

/** The moon's light at a phase, as a share of a full moon's. */
export function moonShine(phase: number): number {
  return Math.pow(moonLitShare(phase), MOON_SHINE_POWER)
}

/**
 * A class of stars. Space is cut into cubes, `scale` of them to the radius of
 * the sky; `share` of the cubes hold a star, a soft ball `size` cubes in
 * radius, of a radiance between `faint` and `bright` (most are near `faint`).
 * The angular radius of a star is size / scale radians, and there are about
 * 4π · scale² · 2 · size · share of them over the whole sky.
 */
interface StarClass {
  scale: number
  share: number
  size: number
  faint: number
  bright: number
}
/** About 10 000 over the whole sky, a pixel or so across: the dust between the others. */
const STARS_FAINT: StarClass = { scale: 260, share: 0.028, size: 0.22, faint: 0.012, bright: 0.07 }
/** About 2 000: the stars a glance picks out. */
const STARS_MEDIUM: StarClass = { scale: 170, share: 0.012, size: 0.24, faint: 0.05, bright: 0.2 }
/** About 250, large enough to bloom: the handful that draw the eye. */
const STARS_BRIGHT: StarClass = { scale: 90, share: 0.006, size: 0.2, faint: 0.2, bright: 0.55 }
/** Power on a star's random brightness: higher = more of a class near its faint end. */
const STAR_FAINT_BIAS = 3
/** Depth of the twinkle as a share of a star's brightness, and its slowest and fastest rate in radians per second. */
const STAR_TWINKLE = 0.3
const STAR_TWINKLE_SLOW = 1.5
const STAR_TWINKLE_FAST = 4.5
/** The two ends of the stars' colour: blue-white and a warm yellow. Most fall between. */
const STAR_COOL = [0.74, 0.85, 1] as const
const STAR_WARM = [1, 0.88, 0.7] as const
/** Stars start at the first height above the horizon (the y of the direction) and are at full by the second. */
const STAR_HORIZON_LOW = 0.01
const STAR_HORIZON_HIGH = 0.26

/**
 * The Milky Way lies along the great circle whose pole this is (any length).
 * Tilted, so the band climbs across the sky at a slant.
 */
const MILKY_WAY_POLE = [0.56, 0.38, -0.74] as const
/** Half-width of the band: the sine of the angle from its middle at which it has faded to 1/e (about 9°). */
const MILKY_WAY_WIDTH = 0.16
/** Radiance of the brightest part of the band: a haze just lighter than the sky overhead. */
const MILKY_WAY_RADIANCE = 0.012
const MILKY_WAY_COLOR = [0.8, 0.86, 1] as const
/** Size of the clouds and gaps in the band: knots per radian of sky. */
const MILKY_WAY_KNOTS = 5
/** How many times more faint stars there are in the middle of the band than away from it, less one. */
const MILKY_WAY_STARS = 2

/**
 * What the sky shows once the sun is gone: a deep blue that is lighter toward
 * the horizon and on the moon's side, the moon at its phase with its glow and
 * halo, stars of three sizes that twinkle, and the Milky Way. The atmosphere model draws
 * the day sky and is black at night; this is added to it as part of the
 * background. Clouds and mist are drawn over it elsewhere.
 */
export function createNightSky() {
  /** 0 by day, 1 in full night: the glow of the night sky, the moon and its haze. */
  const amount = uniform(0)
  /**
   * How far the stars and the Milky Way are out, as a share of `amount`. The
   * glow of the sky takes over from the dusk as the sun goes down; the stars
   * only come out once it is properly dark.
   */
  const stars = uniform(1)
  /**
   * The north pole of the sky, unit length: the moon's face and its lit side
   * are set square to it, so both turn through the night as the real ones do.
   */
  const skyPole = uniform(new THREE.Vector3(0, 0, 1))
  /**
   * Where the sun stands as seen from the moon's disc: x toward the west along
   * the moon's path, y toward the viewer. Unit length; (0, 1) is a full moon.
   */
  const sunOnDisc = uniform(new THREE.Vector2(0, 1))
  /** The moon's light as a share of a full moon's. */
  const shine = uniform(1)
  /** The earth's light on the moon's dark part as a share of what a new moon gets: gone by the half moon. */
  const earthshine = uniform(0)

  /** Sets the phase: 0 new, 0.25 first quarter (lit on the west side), 0.5 full, 0.75 last quarter, 1 new. */
  const setPhase = (phase: number) => {
    const angle = 2 * Math.PI * phase
    ;(sunOnDisc.value as THREE.Vector2).set(Math.sin(angle), -Math.cos(angle))
    shine.value = moonShine(phase)
    earthshine.value = (1 - moonLitShare(phase)) ** 2
  }

  /** Three random numbers in 0..1 for a cube of space (Hoskins' hash without sine: steady on every GPU). */
  const cellRandom = (cell: SkyNode): SkyNode => {
    const p: SkyNode = fract(cell.mul(vec3(0.1031, 0.103, 0.0973))).toVar()
    p.addAssign(dot(p, p.yxz.add(33.33)))
    return fract(p.xxy.add(p.yxx).mul(p.zyx))
  }

  /**
   * Radiance of one class of stars along `direction`. The sky cuts through
   * the cubes at a fixed distance, so a star stays where it is as the camera
   * turns; a star the sky only grazes shows smaller and fainter, which gives
   * each class a spread of sizes for free. `crowding` (0 or more) adds to the
   * share of cubes that hold a star.
   */
  const starLayer = (direction: SkyNode, stars: StarClass, crowding: SkyNode): SkyNode => {
    const p = direction.mul(stars.scale)
    const cell = floor(p)
    const random = cellRandom(cell).toVar()
    // The star sits anywhere in its cube that keeps it whole, or the stars
    // would line up on the grid.
    const centre = cellRandom(cell.add(vec3(37.1, 61.7, 12.9)))
      .sub(0.5)
      .mul(1 - 2 * stars.size)
      .add(0.5)
    const spot = float(1).sub(
      smoothstep(stars.size * 0.15, stars.size, length(fract(p).sub(centre)))
    )
    const present = step(float(1).sub(crowding.add(1).mul(stars.share)), random.x)
    const brightness = mix(stars.faint, stars.bright, pow(random.y, STAR_FAINT_BIAS))
    // Each star twinkles at its own rate, out of step with the rest.
    const twinkle = sin(
      weatherState.time
        .mul(mix(STAR_TWINKLE_SLOW, STAR_TWINKLE_FAST, random.z))
        .add(random.y.mul(97))
    )
      .mul(STAR_TWINKLE)
      .add(1)
    const hue = mix(
      vec3(...STAR_COOL),
      vec3(...STAR_WARM),
      smoothstep(0.1, 0.95, fract(random.z.mul(7.31)))
    )
    return hue.mul(present.mul(spot).mul(brightness).mul(twinkle))
  }

  const node = Fn(() => {
    // The background is drawn on a sphere around the camera: its normal is
    // the direction looked along.
    const direction = normalize(normalWorldGeometry).toVar()
    const up = saturate(direction.y)

    const moon = weatherState.moonDirection
    const towardMoon = dot(direction, moon)
    // Angle from the middle of the moon, radians (the chord, which is the
    // angle near the moon and a little under it far away).
    const moonAngle = length(direction.sub(moon)).toVar()
    // The moon lights the sky only once it is up.
    const moonUp = smoothstep(-0.12, 0.04, moon.y).toVar()

    const sky = mix(vec3(...SKY_HORIZON), vec3(...SKY_ZENITH), pow(up, SKY_FALLOFF)).mul(
      pow(towardMoon.mul(0.5).add(0.5), 2).mul(moonUp).mul(shine).mul(SKY_MOON_LIFT).add(1)
    )

    // The moon: a ball seen as a disc, with the grey patches of its face.
    const r = moonAngle.div(MOON_RADIUS).toVar()
    const disc = float(1).sub(smoothstep(1 - MOON_EDGE, 1, r))
    // Where on the ball: west along the moon's path across the sky, toward
    // the sky's north pole, and toward the viewer.
    const moonWest = normalize(cross(moon, skyPole))
    const moonNorth = cross(moonWest, moon)
    const across = vec2(dot(direction, moonWest), dot(direction, moonNorth)).div(MOON_RADIUS)
    const toward = saturate(float(1).sub(r.mul(r))).sqrt()
    const onBall = vec3(across, toward).toVar()
    const patches = mx_noise_float(onBall.mul(MOON_MARE_SCALE).add(vec3(...MOON_MARE_PLACE))).add(
      mx_noise_float(onBall.mul(MOON_MARE_SCALE * 2.3).add(vec3(0, 0, 11.7))).mul(0.5)
    )
    const face = float(1).sub(smoothstep(-0.3, 0.15, patches).mul(MOON_MARE))
    // The phase: the sun lights the half of the ball that faces it, and the
    // line where that half ends, seen from here, is half an ellipse. The lit
    // part dims toward that line and, a little, toward the rim.
    const sunHeight = onBall.x.mul(sunOnDisc.x).add(onBall.z.mul(sunOnDisc.y)).toVar()
    const lit = smoothstep(0, MOON_TERMINATOR, sunHeight).toVar()
    // Nothing of the disc or its glow below the horizon, where the far ground would be.
    const aboveHorizon = smoothstep(-0.02, 0.01, direction.y)
    const moonDisc = mix(
      vec3(...MOON_EARTHSHINE_COLOR).mul(earthshine.mul(MOON_EARTHSHINE)),
      vec3(...MOON_COLOR).mul(mix(MOON_LIMB, 1, saturate(sunHeight).sqrt()).mul(MOON_RADIANCE)),
      lit
    ).mul(disc.mul(face).mul(aboveHorizon))
    // The sunlit part hides the sky behind it. The real one is so much
    // brighter than the air's glow in front of it that the glow is lost; this
    // one is not, and the blue of the sky would tint it.
    const behindMoon = float(1).sub(disc.mul(lit).mul(aboveHorizon))
    // Around it: a tight glow at the rim and a wide halo that lifts the sky.
    const glow = exp(max(moonAngle.sub(MOON_RADIUS), 0).div(-MOON_GLOW_WIDTH))
      .mul(aboveHorizon)
      .mul(MOON_GLOW)
    const halo = exp(moonAngle.div(-MOON_HALO_WIDTH)).mul(moonUp).mul(MOON_HALO)
    const moonHaze = vec3(...MOON_HAZE_COLOR).mul(glow.add(halo).mul(shine))

    // Stars and the Milky Way thin out toward the horizon, where the air is
    // thick, and drown in the light around the moon: fewer of them the less
    // of it is lit, but never those behind the disc.
    const starry = smoothstep(STAR_HORIZON_LOW, STAR_HORIZON_HIGH, direction.y)
      .mul(
        mix(
          float(1),
          smoothstep(
            MOON_STAR_FADE_NEAR,
            mix(MOON_STAR_FADE_NEW, MOON_STAR_FADE_FAR, shine),
            moonAngle
          ),
          moonUp
        )
      )
      .toVar()

    // The Milky Way: a broad band along a great circle, broken into clouds
    // and gaps, brighter along one half of its length than the other.
    const pole = normalize(vec3(...MILKY_WAY_POLE))
    const offBand = dot(direction, pole).div(MILKY_WAY_WIDTH)
    const knots = mx_noise_float(direction.mul(MILKY_WAY_KNOTS))
      .add(mx_noise_float(direction.mul(MILKY_WAY_KNOTS * 2.7).add(vec3(7.3, 1.9, 4.1))).mul(0.5))
      .mul(0.6)
      .add(0.55)
    const alongBand = dot(direction, normalize(cross(pole, vec3(0, 1, 0)))).mul(0.3).add(0.7)
    const milkyWay = exp(offBand.mul(offBand).negate())
      .mul(saturate(knots))
      .mul(alongBand)
      .toVar()

    const starLight = starLayer(direction, STARS_FAINT, milkyWay.mul(MILKY_WAY_STARS))
      .add(starLayer(direction, STARS_MEDIUM, float(0)))
      .add(starLayer(direction, STARS_BRIGHT, float(0)))

    const night = sky
      .add(moonHaze)
      .mul(behindMoon)
      .add(moonDisc)
      .add(
        vec3(...MILKY_WAY_COLOR).mul(milkyWay.mul(MILKY_WAY_RADIANCE)).add(starLight).mul(starry.mul(stars))
      )
    // By day this is nothing at all, whatever the terms above come to.
    return amount.greaterThan(0).select(night.mul(amount), vec3(0))
  })()

  return { node, amount, stars, pole: skyPole, setPhase }
}
