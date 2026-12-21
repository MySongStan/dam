import * as THREE from 'three/webgpu'
import {
  Fn,
  atan,
  cameraFar,
  cameraNear,
  cameraPosition,
  cameraViewMatrix,
  cos,
  exp,
  float,
  floor,
  fract,
  instancedBufferAttribute,
  length,
  logarithmicDepthToViewZ,
  max,
  modelWorldMatrix,
  mrt,
  perspectiveDepthToViewZ,
  positionView,
  pow,
  saturate,
  screenUV,
  sin,
  smoothstep,
  sqrt,
  step,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
  viewportDepthTexture
} from 'three/tsl'
import {
  SPILLWAY_GRAVITY,
  SPILLWAY_JET_ANGLE,
  SPILLWAY_JET_SLOWEST,
  SPILLWAY_SPEED_LIP,
  spillwaySpeed,
  type SpillwayLayout,
  type SpillwayState
} from './SpillwayLayout'
import { weatherState } from './WeatherState'

/**
 * The water of a discharging spillway that is in the air: the mist that rises
 * where the jet lands, the drops thrown up there, the drops and fine spray the
 * jet sheds on its way, and a low haze over the fast water in the chute.
 *
 * Everything is a sprite whose place is worked out in the vertex stage from
 * `state.time` and a few random numbers of its own: nothing is simulated or
 * uploaded per frame. A sprite lives for a few seconds and starts again; each
 * time round it takes new random numbers, so no path is seen twice.
 *
 * Positions are relative to the middle of the lip, where `object` sits.
 */

// --- How many ----------------------------------------------------------------
/** Puffs of mist in the plume over the landing. These are large: the count is what overdraw costs. */
const PLUME_COUNT = 300
/** Drops thrown up where the jet lands. */
const IMPACT_COUNT = 900
/** Drops shed by the jet in flight. */
const JET_DROP_COUNT = 700
/** Puffs of fine mist around the jet in flight. */
const JET_MIST_COUNT = 140
/** Puffs of haze over the chute. */
const CHUTE_COUNT = 300

// --- Light and lens ----------------------------------------------------------
/** Share of `state.light` that mist sends back (its colour: a hair blue). */
const MIST_ALBEDO = new THREE.Color(0.76, 0.78, 0.8)
/** Share of `state.light` that a drop sends back. */
const DROP_ALBEDO = new THREE.Color(0.93, 0.95, 0.97)
/** Metres from the lens at which a sprite is gone, and at which it is whole (the near plane is at 10 m). */
const NEAR_FADE_FROM = 12
const NEAR_FADE_TO = 20
/** A puff of mist is whole this share of its own size further out than that. */
const NEAR_FADE_SIZE = 0.5
/** Reads the scene's depth to fade mist where it meets ground and water (costs one copy of the depth buffer a frame). */
const SOFT_DEPTH = true
/** Depth, as a share of a puff's size, over which it fades into what is behind it. */
const MIST_SOFT_DEPTH = 0.3

// --- Mist in general ---------------------------------------------------------
/** Speed of the air that carries mist in a gale, m/s. */
const MIST_GALE_SPEED = 12
/** Speed at which mist drifts downstream when there is no wind, m/s. */
const MIST_CALM_DRIFT = 1.2
/** Seconds mist takes to pick up the speed of the air. */
const MIST_WIND_LAG = 2
/** How far the outline of a puff departs from a circle, 0 = round. */
const MIST_LUMP = 0.22
/** How fast a puff turns, radians a second at most. */
const MIST_SPIN = 0.25
/** How fast the density of a puff falls from its middle to its edge (larger = smaller, harder core). */
const MIST_FALLOFF = 1.5

// --- The jet -----------------------------------------------------------------
/** How much wider than the lip the jet is when it lands, as a share of the lip's width. */
const JET_SPREAD = 0.15
/** Thickness of the jet at full strength, metres (its top is the path `jetPosition` gives). */
const JET_THICKNESS = 1.6

// --- 1. Plume over the landing -----------------------------------------------
/** Seconds a puff lives, shortest and longest. */
const PLUME_LIFE_MIN = 6
const PLUME_LIFE_MAX = 10
/** Length along the river of the strip the puffs are born in, metres. */
const PLUME_SPAWN_LENGTH = 9
/** Height above the landing at which they are born, metres, up to. */
const PLUME_SPAWN_HEIGHT = 2
/** Speed they are thrown up with, m/s. */
const PLUME_THROW_UP_MIN = 5
const PLUME_THROW_UP_MAX = 11
/** Speed they are thrown downstream with, m/s. */
const PLUME_THROW_FORWARD_MIN = 1.5
const PLUME_THROW_FORWARD_MAX = 8
/** Speed outward of a puff born at the edge of the jet, and the random part on top, m/s. */
const PLUME_THROW_SIDE = 3
const PLUME_THROW_SIDE_RANDOM = 2
/** Seconds over which the throw is spent (the puff covers its speed times this). */
const PLUME_DRAG_SECONDS = 1.4
/** Speed at which a puff goes on rising afterwards, m/s. */
const PLUME_RISE_MIN = 0.8
const PLUME_RISE_MAX = 1.9
/** How far a puff strays from its path, metres for every second of its age. */
const PLUME_WANDER = 0.3
/** Diameter of a puff at birth, and at the end of its life, metres. */
const PLUME_SIZE_START = 4
const PLUME_SIZE_END_MIN = 14
const PLUME_SIZE_END_MAX = 22
/** Shape of the growth: 1 = steady, less = fast at first. */
const PLUME_GROW_POWER = 0.7
/** Opacity of the middle of a puff at birth. It thins as the puff grows. */
const PLUME_OPACITY = 0.75
/** How fast it thins as it grows: opacity goes with (birth size / size) to this power. */
const PLUME_THIN_POWER = 1.2
/** Shape of the fade over its life: larger = gone sooner. */
const PLUME_FADE_POWER = 1.2
/** Throw, rise and size of the plume of a jet that is only starting, as a share of the full ones. */
const PLUME_WEAKEST = 0.4

// --- 2. Drops thrown up at the landing ----------------------------------------
/** Seconds a drop is seen. */
const IMPACT_LIFE_MIN = 1
const IMPACT_LIFE_MAX = 2.2
/** Length along the river of the strip they leave from, metres. */
const IMPACT_LENGTH = 8
/** Height they reach, metres; most stay near the lower figure. */
const IMPACT_HEIGHT_MIN = 3
const IMPACT_HEIGHT_MAX = 15
/** Speed downstream, m/s (a few go back upstream). */
const IMPACT_FORWARD_MIN = -2
const IMPACT_FORWARD_MAX = 11
/** Speed outward of a drop from the edge of the jet, and the random part on top, m/s. */
const IMPACT_SIDE = 4
const IMPACT_SIDE_RANDOM = 3
/** Diameter of a drop or a clot, metres; most are near the smaller. */
const IMPACT_SIZE_MIN = 0.15
const IMPACT_SIZE_MAX = 0.6
const IMPACT_OPACITY = 0.8
/** The spray comes in bursts: opacity of the drops between two bursts, as a share. */
const IMPACT_LULL = 0.4

// --- 3. Spray off the jet -----------------------------------------------------
/** Seconds a drop is seen after it leaves the jet. */
const JET_DROP_LIFE_MIN = 0.6
const JET_DROP_LIFE_MAX = 1.4
/** Share of the flight after which the jet starts to shed. */
const JET_SHED_FROM = 0.06
/** Share of the drops that come off the two edges; the rest come off the underside. */
const JET_EDGE_SHARE = 0.6
/** Share of the jet's forward speed a drop keeps. */
const JET_DROP_KEEP_MIN = 0.7
const JET_DROP_KEEP_MAX = 0.95
/** Speed at which a drop leaves the jet downward, m/s. */
const JET_DROP_DOWN_MIN = 0.5
const JET_DROP_DOWN_MAX = 3.5
/** Speed at which a drop from an edge leaves the jet sideways, m/s. */
const JET_DROP_SIDE_MIN = 0.5
const JET_DROP_SIDE_MAX = 3.5
/** Diameter of a drop, metres. */
const JET_DROP_SIZE_MIN = 0.12
const JET_DROP_SIZE_MAX = 0.45
const JET_DROP_OPACITY = 0.7
/** Seconds a puff of fine mist around the jet lives. */
const JET_MIST_LIFE_MIN = 1.6
const JET_MIST_LIFE_MAX = 3.2
/** Share of the jet's speed the mist starts with, and the seconds over which it loses it. */
const JET_MIST_KEEP = 0.4
const JET_MIST_DRAG_SECONDS = 0.7
/** Height of the band around the jet the mist is born in, metres. */
const JET_MIST_BAND = 3
/** Speed at which it sinks, m/s. */
const JET_MIST_SINK = 0.6
/** Diameter at birth and at the end, metres. */
const JET_MIST_SIZE_START = 1.5
const JET_MIST_SIZE_END_MIN = 4
const JET_MIST_SIZE_END_MAX = 7
/** Opacity of the middle of a puff at birth. */
const JET_MIST_OPACITY = 0.16

// --- 4. Haze over the chute ---------------------------------------------------
/** Share of the chute's length, from the portal, at which the haze starts. */
const CHUTE_FROM = 0.5
/** How much the haze gathers toward the lip: 1 = even, less = more at the lip. */
const CHUTE_GATHER = 0.6
/** Seconds a puff lives. */
const CHUTE_LIFE_MIN = 1.6
const CHUTE_LIFE_MAX = 3
/** Share of the water's speed the haze moves at. */
const CHUTE_KEEP = 0.35
/** Metres past the lip a puff may be carried, straight on. */
const CHUTE_PAST_LIP = 10
/** Height above the water at birth, metres, up to; and speed of rising, m/s. */
const CHUTE_HEIGHT = 0.8
const CHUTE_RISE = 0.9
/** Speed at which a gale pushes it aside, m/s. */
const CHUTE_GALE_SPEED = 4
/** Diameter at birth and at the end, metres. */
const CHUTE_SIZE_START = 2
const CHUTE_SIZE_END = 6
/** Opacity of the middle of a puff at birth. */
const CHUTE_OPACITY = 0.2
/** Discharge at which the haze starts to show, and at which it is whole. */
const CHUTE_DISCHARGE_START = 0.45
const CHUTE_DISCHARGE_FULL = 0.95
/** Metres behind the surge of an opening gate over which the haze comes in. */
const CHUTE_FRONT_SOFT = 12

// --- Drops in general ---------------------------------------------------------
/** A drop is drawn as a streak this many seconds of its travel long. */
const DROP_STREAK_SECONDS = 0.03
/** A drop smaller than this many pixels is drawn that large and fainter instead. */
const DROP_MIN_PIXELS = 1.3
/** … but never fainter than this share. */
const DROP_MIN_COVER = 0.08

/** Sprites turn up as `jet` (or the discharge) passes their own threshold, over this much of it. */
const ARRIVE_SPAN = 0.15
/** A sprite fainter than this is not drawn at all. */
const HIDDEN_BELOW = 0.004

type ShaderNode = any // eslint-disable-line @typescript-eslint/no-explicit-any

export interface SpillwaySprayHandle {
  object: THREE.Object3D
  /** Once a frame. `heightPx` is the height of the picture in pixels. */
  update(dt: number, camera: THREE.PerspectiveCamera, heightPx: number): void
  dispose(): void
}

export function createSpillwaySpray(
  layout: SpillwayLayout,
  state: SpillwayState,
  options: { renderOrder: number; reversedDepth?: boolean; stencilBuffer?: boolean }
): SpillwaySprayHandle {
  const object = new THREE.Group()
  object.name = 'SpillwaySpray'
  object.position.copy(layout.lip.center)

  const time: ShaderNode = state.time
  const jet: ShaderNode = saturate(state.jet)
  const flight: ShaderNode = state.flight
  const light: ShaderNode = state.light
  /** Angle one pixel covers, radians. */
  const pixelAngle = uniform(0.001)

  const downstream: ShaderNode = vec3(layout.direction.x, 0, layout.direction.z)
  const across: ShaderNode = vec3(layout.across.x, 0, layout.across.z)
  /** A point `forward` metres downstream of the lip, `up` above it, `side` toward the right bank. */
  const place = (forward: ShaderNode, up: ShaderNode, side: ShaderNode): ShaderNode =>
    downstream.mul(forward).add(across.mul(side)).add(vec3(0, up, 0))
  const between = (low: number, high: number, share: ShaderNode): ShaderNode => share.mul(high - low).add(low)

  // --- The jet, as the shader sees it (the same path as `jetPosition`) --------
  const launch: ShaderNode = between(SPILLWAY_JET_SLOWEST, 1, jet).mul(SPILLWAY_SPEED_LIP)
  const launchForward: ShaderNode = launch.mul(Math.cos(SPILLWAY_JET_ANGLE))
  const launchUp: ShaderNode = launch.mul(Math.sin(SPILLWAY_JET_ANGLE))
  const jetForward = (seconds: ShaderNode): ShaderNode => launchForward.mul(seconds)
  const jetUp = (seconds: ShaderNode): ShaderNode =>
    launchUp.mul(seconds).sub(seconds.mul(seconds).mul(0.5 * SPILLWAY_GRAVITY))
  const jetFalling = (seconds: ShaderNode): ShaderNode => launchUp.sub(seconds.mul(SPILLWAY_GRAVITY))
  /** Where the jet meets the river. */
  const landForward: ShaderNode = jetForward(flight)
  const landUp: ShaderNode = jetUp(flight)
  const lipWidth = layout.lip.width
  const landWidth = lipWidth * (1 + JET_SPREAD)

  // --- The air ----------------------------------------------------------------
  /** Velocity of the air that carries the mist, m/s. */
  const air: ShaderNode = weatherState.windDirection
    .mul(weatherState.wind.mul(MIST_GALE_SPEED))
    .add(downstream.mul(MIST_CALM_DRIFT))
  /** How far the air has carried something that joined it `age` seconds ago. */
  const carried = (age: ShaderNode, lag: number): ShaderNode =>
    air.mul(age.sub(float(1).sub(exp(age.div(-lag))).mul(lag)))
  /** Metres covered in `age` seconds by something thrown at 1 m/s that the air stops within `seconds`. */
  const spent = (age: ShaderNode, seconds: number): ShaderNode =>
    float(1).sub(exp(age.div(-seconds))).mul(seconds)

  // --- Random numbers and lives -----------------------------------------------
  /** Four random numbers (0..1) for each of `count` sprites. */
  const randoms = (count: number): ShaderNode => {
    const values = new Float32Array(count * 4)
    for (let i = 0; i < values.length; i++) values[i] = Math.random()
    return instancedBufferAttribute(new THREE.InstancedBufferAttribute(values, 4))
  }
  /** Where a sprite that lives `life` seconds is in its life: 0 born → 1 gone, and which life this is. */
  const clock = (phase: ShaderNode, life: ShaderNode) => {
    const turn = time.div(life).add(phase)
    const share = fract(turn)
    return { share, age: share.mul(life), cycle: floor(turn) }
  }
  /** A new random number for every life, from one that stays. */
  const again = (value: ShaderNode, cycle: ShaderNode, stride: number): ShaderNode =>
    fract(value.add(cycle.mul(stride)))
  /** 0 → 1 as `amount` passes this sprite's own threshold, so that they turn up one by one. */
  const arrived = (pick: ShaderNode, amount: ShaderNode): ShaderNode =>
    smoothstep(pick, pick.add(ARRIVE_SPAN), amount.mul(1 + ARRIVE_SPAN))
  const fadeIn = (share: ShaderNode, over: number): ShaderNode => smoothstep(0, over, share)
  const nearFade = (distance: ShaderNode, size: ShaderNode): ShaderNode =>
    smoothstep(float(NEAR_FADE_FROM), size.mul(NEAR_FADE_SIZE).add(NEAR_FADE_TO), distance)
  const distanceTo = (centre: ShaderNode): ShaderNode =>
    length(modelWorldMatrix.mul(vec4(centre, 1)).xyz.sub(cameraPosition))

  // --- The scene behind the mist ----------------------------------------------
  // A copy of the depth buffer as it is when the first puff is drawn: one node
  // for all the layers, so that it is copied once. Its format must mirror what
  // the scene pass's render target picks (stencil buffer / reversed depth).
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
  /** View-space z of the scene (perspective, reversed or logarithmic depth buffer). */
  const depthSampleToViewZ = Fn(
    (
      [depth]: [ShaderNode],
      builder: { renderer: { logarithmicDepthBuffer?: boolean } }
    ) => {
      if (builder.renderer.logarithmicDepthBuffer === true) {
        return logarithmicDepthToViewZ(depth, cameraNear, cameraFar)
      }
      return perspectiveDepthToViewZ(depth, cameraNear, cameraFar)
    }
  )
  /** 0 where a sprite touches what is behind it → 1 with `metres` of air between them. */
  const clearOfScene = (metres: ShaderNode): ShaderNode =>
    saturate(positionView.z.sub(depthSampleToViewZ(sceneDepth.r)).div(metres))

  const materials: THREE.SpriteNodeMaterial[] = []
  let order = 0
  const addSprite = (name: string, count: number, material: THREE.SpriteNodeMaterial): THREE.Sprite => {
    material.name = name
    material.transparent = true
    material.blending = THREE.NormalBlending
    material.depthWrite = false
    material.depthTest = true
    material.fog = false
    // Not a surface: nothing for the lamp light, wet ground or snow to act on.
    material.mrtNode = mrt({ diffuseColor: vec4(0, 0, 0, 0) })
    materials.push(material)

    const sprite = new THREE.Sprite(material)
    sprite.name = name
    sprite.count = count
    sprite.frustumCulled = false
    // All the layers sit at the same point, so the sort cannot tell them
    // apart: they are drawn in the order they are made, mist first.
    sprite.renderOrder = options.renderOrder + order
    order += 0.1
    sprite.raycast = () => {}
    sprite.userData.noFade = true
    object.add(sprite)
    return sprite
  }

  /** A layer of soft, lumpy puffs. */
  const buildMist = (spec: {
    name: string
    count: number
    /** Middle of the puff, relative to the lip. */
    centre: ShaderNode
    /** Diameter, metres. */
    size: ShaderNode
    /** Opacity of its middle, before the lens and the scene take their share. */
    opacity: ShaderNode
    /** A random number of the puff's own, for its outline and its turning. */
    look: ShaderNode
  }): THREE.Sprite => {
    const distance = distanceTo(spec.centre)
    const opacity = spec.opacity.mul(nearFade(distance, spec.size))
    const lookB = fract(spec.look.mul(17.31))
    // To the fragment stage: opacity, depth to fade over, and two phases of the outline.
    const sent: ShaderNode = varying(
      vec4(opacity, spec.size.mul(MIST_SOFT_DEPTH), spec.look.mul(6.283), lookB.mul(6.283))
    )

    const material = new THREE.SpriteNodeMaterial()
    material.positionNode = spec.centre
    material.scaleNode = vec2(spec.size, spec.size).mul(step(HIDDEN_BELOW, opacity))
    material.rotationNode = spec.look.mul(6.283).add(time.mul(lookB.sub(0.5).mul(2 * MIST_SPIN)))
    const shape = Fn(() => {
      const p = uv().sub(0.5).mul(2)
      // Bent out of round, but still nothing at the edge of the quad.
      const bent = p.add(vec2(sin(p.y.mul(2.3).add(sent.z)), sin(p.x.mul(2.1).add(sent.w))).mul(MIST_LUMP))
      const body = pow(saturate(float(1).sub(length(bent))), MIST_FALLOFF)
      return body.mul(float(1).sub(smoothstep(0.75, 1, length(p))))
    })()
    material.colorNode = vec3(MIST_ALBEDO.r, MIST_ALBEDO.g, MIST_ALBEDO.b)
      .mul(light)
      // No two puffs are equally bright.
      .mul(fract(spec.look.mul(71.7)).mul(0.12).add(0.88))
    let alpha: ShaderNode = shape.mul(sent.x)
    if (SOFT_DEPTH) alpha = alpha.mul(clearOfScene(sent.y))
    material.opacityNode = alpha
    return addSprite(spec.name, spec.count, material)
  }

  /** A layer of drops, each drawn as a short streak along its path. */
  const buildDrops = (spec: {
    name: string
    count: number
    centre: ShaderNode
    /** Velocity, m/s, in world axes. */
    velocity: ShaderNode
    /** Diameter, metres. */
    size: ShaderNode
    opacity: ShaderNode
  }): THREE.Sprite => {
    const distance = distanceTo(spec.centre)
    const view = cameraViewMatrix.mul(vec4(spec.velocity, 0)).xyz
    const long = spec.size.add(length(view.xy).mul(DROP_STREAK_SECONDS))
    // Far away a drop is smaller than a pixel: drawn a pixel wide and fainter instead.
    const pixel = distance.mul(pixelAngle).mul(DROP_MIN_PIXELS)
    const drawnWide = max(spec.size, pixel)
    const drawnLong = max(long, pixel)
    const cover = spec.size.div(drawnWide).mul(long.div(drawnLong)).max(DROP_MIN_COVER)
    const opacity = spec.opacity.mul(cover).mul(nearFade(distance, float(0)))
    const sent: ShaderNode = varying(opacity)

    const material = new THREE.SpriteNodeMaterial()
    material.positionNode = spec.centre
    material.scaleNode = vec2(drawnWide, drawnLong).mul(step(HIDDEN_BELOW, opacity))
    // The quad's own up, turned to where the drop is going on the screen.
    material.rotationNode = atan(view.x.negate(), view.y)
    const shape = Fn(() => float(1).sub(smoothstep(0.25, 1, length(uv().sub(0.5).mul(2)))))()
    material.colorNode = vec3(DROP_ALBEDO.r, DROP_ALBEDO.g, DROP_ALBEDO.b).mul(light)
    material.opacityNode = shape.mul(sent)
    return addSprite(spec.name, spec.count, material)
  }

  // --- 4. Haze over the chute (drawn first: it is the lowest) ------------------
  const buildChute = (): THREE.Sprite | null => {
    const chute = layout.chute
    if (chute.length < 2) return null
    const lipAlong = layout.lip.along
    const left = new THREE.Vector3()
    const right = new THREE.Vector3()
    /** A point on the water `along` metres from the portal, `share` of the way from the left bank; straight on past the lip. */
    const chutePoint = (along: number, share: number, out: THREE.Vector3) => {
      let i = 1
      while (i < chute.length - 1 && chute[i].along < along) i++
      const a = chute[i - 1]
      const b = chute[i]
      const t = (along - a.along) / Math.max(b.along - a.along, 1e-6)
      left.lerpVectors(a.left, b.left, t)
      right.lerpVectors(a.right, b.right, t)
      return out.lerpVectors(left, right, share).sub(layout.lip.center)
    }
    // A puff travels from `from` to `to` in its life; the fourth number of
    // each is how far down the channel that is, for the surge of an opening gate.
    const from = new Float32Array(CHUTE_COUNT * 4)
    const to = new Float32Array(CHUTE_COUNT * 4)
    const seeds = new Float32Array(CHUTE_COUNT * 4)
    const point = new THREE.Vector3()
    for (let i = 0; i < CHUTE_COUNT; i++) {
      const life = THREE.MathUtils.lerp(CHUTE_LIFE_MIN, CHUTE_LIFE_MAX, Math.random())
      const start = lipAlong * THREE.MathUtils.lerp(CHUTE_FROM, 1, Math.pow(Math.random(), CHUTE_GATHER))
      const end = Math.min(start + spillwaySpeed(layout, start) * CHUTE_KEEP * life, lipAlong + CHUTE_PAST_LIP)
      const share = THREE.MathUtils.lerp(0.06, 0.94, Math.random())
      chutePoint(start, share, point).toArray(from, i * 4)
      from[i * 4 + 3] = start
      chutePoint(end, share, point).toArray(to, i * 4)
      to[i * 4 + 3] = end
      seeds.set([Math.random(), life, Math.random(), Math.random()], i * 4)
    }
    const startAt: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(from, 4))
    const endAt: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(to, 4))
    const seed: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(seeds, 4))

    const { share, age, cycle } = clock(seed.x, seed.y)
    const height = again(seed.w, cycle, 0.618).mul(CHUTE_HEIGHT).add(age.mul(CHUTE_RISE))
    const pushed = weatherState.windDirection.mul(weatherState.wind.mul(CHUTE_GALE_SPEED)).mul(age)
    const path = startAt.add(endAt.sub(startAt).mul(share))
    const centre = path.xyz.add(vec3(0, height, 0)).add(pushed)
    const size = between(CHUTE_SIZE_START, CHUTE_SIZE_END, pow(share, 0.7))
    // Only fast, deep water throws up a haze, and only where the surge has arrived.
    const running = smoothstep(CHUTE_DISCHARGE_START, CHUTE_DISCHARGE_FULL, state.discharge)
    const reached = smoothstep(path.w, path.w.add(CHUTE_FRONT_SOFT), state.front)
    const opacity = fadeIn(share, 0.12)
      .mul(pow(float(1).sub(share), 1.2))
      .mul(arrived(seed.z, running))
      .mul(reached)
      .mul(again(seed.z, cycle, 0.755).mul(0.5).add(0.5))
      .mul(CHUTE_OPACITY)
    return buildMist({ name: 'SpillwaySpray.chute', count: CHUTE_COUNT, centre, size, opacity, look: seed.w })
  }

  // --- 3b. Fine mist around the jet --------------------------------------------
  const buildJetMist = (): THREE.Sprite => {
    const a = randoms(JET_MIST_COUNT)
    const b = randoms(JET_MIST_COUNT)
    const life = between(JET_MIST_LIFE_MIN, JET_MIST_LIFE_MAX, a.y)
    const { share, age, cycle } = clock(a.x, life)
    // Where along its flight the jet let go of this puff.
    const shed = again(a.w, cycle, 0.618).mul(flight)
    const side = again(b.x, cycle, 0.755).sub(0.5).mul(landWidth)
    const band = again(b.y, cycle, 0.57).sub(0.6).mul(JET_MIST_BAND)
    const carry = spent(age, JET_MIST_DRAG_SECONDS).mul(JET_MIST_KEEP)
    const centre = place(
      jetForward(shed).add(launchForward.mul(carry)),
      jetUp(shed).add(band).add(jetFalling(shed).mul(carry)).sub(age.mul(JET_MIST_SINK)),
      side
    ).add(carried(age, MIST_WIND_LAG))
    const sizeEnd = between(JET_MIST_SIZE_END_MIN, JET_MIST_SIZE_END_MAX, again(b.z, cycle, 0.382))
    const size = pow(share, 0.7).mul(sizeEnd.sub(JET_MIST_SIZE_START)).add(JET_MIST_SIZE_START)
    const opacity = fadeIn(share, 0.1)
      .mul(pow(float(1).sub(share), 1.3))
      .mul(float(JET_MIST_SIZE_START).div(size).pow(0.7))
      .mul(arrived(a.z, jet))
      .mul(again(b.w, cycle, 0.236).mul(0.5).add(0.5))
      .mul(JET_MIST_OPACITY)
    return buildMist({ name: 'SpillwaySpray.jetMist', count: JET_MIST_COUNT, centre, size, opacity, look: b.w })
  }

  // --- 1. The plume over the landing -------------------------------------------
  const buildPlume = (): THREE.Sprite => {
    const a = randoms(PLUME_COUNT)
    const b = randoms(PLUME_COUNT)
    const life = between(PLUME_LIFE_MIN, PLUME_LIFE_MAX, a.y)
    const { share, age, cycle } = clock(a.x, life)
    /** Where across the jet it is born: −0.5 left edge → 0.5 right edge. */
    const side = again(a.w, cycle, 0.618).sub(0.5)
    const lengthwise = again(b.x, cycle, 0.755).sub(0.5)
    const pickUp = again(b.y, cycle, 0.57)
    const pickForward = again(b.z, cycle, 0.382)
    const pickSide = again(b.w, cycle, 0.236).sub(0.5)
    const pickRise = fract(pickUp.mul(17.31))
    const pickSize = fract(pickForward.mul(71.7))
    const pickLight = fract(pickSide.add(0.5).mul(31.7))
    // A weak jet throws up a low, small plume.
    const strength = between(PLUME_WEAKEST, 1, jet)

    const born = place(
      landForward.add(lengthwise.mul(PLUME_SPAWN_LENGTH)),
      landUp.add(pickLight.mul(PLUME_SPAWN_HEIGHT)),
      side.mul(landWidth)
    )
    // Thrown up, forward and outward; the air stops that within a few metres …
    const reach = spent(age, PLUME_DRAG_SECONDS).mul(strength)
    const thrown = place(
      between(PLUME_THROW_FORWARD_MIN, PLUME_THROW_FORWARD_MAX, pickForward).mul(reach),
      between(PLUME_THROW_UP_MIN, PLUME_THROW_UP_MAX, pickUp).mul(reach),
      side.mul(2 * PLUME_THROW_SIDE).add(pickSide.mul(2 * PLUME_THROW_SIDE_RANDOM)).mul(reach)
    )
    // … after which the puff goes on rising, and leaves with the wind.
    const rise = between(PLUME_RISE_MIN, PLUME_RISE_MAX, pickRise).mul(strength).mul(age)
    const wanderX: ShaderNode = sin(age.mul(0.9).add(pickRise.mul(40)))
    const wanderY: ShaderNode = sin(age.mul(0.7).add(pickSize.mul(23))).mul(0.5)
    const wanderZ: ShaderNode = cos(age.mul(0.8).add(pickLight.mul(31)))
    const wander = vec3(wanderX, wanderY, wanderZ).mul(age.mul(PLUME_WANDER))
    const centre = born
      .add(thrown)
      .add(vec3(0, rise, 0))
      .add(carried(age, MIST_WIND_LAG))
      .add(wander)

    const sizeEnd = between(PLUME_SIZE_END_MIN, PLUME_SIZE_END_MAX, pickSize)
    const size = pow(share, PLUME_GROW_POWER)
      .mul(sizeEnd.sub(PLUME_SIZE_START))
      .add(PLUME_SIZE_START)
      .mul(between(0.6, 1, strength))
    const opacity = fadeIn(share, 0.05)
      .mul(pow(float(1).sub(share), PLUME_FADE_POWER))
      // The same water in a larger puff: thinner.
      .mul(pow(float(PLUME_SIZE_START).div(size).min(1), PLUME_THIN_POWER))
      .mul(arrived(a.z, jet))
      .mul(pickLight.mul(0.4).add(0.6))
      .mul(PLUME_OPACITY)
    return buildMist({ name: 'SpillwaySpray.plume', count: PLUME_COUNT, centre, size, opacity, look: b.w })
  }

  // --- 3a. Drops shed by the jet ------------------------------------------------
  const buildJetDrops = (): THREE.Sprite => {
    const a = randoms(JET_DROP_COUNT)
    const b = randoms(JET_DROP_COUNT)
    const life = between(JET_DROP_LIFE_MIN, JET_DROP_LIFE_MAX, a.y)
    const { share, age, cycle } = clock(a.x, life)
    // Seconds after the lip at which the jet let go of this drop.
    const shedShare = between(JET_SHED_FROM, 1, again(a.w, cycle, 0.618))
    const shed = shedShare.mul(flight)
    const pickSide = again(b.x, cycle, 0.755)
    const pickDepth = again(b.y, cycle, 0.57)
    const pickKeep = again(b.z, cycle, 0.382)
    const pickKick = again(b.w, cycle, 0.236)
    const pickDown = fract(pickKeep.mul(17.31))
    const pickSize = fract(pickKick.mul(71.7))
    /** 1 for a drop off one of the two edges, 0 for one off the underside. */
    const edge = step(fract(pickDepth.mul(31.7)), JET_EDGE_SHARE)
    const toRight = step(0.5, pickSide).mul(2).sub(1)
    const width = shedShare.mul(JET_SPREAD).add(1).mul(lipWidth)
    const thick = jet.mul(JET_THICKNESS)
    // An edge drop leaves from the edge, anywhere in the jet's thickness; the
    // others from the underside, anywhere across.
    const sideAt = edge.mul(toRight.mul(0.5).sub(pickSide.sub(0.5))).add(pickSide.sub(0.5)).mul(width)
    const below = edge.mul(pickDepth.sub(1)).add(1).mul(thick).negate()
    // It keeps most of the jet's speed, and is pushed down and (off an edge) outward.
    const forward = launchForward.mul(between(JET_DROP_KEEP_MIN, JET_DROP_KEEP_MAX, pickKeep))
    const up = jetFalling(shed).sub(between(JET_DROP_DOWN_MIN, JET_DROP_DOWN_MAX, pickDown))
    const outward = edge
      .mul(toRight.mul(between(JET_DROP_SIDE_MIN, JET_DROP_SIDE_MAX, pickKick)).sub(pickKick.sub(0.5)))
      .add(pickKick.sub(0.5))
    const height = jetUp(shed)
      .add(below)
      .add(up.mul(age))
      .sub(age.mul(age).mul(0.5 * SPILLWAY_GRAVITY))
    const centre = place(jetForward(shed).add(forward.mul(age)), height, sideAt.add(outward.mul(age)))
    const velocity = place(forward, up.sub(age.mul(SPILLWAY_GRAVITY)), outward)
    const size = between(JET_DROP_SIZE_MIN, JET_DROP_SIZE_MAX, pickSize.mul(pickSize))
    const opacity = fadeIn(share, 0.08)
      .mul(float(1).sub(smoothstep(0.55, 1, share)))
      // Gone once it is down in the river.
      .mul(smoothstep(landUp.sub(1), landUp.add(0.5), height))
      .mul(arrived(a.z, jet))
      .mul(pickDown.mul(0.5).add(0.5))
      .mul(JET_DROP_OPACITY)
    return buildDrops({ name: 'SpillwaySpray.jetDrops', count: JET_DROP_COUNT, centre, velocity, size, opacity })
  }

  // --- 2. Drops thrown up where the jet lands ------------------------------------
  const buildImpact = (): THREE.Sprite => {
    const a = randoms(IMPACT_COUNT)
    const b = randoms(IMPACT_COUNT)
    const life = between(IMPACT_LIFE_MIN, IMPACT_LIFE_MAX, a.y)
    const { share, age, cycle } = clock(a.x, life)
    const side = again(a.w, cycle, 0.618).sub(0.5)
    const lengthwise = again(b.x, cycle, 0.755).sub(0.5)
    const pickUp = again(b.y, cycle, 0.57)
    const pickForward = again(b.z, cycle, 0.382)
    const pickSide = again(b.w, cycle, 0.236).sub(0.5)
    const pickSize = fract(pickUp.mul(17.31))
    const pickLight = fract(pickForward.mul(71.7))
    const strength = between(PLUME_WEAKEST, 1, jet)

    // Most drops stay low; the speed up is the one that reaches the height.
    const top = between(IMPACT_HEIGHT_MIN, IMPACT_HEIGHT_MAX, pickUp.mul(pickUp)).mul(strength)
    const up = sqrt(top.mul(2 * SPILLWAY_GRAVITY))
    const forward = between(IMPACT_FORWARD_MIN, IMPACT_FORWARD_MAX, pickForward).mul(strength)
    const outward = side.mul(2 * IMPACT_SIDE).add(pickSide.mul(2 * IMPACT_SIDE_RANDOM)).mul(strength)
    const height = up.mul(age).sub(age.mul(age).mul(0.5 * SPILLWAY_GRAVITY))
    const centre = place(
      landForward.add(lengthwise.mul(IMPACT_LENGTH)).add(forward.mul(age)),
      landUp.add(height),
      side.mul(landWidth).add(outward.mul(age))
    )
    const velocity = place(forward, up.sub(age.mul(SPILLWAY_GRAVITY)), outward)
    const size = between(IMPACT_SIZE_MIN, IMPACT_SIZE_MAX, pickSize.mul(pickSize).mul(pickSize))
    // The landing throws spray in bursts that run along it, not evenly.
    const thrownAt = time.sub(age)
    const burst = sin(thrownAt.mul(2.3).add(side.mul(7)))
      .mul(sin(thrownAt.mul(1.1).sub(side.mul(3))))
      .mul(0.5)
      .add(0.5)
    const opacity = fadeIn(share, 0.05)
      // The highest break up into mist before they are back down.
      .mul(float(1).sub(smoothstep(0.6, 1, share)))
      // Gone once it is back in the river.
      .mul(smoothstep(-0.6, 0.2, height))
      .mul(arrived(a.z, jet))
      .mul(between(IMPACT_LULL, 1, burst))
      .mul(pickLight.mul(0.4).add(0.6))
      .mul(IMPACT_OPACITY)
    return buildDrops({ name: 'SpillwaySpray.impact', count: IMPACT_COUNT, centre, velocity, size, opacity })
  }

  // Mist first, then the drops over it: in the thick of the plume the drops
  // would otherwise not be seen at all.
  const chuteHaze = buildChute()
  const jetSprites = [buildJetMist(), buildPlume(), buildJetDrops(), buildImpact()]

  return {
    object,
    update(_dt, camera, heightPx) {
      pixelAngle.value =
        (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / Math.max(camera.zoom, 1e-3) / Math.max(heightPx, 1)
      // Nothing to draw (and no copy of the depth buffer to take) while the gate is shut.
      const throwing = Number(state.jet.value) > 1e-3
      for (const sprite of jetSprites) sprite.visible = throwing
      if (chuteHaze) chuteHaze.visible = Number(state.discharge.value) > CHUTE_DISCHARGE_START
    },
    dispose() {
      for (const material of materials) material.dispose()
      sceneDepthTexture.dispose()
      object.removeFromParent()
    }
  }
}
