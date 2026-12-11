import * as THREE from 'three/webgpu'
import {
  Fn,
  atan,
  cameraPosition,
  cameraViewMatrix,
  cos,
  cross,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  fract,
  getViewPosition,
  instancedBufferAttribute,
  length,
  max,
  mix,
  mrt,
  mx_noise_float,
  normalize,
  pow,
  saturate,
  screenUV,
  sin,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
  vec4
} from 'three/tsl'

/**
 * Weather: clear, rain, snow, fog, wind.
 *
 * A weather is a set of amounts (how much cloud, how much sun gets through,
 * how thick the air is, how hard the wind blows, how wet or snowed-over the
 * ground is). Switching weather moves the amounts to the new set over a few
 * seconds. The scene reads them every frame and applies those that belong to
 * things it owns (clouds, sun, trees, water); the rest is drawn here:
 *
 * - rain, snow and wind-blown leaves: points in a box that travels with the camera;
 * - wet ground and lying snow: a screen pass over the finished scene, from
 *   its depth and its surface colours, so every surface gets them alike;
 * - mist: a second screen pass, after the clouds, so the sky mists over too.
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
    cloudLight: 0.42,
    sun: 0.16,
    sky: 0.8,
    mist: 1.3e-4,
    skyMist: 0.5,
    mistLight: 0.85,
    wind: 0.4,
    rain: 1,
    wet: 1,
    ripple: 1.9
  },
  snow: {
    ...CLEAR,
    overcast: 1,
    cloudLight: 0.6,
    sun: 0.16,
    sky: 0.8,
    mist: 2.2e-4,
    skyMist: 0.62,
    mistLight: 1.15,
    wind: 0.2,
    snow: 1,
    snowCover: 1,
    ripple: 0.8
  },
  fog: {
    ...CLEAR,
    overcast: 0.6,
    cloudLight: 0.75,
    sun: 0.3,
    sky: 0.8,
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
const SLOW_EASE_SECONDS: Partial<Record<keyof WeatherAmounts, number>> = { snowCover: 7, wet: 4 }

/** Height of the valley floor, where the mist is thickest. */
const MIST_BASE_HEIGHT = 2250
/** Radiance of mist on an overcast day, before the scene's exposure. */
const MIST_DAY_COLOR = new THREE.Color(0.118, 0.128, 0.142)
const MIST_NIGHT_COLOR = new THREE.Color(0.006, 0.008, 0.013)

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
  /** Wet ground and lying snow, over the lit scene. */
  applySurface: (color: ShaderNode, depth: ShaderNode, diffuse: ShaderNode) => ShaderNode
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
  const pixelAngle = uniform(0.001)
  const time = uniform(0)
  const wet = uniform(0)
  const snowCover = uniform(0)
  const mist = uniform(0)
  const skyMist = uniform(0)
  const mistFalloff = uniform(CLEAR.mistFalloff)
  const mistColor = uniform(new THREE.Color())
  const particleLight = uniform(new THREE.Color())
  const windVector = new THREE.Vector3()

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
  }): ParticleLayer => {
    const seeds = new Float32Array(spec.count * 4)
    for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random()
    const seed: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(seeds, 4))
    const amount = uniform(0)
    const velocity = uniform(new THREE.Vector3(0, -1, 0))
    const drift = uniform(new THREE.Vector3())
    const box = float(spec.box)

    // Every point keeps its place in a box that repeats through space; the
    // camera always sits in the middle of one copy of it.
    const flutter =
      spec.shape === 'streak'
        ? vec3(0, 0, 0)
        : vec3(
            sin(time.mul(1.3).add(seed.w.mul(40))),
            sin(time.mul(0.9).add(seed.w.mul(23))).mul(0.3),
            cos(time.mul(1.1).add(seed.w.mul(31)))
          ).mul(spec.shape === 'leaf' ? 0.9 : 0.3)
    const centre = fract(seed.xyz.add(drift.sub(cameraPosition).div(box)))
      .sub(0.5)
      .mul(box)
      .add(cameraPosition)
      .add(flutter)
    const distance = length(centre.sub(cameraPosition))
    const shown = seed.w.lessThan(amount).select(float(1), float(0))
    // A point narrower than a pixel is drawn a pixel wide and fainter instead.
    const pixel = distance.mul(pixelAngle)

    const material = new THREE.SpriteNodeMaterial()
    material.name = spec.name
    material.positionNode = centre
    let cover: ShaderNode
    if (spec.shape === 'streak') {
      const view = cameraViewMatrix.mul(vec4(velocity, 0)).xyz
      const across = length(view.xy).div(length(view).max(1e-4))
      const width = max(float(spec.size), pixel)
      material.scaleNode = vec2(width, max(float(spec.length ?? 1).mul(across), width)).mul(shown)
      material.rotationNode = atan(view.x.negate(), view.y)
      cover = float(spec.size).div(width)
    } else {
      const diameter = float(spec.size).mul(seed.w.mul(0.8).add(0.6))
      const drawn: ShaderNode = max(diameter, pixel.mul(1.5))
      material.scaleNode = (
        spec.shape === 'leaf' ? vec2(drawn, drawn.mul(0.55)) : vec2(drawn, drawn)
      ).mul(shown)
      if (spec.shape === 'leaf') material.rotationNode = time.mul(4).add(seed.w.mul(50))
      cover = diameter.div(drawn).pow(2)
    }
    const shape = Fn(() => {
      const p = uv().sub(0.5).mul(2)
      if (spec.shape === 'streak') {
        return smoothstep(1, 0.2, p.x.abs()).mul(smoothstep(1, 0.5, p.y.abs()))
      }
      return smoothstep(1, spec.shape === 'leaf' ? 0.7 : 0.25, length(p))
    })()
    // Nothing right in front of the lens, and no popping at the edge of the box.
    const range = (
      spec.shape === 'streak' ? smoothstep(4, 11, distance) : smoothstep(0.6, 2.5, distance)
    ).mul(
      smoothstep(spec.box * 0.5, spec.box * 0.36, distance)
    )
    material.colorNode = vec3(spec.tint.r, spec.tint.g, spec.tint.b).mul(particleLight)
    material.opacityNode = shape.mul(range).mul(cover.max(0.12)).mul(spec.opacity)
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

  const white = new THREE.Color(1, 1, 1)
  const rainNear = buildLayer({
    name: 'Weather.rainNear', count: 14000, box: 44, shape: 'streak',
    size: 0.008, length: 0.8, opacity: 0.4, tint: new THREE.Color(0.8, 0.86, 0.95)
  })
  const rainFar = buildLayer({
    name: 'Weather.rainFar', count: 16000, box: 200, shape: 'streak',
    size: 0.012, length: 2.2, opacity: 0.5, tint: new THREE.Color(0.8, 0.86, 0.95)
  })
  const snowNear = buildLayer({
    name: 'Weather.snowNear', count: 7000, box: 40, shape: 'flake',
    size: 0.05, opacity: 0.9, tint: white
  })
  const snowFar = buildLayer({
    name: 'Weather.snowFar', count: 9000, box: 200, shape: 'flake',
    size: 0.14, opacity: 0.6, tint: white
  })
  const leaves = buildLayer({
    name: 'Weather.leaves', count: 1800, box: 80, shape: 'leaf',
    size: 0.16, opacity: 0.95, tint: new THREE.Color(0.62, 0.42, 0.13)
  })
  const layers = [rainNear, rainFar, snowNear, snowFar, leaves]

  const advance = (layer: ParticleLayer, shown: number, velocity: THREE.Vector3, dt: number) => {
    layer.sprite.visible = shown > 0.002
    layer.amount.value = shown
    if (!layer.sprite.visible) return
    ;(layer.velocity.value as THREE.Vector3).copy(velocity)
    const drift = layer.drift.value as THREE.Vector3
    drift.addScaledVector(velocity, dt)
    // Only the place within the box matters: keep the numbers small.
    drift.set(drift.x % layer.box, drift.y % layer.box, drift.z % layer.box)
  }

  // --- Screen passes ---------------------------------------------------------
  const luma = vec3(0.2126, 0.7152, 0.0722)
  const surfaceAt = (depth: ShaderNode) => {
    const d = depth.r
    const isSurface = options.reversedDepth ? d.greaterThan(1e-7) : d.lessThan(1 - 1e-7)
    const viewPosition = getViewPosition(screenUV, d, projectionInverse)
    const world = cameraWorld.mul(vec4(viewPosition, 1)).xyz
    return { isSurface, viewPosition, world }
  }
  const eye = uniform(new THREE.Vector3())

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
    applySurface(color, depth, diffuse) {
      return Fn(() => {
        const scene = color.toVar()
        const { isSurface, world: worldNode } = surfaceAt(depth)
        const world = worldNode.toVar()
        // The way the surface faces, from how its position changes across the
        // screen: good enough to tell level ground from a slope.
        const facet = normalize(cross(dFdx(world), dFdy(world)))
        const toEye = normalize(eye.sub(world))
        const normal = facet.mul(dot(facet, toEye).greaterThan(0).select(float(1), float(-1)))
        const up = normal.y
        const albedo = diffuse.rgb
        // Water and the points of light have no surface colour: nothing lies on them.
        const solid = isSurface
          .select(float(1), float(0))
          .mul(smoothstep(0.012, 0.04, albedo.dot(luma)))

        // Snow lies where the ground is level enough, in patches at the edges.
        const patch = mx_noise_float(vec3(world.x.mul(0.07), world.z.mul(0.07), 0)).mul(0.14)
        const lying = smoothstep(0.42, 0.72, up.add(patch)).mul(snowCover).mul(solid)
        // The light that reached the surface, taken from how bright it came
        // out for the colour it has; snow under that light.
        const light = scene.rgb.dot(luma).div(max(albedo.dot(luma), 0.04)).clamp(0, 3.5)
        const snowed = vec3(0.8, 0.84, 0.9).mul(light)

        // Wet ground is darker and deeper in colour, and level wet ground
        // mirrors the sky when seen at a low angle.
        const soaked = wet.mul(solid)
        const grey = scene.rgb.dot(luma)
        const darkened = mix(vec3(grey), scene.rgb, 1.18).max(0).mul(mix(float(1), float(0.72), soaked))
        // Only near the camera, where the facing found above can be trusted.
        const glance = pow(saturate(float(1).sub(dot(normal, toEye))), 5)
        const sheen = mistColor
          .mul(glance)
          .mul(smoothstep(0.93, 0.995, up))
          .mul(smoothstep(700, 250, length(eye.sub(world))))
          .mul(soaked)
          .mul(0.3)

        const result = mix(mix(scene.rgb, darkened, soaked).add(sheen), snowed, lying)
        return vec4(result, scene.a)
      })()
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

      wet.value = amounts.wet
      snowCover.value = amounts.snowCover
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
        .multiplyScalar(3.6)

      // The wind blows down the valley, toward +x and a little toward +z.
      windVector.set(0.86, 0, 0.5).multiplyScalar(amounts.wind * 16)
      const fall = new THREE.Vector3()
      advance(rainNear, amounts.rain, fall.set(windVector.x, -11, windVector.z), step)
      advance(rainFar, amounts.rain, fall, step)
      advance(snowNear, amounts.snow, fall.set(windVector.x, -1.5, windVector.z), step)
      advance(snowFar, amounts.snow, fall, step)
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
