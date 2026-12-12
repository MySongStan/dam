import * as THREE from 'three/webgpu'
import { max, positionWorld, smoothstep, texture, uniform, vec2 } from 'three/tsl'
import { bakeGroundHeights } from './GroundHeightBake'

/**
 * Where the reservoir is when its level rises.
 *
 * A level sheet of water at some height covers every hollow below that
 * height, including valleys the reservoir cannot reach: the far side of the
 * dam, or a side valley behind a ridge. The flood field settles which ground
 * the pool does reach. It is a map, over the reservoir and its surroundings,
 * of the "spill level" of each spot: the lowest pool level at which water
 * standing at the dam gets there. A spot is under the pool when the pool is at
 * or above its spill level.
 *
 * The field is baked once from the scene itself: the ground (terrain, dam,
 * buildings) is drawn from straight above into a height map, and the spill
 * level spreads from the river at the dam, at each step taking the lowest way
 * on (a priority flood).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
type ShaderNode = any

/** Spill levels at or above this are "never"; also the value outside the field. */
const NEVER = 1000
/**
 * The pool is shown where the spill level is within this of the pool level.
 * The field is coarse (cells of several metres), so it is read generously and
 * the terrain itself, through the depth test, draws the exact shoreline.
 */
const REACH_MARGIN = 3

function singleValueTexture(value: number): THREE.DataTexture {
  const half = THREE.DataUtils.toHalfFloat(value)
  const data = new Uint16Array([half, half])
  const map = new THREE.DataTexture(data, 1, 1, THREE.RGFormat, THREE.HalfFloatType)
  map.needsUpdate = true
  return map
}

let fieldTexture: THREE.DataTexture = singleValueTexture(NEVER)
const fieldMap = texture(fieldTexture)
const fieldMin = uniform(new THREE.Vector2(0, 0))
const fieldSize = uniform(new THREE.Vector2(1, 1))
/** World height the spill levels are measured from (the river surface at the dam). */
const fieldBase = uniform(0)
/** World height of the pool; far below everything while the reservoir is not raised. */
const poolLevel = uniform(-1e7)

/** Set the pool's world height, or null for no pool. */
export function setFloodLevel(level: number | null) {
  poolLevel.value = level ?? -1e7
}

/** The pool's world height as a shader node. */
export const floodLevel: ShaderNode = poolLevel

/**
 * Shader node: 1 where the pool, at its current level, reaches the ground
 * under `position` (a world-space position node), 0 where it does not.
 */
export function floodReach(position: ShaderNode = positionWorld): ShaderNode {
  const uv = vec2(position.x, position.z).sub(fieldMin).div(fieldSize)
  const spill = fieldMap.sample(uv).r
  const rise = poolLevel.sub(fieldBase)
  return smoothstep(rise.add(REACH_MARGIN), rise.add(REACH_MARGIN - 2), spill)
}

/** Shader node: 1 where `position` (world space) is under the pool's surface. */
export function floodSubmerged(position: ShaderNode = positionWorld): ShaderNode {
  return floodReach(position).mul(smoothstep(poolLevel, poolLevel.sub(0.5), position.y))
}

/**
 * Shader node: metres of water over the bed under `position` (world space)
 * with the pool at its current level; 0 where the bed is above the pool.
 * The bed is read from the coarse field, so on a steep bank it is good to a
 * few metres only.
 */
export function floodDepth(position: ShaderNode = positionWorld): ShaderNode {
  const uv = vec2(position.x, position.z).sub(fieldMin).div(fieldSize)
  return max(poolLevel.sub(fieldBase).sub(fieldMap.sample(uv).g), 0)
}

/** The spill levels as baked, for questions asked outside a shader. */
let spillField: {
  data: Float32Array
  minX: number
  minZ: number
  cell: number
  width: number
  height: number
  base: number
} | null = null

/**
 * World height of the pool's surface over (x, z), or -Infinity where the pool,
 * at its current level, does not reach.
 */
/**
 * Lowest pool level (world height) at which the pool reaches (x, z), or
 * Infinity where it never does or the field is not baked.
 */
export function floodSpillLevelAt(x: number, z: number): number {
  if (!spillField) return Infinity
  const { data, minX, minZ, cell, width, height, base } = spillField
  const ix = Math.floor((x - minX) / cell)
  const iz = Math.floor((z - minZ) / cell)
  if (ix < 0 || iz < 0 || ix >= width || iz >= height) return Infinity
  const spill = data[iz * width + ix]
  return spill >= NEVER ? Infinity : base + spill
}

/** Water surface area and stored volume of the pool at a series of levels. */
export interface FloodStorageTable {
  /** Pool levels (world height), ascending, evenly spaced. */
  levels: number[]
  /** Water surface area at each level, m². */
  areas: number[]
  /** Volume stored above the river level at the dam, m³. */
  volumes: number[]
}

/**
 * Reads the level-area-volume curve of the pool off the baked field: the area
 * at a level is every cell the pool reaches by then, and the volume is the
 * area summed up the levels. Volumes count from the river surface at the dam
 * (the field's base), the level the scene's reservoir starts at. `rise` is the
 * highest level to tabulate above the base, `step` the spacing, in metres.
 * Null before the field is baked.
 */
export function floodStorageTable(rise: number, step = 0.5): FloodStorageTable | null {
  if (!spillField || !(rise > 0)) return null
  const { data, cell, base } = spillField
  const count = Math.ceil(rise / step) + 1
  // How many cells first go under in each band of `step`.
  const firstWet = new Float64Array(count)
  for (let i = 0; i < data.length; i++) {
    const spill = data[i]
    if (spill >= NEVER) continue
    const band = Math.max(Math.ceil(spill / step), 0)
    if (band < count) firstWet[band] += 1
  }
  const levels: number[] = []
  const areas: number[] = []
  const volumes: number[] = []
  let wet = 0
  for (let k = 0; k < count; k++) {
    wet += firstWet[k]
    const area = wet * cell * cell
    levels.push(base + k * step)
    areas.push(area)
    volumes.push(k === 0 ? 0 : volumes[k - 1] + ((areas[k - 1] + area) / 2) * step)
  }
  return { levels, areas, volumes }
}

export function floodSurfaceAt(x: number, z: number): number {
  const level = Number(poolLevel.value)
  if (!spillField || level < -1e6) return -Infinity
  const { data, minX, minZ, cell, width, height, base } = spillField
  const ix = Math.floor((x - minX) / cell)
  const iz = Math.floor((z - minZ) / cell)
  if (ix < 0 || iz < 0 || ix >= width || iz >= height) return -Infinity
  return data[iz * width + ix] <= level - base ? level : -Infinity
}

export interface FloodFieldOptions {
  renderer: THREE.WebGPURenderer
  scene: THREE.Scene
  /** The only part of the scene that is ground; everything else is left out. */
  ground: THREE.Object3D
  /** Objects inside `ground` that are not ground (the water itself, trees). */
  exclude: THREE.Object3D[]
  /** World x/z extent of the field. */
  bounds: THREE.Box2
  /** World height spill levels are measured from. */
  base: number
  /** Highest pool level that will be asked for, in metres above `base`. */
  maxRise: number
  /** World x/z points on the water at the dam, where the pool starts. */
  seeds: THREE.Vector2[]
  /** Size of a cell in metres; grows if the field would exceed 1024 cells a side. */
  cell?: number
}

/** Smallest-first queue of (cell, level) pairs. */
class LevelQueue {
  private cells: number[] = []
  private levels: number[] = []

  get size() {
    return this.cells.length
  }

  push(cell: number, level: number) {
    const { cells, levels } = this
    let i = cells.length
    cells.push(cell)
    levels.push(level)
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (levels[parent] <= level) break
      cells[i] = cells[parent]
      levels[i] = levels[parent]
      i = parent
    }
    cells[i] = cell
    levels[i] = level
  }

  pop(): [number, number] {
    const { cells, levels } = this
    const top: [number, number] = [cells[0], levels[0]]
    const cell = cells.pop()!
    const level = levels.pop()!
    const count = cells.length
    if (count > 0) {
      let i = 0
      for (;;) {
        let child = 2 * i + 1
        if (child >= count) break
        if (child + 1 < count && levels[child + 1] < levels[child]) child++
        if (levels[child] >= level) break
        cells[i] = cells[child]
        levels[i] = levels[child]
        i = child
      }
      cells[i] = cell
      levels[i] = level
    }
    return top
  }
}

/**
 * Bakes the flood field and makes `floodReach` use it. Resolves to false when
 * the ground could not be read back or no seed lies on it.
 */
export async function bakeFloodField(options: FloodFieldOptions): Promise<boolean> {
  const { renderer, scene, ground, bounds, base, maxRise } = options
  const extent = bounds.getSize(new THREE.Vector2())
  const cell = Math.max(options.cell ?? 8, Math.max(extent.x, extent.y) / 1024)
  const width = Math.max(Math.ceil(extent.x / cell), 2)
  const height = Math.max(Math.ceil(extent.y / cell), 2)
  const sizeX = width * cell
  const sizeZ = height * cell
  const minX = bounds.min.x
  const minZ = bounds.min.y

  // --- Height of the ground above `base`; where there is none, a wall -------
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
  if (!heights) return false
  const ground_ = new Float32Array(width * height)
  for (let i = 0; i < ground_.length; i++) {
    ground_[i] = heights[i] === -Infinity ? Infinity : heights[i] - base
  }

  // --- Spill level: lowest pool level at which water at the dam gets here ---
  const limit = maxRise + 20
  const spill = new Float32Array(width * height).fill(NEVER)
  const queue = new LevelQueue()
  for (const seed of options.seeds) {
    const ix = Math.floor((seed.x - minX) / cell)
    const iz = Math.floor((seed.y - minZ) / cell)
    if (ix < 0 || iz < 0 || ix >= width || iz >= height) continue
    const index = iz * width + ix
    // The seed is on the water, so the bed under it is at or below `base`.
    if (!(ground_[index] < limit)) continue
    const level = Math.max(ground_[index], 0)
    if (level < spill[index]) {
      spill[index] = level
      queue.push(index, level)
    }
  }
  if (queue.size === 0) return false
  while (queue.size > 0) {
    const [index, level] = queue.pop()
    if (level > spill[index]) continue
    const ix = index % width
    const iz = (index - ix) / width
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = ix + dx
      const nz = iz + dz
      if (nx < 0 || nz < 0 || nx >= width || nz >= height) continue
      const next = nz * width + nx
      const reached = Math.max(level, ground_[next])
      if (reached >= limit || reached >= spill[next]) continue
      spill[next] = reached
      queue.push(next, reached)
    }
  }

  // The bed under the pool, for its depth. Ground the pool never covers (the
  // dam, the banks above the highest level) would, read between cells, pull
  // the bed up toward itself and squeeze every depth into the last cell before
  // a wall. So such ground takes the bed of the lowest covered cell next to it.
  const covered = (index: number) => spill[index] <= maxRise + REACH_MARGIN
  let bed = new Float32Array(width * height)
  for (let i = 0; i < bed.length; i++) bed[i] = covered(i) ? ground_[i] : NEVER
  for (let pass = 0; pass < 2; pass++) {
    const next = bed.slice()
    for (let iz = 0; iz < height; iz++) {
      for (let ix = 0; ix < width; ix++) {
        const index = iz * width + ix
        if (bed[index] < NEVER) continue
        let lowest = NEVER
        for (let dz = -1; dz <= 1; dz++) {
          const nz = iz + dz
          if (nz < 0 || nz >= height) continue
          for (let dx = -1; dx <= 1; dx++) {
            const nx = ix + dx
            if (nx < 0 || nx >= width) continue
            lowest = Math.min(lowest, bed[nz * width + nx])
          }
        }
        next[index] = lowest
      }
    }
    bed = next
  }

  // Red: the spill level, one cell wider so the coarse field never cuts the
  // pool short of a bank. Green: the bed.
  const data = new Uint16Array(width * height * 2)
  for (let iz = 0; iz < height; iz++) {
    for (let ix = 0; ix < width; ix++) {
      let lowest = NEVER
      for (let dz = -1; dz <= 1; dz++) {
        const nz = iz + dz
        if (nz < 0 || nz >= height) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = ix + dx
          if (nx < 0 || nx >= width) continue
          lowest = Math.min(lowest, spill[nz * width + nx])
        }
      }
      const index = iz * width + ix
      data[index * 2] = THREE.DataUtils.toHalfFloat(lowest)
      data[index * 2 + 1] = THREE.DataUtils.toHalfFloat(
        THREE.MathUtils.clamp(bed[index], -NEVER, NEVER)
      )
    }
  }
  spillField = { data: spill, minX, minZ, cell, width, height, base }

  const map = new THREE.DataTexture(data, width, height, THREE.RGFormat, THREE.HalfFloatType)
  map.minFilter = THREE.LinearFilter
  map.magFilter = THREE.LinearFilter
  map.wrapS = THREE.ClampToEdgeWrapping
  map.wrapT = THREE.ClampToEdgeWrapping
  map.needsUpdate = true
  fieldTexture.dispose()
  fieldTexture = map
  fieldMap.value = map
  ;(fieldMin.value as THREE.Vector2).set(minX, minZ)
  ;(fieldSize.value as THREE.Vector2).set(sizeX, sizeZ)
  fieldBase.value = base
  return true
}
