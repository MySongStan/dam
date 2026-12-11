import * as THREE from 'three/webgpu'
import { float, positionWorld, smoothstep, texture, uniform, vec2, vec4 } from 'three/tsl'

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
  const data = new Uint16Array([THREE.DataUtils.toHalfFloat(value)])
  const map = new THREE.DataTexture(data, 1, 1, THREE.RedFormat, THREE.HalfFloatType)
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

  // --- Height of the ground, drawn from straight above ---------------------
  const target = new THREE.RenderTarget(width, height, { type: THREE.FloatType, depthBuffer: true })
  target.texture.minFilter = THREE.NearestFilter
  target.texture.magFilter = THREE.NearestFilter
  const camera = new THREE.OrthographicCamera(-sizeX / 2, sizeX / 2, sizeZ / 2, -sizeZ / 2, 1, 60000)
  camera.position.set(minX + sizeX / 2, 30000, minZ + sizeZ / 2)
  camera.up.set(0, 0, -1)
  camera.lookAt(minX + sizeX / 2, 0, minZ + sizeZ / 2)
  camera.updateMatrixWorld()

  // Each pixel carries its own world position, so nothing here depends on
  // which way up the target is read back.
  const material = new THREE.NodeMaterial()
  material.name = 'ReservoirFlood.height'
  material.fragmentNode = vec4(positionWorld.y.sub(float(base)), positionWorld.x, positionWorld.z, 1)
  material.blending = THREE.NoBlending
  material.side = THREE.DoubleSide
  material.fog = false
  material.lights = false

  // Only `ground` is drawn: its ancestors stay, their other children go.
  const keep = new Set<THREE.Object3D>()
  for (let node: THREE.Object3D | null = ground; node; node = node.parent) keep.add(node)
  const hidden: THREE.Object3D[] = []
  const hide = (object: THREE.Object3D) => {
    if (!object.visible) return
    object.visible = false
    hidden.push(object)
  }
  for (const node of keep) {
    if (node === ground) continue
    for (const child of node.children) {
      if (!keep.has(child) && !(child as THREE.Light).isLight) hide(child)
    }
  }
  for (const object of options.exclude) hide(object)

  const savedOverride = scene.overrideMaterial
  const savedBackground = scene.background
  const savedBackgroundNode = scene.backgroundNode
  const state = THREE.RendererUtils.resetRendererState(
    renderer,
    undefined as unknown as Parameters<typeof THREE.RendererUtils.resetRendererState>[1]
  )
  let pixels: Float32Array | null = null
  try {
    scene.overrideMaterial = material
    scene.background = null
    scene.backgroundNode = null
    // Alpha 0 marks pixels nothing was drawn to.
    renderer.setClearColor(0x000000, 0)
    renderer.setRenderTarget(target)
    renderer.render(scene, camera)
  } finally {
    scene.overrideMaterial = savedOverride
    scene.background = savedBackground
    scene.backgroundNode = savedBackgroundNode
    for (const object of hidden) object.visible = true
    THREE.RendererUtils.restoreRendererState(renderer, state)
  }
  try {
    const read = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)
    if (read instanceof Float32Array) pixels = read
  } catch (error) {
    console.warn('库区淹没范围：读取地形高程失败', error)
  }
  target.dispose()
  material.dispose()
  if (!pixels || pixels.length < width * height * 4) return false

  const ground_ = new Float32Array(width * height).fill(Infinity)
  for (let i = 0; i < width * height; i++) {
    if (pixels[i * 4 + 3] < 0.5) continue
    const ix = Math.floor((pixels[i * 4 + 1] - minX) / cell)
    const iz = Math.floor((pixels[i * 4 + 2] - minZ) / cell)
    if (ix < 0 || iz < 0 || ix >= width || iz >= height) continue
    ground_[iz * width + ix] = pixels[i * 4]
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

  // One cell wider, so the coarse field never cuts the pool short of a bank.
  const data = new Uint16Array(width * height)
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
      data[iz * width + ix] = THREE.DataUtils.toHalfFloat(lowest)
    }
  }

  const map = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.HalfFloatType)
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
