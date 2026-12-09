import * as THREE from 'three/webgpu'
import {
  Fn,
  cameraPosition,
  float,
  length,
  mix,
  positionLocal,
  positionWorld,
  sin,
  smoothstep,
  uniform,
  uv
} from 'three/tsl'
import { CENTER, MeshBVH } from 'three-mesh-bvh'
import { Billboard, Tree } from '@dgreenheck/ez-tree'
import { thinFoliagePlacements, type FoliagePlacement } from './FoliagePoints'
import { createTreeGpuCull, type TreeGpuCullHandle } from './TreeGpuCull'
import {
  applySeasonLeafColor,
  isEvergreenPreset,
  readLeafMeanLuminance,
  setSeasonLeafTint
} from './TreeSeason'

/**
 * Instanced LOD tree field.
 *
 * Trees come from authored points (or random surface scatter). Drawing uses
 * one InstancedMesh pair per (species, LOD) — not per chunk — to keep draw
 * calls tiny (~species × LOD × 2). Spatial chunks only drive CPU frustum
 * culling: off-screen chunks drop their instances from every bucket.
 *
 * Far LOD is an ez-tree billboard impostor (leaves only, no bark mesh).
 * LOD changes rewrite only the touched buckets' instance matrices.
 */

interface TreeSpecies {
  /** ez-tree preset name. */
  preset: string
  /** Share of the total tree budget. */
  weight: number
  /** Multiplier applied to the scene-derived target tree height. */
  heightFactor: number
  /**
   * Multiplies the preset leaf albedo after load.
   * Broadleaf greens are lifted under midday sun; pine stays subtler.
   */
  leafLift?: THREE.Color
}

const TREE_SPECIES: TreeSpecies[] = [
  {
    preset: 'Pine Medium',
    weight: 0.56,
    heightFactor: 1.15,
    // Bright vivid green — lift value hard so midday maps don't read muddy.
    leafLift: new THREE.Color(1.15, 1.45, 1.05)
  },
  {
    preset: 'Pine Small',
    weight: 0.34,
    heightFactor: 0.78,
    leafLift: new THREE.Color(1.12, 1.48, 1.02)
  },
  {
    // Last entry takes the remainder, so this stays a sparse accent.
    preset: 'Oak Medium',
    weight: 0.1,
    heightFactor: 1.0,
    leafLift: new THREE.Color(1.1, 1.4, 1.0)
  }
]

/**
 * Authored NN spacing is ~9 m. Densify down to this spacing so the canopy
 * reads as a continuous carpet (fig.1). Thin only rejects accidental overlaps.
 */
/** Authored points are ~9 m apart; only drop accidental overlaps. */
const PLACEMENT_MIN_SPACING = 9.5

interface LodDetail {
  sectionStride?: number
  segmentFactor?: number
  leafStride?: number
  leafScale?: number
  billboard?: string
}

interface LodLevel {
  distance: number
  detail: LodDetail
}

/**
 * Three LOD levels (camera-to-instance metres).
 * Mid thins the mesh; far switches to a single-plane impostor (cheaper draws).
 */
const LOD_LEVELS: LodLevel[] = [
  { distance: 0, detail: {} },
  {
    distance: 220,
    detail: { sectionStride: 3, segmentFactor: 0.55, leafStride: 3, leafScale: 1.7 }
  },
  {
    // Impostor: billboard leaves only (no bark InstancedMesh).
    distance: 900,
    detail: {
      sectionStride: 16,
      segmentFactor: 0.18,
      leafStride: 14,
      leafScale: 3.2,
      billboard: Billboard.Single
    }
  }
]

/** Only the nearest trunk LOD casts shadows. Leaf alpha-test shadows are skipped. */
const SHADOW_LOD_LEVELS = 1

const LOD_HYSTERESIS = 0.05
const MAX_SURFACE_NORMAL_Y = 0.55
const UP = new THREE.Vector3(0, 1, 0)
const DOWN = new THREE.Vector3(0, -1, 0)

/** Rough target number of trees per spatial chunk. */
const TARGET_TREES_PER_CHUNK = 300
const MAX_CHUNK_GRID = 4

export interface TreeScatterOptions {
  /** Model root whose surface receives randomly scattered trees. */
  target?: THREE.Object3D
  /**
   * Authored instances. When this list is non-empty it replaces random
   * surface sampling. Each entry is a world position, rotation and scale.
   */
  placements?: FoliagePlacement[]
  /** Optional water meshes; random candidates below the water surface are rejected. */
  waterObstacles?: THREE.Object3D[]
  /** Number of trees to place when scattering at random. */
  count?: number
  /** Deterministic seed for species choice, positions, rotation and scale. */
  seed?: number
  /** Hard cap on rejected candidates per tree. */
  maxAttemptsPerTree?: number
  /** Initial global size multiplier (1 = placement scale). */
  scale?: number
  /** Initial wind sway amplitude. */
  windStrength?: number
  /** Initial wind oscillation rate. */
  windFrequency?: number
  /** Whether near-LOD instances cast shadows. */
  castShadow?: boolean
  /** Show / hide the whole field. */
  visible?: boolean
  /** WebGPU renderer — enables compute cull + indirect draws when set. */
  renderer?: THREE.WebGPURenderer
  /** Opt out of GPU cull (CPU chunk/LOD path). Default: on when renderer is set. */
  gpuCull?: boolean
}

/** Live knobs exposed to the debug GUI. */
export interface TreeScatterRuntimeParams {
  visible: boolean
  scale: number
  windStrength: number
  windFrequency: number
  castShadow: boolean
}

export interface TreeScatterHandle {
  group: THREE.Group
  /** Trees kept after spacing thin / scatter (what is drawn). */
  count: number
  /** Raw authored points before thin, or the scatter budget when random. */
  sourceCount: number
  /** Placement seed used when this field was built. */
  seed: number
  /** Requested placement budget (actual count may be lower). */
  requestedCount: number
  /** Horizontal thin spacing used for authored points (metres). */
  minSpacing: number
  params: TreeScatterRuntimeParams
  setVisible: (value: boolean) => void
  setScale: (value: number) => void
  setWindStrength: (value: number) => void
  setWindFrequency: (value: number) => void
  setCastShadow: (value: boolean) => void
  /** Multiply each species' leaf color. White leaves the original colors. */
  setLeafColor: (value: string) => void
  /** Multiply each species' bark color. White leaves the original colors. */
  setBarkColor: (value: string) => void
  /** GPU cull active (compute + indirect). */
  gpuCull: boolean
  update: (camera: THREE.Camera, elapsedSeconds: number) => void
  dispose: () => void
}

interface SurfacePatch {
  bvh: MeshBVH
  matrixWorld: THREE.Matrix4
  inverseMatrixWorld: THREE.Matrix4
  normalMatrix: THREE.Matrix3
}

interface GeometryPair {
  branches: THREE.BufferGeometry
  leaves: THREE.BufferGeometry
}

interface TreeTemplate {
  tree: Tree
  geometries: GeometryPair[]
  barkMaterial: THREE.Material | THREE.Material[]
  leafMaterial: THREE.Material | THREE.Material[]
  barkColors: TintedColor[]
  leafColors: TintedColor[]
  baseScale: number
}

interface TintedColor {
  material: THREE.Material
  baseColor: THREE.Color
}

interface TreeSpot {
  speciesIndex: number
  position: THREE.Vector3
  quaternion: THREE.Quaternion
  /** Placement scale before the live global multiplier. */
  baseScale: THREE.Vector3
  scale: THREE.Vector3
  /** Current LOD bucket. -1 until the first assignment. */
  level: number
  /** Slot inside the current bucket. -1 while unassigned. */
  slot: number
  chunk: Chunk | null
}

interface Bucket {
  level: number
  /** Null on impostor LOD — leaves-only billboard. */
  bark: THREE.InstancedMesh | null
  leaf: THREE.InstancedMesh
  count: number
  /** Spot occupying each active slot; used for swap-removal. */
  slotToSpot: Array<TreeSpot | null>
}

interface Chunk {
  spots: TreeSpot[]
  /** Static bound covering every tree in the chunk at every LOD. */
  sphere: THREE.Sphere
  /** Filled each frame by assignLOD frustum test. */
  inFrustum: boolean
}

interface TreeFieldDebug {
  levels: LodLevel[]
  spotCount: number
  chunkCount: number
  counts: () => number[][]
  triangles: () => number[][]
  windTime: () => number
  leafMap: () => boolean
  tick: (seconds: number) => void
  assignLOD: (camera: THREE.Camera) => void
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

function shuffle<T>(items: T[], random: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[items[i], items[j]] = [items[j], items[i]]
  }
  return items
}

/** Species are decided before positions so the forest layout is not biased. */
function buildSpeciesPlan(count: number, random: () => number): number[] {
  const plan: number[] = []
  let assigned = 0
  for (let i = 0; i < TREE_SPECIES.length; i++) {
    const speciesCount =
      i === TREE_SPECIES.length - 1
        ? count - assigned
        : Math.max(0, Math.round(count * TREE_SPECIES[i].weight))
    assigned += speciesCount
    for (let j = 0; j < speciesCount; j++) plan.push(i)
  }
  return shuffle(plan, random)
}

function buildSurfacePatches(target: THREE.Object3D): SurfacePatch[] {
  const patches: SurfacePatch[] = []
  target.updateMatrixWorld(true)

  target.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || !mesh.geometry) return

    const geometry = mesh.geometry as THREE.BufferGeometry
    const position = geometry.getAttribute('position')
    if (!position || !geometry.index) return

    const bvh = new MeshBVH(geometry, {
      strategy: CENTER,
      targetLeafSize: 20
    })

    patches.push({
      bvh,
      matrixWorld: mesh.matrixWorld.clone(),
      inverseMatrixWorld: mesh.matrixWorld.clone().invert(),
      normalMatrix: new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld)
    })
  })

  return patches
}

function createSurfaceSampler(patches: SurfacePatch[], box: THREE.Box3) {
  const down = DOWN.clone()
  const worldRay = new THREE.Ray()
  const localRay = new THREE.Ray()
  const worldPoint = new THREE.Vector3()
  const worldNormal = new THREE.Vector3()

  const top = box.max.y + Math.max(box.max.y - box.min.y, 1) * 0.05
  const width = Math.max(box.max.x - box.min.x, 0.0001)
  const depth = Math.max(box.max.z - box.min.z, 0.0001)

  return (random: () => number): { point: THREE.Vector3; normal: THREE.Vector3 } | null => {
    const x = box.min.x + random() * width
    const z = box.min.z + random() * depth
    worldRay.origin.set(x, top, z)
    worldRay.direction.copy(down)

    let bestPoint: THREE.Vector3 | null = null
    let bestNormal: THREE.Vector3 | null = null
    let bestY = -Infinity

    for (const patch of patches) {
      localRay.copy(worldRay).applyMatrix4(patch.inverseMatrixWorld)
      const hit = patch.bvh.raycastFirst(localRay, THREE.DoubleSide)
      if (!hit) continue

      worldPoint.copy(hit.point).applyMatrix4(patch.matrixWorld)
      if (worldPoint.y <= bestY) continue

      const localNormal = hit.normal ?? hit.face?.normal
      bestY = worldPoint.y
      bestPoint = worldPoint.clone()
      bestNormal = localNormal
        ? worldNormal.copy(localNormal).applyMatrix3(patch.normalMatrix).normalize().clone()
        : null
    }

    if (!bestPoint) return null
    return { point: bestPoint, normal: bestNormal ?? UP.clone() }
  }
}

function isSubmerged(
  point: THREE.Vector3,
  topY: number,
  waterObstacles: THREE.Object3D[],
  raycaster: THREE.Raycaster
): boolean {
  if (waterObstacles.length === 0) return false
  raycaster.ray.origin.set(point.x, topY, point.z)
  raycaster.ray.direction.copy(DOWN)
  const hits = raycaster.intersectObjects(waterObstacles, false)
  return hits.length > 0 && hits[0].point.y > point.y + 0.5
}

/**
 * Leaf material for InstancedMesh.
 *
 * ez-tree's stock leaf material scales each leaf around `aCenter` inside its
 * positionNode. three applies the instance matrix to `positionLocal` before a
 * material positionNode runs, while `aCenter` stays in tree-local space. That
 * mismatch makes the distance-based leaf enlargement multiply the instance
 * translation and pull leaves away from trunks.
 *
 * This material keeps the leaf map/tint/alpha-test and a wind sway that is
 * safe in post-instance space, and drops the broken aCenter/growth logic.
 * Distance visibility is handled by the four LOD geometries' leafScale values.
 */
function createInstancedLeafMaterial(
  sourceMaterial: THREE.Material | THREE.Material[],
  opts: { evergreen: boolean; leafTint: THREE.Color }
): THREE.MeshStandardNodeMaterial {
  const source = (Array.isArray(sourceMaterial) ? sourceMaterial[0] : sourceMaterial) as
    THREE.MeshStandardNodeMaterial

  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'instanced-leaves'
  // Custom material: no aCenter/growth position node, so instancing stays intact.
  material.map = source.map ?? null
  // Authored lift on material.color; season palette tint stays white unless GUI overrides.
  material.color.copy(opts.leafTint)
  material.side = THREE.DoubleSide
  material.alphaTest = 0.3
  material.metalness = 0
  material.roughness = 1
  material.dithering = true
  material.transparent = false
  material.depthWrite = true

  const uTime = uniform(0)
  const uWindStrength = uniform(new THREE.Vector3(0.5, 0, 0.5))
  const uWindFrequency = uniform(0.5)
  const uWindScale = uniform(70)

  material.positionNode = Fn(() => {
    // positionLocal is already in instance space here; adding the sway in the
    // same space keeps every leaf attached to its branch.
    const phase = sin(positionLocal.x.add(positionLocal.z).div(uWindScale)).mul(Math.PI * 2)
    const time = uTime.mul(uWindFrequency)
    const sway = sin(time.add(phase))
      .mul(0.5)
      .add(sin(time.mul(2).add(phase.mul(1.3))).mul(0.3))
      .add(sin(time.mul(5).add(phase.mul(1.5))).mul(0.2))

    return positionLocal.add(uWindStrength.mul(uv().y).mul(sway))
  })()

  // Stock ez-tree lowers alphaTest with camera distance to keep far foliage
  // from mipmap-thinning away. Replicate that in a safe fragment-space node
  // (no aCenter / positionLocal interaction).
  material.alphaTestNode = Fn(() => {
    const distance = length(positionWorld.sub(cameraPosition))
    // Slightly later thin-out than stock ez-tree, aligned with mid LOD (~650 m).
    return mix(float(0.3), float(0.12), smoothstep(350, 1100, distance))
  })()

  applySeasonLeafColor(material, {
    evergreen: opts.evergreen,
    leafTint: new THREE.Color(0xffffff),
    meanLuminance: readLeafMeanLuminance(source)
  })

  material.userData.uniforms = { uTime, uWindStrength, uWindFrequency, uWindScale }
  return material
}

function tintTargets(material: THREE.Material | THREE.Material[]): TintedColor[] {
  const list = Array.isArray(material) ? material : [material]
  const targets: TintedColor[] = []
  for (const item of list) {
    const color = (item as THREE.MeshStandardMaterial).color
    if (color?.isColor) targets.push({ material: item, baseColor: color.clone() })
  }
  return targets
}

function applyColorTint(targets: TintedColor[], tint: THREE.Color) {
  for (const target of targets) {
    const next = target.baseColor.clone().multiply(tint)
    const color = (target.material as THREE.MeshStandardMaterial).color
    color.copy(next)
    // Season palette tint follows the GUI multiply (default white).
    setSeasonLeafTint(target.material, tint)
  }
}

function buildTemplate(species: TreeSpecies, targetHeight: number): TreeTemplate {
  // One host tree per species owns the bark/leaf materials and the skeleton.
  // Never call generate()/loadPreset() again after this point.
  const tree = new Tree()
  tree.loadPreset(species.preset)
  tree.options.leaves.tint = 0xffffff
  tree.generate()
  const evergreen = tree.isEvergreen || isEvergreenPreset(species.preset)
  const leafTint = (species.leafLift ?? new THREE.Color(1, 1, 1)).clone()

  // Replace the stock leaf material (which contains the instancing-unsafe
  // aCenter/distance node) with the instanced-safe version. tree.update() reads
  // tree.leavesMesh.material.userData.uniforms.uTime, so wind keeps working.
  const originalLeafMaterials = Array.isArray(tree.leavesMesh.material)
    ? tree.leavesMesh.material
    : [tree.leavesMesh.material]
  const instancedLeafMaterial = createInstancedLeafMaterial(tree.leavesMesh.material, {
    evergreen,
    leafTint
  })
  tree.leavesMesh.material = instancedLeafMaterial
  for (const material of originalLeafMaterials) material.dispose()

  // createGeometry() returns fresh geometries for each LOD level. The tree's
  // own meshes are not used in the scene.
  const geometries = LOD_LEVELS.map((level) => tree.createGeometry(level.detail))
  const lod0 = geometries[0]
  const box = new THREE.Box3()
  box.setFromBufferAttribute(lod0.branches.getAttribute('position') as THREE.BufferAttribute)
  const leafBox = new THREE.Box3().setFromBufferAttribute(
    lod0.leaves.getAttribute('position') as THREE.BufferAttribute
  )
  box.union(leafBox)
  const rawHeight = Math.max(box.max.y - box.min.y, 0.0001)
  const baseScale = (targetHeight * species.heightFactor) / rawHeight

  return {
    tree,
    geometries,
    barkMaterial: tree.branchesMesh.material,
    leafMaterial: instancedLeafMaterial,
    barkColors: tintTargets(tree.branchesMesh.material),
    leafColors: tintTargets(instancedLeafMaterial),
    baseScale
  }
}

export function createTreeScatter(options: TreeScatterOptions): TreeScatterHandle {
  const {
    target,
    placements,
    waterObstacles = [],
    count = 3000,
    seed = 20261112,
    maxAttemptsPerTree = 60,
    scale: initialScale = 1,
    windStrength: initialWindStrength = 0.5,
    windFrequency: initialWindFrequency = 0.5,
    castShadow: initialCastShadow = true,
    visible: initialVisible = true,
    renderer = undefined,
    gpuCull: gpuCullOption
  } = options
  const wantGpuCull = Boolean(renderer) && gpuCullOption !== false

  const usePlacements = (placements?.length ?? 0) > 0
  const sourceCount = usePlacements ? (placements?.length ?? 0) : count
  let keptPlacements: FoliagePlacement[] | null = null
  if (usePlacements && placements) {
    // Skip densify while GPU cull is active — 2.5× instances was killing FPS.
    // Authored points are already ~9 m apart.
    keptPlacements = thinFoliagePlacements(placements, PLACEMENT_MIN_SPACING)
    console.info(
      `植被：源点 ${placements.length}，抽稀间距 ${PLACEMENT_MIN_SPACING} m，保留 ${keptPlacements.length}（松/橡）。`
    )
  }
  const speciesCatalog = TREE_SPECIES
  const requestedCount = keptPlacements ? keptPlacements.length : count

  const runtime: TreeScatterRuntimeParams = {
    visible: initialVisible,
    scale: initialScale,
    windStrength: initialWindStrength,
    windFrequency: initialWindFrequency,
    castShadow: initialCastShadow
  }

  const random = mulberry32(seed)

  const emptyHandle = (): TreeScatterHandle => {
    const group = new THREE.Group()
    group.name = 'TreeScatter'
    group.visible = runtime.visible
    return {
      group,
      count: 0,
      sourceCount,
      seed,
      requestedCount,
      minSpacing: PLACEMENT_MIN_SPACING,
      params: runtime,
      gpuCull: false,
      setVisible: (value) => {
        runtime.visible = value
        group.visible = value
      },
      setScale: (value) => {
        runtime.scale = value
      },
      setWindStrength: (value) => {
        runtime.windStrength = value
      },
      setWindFrequency: (value) => {
        runtime.windFrequency = value
      },
      setCastShadow: (value) => {
        runtime.castShadow = value
      },
      setLeafColor: () => {},
      setBarkColor: () => {},
      update: () => {},
      dispose: () => {}
    }
  }

  if (!usePlacements && !target) return emptyHandle()

  const box = !usePlacements && target ? new THREE.Box3().setFromObject(target) : null
  if (box?.isEmpty()) return emptyHandle()

  const targetHeight = box ? Math.max((box.max.y - box.min.y) * 0.12, 20) : 1
  const templates = speciesCatalog.map((species) => buildTemplate(species, targetHeight))
  const spots: TreeSpot[] = []

  if (keptPlacements) {
    const speciesPlan = buildSpeciesPlan(keptPlacements.length, random)
    for (let i = 0; i < keptPlacements.length; i++) {
      const placement = keptPlacements[i]
      const baseScale = placement.scale.clone()
      spots.push({
        speciesIndex: speciesPlan[i],
        position: placement.position.clone(),
        quaternion: placement.quaternion.clone(),
        baseScale,
        scale: baseScale.clone().multiplyScalar(runtime.scale),
        level: -1,
        slot: -1,
        chunk: null
      })
    }
  } else if (box && target) {
    const speciesPlan = buildSpeciesPlan(count, random)
    const patches = buildSurfacePatches(target)
    const sampleSurface = createSurfaceSampler(patches, box)

    const rayWidth = Math.max(box.max.x - box.min.x, 1)
    const rayDepth = Math.max(box.max.z - box.min.z, 1)
    const minSpacing = Math.sqrt((rayWidth * rayDepth) / Math.max(count, 1)) * 0.35
    const minSpacingSq = minSpacing * minSpacing

    const waterRaycaster = new THREE.Raycaster()
    waterRaycaster.far = Math.max(box.max.y - box.min.y, 1) * 4
    const topY = box.max.y + Math.max(box.max.y - box.min.y, 1) * 0.05
    const placedPositions: THREE.Vector3[] = []

    for (let i = 0; i < speciesPlan.length; i++) {
      let accepted = false

      for (let attempt = 0; attempt < maxAttemptsPerTree && !accepted; attempt++) {
        const sample = sampleSurface(random)
        if (!sample) continue
        if (sample.normal.y < MAX_SURFACE_NORMAL_Y) continue
        if (isSubmerged(sample.point, topY, waterObstacles, waterRaycaster)) continue

        let tooClose = false
        for (const other of placedPositions) {
          if (other.distanceToSquared(sample.point) < minSpacingSq) {
            tooClose = true
            break
          }
        }
        if (tooClose) continue

        const template = templates[speciesPlan[i]]
        const scaleJitter = 0.85 + random() * 0.35
        const base = template.baseScale * scaleJitter
        const baseScale = new THREE.Vector3(base, base, base)
        const scale = baseScale.clone().multiplyScalar(runtime.scale)
        const quaternion = new THREE.Quaternion().setFromAxisAngle(UP, random() * Math.PI * 2)
        const position = sample.point.clone()
        position.y -= Math.min(scale.y * 0.02, 0.8)

        spots.push({
          speciesIndex: speciesPlan[i],
          position,
          quaternion,
          baseScale,
          scale,
          level: -1,
          slot: -1,
          chunk: null
        })
        placedPositions.push(sample.point)
        accepted = true
      }
    }

    if (spots.length < count) {
      console.warn(`植被：目标 ${count} 棵，实际放置 ${spots.length} 棵（候选点位于空白处或坡度过陡）。`)
    }
  }

  if (spots.length === 0) return emptyHandle()

  // Chunk bounds use the unscaled tree mesh times the largest instance scale.
  let rawHeight = 0
  let rawRadius = 0
  for (const template of templates) {
    const allBox = new THREE.Box3()
    for (const geometryPair of template.geometries) {
      const treeBox = new THREE.Box3().setFromBufferAttribute(
        geometryPair.branches.getAttribute('position') as THREE.BufferAttribute
      )
      treeBox.union(
        new THREE.Box3().setFromBufferAttribute(
          geometryPair.leaves.getAttribute('position') as THREE.BufferAttribute
        )
      )
      allBox.union(treeBox)
    }
    rawHeight = Math.max(rawHeight, allBox.max.y - allBox.min.y)
    rawRadius = Math.max(
      rawRadius,
      Math.max(
        Math.abs(allBox.min.x),
        Math.abs(allBox.max.x),
        Math.abs(allBox.min.z),
        Math.abs(allBox.max.z)
      )
    )
  }

  let maxAbsScale = 0
  for (const spot of spots) {
    maxAbsScale = Math.max(
      maxAbsScale,
      Math.abs(spot.scale.x),
      Math.abs(spot.scale.y),
      Math.abs(spot.scale.z)
    )
  }
  const maxTreeHeight = rawHeight * Math.max(maxAbsScale, 0.0001)
  const maxTreeRadius = rawRadius * Math.max(maxAbsScale, 0.0001)

  const group = new THREE.Group()
  group.name = 'TreeScatter'
  group.visible = runtime.visible

  type LeafUniforms = {
    uTime: { value: number }
    uWindStrength: { value: THREE.Vector3 }
    uWindFrequency: { value: number }
    uWindScale: { value: number }
  }

  function leafUniformsOf(template: TreeTemplate): LeafUniforms | null {
    const material = (
      Array.isArray(template.leafMaterial) ? template.leafMaterial[0] : template.leafMaterial
    ) as THREE.Material & { userData?: { uniforms?: LeafUniforms } }
    return material.userData?.uniforms ?? null
  }

  function applyWindToMaterials() {
    for (const template of templates) {
      const uniforms = leafUniformsOf(template)
      if (!uniforms) continue
      uniforms.uWindStrength.value.set(
        runtime.windStrength,
        0,
        runtime.windStrength
      )
      uniforms.uWindFrequency.value = runtime.windFrequency
    }
  }

  applyWindToMaterials()

  // Spatial chunks: CPU frustum culling only (no per-chunk meshes).
  const treeBounds = new THREE.Box3().setFromPoints(spots.map((spot) => spot.position))
  const gridSize = Math.max(
    2,
    Math.min(MAX_CHUNK_GRID, Math.round(Math.sqrt(spots.length / TARGET_TREES_PER_CHUNK)))
  )
  const cellWidth = Math.max((treeBounds.max.x - treeBounds.min.x) / gridSize, 1)
  const cellDepth = Math.max((treeBounds.max.z - treeBounds.min.z) / gridSize, 1)

  const chunks: Chunk[] = []
  const chunkMap = new Map<string, Chunk>()

  for (const spot of spots) {
    const cellX = Math.min(
      gridSize - 1,
      Math.max(0, Math.floor((spot.position.x - treeBounds.min.x) / cellWidth))
    )
    const cellZ = Math.min(
      gridSize - 1,
      Math.max(0, Math.floor((spot.position.z - treeBounds.min.z) / cellDepth))
    )
    const key = `${cellX}:${cellZ}`

    let chunk = chunkMap.get(key)
    if (!chunk) {
      chunk = {
        spots: [],
        sphere: new THREE.Sphere(),
        inFrustum: true
      }
      chunkMap.set(key, chunk)
      chunks.push(chunk)
    }

    chunk.spots.push(spot)
    spot.chunk = chunk
  }

  for (const chunk of chunks) {
    const chunkBox = new THREE.Box3().setFromPoints(chunk.spots.map((spot) => spot.position))
    chunkBox.min.x -= maxTreeRadius
    chunkBox.max.x += maxTreeRadius
    chunkBox.min.z -= maxTreeRadius
    chunkBox.max.z += maxTreeRadius
    chunkBox.max.y += maxTreeHeight
    chunkBox.getBoundingSphere(chunk.sphere)
  }

  // One InstancedMesh set per (species, LOD) for the whole field → few draws.
  const speciesCapacity = speciesCatalog.map((_, speciesIndex) =>
    spots.reduce((n, spot) => n + (spot.speciesIndex === speciesIndex ? 1 : 0), 0)
  )

  const globalBuckets: Bucket[][] = speciesCatalog.map((_, speciesIndex) => {
    const capacity = Math.max(1, speciesCapacity[speciesIndex])
    const template = templates[speciesIndex]
    return LOD_LEVELS.map((lod, levelIndex) => {
      const impostor = Boolean(lod.detail.billboard)
      const leaf = new THREE.InstancedMesh(
        template.geometries[levelIndex].leaves,
        template.leafMaterial,
        capacity
      )
      leaf.name = `TreeLeaf_S${speciesIndex}_LOD${levelIndex}`
      leaf.count = 0
      leaf.visible = false
      leaf.frustumCulled = false
      leaf.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      leaf.receiveShadow = true
      leaf.castShadow = false
      group.add(leaf)

      let bark: THREE.InstancedMesh | null = null
      if (!impostor) {
        bark = new THREE.InstancedMesh(
          template.geometries[levelIndex].branches,
          template.barkMaterial,
          capacity
        )
        bark.name = `TreeBark_S${speciesIndex}_LOD${levelIndex}`
        bark.count = 0
        bark.visible = false
        bark.frustumCulled = false
        bark.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
        bark.receiveShadow = true
        bark.castShadow = runtime.castShadow && levelIndex < SHADOW_LOD_LEVELS
        group.add(bark)
      }

      return {
        level: levelIndex,
        bark,
        leaf,
        count: 0,
        slotToSpot: new Array<TreeSpot | null>(capacity).fill(null)
      }
    })
  })

  const matrix = new THREE.Matrix4()
  const frustum = new THREE.Frustum()
  const projScreen = new THREE.Matrix4()

  let gpuCullHandle: TreeGpuCullHandle | null = null
  const sourceMatrices = new Float32Array(spots.length * 16)

  function rebuildSourceMatrices() {
    for (let i = 0; i < spots.length; i++) {
      const spot = spots[i]
      matrix.compose(spot.position, spot.quaternion, spot.scale)
      matrix.toArray(sourceMatrices, i * 16)
    }
  }

  if (wantGpuCull) {
    rebuildSourceMatrices()
    const positions = new Float32Array(spots.length * 3)
    const radii = new Float32Array(spots.length)
    const speciesIds = new Uint32Array(spots.length)
    const radius = Math.max(maxTreeRadius, maxTreeHeight * 0.35, 1)
    for (let i = 0; i < spots.length; i++) {
      const spot = spots[i]
      positions[i * 3] = spot.position.x
      positions[i * 3 + 1] = spot.position.y
      positions[i * 3 + 2] = spot.position.z
      radii[i] = radius * Math.max(spot.scale.x, spot.scale.y, spot.scale.z)
      speciesIds[i] = spot.speciesIndex
    }

    const gpuBuckets = []
    for (let speciesIndex = 0; speciesIndex < speciesCatalog.length; speciesIndex++) {
      const capacity = Math.max(1, speciesCapacity[speciesIndex])
      for (let levelIndex = 0; levelIndex < LOD_LEVELS.length; levelIndex++) {
        const bucket = globalBuckets[speciesIndex][levelIndex]
        gpuBuckets.push({
          species: speciesIndex,
          lod: levelIndex,
          capacity,
          leaf: bucket.leaf,
          bark: bucket.bark,
          leafIndexCount: bucket.leaf.geometry.getIndex()?.count ?? 0,
          barkIndexCount: bucket.bark?.geometry.getIndex()?.count ?? 0
        })
      }
    }

    gpuCullHandle = createTreeGpuCull({
      positions,
      radii,
      matrices: sourceMatrices,
      species: speciesIds,
      speciesCount: speciesCatalog.length,
      lodCount: LOD_LEVELS.length,
      lodDistances: LOD_LEVELS.map((level) => level.distance),
      buckets: gpuBuckets
    })

    if (gpuCullHandle) {
      console.info(
        `植被：GPU 剔除 + 间接绘制已启用（${spots.length} 棵，${gpuBuckets.length} 个 bucket）`
      )
    } else {
      console.warn('植被：GPU 剔除初始化失败，回退 CPU LOD')
    }
  }

  function writeSpot(spot: TreeSpot, bucket: Bucket, slot: number) {
    matrix.compose(spot.position, spot.quaternion, spot.scale)
    bucket.bark?.setMatrixAt(slot, matrix)
    bucket.leaf.setMatrixAt(slot, matrix)
  }

  function addSpot(spot: TreeSpot, bucket: Bucket, touched: Set<Bucket>) {
    const slot = bucket.count++
    writeSpot(spot, bucket, slot)
    bucket.slotToSpot[slot] = spot
    spot.slot = slot
    touched.add(bucket)
  }

  /** Swap-remove keeps the bucket compact and writes at most two instances. */
  function removeSpot(spot: TreeSpot, bucket: Bucket, touched: Set<Bucket>) {
    const slot = spot.slot
    const last = bucket.count - 1
    if (slot < 0 || slot > last) return

    if (slot !== last) {
      const lastSpot = bucket.slotToSpot[last]
      if (lastSpot) {
        writeSpot(lastSpot, bucket, slot)
        bucket.slotToSpot[slot] = lastSpot
        lastSpot.slot = slot
      }
    }

    bucket.slotToSpot[last] = null
    bucket.count = last
    spot.slot = -1
    touched.add(bucket)
  }

  function syncBucket(bucket: Bucket) {
    const visible = bucket.count > 0
    if (bucket.bark) {
      bucket.bark.count = bucket.count
      bucket.bark.visible = visible
      bucket.bark.instanceMatrix.needsUpdate = true
    }
    bucket.leaf.count = bucket.count
    bucket.leaf.visible = visible
    bucket.leaf.instanceMatrix.needsUpdate = true
  }

  function assignLOD(camera: THREE.Camera) {
    projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    frustum.setFromProjectionMatrix(projScreen)

    for (const chunk of chunks) {
      chunk.inFrustum = frustum.intersectsSphere(chunk.sphere)
    }

    const touched = new Set<Bucket>()

    for (const spot of spots) {
      const chunk = spot.chunk
      if (!chunk) continue

      // Off-screen chunk: drop instance from any LOD bucket.
      if (!chunk.inFrustum) {
        if (spot.level >= 0) {
          const oldBucket = globalBuckets[spot.speciesIndex]?.[spot.level]
          if (oldBucket) removeSpot(spot, oldBucket, touched)
          spot.level = -1
        }
        continue
      }

      const distance = camera.position.distanceTo(spot.position)
      let level = spot.level < 0 ? 0 : spot.level

      while (
        level < LOD_LEVELS.length - 1 &&
        distance > LOD_LEVELS[level + 1].distance * (1 + LOD_HYSTERESIS)
      ) {
        level++
      }
      while (level > 0 && distance < LOD_LEVELS[level].distance * (1 - LOD_HYSTERESIS)) {
        level--
      }

      if (level === spot.level) continue

      const newBucket = globalBuckets[spot.speciesIndex]?.[level]
      if (!newBucket) continue

      if (spot.level >= 0) {
        const oldBucket = globalBuckets[spot.speciesIndex]?.[spot.level]
        if (oldBucket) removeSpot(spot, oldBucket, touched)
      }

      addSpot(spot, newBucket, touched)
      spot.level = level
    }

    if (touched.size === 0) return
    for (const bucket of touched) syncBucket(bucket)
  }

  // Debug handle from docs/instanced-lod.md step 8. Guarded for non-browser use.
  const debugHost =
    typeof window !== 'undefined'
      ? (window as unknown as { treeFieldDebug?: TreeFieldDebug | null })
      : null

  if (debugHost) {
    debugHost.treeFieldDebug = {
      levels: LOD_LEVELS,
      spotCount: spots.length,
      chunkCount: chunks.length,
      counts: () =>
        templates.map((_, speciesIndex) =>
          LOD_LEVELS.map((_, levelIndex) => globalBuckets[speciesIndex]?.[levelIndex]?.count ?? 0)
        ),
      triangles: () =>
        templates.map((template) =>
          template.geometries.map(
            (geometryPair) =>
              ((geometryPair.branches.index?.count ?? 0) +
                (geometryPair.leaves.index?.count ?? 0)) /
              3
          )
        ),
      windTime: () => {
        const leafMaterial = templates[0].leafMaterial as THREE.Material & {
          userData?: { uniforms?: Record<string, { value?: unknown }> }
        }
        const time = leafMaterial.userData?.uniforms?.uTime?.value
        return typeof time === 'number' ? time : -1
      },
      leafMap: () =>
        Boolean((templates[0].leafMaterial as THREE.MeshStandardNodeMaterial).map),
      tick: (seconds: number) => {
        for (const template of templates) template.tree.update(seconds)
      },
      assignLOD
    }
  }

  function rewriteActiveInstances() {
    const touched = new Set<Bucket>()
    for (const spot of spots) {
      if (spot.level < 0 || spot.slot < 0) continue
      const bucket = globalBuckets[spot.speciesIndex]?.[spot.level]
      if (!bucket) continue
      writeSpot(spot, bucket, spot.slot)
      touched.add(bucket)
    }
    for (const bucket of touched) syncBucket(bucket)
  }

  function applyCastShadow() {
    for (const speciesBuckets of globalBuckets) {
      for (const bucket of speciesBuckets) {
        if (!bucket.bark) continue
        // GPU indirect path: shadows ignore firstInstance and overdraw capacity.
        bucket.bark.castShadow =
          !gpuCullHandle && runtime.castShadow && bucket.level < SHADOW_LOD_LEVELS
        bucket.leaf.castShadow = false
      }
    }
  }

  const leafTint = new THREE.Color(0xffffff)
  const barkTint = new THREE.Color(0xffffff)

  return {
    group,
    count: spots.length,
    sourceCount,
    seed,
    requestedCount,
    minSpacing: PLACEMENT_MIN_SPACING,
    params: runtime,
    gpuCull: Boolean(gpuCullHandle),
    setVisible: (value: boolean) => {
      runtime.visible = value
      group.visible = value
    },
    setScale: (value: number) => {
      runtime.scale = Math.max(0.05, value)
      for (const spot of spots) {
        spot.scale.copy(spot.baseScale).multiplyScalar(runtime.scale)
      }
      if (gpuCullHandle) {
        rebuildSourceMatrices()
        gpuCullHandle.writeSourceMatrices(sourceMatrices)
      } else {
        rewriteActiveInstances()
      }
    },
    setWindStrength: (value: number) => {
      runtime.windStrength = Math.max(0, value)
      applyWindToMaterials()
    },
    setWindFrequency: (value: number) => {
      runtime.windFrequency = Math.max(0, value)
      applyWindToMaterials()
    },
    setCastShadow: (value: boolean) => {
      runtime.castShadow = value
      applyCastShadow()
    },
    setLeafColor: (value: string) => {
      leafTint.set(value)
      for (const template of templates) applyColorTint(template.leafColors, leafTint)
    },
    setBarkColor: (value: string) => {
      barkTint.set(value)
      for (const template of templates) applyColorTint(template.barkColors, barkTint)
    },
    update: (camera: THREE.Camera, elapsedSeconds: number) => {
      if (gpuCullHandle && renderer) {
        gpuCullHandle.update(renderer, camera)
      } else {
        assignLOD(camera)
      }
      // One call per species drives all of its instanced leaves (shared material).
      for (const template of templates) template.tree.update(elapsedSeconds)
    },
    dispose: () => {
      if (debugHost) debugHost.treeFieldDebug = null
      gpuCullHandle?.dispose()
      gpuCullHandle = null

      for (const speciesBuckets of globalBuckets) {
        for (const bucket of speciesBuckets) {
          if (bucket.bark) {
            group.remove(bucket.bark)
            bucket.bark.dispose()
          }
          group.remove(bucket.leaf)
          bucket.leaf.dispose()
        }
      }

      const geometries = new Set<THREE.BufferGeometry>()
      const materials = new Set<THREE.Material>()

      for (const template of templates) {
        for (const geometryPair of template.geometries) {
          geometries.add(geometryPair.branches)
          geometries.add(geometryPair.leaves)
        }
        // Host tree meshes are not rendered, but their full-detail geometries
        // still occupy memory.
        geometries.add(template.tree.branchesMesh.geometry)
        geometries.add(template.tree.leavesMesh.geometry)

        for (const material of [template.barkMaterial, template.leafMaterial]) {
          if (Array.isArray(material)) material.forEach((item) => materials.add(item))
          else materials.add(material)
        }
      }

      geometries.forEach((geometry) => geometry.dispose())
      materials.forEach((material) => material.dispose())
    }
  }
}
