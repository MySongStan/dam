import * as THREE from 'three/webgpu'
import {
  Fn,
  float,
  mix,
  mx_noise_float,
  positionLocal,
  positionWorld,
  smoothstep,
  texture,
  transformNormalToView,
  uniform,
  uv,
  vec2,
  vec3
} from 'three/tsl'
import { bakeGroundHeights } from './GroundHeightBake'

/**
 * Where the river below the dam overflows its banks for a given discharge.
 *
 * The river is cut into cross-sections along its centre line. In each, the
 * stage that carries the discharge is found by Manning's formula over the
 * section as the terrain draws it (a strip-by-strip conveyance: channel and
 * flood plain each with their own roughness), on the slope of the river's own
 * surface. The terrain shows the river's surface, not its bed, so each
 * section is given a hidden channel just deep enough to carry the base flow at
 * the surface the scene already draws. Everything is anchored to that surface:
 * a flood only ever adds to it.
 *
 * The stages are then spread over a grid of the valley: each cell takes the
 * stage of the sections either side of it, and is under water when its ground
 * is below that stage and water can get there from the river without
 * crossing higher ground.
 *
 * Steady, normal-depth flow, section by section: no backwater, no storage on
 * the flood plain, no travel time. Good for where a flow of this size goes;
 * not a substitute for a hydrodynamic model.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
type ShaderNode = any

/** One cross-section of the river, upstream first. */
export interface RiverSection {
  x: number
  z: number
  /** World height of the river surface as the scene draws it (the base flow). */
  surface: number
  /** Width of the drawn river, metres. */
  width: number
  /** Distance along the river from the first section, metres. */
  chainage: number
  /** Unit direction downstream, x and z. */
  tx: number
  tz: number
}

export interface DownstreamFloodParams {
  /** Flow the river carries at the surface the scene draws, m³/s. */
  baseFlow: number
  /** Manning's n of the main channel. */
  channelRoughness: number
  /** Manning's n of the flood plain. */
  overbankRoughness: number
  /** How far either side of the river the flood is looked for, metres. */
  corridor: number
}

/** Placeholders until the river's own survey is to hand. */
export const DEFAULT_DOWNSTREAM_FLOOD: DownstreamFloodParams = {
  baseFlow: 40,
  channelRoughness: 0.035,
  overbankRoughness: 0.06,
  corridor: 700
}

/**
 * Inundation depth classes on the flood plain, shallowest first; as in
 * flood-risk maps: each runs from the limit before it up to its own.
 */
export const DOWNSTREAM_DEPTH_CLASSES: ReadonlyArray<{ limit: number; color: string; label: string }> = [
  { limit: 0.5, color: '#f4e27a', label: '0 – 0.5 m' },
  { limit: 1, color: '#f2b84b', label: '0.5 – 1 m' },
  { limit: 2, color: '#e8803a', label: '1 – 2 m' },
  { limit: 3, color: '#d2462f', label: '2 – 3 m' },
  { limit: Infinity, color: '#8e2440', label: '3 m 以上' }
]

/** Spacing of the cross-sections along the river, metres. */
const SECTION_SPACING = 20
/** The stage is averaged along the river over this many sections either side. */
const STAGE_SMOOTHING = 5
/** The river's slope is read over this far either side of a section, metres. */
const SLOPE_REACH = 150
const SLOPE_MIN = 0.0008
const SLOPE_MAX = 0.05
/** Highest a flood is looked for above the drawn surface, metres. */
const STAGE_SEARCH = 80
/** Discharge the sheet is built to hold: any flood asked for stays within it. */
const DESIGN_MAX_FLOW = 8000
/** Below this rise over the drawn river the flood is not drawn: the river is. */
const RISE_SHOWN = 0.15
const RISE_FULL = 0.5
/** Land counts as newly flooded under this much water or more. */
const LAND_WET = 0.05
/** The flood is worked out again when the discharge changes by this share… */
const RECOMPUTE_SHARE = 0.015
/** …and at most this often, seconds. */
const RECOMPUTE_INTERVAL = 0.25
/** The sheet's quads span this many cells of the grid. */
const MESH_STEP = 2
/** How fast the ripples on the flood are carried downstream, m/s. */
const FLOW_SPEED = 3.5
const FLOOD_RENDER_ORDER_DEFAULT = 0

/**
 * Centre line of a river strip (rows of `columns + 1` vertices across, from
 * upstream), resampled every `spacing` metres. The surface is made to fall
 * steadily downstream and smoothed, so a dip in the drawn strip does not show
 * up as a pond.
 */
export function centerlineFromStrip(mesh: THREE.Mesh, columns = 4, spacing = SECTION_SPACING): RiverSection[] {
  mesh.updateWorldMatrix(true, false)
  const position = mesh.geometry.getAttribute('position')
  const rowSize = columns + 1
  const rows = Math.floor(position.count / rowSize)
  const left = new THREE.Vector3()
  const right = new THREE.Vector3()
  const centre = new THREE.Vector3()
  const raw: Array<{ x: number; z: number; y: number; width: number }> = []
  for (let r = 0; r < rows; r++) {
    left.fromBufferAttribute(position, r * rowSize).applyMatrix4(mesh.matrixWorld)
    right.fromBufferAttribute(position, r * rowSize + columns).applyMatrix4(mesh.matrixWorld)
    centre.fromBufferAttribute(position, r * rowSize + (columns >> 1)).applyMatrix4(mesh.matrixWorld)
    raw.push({ x: centre.x, z: centre.z, y: centre.y, width: Math.hypot(right.x - left.x, right.z - left.z) })
  }
  if (raw.length < 2) return []
  // Resample evenly along the line.
  const picked: typeof raw = [raw[0]]
  const chainages = [0]
  let travelled = 0
  let since = 0
  for (let i = 1; i < raw.length; i++) {
    const step = Math.hypot(raw[i].x - raw[i - 1].x, raw[i].z - raw[i - 1].z)
    travelled += step
    since += step
    if (since >= spacing || i === raw.length - 1) {
      picked.push(raw[i])
      chainages.push(travelled)
      since = 0
    }
  }
  const count = picked.length
  // Falling steadily downstream, then smoothed.
  const fall = picked.map((p) => p.y)
  for (let i = 1; i < count; i++) fall[i] = Math.min(fall[i], fall[i - 1])
  const surface = fall.map((_, i) => {
    let sum = 0
    let n = 0
    for (let k = Math.max(i - 3, 0); k <= Math.min(i + 3, count - 1); k++) {
      sum += fall[k]
      n++
    }
    return sum / n
  })
  const widths = picked.map((_, i) => {
    let sum = 0
    let n = 0
    for (let k = Math.max(i - 3, 0); k <= Math.min(i + 3, count - 1); k++) {
      sum += picked[k].width
      n++
    }
    return sum / n
  })
  return picked.map((p, i) => {
    const a = picked[Math.max(i - 2, 0)]
    const b = picked[Math.min(i + 2, count - 1)]
    const length = Math.hypot(b.x - a.x, b.z - a.z) || 1
    return {
      x: p.x,
      z: p.z,
      surface: surface[i],
      width: Math.max(widths[i], 4),
      chainage: chainages[i],
      tx: (b.x - a.x) / length,
      tz: (b.z - a.z) / length
    }
  })
}

export interface DownstreamFloodStats {
  /** Discharge the flood was worked out for, m³/s. */
  discharge: number
  /** Land under water that the drawn river does not cover, km². */
  floodedArea: number
  /** Deepest water over such land, metres. */
  floodedDepth: number
  /** Largest rise of the water over the drawn river, metres, and where (metres along the river). */
  maxRise: number
  maxRiseAt: number
  /** Length of river covered, metres. */
  length: number
}

export interface DownstreamFloodOptions {
  renderer: THREE.WebGPURenderer
  scene: THREE.Scene
  /** The only part of the scene that is ground. */
  ground: THREE.Object3D
  /** Objects inside `ground` that are not ground (water, trees). */
  exclude: THREE.Object3D[]
  sections: RiverSection[]
  params?: Partial<DownstreamFloodParams>
  renderOrder?: number
}

export interface DownstreamFloodHandle {
  object: THREE.Mesh
  sections: RiverSection[]
  params: DownstreamFloodParams
  /** Discharge asked for, m³/s; the flood follows it a few times a second. */
  discharge: number
  /** Paints the flood by depth class instead of as muddy water. */
  showDepth: boolean
  visible: boolean
  readonly stats: DownstreamFloodStats
  /** Rise of the water over the drawn river at each section, metres (same order as `sections`). */
  readonly rises: Float32Array
  /** Water level at the section nearest `chainage` metres along the river. */
  stageAt: (chainage: number) => number
  /** Moves the water and works the flood out again when the discharge has changed. Returns true when it did. */
  update: (deltaSeconds: number) => boolean
  dispose: () => void
}

/** A cross-section's ground, sampled across the river. */
interface SectionProfile {
  ground: Float32Array
  rough: Float32Array
  centre: number
  slopeRoot: number
}

/**
 * Bakes the ground along the river and builds the flood. Resolves to null when
 * there is no river to follow or the ground could not be read.
 */
export async function createDownstreamFlood(options: DownstreamFloodOptions): Promise<DownstreamFloodHandle | null> {
  const { renderer, scene, ground, sections } = options
  const params: DownstreamFloodParams = { ...DEFAULT_DOWNSTREAM_FLOOD, ...options.params }
  const count = sections.length
  if (count < 3) return null

  // --- Ground over the river's corridor ---------------------------------------
  const bounds = new THREE.Box2()
  for (const s of sections) bounds.expandByPoint(new THREE.Vector2(s.x, s.z))
  bounds.expandByScalar(params.corridor + 50)
  const extent = bounds.getSize(new THREE.Vector2())
  const cell = Math.max(8, Math.max(extent.x, extent.y) / 1024)
  const width = Math.ceil(extent.x / cell)
  const height = Math.ceil(extent.y / cell)
  const minX = bounds.min.x
  const minZ = bounds.min.y
  const heights = await bakeGroundHeights({
    renderer,
    scene,
    ground,
    exclude: options.exclude,
    minX,
    minZ,
    cell,
    width,
    height
  })
  if (!heights) return null
  const cells = width * height
  const groundAt = (x: number, z: number) => {
    const ix = Math.floor((x - minX) / cell)
    const iz = Math.floor((z - minZ) / cell)
    if (ix < 0 || iz < 0 || ix >= width || iz >= height) return Infinity
    const h = heights[iz * width + ix]
    return h === -Infinity ? Infinity : h
  }

  // --- Sections: ground across, roughness, slope, hidden channel --------------
  const half = Math.ceil(params.corridor / cell)
  const across = 2 * half + 1
  const profiles: SectionProfile[] = sections.map((s, k) => {
    const nx = -s.tz
    const nz = s.tx
    const groundRow = new Float32Array(across)
    const rough = new Float32Array(across)
    for (let j = 0; j < across; j++) {
      const offset = (j - half) * cell
      groundRow[j] = groundAt(s.x + nx * offset, s.z + nz * offset)
      rough[j] = Math.abs(offset) <= s.width / 2 ? params.channelRoughness : params.overbankRoughness
    }
    // Slope of the drawn surface over the reach around the section.
    let a = k
    let b = k
    while (a > 0 && s.chainage - sections[a].chainage < SLOPE_REACH) a--
    while (b < count - 1 && sections[b].chainage - s.chainage < SLOPE_REACH) b++
    const run = sections[b].chainage - sections[a].chainage
    const slope = run > 0 ? (sections[a].surface - sections[b].surface) / run : SLOPE_MIN
    return {
      ground: groundRow,
      rough,
      centre: half,
      slopeRoot: Math.sqrt(THREE.MathUtils.clamp(slope, SLOPE_MIN, SLOPE_MAX))
    }
  })

  /** Discharge a section carries with its water at `stage` (Manning, strip by strip). */
  const carried = (profile: SectionProfile, stage: number) => {
    const { ground: g, rough, centre, slopeRoot } = profile
    let conveyance = 0
    for (let j = centre; j < across; j++) {
      const depth = stage - g[j]
      if (!(depth > 0)) break
      conveyance += (cell / rough[j]) * Math.pow(depth, 5 / 3)
    }
    for (let j = centre - 1; j >= 0; j--) {
      const depth = stage - g[j]
      if (!(depth > 0)) break
      conveyance += (cell / rough[j]) * Math.pow(depth, 5 / 3)
    }
    return conveyance * slopeRoot
  }

  // The terrain shows the river's surface: under the drawn river, the ground
  // is lowered to a bed that carries the base flow at that surface.
  sections.forEach((s, k) => {
    const profile = profiles[k]
    const channel: number[] = []
    for (let j = 0; j < across; j++) {
      if (Math.abs((j - half) * cell) <= s.width / 2) channel.push(j)
    }
    if (channel.length === 0) channel.push(half)
    let low = 0.05
    let high = 20
    for (let i = 0; i < 30; i++) {
      const depth = (low + high) / 2
      for (const j of channel) profile.ground[j] = s.surface - depth
      if (carried(profile, s.surface) > params.baseFlow) high = depth
      else low = depth
    }
    for (const j of channel) profile.ground[j] = s.surface - high
  })

  /** Water level of every section for `discharge`, smoothed along the river. */
  const stagesFor = (discharge: number): Float32Array => {
    const raw = new Float32Array(count)
    const flow = Math.max(discharge, params.baseFlow)
    sections.forEach((s, k) => {
      let low = s.surface
      let high = s.surface + STAGE_SEARCH
      for (let i = 0; i < 28; i++) {
        const stage = (low + high) / 2
        if (carried(profiles[k], stage) > flow) high = stage
        else low = stage
      }
      raw[k] = high - s.surface
    })
    const stages = new Float32Array(count)
    for (let k = 0; k < count; k++) {
      let sum = 0
      let n = 0
      for (let i = Math.max(k - STAGE_SMOOTHING, 0); i <= Math.min(k + STAGE_SMOOTHING, count - 1); i++) {
        sum += raw[i]
        n++
      }
      stages[k] = sections[k].surface + sum / n
    }
    return stages
  }

  // --- Grid: which sections each cell lies between ----------------------------
  // Each cell takes the nearest section (spread out from the centre line), and
  // lies part way to the section before or after it along the river.
  const nearest = new Int32Array(cells).fill(-1)
  const reach = new Float32Array(cells).fill(Infinity)
  const queue = new Int32Array(cells)
  let head = 0
  let tail = 0
  const seedCells: number[] = []
  sections.forEach((s, k) => {
    const ix = Math.floor((s.x - minX) / cell)
    const iz = Math.floor((s.z - minZ) / cell)
    if (ix < 0 || iz < 0 || ix >= width || iz >= height) return
    const index = iz * width + ix
    if (nearest[index] >= 0) return
    nearest[index] = k
    reach[index] = 0
    queue[tail++] = index
    seedCells.push(index)
  })
  if (tail === 0) return null
  while (head < tail) {
    const index = queue[head++]
    const ix = index % width
    const iz = (index - ix) / width
    const k = nearest[index]
    const s = sections[k]
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = ix + dx
      const nz = iz + dz
      if (nx < 0 || nz < 0 || nx >= width || nz >= height) continue
      const next = nz * width + nx
      if (nearest[next] >= 0) continue
      const x = minX + (nx + 0.5) * cell
      const z = minZ + (nz + 0.5) * cell
      const distance = Math.hypot(x - s.x, z - s.z)
      if (distance > params.corridor) continue
      nearest[next] = k
      reach[next] = distance
      queue[tail++] = next
    }
  }
  const other = new Int32Array(cells)
  const blend = new Float32Array(cells)
  const bedAt = new Float32Array(cells)
  for (let index = 0; index < cells; index++) {
    const k = nearest[index]
    if (k < 0) continue
    const s = sections[k]
    const x = minX + ((index % width) + 0.5) * cell
    const z = minZ + (Math.floor(index / width) + 0.5) * cell
    const along = (x - s.x) * s.tx + (z - s.z) * s.tz
    const j = along >= 0 ? Math.min(k + 1, count - 1) : Math.max(k - 1, 0)
    const gap = Math.abs(sections[j].chainage - s.chainage) || 1
    other[index] = j
    blend[index] = THREE.MathUtils.clamp(Math.abs(along) / gap, 0, 1)
    // Inside the drawn river the bed is the hidden channel; elsewhere the terrain.
    const h = heights[index]
    const offset = Math.abs((x - s.x) * -s.tz + (z - s.z) * s.tx)
    bedAt[index] = offset <= s.width / 2 ? Math.min(h, s.surface - 0.5) : h === -Infinity ? Infinity : h
  }

  // Surface of the drawn river at each cell, interpolated like the stage.
  const baseAt = new Float32Array(cells)
  for (let index = 0; index < cells; index++) {
    const k = nearest[index]
    if (k < 0) continue
    baseAt[index] = THREE.MathUtils.lerp(sections[k].surface, sections[other[index]].surface, blend[index])
  }

  const reference = Math.floor(Math.min(...sections.map((s) => s.surface))) - 20

  // Which way the river runs at each cell, for the water's ripples.
  const flowTexels = new Uint16Array(cells * 2)
  for (let index = 0; index < cells; index++) {
    const k = nearest[index]
    const s = sections[Math.max(k, 0)]
    flowTexels[index * 2] = THREE.DataUtils.toHalfFloat(s.tx)
    flowTexels[index * 2 + 1] = THREE.DataUtils.toHalfFloat(s.tz)
  }
  const flowTexture = new THREE.DataTexture(flowTexels, width, height, THREE.RGFormat, THREE.HalfFloatType)
  flowTexture.minFilter = THREE.LinearFilter
  flowTexture.magFilter = THREE.LinearFilter
  flowTexture.generateMipmaps = false
  flowTexture.needsUpdate = true
  const flowMap = texture(flowTexture)

  /**
   * Fills `stageOut` and `wetOut` for the section stages given: wet where the
   * ground is under the stage and connected to the river.
   */
  const spread = (stages: Float32Array, stageOut: Float32Array, wetOut: Uint8Array) => {
    wetOut.fill(0)
    for (let index = 0; index < cells; index++) {
      const k = nearest[index]
      stageOut[index] = k < 0 ? reference : THREE.MathUtils.lerp(stages[k], stages[other[index]], blend[index])
    }
    let qHead = 0
    let qTail = 0
    for (const index of seedCells) {
      wetOut[index] = 1
      queue[qTail++] = index
    }
    while (qHead < qTail) {
      const index = queue[qHead++]
      const ix = index % width
      const iz = (index - ix) / width
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = ix + dx
        const nz = iz + dz
        if (nx < 0 || nz < 0 || nx >= width || nz >= height) continue
        const next = nz * width + nx
        if (wetOut[next] || nearest[next] < 0) continue
        if (!(bedAt[next] < stageOut[next])) continue
        wetOut[next] = 1
        queue[qTail++] = next
      }
    }
  }

  // --- The sheet: quads wherever the largest flood could reach ----------------
  const stageGrid = new Float32Array(cells)
  const wetGrid = new Uint8Array(cells)
  spread(stagesFor(DESIGN_MAX_FLOW), stageGrid, wetGrid)
  const vertsX = Math.ceil(width / MESH_STEP) + 1
  const vertsZ = Math.ceil(height / MESH_STEP) + 1
  const positions = new Float32Array(vertsX * vertsZ * 3)
  const uvs = new Float32Array(vertsX * vertsZ * 2)
  for (let vz = 0; vz < vertsZ; vz++) {
    for (let vx = 0; vx < vertsX; vx++) {
      const v = vz * vertsX + vx
      const x = minX + Math.min(vx * MESH_STEP, width) * cell
      const z = minZ + Math.min(vz * MESH_STEP, height) * cell
      positions.set([x, 0, z], v * 3)
      uvs.set([(x - minX) / (width * cell), (z - minZ) / (height * cell)], v * 2)
    }
  }
  const indices: number[] = []
  const anyWet = (qx: number, qz: number) => {
    for (let iz = qz * MESH_STEP - 1; iz <= (qz + 1) * MESH_STEP; iz++) {
      if (iz < 0 || iz >= height) continue
      for (let ix = qx * MESH_STEP - 1; ix <= (qx + 1) * MESH_STEP; ix++) {
        if (ix < 0 || ix >= width) continue
        if (wetGrid[iz * width + ix]) return true
      }
    }
    return false
  }
  for (let qz = 0; qz < vertsZ - 1; qz++) {
    for (let qx = 0; qx < vertsX - 1; qx++) {
      if (!anyWet(qx, qz)) continue
      const a = qz * vertsX + qx
      const b = a + 1
      const c = a + vertsX
      const d = c + 1
      indices.push(a, c, b, b, c, d)
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(vertsX * vertsZ * 3).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3))
  geometry.setIndex(indices)
  geometry.boundingBox = new THREE.Box3(
    new THREE.Vector3(minX, reference, minZ),
    new THREE.Vector3(minX + width * cell, reference + 400, minZ + height * cell)
  )
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere())

  // --- The flood as a texture: stage, depth, wet, rise -------------------------
  // Half floats, so heights are kept from `reference` and depths as depths.
  const texels = new Uint16Array(cells * 4)
  const floodTexture = new THREE.DataTexture(texels, width, height, THREE.RGBAFormat, THREE.HalfFloatType)
  floodTexture.minFilter = THREE.LinearFilter
  floodTexture.magFilter = THREE.LinearFilter
  floodTexture.wrapS = THREE.ClampToEdgeWrapping
  floodTexture.wrapT = THREE.ClampToEdgeWrapping
  floodTexture.generateMipmaps = false
  floodTexture.needsUpdate = true
  const floodMap = texture(floodTexture)
  const time = uniform(0)
  const depthShown = uniform(0)

  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'DownstreamFlood'
  material.transparent = true
  material.depthWrite = false
  material.side = THREE.DoubleSide
  material.metalness = 0
  material.roughness = 0.12

  material.positionNode = Fn(() => {
    const stage = floodMap.sample(uv()).level(float(0)).r
    return vec3(positionLocal.x, stage.add(reference), positionLocal.z)
  })()

  const sample = floodMap.sample(uv())
  const depth = sample.g
  // The water runs down the river: each cell knows which way that is.
  const flowAt = flowMap.sample(uv()).rg
  const flowFrame = () => {
    const down = flowAt.normalize()
    // From the middle of the grid, so the numbers stay small.
    const p = vec2(positionWorld.x.sub(minX + (width * cell) / 2), positionWorld.z.sub(minZ + (height * cell) / 2))
    const along = p.dot(down)
    const across = p.dot(vec2(down.y.negate(), down.x))
    return { down, along: along.sub(time.mul(FLOW_SPEED)), across }
  }
  // Ripples drawn out along the current and carried by it.
  const ripple = (along: ShaderNode, across: ShaderNode) =>
    mx_noise_float(vec3(across.mul(0.11), along.mul(0.035), time.mul(0.35)))
  material.normalNode = Fn(() => {
    const { down, along, across } = flowFrame()
    const n0 = ripple(along, across)
    const dAlong = ripple(along.add(2), across).sub(n0)
    const dAcross = ripple(along, across.add(2)).sub(n0)
    // Slopes along and across the current, turned back to x and z.
    const slope = down.mul(dAlong).add(vec2(down.y.negate(), down.x).mul(dAcross)).mul(0.6)
    return transformNormalToView(vec3(slope.x.negate(), 1, slope.y.negate()).normalize())
  })()

  const swatch = (hex: string) => {
    const c = new THREE.Color(hex)
    return vec3(c.r, c.g, c.b)
  }
  material.colorNode = Fn(() => {
    // Silt-laden water: ochre where shallow, darker brown where deep, with
    // long streaks of foam and silt drawn down the current.
    const { along, across } = flowFrame()
    const streak = mx_noise_float(vec3(across.mul(0.045), along.mul(0.006), time.mul(0.04)))
    const fleck = mx_noise_float(vec3(across.mul(0.2), along.mul(0.03), time.mul(0.1)))
    const muddy = mix(vec3(0.13, 0.095, 0.058), vec3(0.075, 0.055, 0.035), smoothstep(0.3, 6, depth))
      .mul(streak.mul(0.22).add(1))
      .add(smoothstep(0.35, 0.75, fleck.mul(streak.add(1))).mul(0.035))
    const classColor = swatch(DOWNSTREAM_DEPTH_CLASSES[0].color).toVar()
    for (let i = 1; i < DOWNSTREAM_DEPTH_CLASSES.length; i++) {
      const from = DOWNSTREAM_DEPTH_CLASSES[i - 1].limit
      classColor.assign(mix(classColor, swatch(DOWNSTREAM_DEPTH_CLASSES[i].color), smoothstep(from - 0.04, from + 0.04, depth)))
    }
    return mix(muddy, classColor.mul(0.3), depthShown)
  })()
  material.roughnessNode = mix(float(0.12), float(0.6), depthShown)

  material.opacityNode = Fn(() => {
    const wet = smoothstep(0.3, 0.7, sample.b)
    const risen = smoothstep(RISE_SHOWN, RISE_FULL, sample.a)
    const shore = smoothstep(0, 0.25, depth)
    return wet.mul(risen).mul(shore).mul(mix(float(0.93), float(0.82), depthShown))
  })()

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'DownstreamFlood'
  mesh.renderOrder = options.renderOrder ?? FLOOD_RENDER_ORDER_DEFAULT
  mesh.castShadow = false
  mesh.receiveShadow = true
  mesh.matrixAutoUpdate = false
  mesh.visible = false

  // --- Working out a flood ------------------------------------------------------
  const rises = new Float32Array(count)
  const stats: DownstreamFloodStats = {
    discharge: params.baseFlow,
    floodedArea: 0,
    floodedDepth: 0,
    maxRise: 0,
    maxRiseAt: 0,
    length: sections[count - 1].chainage
  }
  let stages = new Float32Array(count)
  const toHalf = THREE.DataUtils.toHalfFloat
  const halfZero = toHalf(0)
  const halfOne = toHalf(1)

  const compute = (discharge: number) => {
    stages = stagesFor(discharge)
    spread(stages, stageGrid, wetGrid)
    let maxRise = 0
    let maxRiseAt = 0
    for (let k = 0; k < count; k++) {
      rises[k] = stages[k] - sections[k].surface
      if (rises[k] > maxRise) {
        maxRise = rises[k]
        maxRiseAt = sections[k].chainage
      }
    }
    let flooded = 0
    let floodedDepth = 0
    for (let index = 0; index < cells; index++) {
      const o = index * 4
      if (nearest[index] < 0) {
        texels[o] = halfZero
        texels[o + 1] = halfZero
        texels[o + 2] = halfZero
        texels[o + 3] = halfZero
        continue
      }
      const stage = stageGrid[index]
      const depth = stage - bedAt[index]
      texels[o] = toHalf(stage - reference)
      texels[o + 1] = toHalf(THREE.MathUtils.clamp(depth, -20, 60))
      texels[o + 2] = wetGrid[index] ? halfOne : halfZero
      texels[o + 3] = toHalf(THREE.MathUtils.clamp(stage - baseAt[index], -5, 60))
      // Land the drawn river does not cover.
      const land = heights[index]
      if (wetGrid[index] && land > baseAt[index] + 0.3 && stage - land > LAND_WET) {
        flooded++
        floodedDepth = Math.max(floodedDepth, stage - land)
      }
    }
    floodTexture.needsUpdate = true
    stats.discharge = discharge
    stats.floodedArea = (flooded * cell * cell) / 1e6
    stats.floodedDepth = floodedDepth
    stats.maxRise = maxRise
    stats.maxRiseAt = maxRiseAt
  }

  let asked = params.baseFlow
  let sinceCompute = Infinity
  let dirty = true

  compute(asked)
  dirty = false

  return {
    object: mesh,
    sections,
    params,
    get discharge() {
      return asked
    },
    set discharge(value: number) {
      const next = Math.max(Number.isFinite(value) ? value : 0, 0)
      if (Math.abs(next - stats.discharge) > Math.max(stats.discharge * RECOMPUTE_SHARE, 5)) dirty = true
      asked = next
    },
    get showDepth() {
      return Number(depthShown.value) > 0.5
    },
    set showDepth(value: boolean) {
      depthShown.value = value ? 1 : 0
    },
    get visible() {
      return mesh.visible
    },
    set visible(value: boolean) {
      mesh.visible = value
    },
    get stats() {
      return stats
    },
    get rises() {
      return rises
    },
    stageAt(chainage: number) {
      let best = 0
      for (let k = 1; k < count; k++) {
        if (Math.abs(sections[k].chainage - chainage) < Math.abs(sections[best].chainage - chainage)) best = k
      }
      return stages[best]
    },
    update(deltaSeconds: number) {
      time.value = Number(time.value) + deltaSeconds
      sinceCompute += deltaSeconds
      // Settle on the exact discharge once it stops moving.
      if (!dirty && asked !== stats.discharge && sinceCompute > RECOMPUTE_INTERVAL * 4) dirty = true
      if (!dirty || sinceCompute < RECOMPUTE_INTERVAL) return false
      dirty = false
      sinceCompute = 0
      compute(asked)
      return true
    },
    dispose() {
      mesh.removeFromParent()
      geometry.dispose()
      material.dispose()
      floodTexture.dispose()
      flowTexture.dispose()
    }
  }
}
