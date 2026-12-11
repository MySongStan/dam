import * as THREE from 'three/webgpu'
import {
  Fn,
  atan,
  cameraPosition,
  cameraViewMatrix,
  cos,
  exp,
  float,
  floor,
  fract,
  getViewPosition,
  instancedBufferAttribute,
  length,
  max,
  mix,
  mrt,
  mx_noise_float,
  pow,
  saturate,
  screenUV,
  sin,
  smoothstep,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import { createWeatherGround, type GroundLamps } from './WeatherGround'
import { weatherState } from './WeatherState'

/**
 * Weather: clear, rain, snow, fog, wind.
 *
 * A weather is a set of amounts (how much cloud, how much sun gets through,
 * how thick the air is, how hard the wind blows, how wet or snowed-over the
 * ground is). Switching weather moves the amounts to the new set over a few
 * seconds. The scene reads them every frame and applies those that belong to
 * things it owns (clouds, sun, trees, water); the rest is drawn here:
 *
 * - rain, snow and wind-blown leaves: points in boxes that travel with the camera;
 * - wet ground, puddles and lying snow: a screen pass over the finished scene
 *   (`WeatherGround.ts`), so every surface gets them alike;
 * - mist: a second screen pass, after the clouds, so the sky mists over too.
 *
 * What a material has to know to play along (rain on the lake, snow on the
 * trees) is published in `WeatherState.ts`.
 */

export type WeatherKind = 'clear' | 'rain' | 'snow' | 'fog' | 'wind'

export const WEATHER_KINDS: ReadonlyArray<{ id: WeatherKind; label: string }> = [
  { id: 'clear', label: '晴' },
  { id: 'rain', label: '雨' },
  { id: 'snow', label: '雪' },
  { id: 'fog', label: '雾' },
  { id: 'wind', label: '风' }
]

export interface WeatherAmounts {
  /** 0 = the clouds as configured → 1 = overcast. */
  overcast: number
  /** Multiplier on the clouds' own brightness. */
  cloudLight: number
  /** Multiplier on how dense the clouds are: rain cloud is a closed, heavy sheet. */
  cloudDensity: number
  /** Share of direct sunlight that reaches the ground. */
  sun: number
  /** Multiplier on the light from the sky. */
  sky: number
  /** Mist: extinction per metre at the valley floor. */
  mist: number
  /** How much of the sky the mist hides, 0..1. */
  skyMist: number
  /** How fast the mist thins with height, 1/m; small = the same at all heights. */
  mistFalloff: number
  /** Brightness of the mist relative to an overcast day. */
  mistLight: number
  /** Wind, 0 calm → 1 gale. */
  wind: number
  rain: number
  snow: number
  /** Leaves and dust carried by the wind. */
  debris: number
  /** How wet the ground is. */
  wet: number
  /** How much snow lies on the ground. */
  snowCover: number
  /** Multiplier on the ripples of the water. */
  ripple: number
}

const CLEAR: WeatherAmounts = {
  overcast: 0,
  cloudLight: 1,
  cloudDensity: 1,
  sun: 1,
  sky: 1,
  mist: 0,
  skyMist: 0,
  mistFalloff: 1 / 3000,
  mistLight: 1,
  wind: 0.08,
  rain: 0,
  snow: 0,
  debris: 0,
  wet: 0,
  snowCover: 0,
  ripple: 1
}

const WEATHER: Record<WeatherKind, WeatherAmounts> = {
  clear: CLEAR,
  rain: {
    ...CLEAR,
    overcast: 1,
    cloudLight: 0.3,
    cloudDensity: 1.9,
    sun: 0.1,
    sky: 1.9,
    mist: 1.5e-4,
    skyMist: 0.74,
    mistLight: 0.8,
    wind: 0.4,
    rain: 1,
    wet: 1,
    ripple: 1.6
  },
  snow: {
    ...CLEAR,
    overcast: 1,
    cloudLight: 0.55,
    cloudDensity: 1.7,
    sun: 0.14,
    sky: 1.7,
    mist: 2.4e-4,
    skyMist: 0.82,
    mistLight: 1.15,
    wind: 0.18,
    snow: 1,
    snowCover: 1,
    ripple: 0.8
  },
  fog: {
    ...CLEAR,
    overcast: 0.6,
    cloudLight: 0.75,
    cloudDensity: 1.2,
    sun: 0.3,
    sky: 1.2,
    mist: 7.5e-4,
    skyMist: 0.86,
    mistFalloff: 1 / 420,
    mistLight: 1,
    wind: 0.03,
    wet: 0.25,
    ripple: 0.6
  },
  wind: {
    ...CLEAR,
    overcast: 0.25,
    wind: 1,
    debris: 1,
    ripple: 2.6
  }
}

/** Seconds for an amount to cover most of the way to its new value. */
const EASE_SECONDS = 2.2
/** Snow builds up and melts, and ground wets and dries, more slowly than the sky changes. */
const SLOW_EASE_SECONDS: Partial<Record<keyof WeatherAmounts, number>> = { snowCover: 14, wet: 5 }

/** Height of the valley floor, where the mist is thickest. */
const MIST_BASE_HEIGHT = 2250
/** Radiance of mist on an overcast day, before the scene's exposure. */
const MIST_DAY_COLOR = new THREE.Color(0.118, 0.128, 0.142)
const MIST_NIGHT_COLOR = new THREE.Color(0.006, 0.008, 0.013)

/** A point's speed is a whole number of these parts of the layer's speed … */
const SPEED_UNIT = 8
/** … from this many parts … */
const SPEED_SLOWEST = 6
/** … in this many steps (6/8 to 10/8). */
const SPEED_STEPS = 5
/** Size of the sheets rain and snow come in, as 1/metres. */
const SHEET_SCALE = 0.022
/** Share of the rain or snow left between two sheets. */
const SHEET_THIN = 0.3
/** A point drawn wider than it is, is at least this faint. */
const MIN_COVER = 0.1
/** Brightness of a drop or a flake relative to the grey sky that lights it. */
const PARTICLE_LIGHT = 3.2
/** Speed of the air in a gale, m/s. */
const GALE_SPEED = 16
/** Speed at which rain falls, m/s. */
const RAIN_SPEED = 10
/** Speed at which snow falls, m/s. */
const SNOW_SPEED = 1.3

type ShaderNode = any // eslint-disable-line @typescript-eslint/no-explicit-any

interface ParticleLayer {
  sprite: THREE.Sprite
  material: THREE.SpriteNodeMaterial
  box: number
  amount: ReturnType<typeof uniform>
  velocity: ReturnType<typeof uniform>
  drift: ReturnType<typeof uniform>
}

export interface WeatherHandle {
  /** The rain, snow and leaves: add to the scene. */
  object: THREE.Group
  /** The weather asked for; the amounts follow it over a few seconds. */
  kind: WeatherKind
  /** The amounts as they are now. */
  readonly amounts: Readonly<WeatherAmounts>
  /** True while the amounts are still moving, or differ from clear weather. */
  readonly active: boolean
  /**
   * Wet ground and lying snow, over the lit scene. `lamps` are the lamps whose
   * light the scene already holds (`NightLights.ts`): with them, snow under a
   * lamp takes the lamp's colour.
   */
  applySurface: (
    color: ShaderNode,
    depth: ShaderNode,
    diffuse: ShaderNode,
    lamps?: GroundLamps
  ) => ShaderNode
  /** Mist, over the scene with its sky and clouds. */
  applyMist: (color: ShaderNode, depth: ShaderNode) => ShaderNode
  /**
   * `daylight` is 0 at night → 1 by day; `heightPx` the height of the picture
   * in pixels. Call once a frame.
   */
  update: (dt: number, camera: THREE.PerspectiveCamera, daylight: number, heightPx: number) => void
  /** Jump to the weather asked for without the transition. */
  settle: () => void
  dispose: () => void
}

export function createWeather(options: { reversedDepth: boolean }): WeatherHandle {
  let kind: WeatherKind = 'clear'
  const amounts: WeatherAmounts = { ...CLEAR }
  let moving = false

  const cameraWorld = uniform(new THREE.Matrix4())
  const projectionInverse = uniform(new THREE.Matrix4())
  const eye = uniform(new THREE.Vector3())
  const pixelAngle = uniform(0.001)
  const time = weatherState.time
  const mist = uniform(0)
  const mistFalloff = uniform(CLEAR.mistFalloff)
  const mistColor = weatherState.skyColor
  const skyMist = weatherState.skyMist
  const particleLight = uniform(new THREE.Color())
  const windVector = new THREE.Vector3()
  const ground = createWeatherGround({
    reversedDepth: options.reversedDepth,
    cameraWorld,
    projectionInverse,
    eye
  })

  // --- Rain, snow, leaves ----------------------------------------------------
  const object = new THREE.Group()
  object.name = 'Weather'

  const buildLayer = (spec: {
    name: string
    count: number
    box: number
    shape: 'streak' | 'flake' | 'leaf'
    /** Width in metres (streak), or diameter. */
    size: number
    /** Length of a streak in metres. */
    length?: number
    opacity: number
    tint: THREE.Color
    /** Metres from the lens over which a point fades in. */
    near: [number, number]
    /** How far a flake wanders sideways as it falls, metres. */
    flutter?: number
  }): ParticleLayer => {
    const seeds = new Float32Array(spec.count * 4)
    for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random()
    const seed: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(seeds, 4))
    // Three more numbers per point, all different, from the fourth.
    const pick = seed.w
    const pickB = fract(pick.mul(17.31))
    const pickC = fract(pick.mul(71.7))
    const amount = uniform(0)
    const velocity = uniform(new THREE.Vector3(0, -1, 0))
    const drift = uniform(new THREE.Vector3())
    const box = float(spec.box)

    // No two drops fall at the same speed. The speeds are whole eighths, so
    // that the path still closes when `drift` wraps (see `advance`).
    const pace = floor(pickB.mul(SPEED_STEPS)).add(SPEED_SLOWEST).div(SPEED_UNIT)
    // Every point keeps its place in a box that repeats through space; the
    // camera always sits in the middle of one copy of it.
    const wander = spec.flutter ?? 0
    const flutter =
      wander === 0
        ? vec3(0, 0, 0)
        : vec3(
            sin(time.mul(pickC.mul(1.2).add(0.7)).add(pick.mul(40))),
            sin(time.mul(0.9).add(pick.mul(23))).mul(0.3),
            cos(time.mul(pickB.mul(1.1).add(0.6)).add(pick.mul(31)))
          ).mul(pickC.mul(0.7).add(0.3).mul(wander))
    const centre = fract(seed.xyz.add(drift.mul(pace).sub(cameraPosition).div(box)))
      .sub(0.5)
      .mul(box)
      .add(cameraPosition)
      .add(flutter)
    const distance = length(centre.sub(cameraPosition))
    const shown = pick.lessThan(amount).select(float(1), float(0))
    // A point narrower than a pixel is drawn a pixel wide and fainter instead.
    const pixel = distance.mul(pixelAngle)
    // Rain and snow come in sheets: denser here, thinner there, moving on with the wind.
    const sheet = varying(
      mix(
        float(SHEET_THIN),
        float(1),
        smoothstep(
          -0.35,
          0.3,
          mx_noise_float(
            vec3(
              centre.x.mul(SHEET_SCALE).sub(time.mul(0.11)),
              centre.z.mul(SHEET_SCALE),
              time.mul(0.07)
            )
          )
        )
      )
    )

    const material = new THREE.SpriteNodeMaterial()
    material.name = spec.name
    material.positionNode = centre
    let cover: ShaderNode
    if (spec.shape === 'streak') {
      const view = cameraViewMatrix.mul(vec4(velocity, 0)).xyz
      // Seen end-on (looking straight down) a streak is a dot.
      const across = length(view.xy).div(length(view).max(1e-4))
      const width = max(float(spec.size), pixel)
      const long = float(spec.length ?? 1).mul(pace).mul(pickC.mul(0.5).add(0.75))
      material.scaleNode = vec2(width, max(long.mul(across), width)).mul(shown)
      material.rotationNode = atan(view.x.negate(), view.y)
      cover = float(spec.size).div(width)
    } else {
      const diameter = float(spec.size).mul(pick.mul(1.1).add(0.45))
      // Right in front of the lens a flake is out of focus: large and faint.
      const blur = spec.shape === 'flake' ? smoothstep(3, 0.6, distance).mul(1.6).add(1) : float(1)
      const drawn: ShaderNode = max(diameter.mul(blur), pixel.mul(1.4))
      // A flake is not a ball: it is seen at some angle, and that changes as it turns.
      const squash =
        spec.shape === 'leaf'
          ? float(0.55)
          : sin(time.mul(pickC.mul(2).add(1)).add(pick.mul(60))).mul(0.2).add(0.8)
      material.scaleNode = vec2(drawn, drawn.mul(squash)).mul(shown)
      material.rotationNode = time.mul(spec.shape === 'leaf' ? 4 : pickB.sub(0.5).mul(3)).add(pick.mul(50))
      cover = diameter.div(drawn).pow(2)
    }
    const shape = Fn(() => {
      const p = uv().sub(0.5).mul(2)
      if (spec.shape === 'streak') {
        return smoothstep(1, 0.1, p.x.abs()).mul(smoothstep(1, 0.25, p.y.abs()))
      }
      if (spec.shape === 'leaf') return smoothstep(1, 0.7, length(p))
      // Soft all the way to the middle: a flake has no edge.
      return pow(saturate(float(1).sub(length(p))), 1.6)
    })()
    // Nothing right in front of the lens, and no popping at the edge of the box.
    const range = smoothstep(spec.near[0], spec.near[1], distance).mul(
      smoothstep(spec.box * 0.5, spec.box * 0.36, distance)
    )
    material.colorNode = vec3(spec.tint.r, spec.tint.g, spec.tint.b).mul(particleLight)
    material.opacityNode = shape
      .mul(range)
      .mul(cover.max(MIN_COVER))
      .mul(spec.shape === 'leaf' ? float(1) : sheet)
      // No two drops catch the same light.
      .mul(pickC.mul(0.6).add(0.4))
      .mul(spec.opacity)
    material.transparent = true
    material.blending = THREE.NormalBlending
    material.depthWrite = false
    material.fog = false
    // Not a surface: nothing for the lamp light, wet ground or snow to act on.
    material.mrtNode = mrt({ diffuseColor: vec4(0, 0, 0, 0), roadGlow: vec4(0, 0, 0, 0) })

    const sprite = new THREE.Sprite(material)
    sprite.name = spec.name
    sprite.count = spec.count
    sprite.frustumCulled = false
    sprite.renderOrder = 900
    sprite.raycast = () => {}
    sprite.userData.noFade = true
    sprite.visible = false
    object.add(sprite)
    return { sprite, material, box: spec.box, amount, velocity, drift }
  }

  // Three depths of each: a few large and close, many small and far. The far
  // ones are what makes the air itself look full of rain or snow.
  const drop = new THREE.Color(0.74, 0.8, 0.9)
  const white = new THREE.Color(0.95, 0.97, 1)
  const rain = [
    buildLayer({ name: 'Weather.rainNear', count: 9000, box: 36, shape: 'streak', size: 0.006, length: 0.7, opacity: 0.6, tint: drop, near: [3, 9] }),
    buildLayer({ name: 'Weather.rainMid', count: 16000, box: 110, shape: 'streak', size: 0.012, length: 1.7, opacity: 0.55, tint: drop, near: [9, 22] }),
    buildLayer({ name: 'Weather.rainFar', count: 20000, box: 380, shape: 'streak', size: 0.035, length: 4.2, opacity: 0.4, tint: drop, near: [30, 70] })
  ]
  const snow = [
    buildLayer({ name: 'Weather.snowNear', count: 3500, box: 24, shape: 'flake', size: 0.03, opacity: 0.85, tint: white, near: [0.4, 1.4], flutter: 0.22 }),
    buildLayer({ name: 'Weather.snowMid', count: 12000, box: 80, shape: 'flake', size: 0.055, opacity: 0.8, tint: white, near: [6, 14], flutter: 0.4 }),
    buildLayer({ name: 'Weather.snowFar', count: 22000, box: 300, shape: 'flake', size: 0.14, opacity: 0.6, tint: white, near: [25, 60], flutter: 0.7 })
  ]
  const leaves = buildLayer({
    name: 'Weather.leaves', count: 1800, box: 80, shape: 'leaf',
    size: 0.16, opacity: 0.95, tint: new THREE.Color(0.62, 0.42, 0.13), near: [0.6, 2.5], flutter: 0.9
  })
  const layers = [...rain, ...snow, leaves]

  const advance = (layer: ParticleLayer, shown: number, velocity: THREE.Vector3, dt: number) => {
    layer.sprite.visible = shown > 0.002
    layer.amount.value = shown
    if (!layer.sprite.visible) return
    ;(layer.velocity.value as THREE.Vector3).copy(velocity)
    const drift = layer.drift.value as THREE.Vector3
    drift.addScaledVector(velocity, dt)
    // Only the place within the box matters: keep the numbers small. A point
    // moves at a whole number of eighths of this, so it wraps without a jump
    // when this wraps at eight boxes.
    const wrap = layer.box * SPEED_UNIT
    drift.set(drift.x % wrap, drift.y % wrap, drift.z % wrap)
  }

  // --- Mist ------------------------------------------------------------------
  const surfaceAt = (depth: ShaderNode) => {
    const d = depth.r
    const isSurface = options.reversedDepth ? d.greaterThan(1e-7) : d.lessThan(1 - 1e-7)
    const viewPosition = getViewPosition(screenUV, d, projectionInverse)
    const world = cameraWorld.mul(vec4(viewPosition, 1)).xyz
    return { isSurface, viewPosition, world }
  }

  const handle: WeatherHandle = {
    object,
    get kind() {
      return kind
    },
    set kind(value: WeatherKind) {
      if (!(value in WEATHER)) return
      kind = value
      moving = true
    },
    get amounts() {
      return amounts
    },
    get active() {
      return moving || kind !== 'clear'
    },
    applySurface(color, depth, diffuse, lamps) {
      return ground.apply(color, depth, diffuse, lamps)
    },
    applyMist(color, depth) {
      return Fn(() => {
        const scene = color.toVar()
        const { isSurface, viewPosition, world } = surfaceAt(depth)
        const distance = length(viewPosition)
        // Thick on the valley floor, thinning with height: the view from above
        // looks down on it, the view from inside is closed in.
        const height = isSurface.select(world.y.add(eye.y).mul(0.5), eye.y)
        const thin = exp(max(height.sub(MIST_BASE_HEIGHT), 0).mul(mistFalloff).negate())
        const hidden = float(1).sub(exp(distance.mul(mist).mul(thin).negate()))
        const ceiling = skyMist.mul(0.3).add(0.7)
        const amount = isSurface.select(hidden.min(ceiling), skyMist.mul(thin.mul(0.6).add(0.4)))
        return vec4(mix(scene.rgb, mistColor, amount), scene.a)
      })()
    },
    update(dt, camera, daylight, heightPx) {
      const step = Math.min(Math.max(dt, 0), 0.25)
      time.value = (time.value as number) + step
      if (moving) {
        const target = WEATHER[kind]
        let far = 0
        for (const key of Object.keys(amounts) as Array<keyof WeatherAmounts>) {
          const seconds = SLOW_EASE_SECONDS[key] ?? EASE_SECONDS
          const share = 1 - Math.exp((-step * 3) / seconds)
          amounts[key] += (target[key] - amounts[key]) * share
          const scale = Math.max(Math.abs(target[key]), Math.abs(CLEAR[key]), 1e-6)
          far = Math.max(far, Math.abs(target[key] - amounts[key]) / scale)
        }
        if (far < 0.004) {
          Object.assign(amounts, target)
          moving = false
        }
      }

      ;(cameraWorld.value as THREE.Matrix4).copy(camera.matrixWorld)
      ;(projectionInverse.value as THREE.Matrix4).copy(camera.projectionMatrixInverse)
      ;(eye.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld)
      pixelAngle.value =
        (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / Math.max(heightPx, 1)

      weatherState.wet.value = amounts.wet
      weatherState.snowCover.value = amounts.snowCover
      weatherState.rain.value = amounts.rain
      weatherState.wind.value = amounts.wind
      mist.value = amounts.mist
      skyMist.value = amounts.skyMist
      mistFalloff.value = amounts.mistFalloff
      const lit = THREE.MathUtils.clamp(daylight, 0, 1)
      ;(mistColor.value as THREE.Color)
        .copy(MIST_NIGHT_COLOR)
        .lerp(MIST_DAY_COLOR, lit)
        .multiplyScalar(amounts.mistLight)
      // Rain and snow are lit by the sky, which the mist colour already follows.
      ;(particleLight.value as THREE.Color)
        .copy(MIST_NIGHT_COLOR)
        .lerp(MIST_DAY_COLOR, lit)
        .multiplyScalar(PARTICLE_LIGHT)

      const blowing = weatherState.windDirection.value as THREE.Vector3
      windVector.copy(blowing).multiplyScalar(amounts.wind * GALE_SPEED)
      const fall = new THREE.Vector3()
      fall.set(windVector.x, -RAIN_SPEED, windVector.z)
      for (const layer of rain) advance(layer, amounts.rain, fall, step)
      fall.set(windVector.x * 0.6, -SNOW_SPEED, windVector.z * 0.6)
      for (const layer of snow) advance(layer, amounts.snow, fall, step)
      advance(leaves, amounts.debris, fall.set(windVector.x * 0.8, -0.7, windVector.z * 0.8), step)
    },
    settle() {
      Object.assign(amounts, WEATHER[kind])
      moving = true
    },
    dispose() {
      for (const layer of layers) layer.material.dispose()
      object.removeFromParent()
    }
  }
  return handle
}
