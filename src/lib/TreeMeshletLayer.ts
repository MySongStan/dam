import * as THREE from 'three/webgpu'
import { Billboard, Tree } from '@dgreenheck/ez-tree'
import {
  Fn,
  attribute,
  cameraPosition,
  normalViewGeometry,
  float,
  length,
  materialColor,
  mix,
  positionLocal,
  positionWorld,
  sin,
  positionGeometry,
  smoothstep,
  uniform,
  uv
} from 'three/tsl'
import { thinFoliagePlacements, type FoliagePlacement } from './FoliagePoints'
import {
  applySeasonLeafColor,
  barkShadeLight,
  leafDropped,
  measureLeafLuminance,
  setSeasonLeafMeanLuminance,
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
const LEAF_NEAR_DISTANCE = 800
const LEAF_NEAR_HYSTERESIS = 80
/**
 * Far → distant impostor. Past ~2 km a tree is a few pixels tall, and the far
 * cards turn into micro-triangles: drawing a quarter of them was ~30% of the
 * frame in the overview, so the distant level keeps the coverage with fewer,
 * bigger cards.
 */
const LEAF_DISTANT_DISTANCE = 1600
const LEAF_DISTANT_HYSTERESIS = 120
/** Distant canopies are dropped past this (fading over FAR_FADE_WIDTH); the photo terrain carries the forest there. */
const LEAF_FAR_END = 6000
/** Far impostors shrink to the ground over this last stretch instead of popping out. */
const FAR_FADE_WIDTH = 600
/** Shrink steps across the fade band; matrices are rewritten only when a step changes. */
const FAR_FADE_STEPS = 16
/** Instances are ordered front to back in rings this wide (metres). */
const SORT_RING_WIDTH = 40
const SORT_RINGS = 256
/** Re-sort once the camera has travelled this far, even if no tree changed level. */
const SORT_MOVE_DISTANCE = 30
/** Instanced vec2 per tree: x per-tree colour value, y stand-level patch (see TreeSeason). */
const TREE_VARIATION_ATTRIBUTE = 'treeVariation'
/** Stand-level colour patches are about this many metres across. */
const STAND_PATCH_SIZE = 220

/** Integer hash → [0, 1). */
function hash2(x: number, z: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(z | 0, 0x165667b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h ^= h >>> 13
  return (h >>> 0) / 4294967296
}

/** Smooth 2D value noise, centred on 0.5 with most values in 0.2–0.8. */
function standNoise(x: number, z: number): number {
  const fx = x / STAND_PATCH_SIZE
  const fz = z / STAND_PATCH_SIZE
  const ix = Math.floor(fx)
  const iz = Math.floor(fz)
  const tx = fx - ix
  const tz = fz - iz
  const sx = tx * tx * (3 - 2 * tx)
  const sz = tz * tz * (3 - 2 * tz)
  const a = hash2(ix, iz)
  const b = hash2(ix + 1, iz)
  const c = hash2(ix, iz + 1)
  const d = hash2(ix + 1, iz + 1)
  const v = a + (b - a) * sx + (c - a) * sz + (a - b - c + d) * sx * sz
  return 0.5 + (v - 0.5) * 0.7
}
/** Canopy spheres are grown by this much for the frustum test, so turning the camera does not show pop-in at the edges. */
const CULL_RADIUS_MARGIN = 1.35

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
  /**
   * Leaf LOD distances in metres: `near` switches near cards to far impostors;
   * far impostors shrink away over the last FAR_FADE_WIDTH before `farEnd`.
   */
  setLeafLodDistances: (distances: { near?: number; distant?: number; farEnd?: number }) => void
  /** Per tree: trunk x, trunk z, crown radius, height (metres); see TREE_FOOTPRINT_STRIDE. */
  footprints: () => Float32Array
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
  /** Past LEAF_DISTANT_DISTANCE: a quarter of the far cards, each larger, same material. */
  leafDistant: THREE.InstancedMesh
  barkMaterial: THREE.MeshStandardNodeMaterial
  leafNearMaterial: THREE.MeshLambertNodeMaterial
  leafFarMaterial: THREE.MeshLambertNodeMaterial
  barkBase: THREE.Color
  leafNearBase: THREE.Color
  leafFarBase: THREE.Color
  leafNearUniforms: LeafUniforms
  leafFarUniforms: LeafUniforms
  positions: THREE.Vector3[]
  quaternions: THREE.Quaternion[]
  baseScales: THREE.Vector3[]
  /** 0 = near cards, 1 = far impostor, 2 = distant impostor */
  leafLevel: Int8Array
  /** 1 when the canopy is inside the view frustum (leaf instances only). */
  leafInView: Uint8Array
  /** Far-impostor size in FAR_FADE_STEPS (FAR_FADE_STEPS = full size). */
  leafFade: Uint8Array
  /** Distance ring from the camera (SORT_RING_WIDTH each); instances are written nearest ring first. */
  leafRing: Uint8Array
  /** Tree indices, nearest ring first (scratch for rebuildLeafBuckets). */
  leafOrder: Uint32Array
  /** Canopy bounding sphere in model space of the near-leaf geometry. */
  canopySphere: THREE.Sphere
  /** Horizontal crown radius and height of the tree's top, in model space. */
  crownRadius: number
  crownTop: number
  /** Per-tree colour variation, two floats per tree (see TREE_VARIATION_ATTRIBUTE). */
  variation: Float32Array
  leafNearVariation: THREE.InstancedBufferAttribute
  leafFarVariation: THREE.InstancedBufferAttribute
  leafDistantVariation: THREE.InstancedBufferAttribute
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
  // The environment gives a trunk next to nothing; this is its light out of the sun.
  material.emissiveNode = materialColor.rgb.mul(barkShadeLight)
  return material
}

function makeLeafMaterial(
  source: THREE.Material,
  leafLift: THREE.Color,
  opts: {
    wind: boolean
    name: string
    evergreen: boolean
    crown: { minY: number; height: number; radius: number }
  }
): { material: THREE.MeshLambertNodeMaterial; uniforms: LeafUniforms } {
  const src = (
    Array.isArray(source) ? source[0] : source
  ) as THREE.MeshStandardNodeMaterial
  // Lambert, not Standard: leaves are roughness 1 with no visible specular, and
  // the PBR path (GGX + specular environment) was a third of the frame when
  // looking over the forest, where many leaf layers are shaded per pixel.
  const material = new THREE.MeshLambertNodeMaterial()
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
    const threshold = mix(float(0.3), float(0.12), smoothstep(350, 1100, distance))
    if (opts.evergreen) return threshold
    // A broadleaf drops part of its crown in autumn and most of it in winter:
    // above 1 nothing of the card passes.
    return threshold.add(leafDropped(positionGeometry).mul(2))
  })()

  // material.color multiplies the map before the season colour sees it.
  const liftLuminance = 0.2126 * leafLift.r + 0.7152 * leafLift.g + 0.0722 * leafLift.b
  const measured = measureLeafLuminance(material.map)
  // The map's image may not have arrived yet; `syncLeafLuminance` retries.
  if (measured === null) material.userData.leafLuminancePending = liftLuminance
  applySeasonLeafColor(material, {
    evergreen: opts.evergreen,
    leafTint: new THREE.Color(0xffffff),
    meanLuminance: measured !== null ? measured * liftLuminance : readLeafMeanLuminance(src),
    variation: attribute<'vec2'>(TREE_VARIATION_ATTRIBUTE, 'vec2'),
    sheen: true,
    crown: opts.crown
  })
  // Crown-centred normals are baked into the geometry (bakeCrownNormals); the
  // default would flip them on back faces of the double-sided cards.
  material.normalNode = normalViewGeometry

  const uniforms: LeafUniforms = {
    uTime,
    uWindStrength,
    uWindFrequency,
    uWindScale
  }
  material.userData.uniforms = uniforms
  return { material, uniforms }
}

/** Late correction of the mean map luminance, for maps that load after the material is built. */
function syncLeafLuminance(material: THREE.MeshLambertNodeMaterial) {
  const lift = material.userData.leafLuminancePending as number | undefined
  if (lift === undefined) return
  const measured = measureLeafLuminance(material.map)
  if (measured === null) return
  setSeasonLeafMeanLuminance(material, measured * lift)
  delete material.userData.leafLuminancePending
}

/**
 * Opaque span of the ez-tree leaf textures along u (full height along v),
 * measured from the PNGs with a small margin. Two thirds of a leaf card's
 * pixels are transparent; the columns outside this span are entirely so.
 */
const LEAF_OPAQUE_U: Record<string, [number, number]> = {
  pine: [0.09, 0.91],
  oak: [0.155, 0.845]
}

/**
 * Narrow every leaf quad to the opaque span of its texture. ez-tree emits four
 * vertices per quad with uv (0,1) (0,0) (1,0) (1,1); rasterised area drops by
 * 18–31% with no change on screen.
 */
function trimLeafCards(geometry: THREE.BufferGeometry, span: [number, number] | undefined) {
  if (!span) return
  const [u0, u1] = span
  const uvAttr = geometry.getAttribute('uv') as THREE.BufferAttribute | undefined
  if (!uvAttr || uvAttr.count % 4 !== 0) return
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const lo = new THREE.Vector3()
  const hi = new THREE.Vector3()
  for (const name of ['position', 'normal']) {
    const attr = geometry.getAttribute(name) as THREE.BufferAttribute | undefined
    if (!attr) continue
    for (let q = 0; q < attr.count; q += 4) {
      // Edges (v0 → v3) at the top and (v1 → v2) at the bottom run along u.
      for (const [left, right] of [
        [q, q + 3],
        [q + 1, q + 2]
      ]) {
        a.fromBufferAttribute(attr, left)
        b.fromBufferAttribute(attr, right)
        lo.lerpVectors(a, b, u0)
        hi.lerpVectors(a, b, u1)
        attr.setXYZ(left, lo.x, lo.y, lo.z)
        attr.setXYZ(right, hi.x, hi.y, hi.z)
      }
    }
    attr.needsUpdate = true
  }
  for (let q = 0; q < uvAttr.count; q += 4) {
    uvAttr.setX(q, u0)
    uvAttr.setX(q + 1, u0)
    uvAttr.setX(q + 2, u1)
    uvAttr.setX(q + 3, u1)
  }
  uvAttr.needsUpdate = true
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
}

/** Vertical squash of the crown-centred normals: pines are tall, so less of the normal points up or down. */
const CROWN_NORMAL_Y_SQUASH = 0.55
/** Share of the original card normal kept, so a crown does not shade as a smooth ball. */
const CROWN_NORMAL_CARD_SHARE = 0.25
/**
 * Upward lean added to every crown normal. Needles scatter light through the
 * crown, so its far side is not black; leaning the normals up wraps the sun
 * around the crown and lets the sky light all of it.
 */
const CROWN_NORMAL_UP_BIAS = 0.25

/**
 * Replace the per-card normals with normals pointing away from the crown
 * centre. Cards face every way (and are double sided), so their own normals
 * light a crown as random speckle; crown-centred normals give it a lit side
 * and a shaded side like one volume. The material must then use the geometry
 * normal without the back-face flip (see makeLeafMaterial).
 */
function bakeCrownNormals(geometry: THREE.BufferGeometry, centre: THREE.Vector3) {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute
  const normal = geometry.getAttribute('normal') as THREE.BufferAttribute
  const out = new THREE.Vector3()
  const card = new THREE.Vector3()
  for (let i = 0; i < position.count; i++) {
    out.fromBufferAttribute(position, i).sub(centre)
    out.y *= CROWN_NORMAL_Y_SQUASH
    if (out.lengthSq() < 1e-8) out.set(0, 1, 0)
    out.normalize()
    card.fromBufferAttribute(normal, i)
    if (card.dot(out) < 0) card.negate()
    out.lerp(card, CROWN_NORMAL_CARD_SHARE).normalize()
    out.y += CROWN_NORMAL_UP_BIAS
    out.normalize()
    normal.setXYZ(i, out.x, out.y, out.z)
  }
  normal.needsUpdate = true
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
    windStrength: initialWindStrength = 0,
    windFrequency: initialWindFrequency = 0.5
  } = options

  const sourceCount = rawPlacements.length
  const placements = thinFoliagePlacements(rawPlacements, PLACEMENT_MIN_SPACING)
  const random = mulberry32(20261203)
  // Separate stream, so the colour variation does not reshuffle tree sizes.
  const variationRandom = mulberry32(0x5eed7ee5)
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
      leafStride: 28,
      leafScale: 3.6,
      billboard: Billboard.Double
    })
    leafFarGeometry.branches.dispose()
    ensureNormalAttribute(leafFarGeometry.leaves)

    // An eighth of the far-level card count at 1.45x the size. Card area per
    // tree falls with each level (near ≈ 8 layers of cards over the crown,
    // far ≈ 4, distant ≈ 2.5): scaling area up to match the count, as before,
    // kept the fill cost of every level the same and made far crowns bulge.
    const leafDistantGeometry = host.createGeometry({
      sectionStride: 16,
      segmentFactor: 0.18,
      leafStride: 112,
      leafScale: 5.2,
      billboard: Billboard.Double
    })
    leafDistantGeometry.branches.dispose()
    ensureNormalAttribute(leafDistantGeometry.leaves)

    const opaqueSpan = LEAF_OPAQUE_U[String(host.options.leaves.type)]
    trimLeafCards(leafNearGeometry.leaves, opaqueSpan)
    trimLeafCards(leafFarGeometry.leaves, opaqueSpan)
    trimLeafCards(leafDistantGeometry.leaves, opaqueSpan)

    // One crown description per species, from the near cards, so every level
    // shades the same and switching level does not change the lighting.
    const crownBox = leafNearGeometry.leaves.boundingBox!.clone()
    const crownSize = crownBox.getSize(new THREE.Vector3())
    const crownCentre = crownBox.getCenter(new THREE.Vector3())
    crownCentre.y = crownBox.min.y + crownSize.y * 0.4
    const crown = {
      minY: crownBox.min.y,
      height: crownSize.y,
      radius: Math.max(crownSize.x, crownSize.z) * 0.5
    }
    bakeCrownNormals(leafNearGeometry.leaves, crownCentre)
    bakeCrownNormals(leafFarGeometry.leaves, crownCentre)
    bakeCrownNormals(leafDistantGeometry.leaves, crownCentre)

    const barkMaterial = makeBarkMaterial(host.branchesMesh.material as THREE.Material)
    const nearLeaf = makeLeafMaterial(host.leavesMesh.material as THREE.Material, def.leafLift, {
      wind: true,
      name: 'meshlet-leaves-near',
      evergreen,
      crown
    })
    const farLeaf = makeLeafMaterial(host.leavesMesh.material as THREE.Material, def.leafLift, {
      wind: false,
      name: 'meshlet-leaves-far',
      evergreen,
      crown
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
    const leafDistant = new THREE.InstancedMesh(
      leafDistantGeometry.leaves,
      farLeaf.material,
      list.length
    )
    bark.name = `MeshletBark_${def.preset}`
    leafNear.name = `MeshletLeafNear_${def.preset}`
    leafFar.name = `MeshletLeafFar_${def.preset}`
    leafDistant.name = `MeshletLeafDistant_${def.preset}`
    bark.count = list.length
    leafNear.count = 0
    leafFar.count = 0
    leafDistant.count = 0
    bark.castShadow = runtime.castShadow
    leafNear.castShadow = false
    leafFar.castShadow = false
    leafDistant.castShadow = false
    bark.receiveShadow = true
    leafNear.receiveShadow = true
    leafFar.receiveShadow = true
    leafDistant.receiveShadow = true
    bark.frustumCulled = true
    // Leaves are culled per tree on the CPU (assignLeafLod), so the instanced
    // meshes only ever hold trees in view; a whole-batch sphere test adds nothing.
    leafNear.frustumCulled = false
    leafFar.frustumCulled = false
    leafDistant.frustumCulled = false
    // After the solid scene (order 0) and before the water (which copies the
    // frame), nearest level first: with early depth rejection, the leaf layers
    // and terrain hidden behind nearer crowns are not shaded. three would sort
    // these by bounding-sphere centre, which is near the world origin for all.
    leafNear.renderOrder = 1
    leafFar.renderOrder = 2
    leafDistant.renderOrder = 3

    const positions: THREE.Vector3[] = []
    const quaternions: THREE.Quaternion[] = []
    const baseScales: THREE.Vector3[] = []
    const nearMatrices: THREE.Matrix4[] = []
    const farMatrices: THREE.Matrix4[] = []
    const leafLevel = new Int8Array(list.length)
    const leafInView = new Uint8Array(list.length)
    const leafFade = new Uint8Array(list.length).fill(FAR_FADE_STEPS)
    const leafRing = new Uint8Array(list.length)
    const leafOrder = new Uint32Array(list.length)
    const variation = new Float32Array(list.length * 2)
    const leafNearVariation = new THREE.InstancedBufferAttribute(new Float32Array(list.length * 2), 2)
    const leafFarVariation = new THREE.InstancedBufferAttribute(new Float32Array(list.length * 2), 2)
    leafNearGeometry.leaves.setAttribute(TREE_VARIATION_ATTRIBUTE, leafNearVariation)
    leafFarGeometry.leaves.setAttribute(TREE_VARIATION_ATTRIBUTE, leafFarVariation)
    const leafDistantVariation = new THREE.InstancedBufferAttribute(new Float32Array(list.length * 2), 2)
    leafDistantGeometry.leaves.setAttribute(TREE_VARIATION_ATTRIBUTE, leafDistantVariation)
    leafNearGeometry.leaves.computeBoundingSphere()
    leafFarGeometry.leaves.computeBoundingSphere()
    const canopySphere = leafNearGeometry.leaves.boundingSphere!.clone()
    canopySphere.union(leafFarGeometry.leaves.boundingSphere!)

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
      // Triangular distribution in 0.25–0.75, like the Perlin noise it replaces:
      // most trees mid-palette, and only a few broadleaves reach the autumn range.
      variation[i * 2] = 0.5 + (variationRandom() + variationRandom() - 1) * 0.25
      variation[i * 2 + 1] = standNoise(placement.position.x, placement.position.z)
    }
    bark.instanceMatrix.needsUpdate = true
    bark.computeBoundingSphere()

    barkGroup.add(bark)
    leafGroup.add(leafNear)
    leafGroup.add(leafFar)
    leafGroup.add(leafDistant)
    batches.push({
      bark,
      leafNear,
      leafFar,
      leafDistant,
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
      leafInView,
      leafFade,
      leafRing,
      leafOrder,
      canopySphere,
      crownRadius: crown.radius,
      crownTop: crownBox.max.y,
      variation,
      leafNearVariation,
      leafFarVariation,
      leafDistantVariation,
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

  function rebuildLeafBuckets() {
    for (const batch of batches) {
      let nearCount = 0
      let farCount = 0
      let distantCount = 0
      // Counting sort by distance ring: nearest trees first in every bucket.
      const total = batch.positions.length
      ringStart.fill(0)
      for (let i = 0; i < total; i++) ringStart[batch.leafRing[i] + 1]++
      for (let r = 0; r < SORT_RINGS; r++) ringStart[r + 1] += ringStart[r]
      for (let i = 0; i < total; i++) batch.leafOrder[ringStart[batch.leafRing[i]]++] = i
      for (let k = 0; k < total; k++) {
        const i = batch.leafOrder[k]
        if (!batch.leafInView[i]) continue
        const vx = batch.variation[i * 2]
        const vy = batch.variation[i * 2 + 1]
        const level = batch.leafLevel[i]
        if (level === 0) {
          batch.leafNearVariation.setXY(nearCount, vx, vy)
          batch.leafNear.setMatrixAt(nearCount++, batch.nearMatrices[i])
          continue
        }
        let instance = batch.farMatrices[i]
        const fade = batch.leafFade[i]
        if (fade < FAR_FADE_STEPS) {
          // Scale about the tree base, so a fading tree sinks into the canopy below.
          instance = fadeMatrix.copy(instance).scale(fadeScale.setScalar(fade / FAR_FADE_STEPS))
        }
        if (level === 1) {
          batch.leafFarVariation.setXY(farCount, vx, vy)
          batch.leafFar.setMatrixAt(farCount++, instance)
        } else {
          batch.leafDistantVariation.setXY(distantCount, vx, vy)
          batch.leafDistant.setMatrixAt(distantCount++, instance)
        }
      }
      for (const [mesh, variation, count] of [
        [batch.leafNear, batch.leafNearVariation, nearCount],
        [batch.leafFar, batch.leafFarVariation, farCount],
        [batch.leafDistant, batch.leafDistantVariation, distantCount]
      ] as const) {
        mesh.count = count
        mesh.instanceMatrix.needsUpdate = true
        variation.needsUpdate = true
      }
    }
  }

  const ringStart = new Uint32Array(SORT_RINGS + 1)
  const lastSortCamera = new THREE.Vector3(Number.POSITIVE_INFINITY, 0, 0)
  const fadeMatrix = new THREE.Matrix4()
  const fadeScale = new THREE.Vector3()
  let leafNearDistance = LEAF_NEAR_DISTANCE
  let leafDistantDistance = LEAF_DISTANT_DISTANCE
  let leafFarEnd = LEAF_FAR_END

  const frustum = new THREE.Frustum()
  const viewProjection = new THREE.Matrix4()
  const lastViewProjection = new THREE.Matrix4().makeScale(0, 0, 0)
  const canopyWorld = new THREE.Sphere()

  /** Side planes only: near/far depend on the renderer's depth convention, and distance is handled by LOD. */
  function sphereInSidePlanes(sphere: THREE.Sphere) {
    for (let p = 0; p < 4; p++) {
      if (frustum.planes[p].distanceToPoint(sphere.center) < -sphere.radius) return false
    }
    return true
  }

  /**
   * Per-tree leaf LOD and frustum culling. Runs when the camera moves or turns;
   * instance buffers are rewritten only when some tree changed level or visibility.
   */
  function assignLeafLod(camera: THREE.Camera, force = false) {
    camera.updateMatrixWorld()
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    if (!force && viewProjection.equals(lastViewProjection)) return
    lastViewProjection.copy(viewProjection)
    frustum.setFromProjectionMatrix(viewProjection, camera.coordinateSystem)

    const cam = camera.position
    const nearHi = leafNearDistance + LEAF_NEAR_HYSTERESIS
    const nearLo = leafNearDistance - LEAF_NEAR_HYSTERESIS
    const distantHi = leafDistantDistance + LEAF_DISTANT_HYSTERESIS
    const distantLo = leafDistantDistance - LEAF_DISTANT_HYSTERESIS
    const fadeStart = leafFarEnd - FAR_FADE_WIDTH
    let changed = force
    if (cam.distanceToSquared(lastSortCamera) > SORT_MOVE_DISTANCE * SORT_MOVE_DISTANCE) {
      lastSortCamera.copy(cam)
      changed = true
    }

    for (const batch of batches) {
      for (let i = 0; i < batch.positions.length; i++) {
        canopyWorld.copy(batch.canopySphere).applyMatrix4(batch.nearMatrices[i])
        canopyWorld.radius *= CULL_RADIUS_MARGIN
        const d = batch.positions[i].distanceTo(cam)
        batch.leafRing[i] = Math.min(SORT_RINGS - 1, (d / SORT_RING_WIDTH) | 0)
        const inView = d < leafFarEnd && sphereInSidePlanes(canopyWorld) ? 1 : 0
        if (inView !== batch.leafInView[i]) {
          batch.leafInView[i] = inView
          changed = true
        }
        const fade =
          d > fadeStart
            ? Math.max(0, Math.ceil(((leafFarEnd - d) / FAR_FADE_WIDTH) * FAR_FADE_STEPS))
            : FAR_FADE_STEPS
        if (fade !== batch.leafFade[i]) {
          batch.leafFade[i] = fade
          if (inView) changed = true
        }
        let level = batch.leafLevel[i]
        if (level === 0 && d > nearHi) level = 1
        else if (level === 1 && d < nearLo) level = 0
        if (level === 1 && d > distantHi) level = 2
        else if (level === 2 && d < distantLo) level = d < nearLo ? 0 : 1
        if (level !== batch.leafLevel[i]) {
          batch.leafLevel[i] = level
          changed = true
        }
      }
    }

    if (changed) rebuildLeafBuckets()
  }

  // Nothing is drawn until the first camera update decides what is in view.
  rebuildLeafBuckets()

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
      rebuildLeafBuckets()
    },
    setCastShadow(value) {
      runtime.castShadow = value
      for (const batch of batches) {
        batch.bark.castShadow = value
        batch.leafNear.castShadow = false
        batch.leafFar.castShadow = false
        batch.leafDistant.castShadow = false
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
    footprints() {
      const out = new Float32Array(placements.length * 4)
      let n = 0
      for (const batch of batches) {
        for (let i = 0; i < batch.positions.length; i++) {
          const scale = batch.baseScales[i].y * runtime.scale
          out[n++] = batch.positions[i].x
          out[n++] = batch.positions[i].z
          out[n++] = batch.crownRadius * scale
          out[n++] = batch.crownTop * scale
        }
      }
      return out.subarray(0, n)
    },
    setLeafLodDistances({ near, distant, farEnd }) {
      if (near !== undefined) leafNearDistance = Math.max(50, near)
      if (distant !== undefined) leafDistantDistance = Math.max(leafNearDistance + 200, distant)
      if (farEnd !== undefined) leafFarEnd = Math.max(leafNearDistance + FAR_FADE_WIDTH, farEnd)
      lastViewProjection.makeScale(0, 0, 0)
    },
    update(camera, elapsedSeconds) {
      for (const batch of batches) {
        batch.leafNearUniforms.uTime.value = elapsedSeconds
        syncLeafLuminance(batch.leafNearMaterial)
        syncLeafLuminance(batch.leafFarMaterial)
      }
      assignLeafLod(camera)
    },
    dispose() {
      for (const batch of batches) {
        barkGroup.remove(batch.bark)
        leafGroup.remove(batch.leafNear)
        leafGroup.remove(batch.leafFar)
        leafGroup.remove(batch.leafDistant)
        batch.bark.dispose()
        batch.leafNear.dispose()
        batch.leafFar.dispose()
        batch.leafDistant.dispose()
        batch.bark.geometry.dispose()
        batch.leafNear.geometry.dispose()
        batch.leafFar.geometry.dispose()
        batch.leafDistant.geometry.dispose()
        batch.barkMaterial.dispose()
        batch.leafNearMaterial.dispose()
        batch.leafFarMaterial.dispose()
      }
      batches.length = 0
    }
  }
}
