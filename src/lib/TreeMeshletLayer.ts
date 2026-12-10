import * as THREE from 'three/webgpu'
import { Billboard, Tree } from '@dgreenheck/ez-tree'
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
import { thinFoliagePlacements, type FoliagePlacement } from './FoliagePoints'
import {
  applySeasonLeafColor,
  isEvergreenPreset,
  readLeafMeanLuminance,
  setSeasonLeafTint
} from './TreeSeason'

/**
 * Hybrid tree field for MeshletDrawingPipeline:
 * - Bark: FrontSide InstancedMesh → meshlet LOD/cull (one shared geometry per species).
 * - Leaves: intentionally meshlet-incompatible (DoubleSide + nodes) so they stay on
 *   the standard path. Near = mid leaf cards; far = ez-tree Billboard.Single impostor
 *   (same as TreeScatterLayer) so the canopy never drops out at range.
 */

interface SpeciesDef {
  preset: string
  weight: number
  leafLift: THREE.Color
  evergreen?: boolean
}

const SPECIES: SpeciesDef[] = [
  {
    preset: 'Pine Large',
    weight: 0.64,
    evergreen: true,
    leafLift: new THREE.Color(1.0, 1.1, 0.95)
  },
  {
    preset: 'Pine Medium',
    weight: 0.26,
    evergreen: true,
    leafLift: new THREE.Color(1.02, 1.08, 0.96)
  },
  {
    // Last entry takes the remainder, so this stays a sparse accent.
    preset: 'Oak Medium',
    weight: 0.1,
    leafLift: new THREE.Color(1.0, 1.06, 0.95)
  }
]

const PLACEMENT_MIN_SPACING = 8.5
/** Metres: below → mid leaf cards; above → ez-tree billboard impostor. */
const LEAF_NEAR_DISTANCE = 1050
const LEAF_NEAR_HYSTERESIS = 80
const LOD_MOVE_EPS_SQ = 4

export interface TreeMeshletOptions {
  placements: FoliagePlacement[]
  scale?: number
  castShadow?: boolean
  visible?: boolean
  leafColor?: string
  barkColor?: string
  windStrength?: number
  windFrequency?: number
}

export interface TreeMeshletRuntimeParams {
  visible: boolean
  scale: number
  castShadow: boolean
  windStrength: number
  windFrequency: number
}

export interface TreeMeshletHandle {
  group: THREE.Group
  /** Bark-only group passed to meshlet prepareAsync (one geometry per species). */
  barkGroup: THREE.Group
  count: number
  sourceCount: number
  minSpacing: number
  gpuCull: boolean
  meshlet: true
  params: TreeMeshletRuntimeParams
  setVisible: (value: boolean) => void
  setScale: (value: number) => void
  setCastShadow: (value: boolean) => void
  setLeafColor: (value: string) => void
  setBarkColor: (value: string) => void
  setWindStrength: (value: number) => void
  setWindFrequency: (value: number) => void
  update: (camera: THREE.Camera, elapsedSeconds: number) => void
  dispose: () => void
}

type LeafUniforms = {
  uTime: { value: number }
  uWindStrength: { value: THREE.Vector3 }
  uWindFrequency: { value: number }
  uWindScale: { value: number }
}

interface SpeciesBatch {
  bark: THREE.InstancedMesh
  leafNear: THREE.InstancedMesh
  leafFar: THREE.InstancedMesh
  barkMaterial: THREE.MeshStandardNodeMaterial
  leafNearMaterial: THREE.MeshStandardNodeMaterial
  leafFarMaterial: THREE.MeshStandardNodeMaterial
  barkBase: THREE.Color
  leafNearBase: THREE.Color
  leafFarBase: THREE.Color
  leafNearUniforms: LeafUniforms
  leafFarUniforms: LeafUniforms
  positions: THREE.Vector3[]
  quaternions: THREE.Quaternion[]
  baseScales: THREE.Vector3[]
  /** 0 = near cards, 1 = far impostor */
  leafLevel: Int8Array
  nearMatrices: THREE.Matrix4[]
  farMatrices: THREE.Matrix4[]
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

function buildSpeciesPlan(count: number, random: () => number): number[] {
  const plan: number[] = []
  let assigned = 0
  for (let i = 0; i < SPECIES.length; i++) {
    const speciesCount =
      i === SPECIES.length - 1
        ? count - assigned
        : Math.max(0, Math.round(count * SPECIES[i].weight))
    assigned += speciesCount
    for (let j = 0; j < speciesCount; j++) plan.push(i)
  }
  return shuffle(plan, random)
}

function makeBarkMaterial(source: THREE.Material): THREE.MeshStandardNodeMaterial {
  const src = (
    Array.isArray(source) ? source[0] : source
  ) as THREE.MeshStandardNodeMaterial
  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'meshlet-bark'
  material.map = src.map ?? null
  material.color.copy(src.color)
  material.side = THREE.FrontSide
  material.metalness = 0
  material.roughness = 1
  material.transparent = false
  material.depthWrite = true
  return material
}

function makeLeafMaterial(
  source: THREE.Material,
  leafLift: THREE.Color,
  opts: { wind: boolean; name: string; evergreen: boolean }
): { material: THREE.MeshStandardNodeMaterial; uniforms: LeafUniforms } {
  const src = (
    Array.isArray(source) ? source[0] : source
  ) as THREE.MeshStandardNodeMaterial
  const material = new THREE.MeshStandardNodeMaterial()
  material.name = opts.name
  material.map = src.map ?? null
  // leafLift lives on material.color so materialColor (= map × color) stays correct;
  // season palette tint stays near-white (set after applySeasonLeafColor).
  material.color.copy(leafLift)
  // DoubleSide + alphaTestNode ⇒ MeshletDrawingPipeline rejects these on purpose.
  material.side = THREE.DoubleSide
  material.alphaTest = 0.3
  material.transparent = false
  material.depthWrite = true
  material.metalness = 0
  material.roughness = 1
  material.dithering = true

  const uTime = uniform(0)
  const uWindStrength = uniform(new THREE.Vector3(0, 0, 0))
  const uWindFrequency = uniform(0)
  const uWindScale = uniform(70)

  if (opts.wind) {
    material.positionNode = Fn(() => {
      const phase = sin(positionLocal.x.add(positionLocal.z).div(uWindScale)).mul(Math.PI * 2)
      const time = uTime.mul(uWindFrequency)
      const sway = sin(time.add(phase))
        .mul(0.5)
        .add(sin(time.mul(2).add(phase.mul(1.3))).mul(0.3))
        .add(sin(time.mul(5).add(phase.mul(1.5))).mul(0.2))
      return positionLocal.add(uWindStrength.mul(uv().y).mul(sway))
    })()
  }

  material.alphaTestNode = Fn(() => {
    const distance = length(positionWorld.sub(cameraPosition))
    return mix(float(0.3), float(0.12), smoothstep(350, 1100, distance))
  })()

  applySeasonLeafColor(material, {
    evergreen: opts.evergreen,
    leafTint: new THREE.Color(0xffffff),
    meanLuminance: readLeafMeanLuminance(src)
  })

  const uniforms: LeafUniforms = {
    uTime,
    uWindStrength,
    uWindFrequency,
    uWindScale
  }
  material.userData.uniforms = uniforms
  return { material, uniforms }
}

function ensureNormalAttribute(geometry: THREE.BufferGeometry) {
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
}

export function createTreeMeshlet(options: TreeMeshletOptions): TreeMeshletHandle {
  const {
    placements: rawPlacements,
    scale: initialScale = 1,
    castShadow: initialCastShadow = false,
    visible: initialVisible = true,
    leafColor = '#ffffff',
    barkColor = '#ffffff',
    windStrength: initialWindStrength = 0.5,
    windFrequency: initialWindFrequency = 0.5
  } = options

  const sourceCount = rawPlacements.length
  const placements = thinFoliagePlacements(rawPlacements, PLACEMENT_MIN_SPACING)
  const random = mulberry32(20261203)
  const speciesPlan = buildSpeciesPlan(placements.length, random)

  const runtime: TreeMeshletRuntimeParams = {
    visible: initialVisible,
    scale: initialScale,
    castShadow: initialCastShadow,
    windStrength: initialWindStrength,
    windFrequency: initialWindFrequency
  }

  const root = new THREE.Group()
  root.name = 'TreeMeshlet'
  root.visible = runtime.visible

  // Regular Group (not static BundleGroup): static bundle capture was skipping
  // meshlet draws in this post-process pass setup; dynamic meshlet project is reliable.
  const barkGroup = new THREE.Group() as THREE.Group & { needsUpdate?: boolean }
  barkGroup.name = 'TreeMeshletBark'
  const leafGroup = new THREE.Group()
  leafGroup.name = 'TreeMeshletLeaves'
  root.add(barkGroup)
  root.add(leafGroup)

  const bySpecies: FoliagePlacement[][] = SPECIES.map(() => [])
  for (let i = 0; i < placements.length; i++) {
    bySpecies[speciesPlan[i]].push(placements[i])
  }

  const batches: SpeciesBatch[] = []
  const matrix = new THREE.Matrix4()
  const scratchScale = new THREE.Vector3()
  const leafTint = new THREE.Color(leafColor)
  const barkTint = new THREE.Color(barkColor)
  const lastLodCamera = new THREE.Vector3(Number.POSITIVE_INFINITY, 0, 0)

  for (let s = 0; s < SPECIES.length; s++) {
    const list = bySpecies[s]
    if (list.length === 0) continue
    const def = SPECIES[s]

    const host = new Tree()
    host.loadPreset(def.preset)
    host.options.leaves.tint = 0xffffff
    host.generate()
    const evergreen = def.evergreen ?? host.isEvergreen ?? isEvergreenPreset(def.preset)

    // One bark template per species → meshlet clusters once, not per instance.
    const barkGeometry = host.createGeometry({})
    ensureNormalAttribute(barkGeometry.branches)
    barkGeometry.leaves.dispose()

    const leafNearGeometry = host.createGeometry({
      sectionStride: 3,
      segmentFactor: 0.55,
      leafStride: 3,
      leafScale: 1.7
    })
    leafNearGeometry.branches.dispose()
    ensureNormalAttribute(leafNearGeometry.leaves)

    // Same family as TreeScatterLayer far LOD: ez-tree billboard with real leaf UVs.
    // A bare PlaneGeometry + atlas map alpha-tests to empty (looked like "leaves vanish").
    // Double cards keep the canopy readable from grazing angles at range.
    const leafFarGeometry = host.createGeometry({
      sectionStride: 16,
      segmentFactor: 0.18,
      leafStride: 14,
      leafScale: 3.6,
      billboard: Billboard.Double
    })
    leafFarGeometry.branches.dispose()
    ensureNormalAttribute(leafFarGeometry.leaves)

    const barkMaterial = makeBarkMaterial(host.branchesMesh.material as THREE.Material)
    const nearLeaf = makeLeafMaterial(host.leavesMesh.material as THREE.Material, def.leafLift, {
      wind: true,
      name: 'meshlet-leaves-near',
      evergreen
    })
    const farLeaf = makeLeafMaterial(host.leavesMesh.material as THREE.Material, def.leafLift, {
      wind: false,
      name: 'meshlet-leaves-far',
      evergreen
    })

    const barkBase = barkMaterial.color.clone()
    const leafNearBase = def.leafLift.clone()
    const leafFarBase = def.leafLift.clone()
    barkMaterial.color.copy(barkBase).multiply(barkTint)
    // GUI leaf tint multiplies albedo; season palette uses a separate near-white tint.
    nearLeaf.material.color.copy(leafNearBase).multiply(leafTint)
    farLeaf.material.color.copy(leafFarBase).multiply(leafTint)
    setSeasonLeafTint(nearLeaf.material, leafTint)
    setSeasonLeafTint(farLeaf.material, leafTint)
    nearLeaf.uniforms.uWindStrength.value.set(runtime.windStrength, 0, runtime.windStrength)
    nearLeaf.uniforms.uWindFrequency.value = runtime.windFrequency

    const bark = new THREE.InstancedMesh(barkGeometry.branches, barkMaterial, list.length)
    const leafNear = new THREE.InstancedMesh(
      leafNearGeometry.leaves,
      nearLeaf.material,
      list.length
    )
    const leafFar = new THREE.InstancedMesh(leafFarGeometry.leaves, farLeaf.material, list.length)
    bark.name = `MeshletBark_${def.preset}`
    leafNear.name = `MeshletLeafNear_${def.preset}`
    leafFar.name = `MeshletLeafFar_${def.preset}`
    bark.count = list.length
    leafNear.count = 0
    leafFar.count = 0
    bark.castShadow = runtime.castShadow
    leafNear.castShadow = false
    leafFar.castShadow = false
    bark.receiveShadow = true
    leafNear.receiveShadow = true
    leafFar.receiveShadow = true
    bark.frustumCulled = true
    leafNear.frustumCulled = true
    // Far buckets rewrite matrices often; a stale sphere can drop whole ranges.
    leafFar.frustumCulled = false

    const positions: THREE.Vector3[] = []
    const quaternions: THREE.Quaternion[] = []
    const baseScales: THREE.Vector3[] = []
    const nearMatrices: THREE.Matrix4[] = []
    const farMatrices: THREE.Matrix4[] = []
    const leafLevel = new Int8Array(list.length)

    for (let i = 0; i < list.length; i++) {
      const placement = list[i]
      // Per-tree size jitter (0.8–1.2) so the stand is not a uniform carpet.
      const sizeJitter = 0.8 + random() * 0.4
      const baseScale = placement.scale.clone().multiplyScalar(sizeJitter)
      positions.push(placement.position.clone())
      quaternions.push(placement.quaternion.clone())
      baseScales.push(baseScale)
      scratchScale.copy(baseScale).multiplyScalar(runtime.scale)
      matrix.compose(placement.position, placement.quaternion, scratchScale)
      bark.setMatrixAt(i, matrix)
      nearMatrices.push(matrix.clone())
      farMatrices.push(matrix.clone())
      leafLevel[i] = 1
    }
    bark.instanceMatrix.needsUpdate = true
    bark.computeBoundingSphere()

    barkGroup.add(bark)
    leafGroup.add(leafNear)
    leafGroup.add(leafFar)
    batches.push({
      bark,
      leafNear,
      leafFar,
      barkMaterial,
      leafNearMaterial: nearLeaf.material,
      leafFarMaterial: farLeaf.material,
      barkBase,
      leafNearBase,
      leafFarBase,
      leafNearUniforms: nearLeaf.uniforms,
      leafFarUniforms: farLeaf.uniforms,
      positions,
      quaternions,
      baseScales,
      leafLevel,
      nearMatrices,
      farMatrices
    })
  }

  console.info(
    `植被（meshlet 树干 + 近叶/远 impostor）：源点 ${sourceCount}，抽稀 ${PLACEMENT_MIN_SPACING} m → ${placements.length}，物种 ${batches.length}`
  )

  function applyWind() {
    for (const batch of batches) {
      batch.leafNearUniforms.uWindStrength.value.set(
        runtime.windStrength,
        0,
        runtime.windStrength
      )
      batch.leafNearUniforms.uWindFrequency.value = runtime.windFrequency
    }
  }

  function rebuildLeafBuckets(force = false) {
    for (const batch of batches) {
      let nearCount = 0
      let farCount = 0
      for (let i = 0; i < batch.positions.length; i++) {
        if (batch.leafLevel[i] === 0) {
          batch.leafNear.setMatrixAt(nearCount++, batch.nearMatrices[i])
        } else {
          batch.leafFar.setMatrixAt(farCount++, batch.farMatrices[i])
        }
      }
      batch.leafNear.count = nearCount
      batch.leafFar.count = farCount
      batch.leafNear.instanceMatrix.needsUpdate = true
      batch.leafFar.instanceMatrix.needsUpdate = true
      if (force || nearCount > 0) batch.leafNear.computeBoundingSphere()
      if (force || farCount > 0) batch.leafFar.computeBoundingSphere()
    }
  }

  function assignLeafLod(camera: THREE.Camera, force = false) {
    const cam = camera.position
    if (!force && cam.distanceToSquared(lastLodCamera) < LOD_MOVE_EPS_SQ) return
    lastLodCamera.copy(cam)

    const nearHi = LEAF_NEAR_DISTANCE + LEAF_NEAR_HYSTERESIS
    const nearLo = LEAF_NEAR_DISTANCE - LEAF_NEAR_HYSTERESIS
    let changed = force

    for (const batch of batches) {
      for (let i = 0; i < batch.positions.length; i++) {
        const d = batch.positions[i].distanceTo(cam)
        let level = batch.leafLevel[i]
        if (level === 0 && d > nearHi) level = 1
        else if (level === 1 && d < nearLo) level = 0
        if (level !== batch.leafLevel[i]) {
          batch.leafLevel[i] = level
          changed = true
        }
      }
    }

    if (changed) rebuildLeafBuckets(force)
  }

  // Start with all far impostors until the first camera update.
  rebuildLeafBuckets(true)

  return {
    group: root,
    barkGroup,
    count: placements.length,
    sourceCount,
    minSpacing: PLACEMENT_MIN_SPACING,
    gpuCull: false,
    meshlet: true,
    params: runtime,
    setVisible(value) {
      runtime.visible = value
      root.visible = value
    },
    setScale(value) {
      runtime.scale = Math.max(0.05, value)
      for (const batch of batches) {
        for (let i = 0; i < batch.baseScales.length; i++) {
          scratchScale.copy(batch.baseScales[i]).multiplyScalar(runtime.scale)
          matrix.compose(batch.positions[i], batch.quaternions[i], scratchScale)
          batch.bark.setMatrixAt(i, matrix)
          batch.nearMatrices[i].copy(matrix)
          batch.farMatrices[i].copy(matrix)
        }
        batch.bark.instanceMatrix.needsUpdate = true
        batch.bark.computeBoundingSphere()
      }
      rebuildLeafBuckets(true)
    },
    setCastShadow(value) {
      runtime.castShadow = value
      for (const batch of batches) {
        batch.bark.castShadow = value
        batch.leafNear.castShadow = false
        batch.leafFar.castShadow = false
      }
    },
    setLeafColor(value) {
      leafTint.set(value)
      for (const batch of batches) {
        batch.leafNearMaterial.color.copy(batch.leafNearBase).multiply(leafTint)
        batch.leafFarMaterial.color.copy(batch.leafFarBase).multiply(leafTint)
        setSeasonLeafTint(batch.leafNearMaterial, leafTint)
        setSeasonLeafTint(batch.leafFarMaterial, leafTint)
      }
    },
    setBarkColor(value) {
      barkTint.set(value)
      for (const batch of batches) {
        batch.barkMaterial.color.copy(batch.barkBase).multiply(barkTint)
      }
    },
    setWindStrength(value) {
      runtime.windStrength = value
      applyWind()
    },
    setWindFrequency(value) {
      runtime.windFrequency = value
      applyWind()
    },
    update(camera, elapsedSeconds) {
      for (const batch of batches) {
        batch.leafNearUniforms.uTime.value = elapsedSeconds
      }
      assignLeafLod(camera)
    },
    dispose() {
      for (const batch of batches) {
        barkGroup.remove(batch.bark)
        leafGroup.remove(batch.leafNear)
        leafGroup.remove(batch.leafFar)
        batch.bark.dispose()
        batch.leafNear.dispose()
        batch.leafFar.dispose()
        batch.bark.geometry.dispose()
        batch.leafNear.geometry.dispose()
        batch.leafFar.geometry.dispose()
        batch.barkMaterial.dispose()
        batch.leafNearMaterial.dispose()
        batch.leafFarMaterial.dispose()
      }
      batches.length = 0
    }
  }
}
