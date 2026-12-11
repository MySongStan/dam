import * as THREE from 'three/webgpu'
import {
  Fn,
  abs,
  dot,
  dFdy,
  dFdx,
  cross,
  cameraPosition,
  float,
  normalize,
  getViewPosition,
  instancedBufferAttribute,
  length,
  max,
  mix,
  mrt,
  pow,
  saturate,
  screenUV,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import { readSnowHold } from './RoadSurface'
import { weatherState } from './WeatherState'

/**
 * Artificial light after dark: street lamps along the roads, lamps on the dam
 * crest, floodlight on the dam face.
 *
 * Hundreds of real lights would have every material in the scene loop over
 * them. Here the light that reaches the ground is drawn once, from above, into
 * a map ("how much lamp light falls on this spot"), and a screen pass adds it:
 * for each pixel, where it is in the world, what the map holds there, times
 * the surface colour the scene pass wrote next to its picture. It costs the
 * same for one lamp or a thousand, and lights everything the scene draws,
 * trees included.
 *
 * What it leaves out: a lamp casts no shadow, and its light does not know
 * which way a surface faces.
 *
 * The glow drawn around a lamp is light in the air, not on the surface behind
 * it. So that a later pass can tell the two apart (`WeatherGround.ts` must not
 * turn a glow in front of a snowfield into white snow), the points of light
 * leave the brightness they add in the alpha of the picture: every surface
 * writes 1 there, and a glow adds its luminance on top.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
type ShaderNode = any

export interface NightLamp {
  /** World position of the light source. */
  position: THREE.Vector3
  /** Linear colour. */
  color: THREE.Color
  /** Light on the ground straight under it, as a share of full daylight on that ground. */
  intensity: number
  /** Metres from the lamp at which its light on the ground has faded out. */
  radius: number
  /** Whether the source itself is seen as a point of light. */
  visible: boolean
}

export interface NightLightsHandle {
  /** The points of light; add to the scene. */
  readonly object: THREE.Object3D
  readonly lampCount: number
  /**
   * Picture with the lamp light added. `color`, `depth` and `diffuse` are the
   * scene pass's picture, depth and surface-colour textures.
   */
  apply: (color: ShaderNode, depth: ShaderNode, diffuse: ShaderNode) => ShaderNode
  /**
   * The lamp light that falls on a place in the world (vec3), before the
   * colour of what it falls on; black by day. For a pass that puts something
   * of its own colour on the ground (lying snow) and has to light it.
   */
  light: (world: ShaderNode) => ShaderNode
  /** Light off a surface (vec3) eased toward the ceiling lamp light is held under. */
  ease: (lit: ShaderNode) => ShaderNode
  /** Replaces all lamps. */
  setLamps: (lamps: NightLamp[]) => void
  /** How far the lamps are switched on, 0 (day) to 1 (night). */
  setOn: (amount: number) => void
  enabled: boolean
  /** Multiplier on all lamp light. */
  intensity: number
  /**
   * Light of the moon and the night sky on every surface, as radiance on a
   * white surface that faces the moon; black by day.
   */
  setAmbient: (color: THREE.Color) => void
  /** Call once a frame with the camera the scene is drawn with. */
  update: (camera: THREE.Camera) => void
  dispose: () => void
}

/**
 * A surface this far above or below the lamps that light a spot gets their
 * full light; twice as far it gets none. Keeps a lamp on a road cut into a
 * slope from lighting the valley floor under it.
 */
const HEIGHT_REACH = 45
/**
 * Lamp light on a surface approaches 1 / LIGHT_KNEE (in scene radiance) and
 * never passes it.
 */
const LIGHT_KNEE = 28
/** Smallest size of a point of light on screen, as a share of its distance. */
const POINT_MIN_ANGLE = 0.0026
/** Size of a point of light up close, metres. */
const POINT_SIZE = 4.2
/** How much wider the glow around a lamp is in rain, snow or fog. */
const POINT_MIST_SPREAD = 2.4
/** Share of the night's ambient light that depends on which way a surface faces the moon. */
const MOON_SHAPING = 0.45
/** How much of a surface's colour is lost by moonlight. */
const MOON_GREYING = 0.6
const LUMA = vec3(0.2126, 0.7152, 0.0722)

function blankField(): THREE.DataTexture {
  const map = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType)
  map.needsUpdate = true
  return map
}

/**
 * Points spread evenly over the surfaces of `meshes`: the surfaces are cut
 * into square cells of `cell` metres, seen from above, and each cell that
 * holds some surface gives one point, at the middle of what it holds.
 * `accept` can leave out parts of the surface by world height.
 */
export function spreadPointsOver(
  meshes: THREE.Mesh[],
  cell: number,
  accept?: (y: number) => boolean
): THREE.Vector3[] {
  const cells = new Map<string, { x: number; y: number; z: number; n: number }>()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const p = new THREE.Vector3()
  // A triangle is sampled along its edges, finely enough that a long thin
  // one (a straight stretch of road) leaves no cell empty.
  const step = Math.max(cell / 4, 1)
  const put = (point: THREE.Vector3) => {
    if (accept && !accept(point.y)) return
    const key = `${Math.floor(point.x / cell)},${Math.floor(point.z / cell)}`
    const entry = cells.get(key)
    if (entry) {
      entry.x += point.x
      entry.y += point.y
      entry.z += point.z
      entry.n++
    } else {
      cells.set(key, { x: point.x, y: point.y, z: point.z, n: 1 })
    }
  }
  const edge = (from: THREE.Vector3, to: THREE.Vector3) => {
    const count = Math.max(Math.ceil(from.distanceTo(to) / step), 1)
    for (let i = 0; i <= count; i++) put(p.lerpVectors(from, to, i / count))
  }
  for (const mesh of meshes) {
    const position = mesh.geometry?.getAttribute('position')
    if (!position) continue
    mesh.updateWorldMatrix(true, false)
    const index = mesh.geometry.getIndex()
    const count = index ? index.count : position.count
    for (let i = 0; i + 2 < count; i += 3) {
      a.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld)
      b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1).applyMatrix4(mesh.matrixWorld)
      c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2).applyMatrix4(mesh.matrixWorld)
      edge(a, b)
      edge(b, c)
      edge(c, a)
    }
  }
  const points: THREE.Vector3[] = []
  for (const entry of cells.values()) {
    // A cell the surface only clips would put a point at its very edge.
    if (entry.n < 4) continue
    points.push(new THREE.Vector3(entry.x / entry.n, entry.y / entry.n, entry.z / entry.n))
  }
  return points
}

export function createNightLights(): NightLightsHandle {
  let field: THREE.DataTexture = blankField()
  const fieldMap = texture(field)
  const fieldMin = uniform(new THREE.Vector2(0, 0))
  const fieldSize = uniform(new THREE.Vector2(1, 1))
  /** World height the field's heights are measured from. */
  const fieldBase = uniform(0)
  const ambient = uniform(new THREE.Color(0, 0, 0))
  const eye = uniform(new THREE.Vector3())
  const on = uniform(0)
  const strength = uniform(1)
  // The screen pass is drawn with a camera of its own, so the scene camera's
  // matrices are passed in by hand.
  const cameraWorld = uniform(new THREE.Matrix4())
  const projectionInverse = uniform(new THREE.Matrix4())

  let enabled = true
  let switchedOn = 0
  let intensity = 1
  const applySwitch = () => {
    on.value = enabled ? switchedOn : 0
    strength.value = intensity
    object.visible = enabled && switchedOn > 0.001 && lampCount > 0
  }

  // --- The points of light --------------------------------------------------
  const object = new THREE.Group()
  object.name = 'NightLights'
  let sprite: THREE.Sprite | null = null
  let spriteMaterial: THREE.SpriteNodeMaterial | null = null
  let lampCount = 0

  const buildPoints = (lamps: NightLamp[]) => {
    if (sprite) {
      object.remove(sprite)
      spriteMaterial?.dispose()
      sprite = null
      spriteMaterial = null
    }
    const seen = lamps.filter((lamp) => lamp.visible)
    if (seen.length === 0) return
    const positions = new Float32Array(seen.length * 3)
    const colors = new Float32Array(seen.length * 3)
    seen.forEach((lamp, i) => {
      lamp.position.toArray(positions, i * 3)
      lamp.color.toArray(colors, i * 3)
    })
    const place: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(positions, 3))
    const tint: ShaderNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(colors, 3))

    const material = new THREE.SpriteNodeMaterial()
    material.name = 'NightLights.points'
    material.positionNode = place
    // Far away a lamp is smaller than a pixel and would flicker or vanish;
    // it is kept at a couple of pixels, as a distant light looks.
    // Wet air scatters a lamp's light into a wide glow around it.
    const misted = weatherState.skyMist
    const spread = misted.mul(POINT_MIST_SPREAD).add(1)
    material.scaleNode = max(float(POINT_SIZE), length(cameraPosition.sub(place)).mul(POINT_MIN_ANGLE)).mul(spread)
    const shape = Fn(() => {
      const d = length(uv().sub(0.5)).mul(2)
      const halo = pow(saturate(float(1).sub(d)), 3)
      // The lamp itself stays the size it is while the glow widens.
      const core = smoothstep(float(0.2).div(spread), float(0.03).div(spread), d)
      return halo.mul(mix(float(0.3), float(0.55), misted)).add(core)
    })()
    const light = tint.mul(shape).mul(on).mul(strength)
    // Drawn additively as colour × opacity, and the opacity adds up in the
    // picture's alpha: the opacity is the luminance of the glow, the colour
    // the lamp's own at a luminance of 1. Their product is `light × 1.4`.
    const tintLuma = max(tint.dot(LUMA), 1e-3)
    material.colorNode = tint.div(tintLuma)
    material.opacityNode = tintLuma.mul(shape).mul(on).mul(strength).mul(1.4)
    material.transparent = true
    material.blending = THREE.AdditiveBlending
    material.depthWrite = false
    material.fog = false
    // No surface colour of its own for the lamp pass; a little into the glow
    // target, which is bloomed into a halo.
    material.mrtNode = mrt({
      diffuseColor: vec4(0, 0, 0, 0),
      roadGlow: vec4(light.mul(0.5), 1)
    })

    sprite = new THREE.Sprite(material)
    sprite.name = 'NightLights.points'
    sprite.count = seen.length
    sprite.frustumCulled = false
    sprite.renderOrder = 4
    sprite.raycast = () => {}
    sprite.userData.noFade = true
    spriteMaterial = material
    object.add(sprite)
  }

  // --- The light on the ground ----------------------------------------------
  const buildField = (lamps: NightLamp[]) => {
    field.dispose()
    if (lamps.length === 0) {
      field = blankField()
      fieldMap.value = field
      return
    }
    const box = new THREE.Box2()
    let heightSum = 0
    for (const lamp of lamps) {
      box.expandByPoint(new THREE.Vector2(lamp.position.x - lamp.radius, lamp.position.z - lamp.radius))
      box.expandByPoint(new THREE.Vector2(lamp.position.x + lamp.radius, lamp.position.z + lamp.radius))
      heightSum += lamp.position.y
    }
    const base = heightSum / lamps.length
    const extent = box.getSize(new THREE.Vector2())
    const cell = Math.max(3, Math.max(extent.x, extent.y) / 2048)
    const width = Math.max(Math.ceil(extent.x / cell), 2)
    const height = Math.max(Math.ceil(extent.y / cell), 2)
    const light = new Float32Array(width * height * 3)
    // Height of the lamps that light a cell, weighted by their light there.
    const weight = new Float32Array(width * height)
    const level = new Float32Array(width * height)
    for (const lamp of lamps) {
      const cx = (lamp.position.x - box.min.x) / cell
      const cz = (lamp.position.z - box.min.y) / cell
      const reach = lamp.radius / cell
      const x0 = Math.max(Math.floor(cx - reach), 0)
      const x1 = Math.min(Math.ceil(cx + reach), width - 1)
      const z0 = Math.max(Math.floor(cz - reach), 0)
      const z1 = Math.min(Math.ceil(cz + reach), height - 1)
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const d2 = ((x + 0.5 - cx) ** 2 + (z + 0.5 - cz) ** 2) / (reach * reach)
          if (d2 >= 1) continue
          // Full under the lamp, smoothly none at its radius.
          const share = (1 - d2) ** 2 * lamp.intensity
          const i = z * width + x
          light[i * 3] += lamp.color.r * share
          light[i * 3 + 1] += lamp.color.g * share
          light[i * 3 + 2] += lamp.color.b * share
          weight[i] += share
          level[i] += share * (lamp.position.y - base)
        }
      }
    }
    const data = new Uint16Array(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      data[i * 4] = THREE.DataUtils.toHalfFloat(Math.min(light[i * 3], 60))
      data[i * 4 + 1] = THREE.DataUtils.toHalfFloat(Math.min(light[i * 3 + 1], 60))
      data[i * 4 + 2] = THREE.DataUtils.toHalfFloat(Math.min(light[i * 3 + 2], 60))
      data[i * 4 + 3] = THREE.DataUtils.toHalfFloat(weight[i] > 1e-6 ? level[i] / weight[i] : 0)
    }
    field = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType)
    field.minFilter = THREE.LinearFilter
    field.magFilter = THREE.LinearFilter
    field.wrapS = THREE.ClampToEdgeWrapping
    field.wrapT = THREE.ClampToEdgeWrapping
    field.needsUpdate = true
    fieldMap.value = field
    ;(fieldMin.value as THREE.Vector2).copy(box.min)
    ;(fieldSize.value as THREE.Vector2).set(width * cell, height * cell)
    fieldBase.value = base
  }

  const lightAt = (world: ShaderNode): ShaderNode => {
    const at = vec2(world.x, world.z).sub(fieldMin).div(fieldSize)
    const inside = at.x
      .greaterThan(0)
      .and(at.x.lessThan(1))
      .and(at.y.greaterThan(0))
      .and(at.y.lessThan(1))
    const lamp = fieldMap.sample(at)
    const near = smoothstep(
      float(HEIGHT_REACH * 2),
      float(HEIGHT_REACH),
      abs(world.y.sub(fieldBase).sub(lamp.a))
    )
    return inside.select(lamp.rgb.mul(near).mul(on).mul(strength), vec3(0))
  }
  // Many lamps overlap on a pale surface (a concrete face under floodlight),
  // and pale concrete is many times lighter than a hillside under the same
  // moon: the sum is eased toward a ceiling instead of burning out.
  const ease = (lit: ShaderNode): ShaderNode =>
    lit.div(lit.r.add(lit.g).add(lit.b).div(3).mul(LIGHT_KNEE).add(1))

  const handle: NightLightsHandle = {
    object,
    get lampCount() {
      return lampCount
    },
    light: lightAt,
    ease,
    apply(color, depth, diffuse) {
      return Fn(() => {
        const scene = color.toVar()
        const viewPosition = getViewPosition(screenUV, depth.r, projectionInverse)
        const world = cameraWorld.mul(vec4(viewPosition, 1)).xyz
        const lamps = lightAt(world)
        // Moonlight and the glow of the night sky, on every surface: a little
        // more on the side that faces the moon, so that slopes keep their shape.
        const facet = normalize(cross(dFdx(world), dFdy(world)))
        const toEye = eye.sub(world)
        const normal = facet.mul(dot(facet, toEye).greaterThan(0).select(float(1), float(-1)))
        const moonward = dot(normal, weatherState.moonDirection).mul(MOON_SHAPING).add(1 - MOON_SHAPING)
        // By moonlight the eye sees little colour.
        // Water marks itself with a surface colour below 0: no lamp light on it.
        // A road in snowfall carries its wheel tracks in the same colour.
        const written = max(diffuse.rgb, vec3(0)).toVar()
        const surface = readSnowHold(written).albedo.toVar()
        const grey = surface.dot(LUMA)
        const pale = mix(surface, vec3(grey), MOON_GREYING)
        const lit = surface.mul(lamps).add(pale.mul(ambient).mul(moonward)).toVar()
        return vec4(scene.rgb.add(ease(lit)), scene.a)
      })()
    },
    setLamps(lamps) {
      lampCount = lamps.length
      buildField(lamps)
      buildPoints(lamps)
      applySwitch()
    },
    setOn(amount) {
      switchedOn = THREE.MathUtils.clamp(amount, 0, 1)
      applySwitch()
    },
    get enabled() {
      return enabled
    },
    set enabled(value: boolean) {
      enabled = value
      applySwitch()
    },
    get intensity() {
      return intensity
    },
    set intensity(value: number) {
      intensity = Math.max(value, 0)
      applySwitch()
    },
    update(camera) {
      ;(cameraWorld.value as THREE.Matrix4).copy(camera.matrixWorld)
      ;(projectionInverse.value as THREE.Matrix4).copy(camera.projectionMatrixInverse)
      ;(eye.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld)
    },
    setAmbient(color) {
      ;(ambient.value as THREE.Color).copy(color)
    },
    dispose() {
      field.dispose()
      spriteMaterial?.dispose()
      object.removeFromParent()
    }
  }
  applySwitch()
  return handle
}
