import * as THREE from 'three/webgpu'
import { bakeGroundHeights } from './GroundHeightBake'

/**
 * Keeps the camera out of the ground.
 *
 * The ground (terrain, dam, buildings, river surface) is read once into height
 * fields: a coarse one over everything and finer ones where the camera gets
 * close to steep things. Each frame the camera is held a clearance above the
 * field under it. That is one lookup a frame, where a ray cast against the
 * terrain's millions of triangles would need a search structure built first.
 *
 * A field knows one height per spot, so the camera cannot go under a roof, a
 * bridge deck or into a gallery: those are solid from the top down.
 */

/**
 * The floor the camera rides on never rises faster than this (metres up per
 * metre across). A wall in the ground (the dam face, a building) becomes a
 * steep ramp, so a camera pushed into it climbs it rather than jumping to the
 * top in one frame.
 */
const FLOOR_SLOPE = 2.5
/** Width, in cells, of the band over which a fine field hands over to the next. */
const BLEND_CELLS = 6

export interface TerrainCollisionRegion {
  /** World x/z extent. */
  bounds: THREE.Box2
  /** Size of a cell in metres; grows if the field would exceed 2048 cells a side. */
  cell: number
}

export interface TerrainCollisionOptions {
  renderer: THREE.WebGPURenderer
  scene: THREE.Scene
  /** The part of the scene the camera must stay out of. */
  ground: THREE.Object3D
  /** Objects inside `ground` that do not stop the camera (trees). */
  exclude: THREE.Object3D[]
  /** Finest first; where they overlap the first one wins. */
  regions: TerrainCollisionRegion[]
}

interface HeightField {
  data: Float32Array
  minX: number
  minZ: number
  cell: number
  width: number
  height: number
}

export interface TerrainCollisionHandle {
  enabled: boolean
  /** Metres the camera is kept above the ground. */
  clearance: number
  /**
   * Further surface the camera stays above, such as a pool of water: world
   * height over (x, z), or -Infinity for none.
   */
  extraSurface: ((x: number, z: number) => number) | null
  /** Height of the floor under (x, z); -Infinity where no ground is known. */
  floorAt: (x: number, z: number) => number
  /** Metres from `position` down to the floor; Infinity where no ground is known. */
  heightAbove: (position: THREE.Vector3) => number
  /**
   * Lifts `position` to the clearance above the floor if it is below it.
   * Returns true when it moved.
   */
  clamp: (position: THREE.Vector3) => boolean
}

/** Each cell takes the highest of itself and its eight neighbours. */
function widen(field: HeightField) {
  const { data, width, height } = field
  const rows = new Float32Array(data.length)
  for (let z = 0; z < height; z++) {
    for (let x = 0; x < width; x++) {
      const i = z * width + x
      let top = data[i]
      if (x > 0 && data[i - 1] > top) top = data[i - 1]
      if (x < width - 1 && data[i + 1] > top) top = data[i + 1]
      rows[i] = top
    }
  }
  for (let z = 0; z < height; z++) {
    for (let x = 0; x < width; x++) {
      const i = z * width + x
      let top = rows[i]
      if (z > 0 && rows[i - width] > top) top = rows[i - width]
      if (z < height - 1 && rows[i + width] > top) top = rows[i + width]
      data[i] = top
    }
  }
}

/** Raises the field so that nowhere does it climb faster than `FLOOR_SLOPE`. */
function limitSlope(field: HeightField) {
  const { data, width, height, cell } = field
  const straight = FLOOR_SLOPE * cell
  const diagonal = straight * Math.SQRT2
  const lift = (i: number, from: number, drop: number) => {
    const reached = data[from] - drop
    if (reached > data[i]) data[i] = reached
  }
  // Two sweeps carry every height outward along straight and diagonal steps.
  for (let z = 0; z < height; z++) {
    for (let x = 0; x < width; x++) {
      const i = z * width + x
      if (x > 0) lift(i, i - 1, straight)
      if (z > 0) {
        lift(i, i - width, straight)
        if (x > 0) lift(i, i - width - 1, diagonal)
        if (x < width - 1) lift(i, i - width + 1, diagonal)
      }
    }
  }
  for (let z = height - 1; z >= 0; z--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = z * width + x
      if (x < width - 1) lift(i, i + 1, straight)
      if (z < height - 1) {
        lift(i, i + width, straight)
        if (x < width - 1) lift(i, i + width + 1, diagonal)
        if (x > 0) lift(i, i + width - 1, diagonal)
      }
    }
  }
}

/**
 * Height at (x, z) between the four cell centres around it, and how far inside
 * the field the point is (0 at the edge, 1 from `BLEND_CELLS` cells in).
 * Null outside the field or where no ground was seen.
 */
function sample(field: HeightField, x: number, z: number): { height: number; inside: number } | null {
  const fx = (x - field.minX) / field.cell - 0.5
  const fz = (z - field.minZ) / field.cell - 0.5
  if (fx < 0 || fz < 0 || fx > field.width - 1 || fz > field.height - 1) return null
  const x0 = Math.min(Math.floor(fx), field.width - 2)
  const z0 = Math.min(Math.floor(fz), field.height - 2)
  const tx = fx - x0
  const tz = fz - z0
  const i = z0 * field.width + x0
  const a = field.data[i]
  const b = field.data[i + 1]
  const c = field.data[i + field.width]
  const d = field.data[i + field.width + 1]
  let height: number
  if (a === -Infinity || b === -Infinity || c === -Infinity || d === -Infinity) {
    // At the edge of the ground: the highest of what is there.
    height = Math.max(a, b, c, d)
    if (height === -Infinity) return null
  } else {
    height = (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz
  }
  const border = Math.min(fx, fz, field.width - 1 - fx, field.height - 1 - fz)
  return { height, inside: Math.min(border / BLEND_CELLS, 1) }
}

/**
 * Reads the ground into height fields. Resolves to null when not one region
 * could be read.
 */
export async function createTerrainCollision(
  options: TerrainCollisionOptions
): Promise<TerrainCollisionHandle | null> {
  const fields: HeightField[] = []
  let top = -Infinity
  for (const region of options.regions) {
    const extent = region.bounds.getSize(new THREE.Vector2())
    if (!(extent.x > 0 && extent.y > 0)) continue
    const cell = Math.max(region.cell, Math.max(extent.x, extent.y) / 2048)
    const width = Math.max(Math.ceil(extent.x / cell), 2)
    const height = Math.max(Math.ceil(extent.y / cell), 2)
    const data = await bakeGroundHeights({
      renderer: options.renderer,
      scene: options.scene,
      ground: options.ground,
      exclude: options.exclude,
      minX: region.bounds.min.x,
      minZ: region.bounds.min.y,
      cell,
      width,
      height
    })
    if (!data) continue
    const field: HeightField = {
      data,
      minX: region.bounds.min.x,
      minZ: region.bounds.min.y,
      cell,
      width,
      height
    }
    // A cell holds the height at its centre only: a ridge or a wall between
    // two centres would be missed, so each cell also covers its neighbours.
    widen(field)
    limitSlope(field)
    for (let i = 0; i < data.length; i++) if (data[i] > top) top = data[i]
    fields.push(field)
  }
  if (fields.length === 0 || top === -Infinity) return null

  const groundAt = (x: number, z: number): number => {
    // Finest first. A field counts in full well inside it and less toward its
    // edge, where the fields after it take over; the last one that knows the
    // spot takes whatever share is left.
    let total = 0
    let remaining = 1
    let last = -Infinity
    for (const field of fields) {
      const found = sample(field, x, z)
      if (!found) continue
      last = found.height
      const share = remaining * found.inside
      total += found.height * share
      remaining -= share
      if (remaining < 1e-4) break
    }
    return last === -Infinity ? -Infinity : total + last * remaining
  }

  const handle: TerrainCollisionHandle = {
    enabled: true,
    clearance: 3,
    extraSurface: null,
    floorAt(x, z) {
      const ground = groundAt(x, z)
      const extra = handle.extraSurface ? handle.extraSurface(x, z) : -Infinity
      return Math.max(ground, extra)
    },
    heightAbove(position) {
      // Above everything: no lookup needed.
      if (position.y > top + 1000) return position.y - top
      const floor = handle.floorAt(position.x, position.z)
      return floor === -Infinity ? Infinity : position.y - floor
    },
    clamp(position) {
      if (!handle.enabled) return false
      if (position.y > top + handle.clearance && !handle.extraSurface) return false
      const floor = handle.floorAt(position.x, position.z)
      if (floor === -Infinity) return false
      const lowest = floor + handle.clearance
      if (position.y >= lowest) return false
      position.y = lowest
      return true
    }
  }
  return handle
}
