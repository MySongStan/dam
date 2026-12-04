import * as THREE from 'three/webgpu'

/** One authored tree instance: world position, rotation and scale. */
export interface FoliagePlacement {
  position: THREE.Vector3
  quaternion: THREE.Quaternion
  scale: THREE.Vector3
}

const IDENTITY_POSITION = new THREE.Vector3()
const IDENTITY_SCALE = new THREE.Vector3(1, 1, 1)

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readVec3(value: unknown, fallback: THREE.Vector3): THREE.Vector3 {
  if (!value || typeof value !== 'object') return fallback.clone()
  const record = value as Record<string, unknown>
  return new THREE.Vector3(
    readNumber(record.x, fallback.x),
    readNumber(record.y, fallback.y),
    readNumber(record.z, fallback.z)
  )
}

function readQuaternion(value: unknown): THREE.Quaternion {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  const quaternion = new THREE.Quaternion(
    readNumber(record?.x, 0),
    readNumber(record?.y, 0),
    readNumber(record?.z, 0),
    readNumber(record?.w, 1)
  )
  if (quaternion.lengthSq() < 1e-8) return new THREE.Quaternion()
  return quaternion.normalize()
}

/**
 * Read a SceneForge foliage-points document.
 * Layer species, seeds and other tree parameters are ignored.
 * A non-identity layer transform is applied on top of each point.
 */
export function placementsFromFoliageDocument(data: unknown): FoliagePlacement[] {
  if (!data || typeof data !== 'object') throw new Error('植被点位不是 JSON 对象')
  const layers = (data as { layers?: unknown }).layers
  if (!Array.isArray(layers)) throw new Error('植被点位缺少 layers')

  const placements: FoliagePlacement[] = []
  const position = new THREE.Vector3()
  const quaternion = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  const pointMatrix = new THREE.Matrix4()
  const finalMatrix = new THREE.Matrix4()

  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue
    const record = layer as {
      transform?: { position?: unknown; rotation?: unknown; scale?: unknown }
      points?: unknown
    }
    const points = Array.isArray(record.points) ? record.points : []
    const layerPosition = readVec3(record.transform?.position, IDENTITY_POSITION)
    const layerEuler = readVec3(record.transform?.rotation, IDENTITY_POSITION)
    const layerScale = readVec3(record.transform?.scale, IDENTITY_SCALE)
    const identityLayer =
      layerPosition.lengthSq() === 0 &&
      layerEuler.lengthSq() === 0 &&
      layerScale.x === 1 &&
      layerScale.y === 1 &&
      layerScale.z === 1
    const layerMatrix = identityLayer
      ? null
      : new THREE.Matrix4().compose(
          layerPosition,
          new THREE.Quaternion().setFromEuler(
            new THREE.Euler(layerEuler.x, layerEuler.y, layerEuler.z)
          ),
          layerScale
        )

    for (const point of points) {
      if (!point || typeof point !== 'object') continue
      const source = point as { position?: unknown; quaternion?: unknown; scale?: unknown }
      const pointPosition = readVec3(source.position, new THREE.Vector3(NaN, NaN, NaN))
      if (
        !Number.isFinite(pointPosition.x) ||
        !Number.isFinite(pointPosition.y) ||
        !Number.isFinite(pointPosition.z)
      ) {
        continue
      }
      const pointQuaternion = readQuaternion(source.quaternion)
      const pointScale = readVec3(source.scale, IDENTITY_SCALE)
      if (pointScale.x === 0 && pointScale.y === 0 && pointScale.z === 0) continue

      if (!layerMatrix) {
        placements.push({
          position: pointPosition,
          quaternion: pointQuaternion,
          scale: pointScale
        })
        continue
      }

      pointMatrix.compose(pointPosition, pointQuaternion, pointScale)
      finalMatrix.multiplyMatrices(layerMatrix, pointMatrix)
      finalMatrix.decompose(position, quaternion, scale)
      placements.push({
        position: position.clone(),
        quaternion: quaternion.clone(),
        scale: scale.clone()
      })
    }
  }

  return placements
}

/**
 * Keep a point only when no already-kept point is within `spacing` meters on XZ.
 * The forest footprint stays; dense clumps are opened up.
 */
export function thinFoliagePlacements(
  placements: FoliagePlacement[],
  spacing: number
): FoliagePlacement[] {
  if (!(spacing > 0) || placements.length < 2) return placements

  const grid = new Map<string, FoliagePlacement[]>()
  const kept: FoliagePlacement[] = []
  const spacingSq = spacing * spacing

  for (const placement of placements) {
    const x = placement.position.x
    const z = placement.position.z
    const cellX = Math.floor(x / spacing)
    const cellZ = Math.floor(z / spacing)
    let blocked = false

    for (let ix = cellX - 1; ix <= cellX + 1 && !blocked; ix++) {
      for (let iz = cellZ - 1; iz <= cellZ + 1 && !blocked; iz++) {
        const bucket = grid.get(`${ix}:${iz}`)
        if (!bucket) continue
        for (const other of bucket) {
          const dx = other.position.x - x
          const dz = other.position.z - z
          if (dx * dx + dz * dz < spacingSq) {
            blocked = true
            break
          }
        }
      }
    }
    if (blocked) continue

    const key = `${cellX}:${cellZ}`
    let bucket = grid.get(key)
    if (!bucket) {
      bucket = []
      grid.set(key, bucket)
    }
    bucket.push(placement)
    kept.push(placement)
  }

  return kept
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Fill gaps in an authored forest so crowns sit closer together.
 * Keeps every original point, then places hex-ring candidates at
 * `targetSpacing` that stay inside the forest footprint.
 */
export function densifyFoliagePlacements(
  placements: FoliagePlacement[],
  targetSpacing: number,
  options: { seed?: number; rings?: number } = {}
): FoliagePlacement[] {
  if (!(targetSpacing > 0) || placements.length === 0) return placements.slice()

  const seed = options.seed ?? 20261203
  const rings = Math.max(1, Math.min(options.rings ?? 1, 3))
  const random = mulberry32(seed)
  const minSpacing = targetSpacing * 0.92
  const minSpacingSq = minSpacing * minSpacing
  const footprintRadius = targetSpacing * 2.2
  const footprintRadiusSq = footprintRadius * footprintRadius
  const cellSize = minSpacing
  const footprintReach = Math.ceil(footprintRadius / cellSize) + 1

  const occupied = new Map<string, THREE.Vector3[]>()
  const seeds = new Map<string, THREE.Vector3[]>()
  const result: FoliagePlacement[] = []
  const yawAxis = new THREE.Vector3(0, 1, 0)

  const pushCell = (map: Map<string, THREE.Vector3[]>, x: number, z: number, point: THREE.Vector3) => {
    const key = `${Math.floor(x / cellSize)}:${Math.floor(z / cellSize)}`
    let bucket = map.get(key)
    if (!bucket) {
      bucket = []
      map.set(key, bucket)
    }
    bucket.push(point)
  }

  const tooClose = (x: number, z: number) => {
    const cellX = Math.floor(x / cellSize)
    const cellZ = Math.floor(z / cellSize)
    for (let ix = cellX - 1; ix <= cellX + 1; ix++) {
      for (let iz = cellZ - 1; iz <= cellZ + 1; iz++) {
        const bucket = occupied.get(`${ix}:${iz}`)
        if (!bucket) continue
        for (const other of bucket) {
          const dx = other.x - x
          const dz = other.z - z
          if (dx * dx + dz * dz < minSpacingSq) return true
        }
      }
    }
    return false
  }

  const insideFootprint = (x: number, z: number) => {
    const cellX = Math.floor(x / cellSize)
    const cellZ = Math.floor(z / cellSize)
    for (let ix = cellX - footprintReach; ix <= cellX + footprintReach; ix++) {
      for (let iz = cellZ - footprintReach; iz <= cellZ + footprintReach; iz++) {
        const bucket = seeds.get(`${ix}:${iz}`)
        if (!bucket) continue
        for (const other of bucket) {
          const dx = other.x - x
          const dz = other.z - z
          if (dx * dx + dz * dz <= footprintRadiusSq) return true
        }
      }
    }
    return false
  }

  for (const placement of placements) {
    const copy: FoliagePlacement = {
      position: placement.position.clone(),
      quaternion: placement.quaternion.clone(),
      scale: placement.scale.clone()
    }
    result.push(copy)
    pushCell(occupied, copy.position.x, copy.position.z, copy.position)
    pushCell(seeds, copy.position.x, copy.position.z, copy.position)
  }

  const originals = result.slice()
  for (const anchor of originals) {
    for (let ring = 1; ring <= rings; ring++) {
      const radius = targetSpacing * ring
      const sides = 6 * ring
      const phase = random() * Math.PI * 2
      for (let i = 0; i < sides; i++) {
        const angle = phase + (i / sides) * Math.PI * 2
        const jitter = (random() - 0.5) * targetSpacing * 0.18
        const x = anchor.position.x + Math.cos(angle) * (radius + jitter)
        const z = anchor.position.z + Math.sin(angle) * (radius + jitter)
        if (tooClose(x, z)) continue
        if (!insideFootprint(x, z)) continue

        const quaternion = anchor.quaternion.clone()
        quaternion.multiply(
          new THREE.Quaternion().setFromAxisAngle(yawAxis, (random() - 0.5) * 0.7)
        )
        const fill: FoliagePlacement = {
          position: new THREE.Vector3(x, anchor.position.y + (random() - 0.5) * 0.35, z),
          quaternion,
          scale: anchor.scale.clone().multiplyScalar(0.92 + random() * 0.16)
        }
        result.push(fill)
        pushCell(occupied, x, z, fill.position)
      }
    }
  }

  return result
}

export async function loadFoliagePoints(
  url: string,
  signal?: AbortSignal
): Promise<FoliagePlacement[]> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`植被点位请求失败：HTTP ${response.status}`)
  const placements = placementsFromFoliageDocument(await response.json())
  if (placements.length === 0) throw new Error('植被点位为空')
  return placements
}
