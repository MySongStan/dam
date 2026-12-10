import * as THREE from 'three/webgpu'
import { createDxTerrainColorGrade } from './DxTerrainColorGrade'

/**
 * Post-load intervention for imported model materials.
 *
 * Rules match by model URL / mesh / material name (or a predicate), then can:
 * - `patch` common PBR fields
 * - `replace` the material entirely
 * - `nodes` assign TSL nodes (`colorNode`, `roughnessNode`, …)
 * - `fn` run arbitrary logic (with helpers to upgrade to a NodeMaterial)
 *
 * Shared materials are patched / noded once per apply pass. Call `apply` right
 * after a model is parsed.
 */

export type NameMatcher = string | RegExp

export interface MaterialMatch {
  /** Substring or regex tested against the model URL. */
  model?: NameMatcher
  /** Substring or regex tested against the mesh name. */
  mesh?: NameMatcher
  /** Substring or regex tested against the material name. */
  material?: NameMatcher
  /** Optional extra gate; all other match fields still apply. */
  when?: (ctx: MaterialInterventionContext) => boolean
}

/** Common PBR fields written onto MeshStandard / MeshPhysical materials. */
export interface MaterialPatch {
  color?: THREE.ColorRepresentation
  roughness?: number
  metalness?: number
  emissive?: THREE.ColorRepresentation
  emissiveIntensity?: number
  opacity?: number
  transparent?: boolean
  depthWrite?: boolean
  side?: THREE.Side
  envMapIntensity?: number
  flatShading?: boolean
  wireframe?: boolean
  map?: THREE.Texture | null
  normalMap?: THREE.Texture | null
  roughnessMap?: THREE.Texture | null
  metalnessMap?: THREE.Texture | null
  emissiveMap?: THREE.Texture | null
  aoMap?: THREE.Texture | null
  alphaMap?: THREE.Texture | null
}

/**
 * TSL node slots on NodeMaterials. Values are whatever `three/tsl` builds
 * (`Fn`, `vec3`, `texture(...)`, …). Unknown keys are written through as well.
 */
export type MaterialNodeKey =
  | 'colorNode'
  | 'opacityNode'
  | 'alphaTestNode'
  | 'normalNode'
  | 'positionNode'
  | 'emissiveNode'
  | 'metalnessNode'
  | 'roughnessNode'
  | 'aoNode'
  | 'envNode'
  | 'lightMapNode'
  | 'bumpNode'
  | 'displacementNode'
  | 'clearcoatNode'
  | 'clearcoatRoughnessNode'
  | 'clearcoatNormalNode'
  | 'sheenNode'
  | 'sheenRoughnessNode'
  | 'iridescenceNode'
  | 'iridescenceIORNode'
  | 'iridescenceThicknessNode'
  | 'transmissionNode'
  | 'thicknessNode'
  | 'attenuationDistanceNode'
  | 'attenuationColorNode'
  | 'specularNode'
  | 'specularColorNode'
  | 'iorNode'
  | 'vertexNode'
  | 'fragmentNode'
  | 'outputNode'
  | 'lightsNode'
  | 'castShadowNode'
  | 'receivedShadowNode'
  | 'maskNode'
  | (string & {})

export type MaterialNodes = Partial<Record<MaterialNodeKey, unknown>>

export type NodeMaterialKind = 'standard' | 'physical' | 'basic' | 'phong' | 'lambert'

export interface MaterialInterventionContext {
  modelUrl: string
  root: THREE.Object3D
  mesh: THREE.Mesh
  material: THREE.Material
  /** Index in `mesh.material` when it is an array; otherwise 0. */
  materialIndex: number
  materialName: string
  meshName: string
  /**
   * Upgrade the current slot to a NodeMaterial (copying maps / PBR fields).
   * Shared classic materials upgrade once and are reused across meshes.
   */
  toNodeMaterial: (kind?: NodeMaterialKind) => THREE.Material
  /** Write TSL nodes onto the current material (upgrades to NodeMaterial first). */
  setNodes: (nodes: MaterialNodes) => void
  /** Write a single TSL node slot. */
  setNode: (key: MaterialNodeKey, node: unknown) => void
}

export interface MaterialInterventionRule {
  /** Optional label kept on hits for debugging / GUI. */
  id?: string
  match?: MaterialMatch
  /**
   * Force a NodeMaterial upgrade before patch / nodes / fn.
   * `true` picks standard / physical from the source type.
   * Also implied when `nodes` is set.
   */
  asNodeMaterial?: boolean | NodeMaterialKind
  /**
   * Property patch. A function may return a patch, mutate `ctx.material`
   * directly, or return void.
   */
  patch?: MaterialPatch | ((ctx: MaterialInterventionContext) => MaterialPatch | void)
  /**
   * Replace the slot on the mesh. Returning null / undefined leaves the
   * current material in place. The previous material is not disposed here.
   */
  replace?: (ctx: MaterialInterventionContext) => THREE.Material | null | undefined
  /**
   * Assign TSL nodes. Object form is applied as-is; function form can build
   * nodes from the context (and may call `ctx.setNode` itself).
   */
  nodes?: MaterialNodes | ((ctx: MaterialInterventionContext) => MaterialNodes | void)
  /**
   * Arbitrary function hook — full access after replace / upgrade / patch /
   * nodes. Prefer `patch` / `nodes` for material-only edits so shared materials
   * are not touched twice.
   */
  fn?: (ctx: MaterialInterventionContext) => void
  /** Alias of `fn` (kept for earlier call sites). */
  apply?: (ctx: MaterialInterventionContext) => void
}

export interface MaterialInterventionHit {
  ruleId?: string
  modelUrl: string
  meshName: string
  materialName: string
  material: THREE.Material
  mesh: THREE.Mesh
  materialIndex: number
}

export interface MaterialInterventionResult {
  hits: MaterialInterventionHit[]
  /** Unique materials that were touched in this apply pass. */
  materials: THREE.Material[]
}

export interface MaterialInterventionHandle {
  /** Append rules; later rules run after earlier ones on the same material. */
  add: (...rules: MaterialInterventionRule[]) => MaterialInterventionHandle
  /** Remove every rule with this id. */
  remove: (id: string) => MaterialInterventionHandle
  clear: () => MaterialInterventionHandle
  rules: () => readonly MaterialInterventionRule[]
  /** Walk the root and apply matching rules. Skips non-mesh objects. */
  apply: (root: THREE.Object3D, modelUrl: string) => MaterialInterventionResult
}

function nameMatches(matcher: NameMatcher | undefined, value: string): boolean {
  if (matcher == null) return true
  if (typeof matcher === 'string') return matcher.length === 0 || value.includes(matcher)
  return matcher.test(value)
}

function matchesRule(rule: MaterialInterventionRule, ctx: MaterialInterventionContext): boolean {
  const match = rule.match
  if (!match) return true
  if (!nameMatches(match.model, ctx.modelUrl)) return false
  if (!nameMatches(match.mesh, ctx.meshName)) return false
  if (!nameMatches(match.material, ctx.materialName)) return false
  if (match.when && !match.when(ctx)) return false
  return true
}

function asColor(target: THREE.Color | undefined, value: THREE.ColorRepresentation): void {
  if (!target) return
  target.set(value as THREE.ColorRepresentation)
}

function applyPatch(material: THREE.Material, patch: MaterialPatch): void {
  const mat = material as THREE.Material & Record<string, unknown>

  if (patch.color !== undefined) asColor(mat.color as THREE.Color | undefined, patch.color)
  if (patch.emissive !== undefined) asColor(mat.emissive as THREE.Color | undefined, patch.emissive)
  if (patch.roughness !== undefined && 'roughness' in mat) mat.roughness = patch.roughness
  if (patch.metalness !== undefined && 'metalness' in mat) mat.metalness = patch.metalness
  if (patch.emissiveIntensity !== undefined && 'emissiveIntensity' in mat) {
    mat.emissiveIntensity = patch.emissiveIntensity
  }
  if (patch.opacity !== undefined) mat.opacity = patch.opacity
  if (patch.transparent !== undefined) mat.transparent = patch.transparent
  if (patch.depthWrite !== undefined) mat.depthWrite = patch.depthWrite
  if (patch.side !== undefined) mat.side = patch.side
  if (patch.envMapIntensity !== undefined && 'envMapIntensity' in mat) {
    mat.envMapIntensity = patch.envMapIntensity
  }
  if (patch.flatShading !== undefined && 'flatShading' in mat) mat.flatShading = patch.flatShading
  if (patch.wireframe !== undefined && 'wireframe' in mat) mat.wireframe = patch.wireframe
  if (patch.map !== undefined && 'map' in mat) mat.map = patch.map
  if (patch.normalMap !== undefined && 'normalMap' in mat) mat.normalMap = patch.normalMap
  if (patch.roughnessMap !== undefined && 'roughnessMap' in mat) {
    mat.roughnessMap = patch.roughnessMap
  }
  if (patch.metalnessMap !== undefined && 'metalnessMap' in mat) {
    mat.metalnessMap = patch.metalnessMap
  }
  if (patch.emissiveMap !== undefined && 'emissiveMap' in mat) mat.emissiveMap = patch.emissiveMap
  if (patch.aoMap !== undefined && 'aoMap' in mat) mat.aoMap = patch.aoMap
  if (patch.alphaMap !== undefined && 'alphaMap' in mat) mat.alphaMap = patch.alphaMap

  material.needsUpdate = true
}

function isNodeMaterial(material: THREE.Material): boolean {
  return Boolean((material as THREE.Material & { isNodeMaterial?: boolean }).isNodeMaterial)
}

function resolveNodeKind(source: THREE.Material, kind?: NodeMaterialKind): NodeMaterialKind {
  if (kind) return kind
  const type = source.type
  if (type === 'MeshPhysicalMaterial' || type === 'MeshPhysicalNodeMaterial') return 'physical'
  if (type === 'MeshBasicMaterial' || type === 'MeshBasicNodeMaterial') return 'basic'
  if (type === 'MeshPhongMaterial' || type === 'MeshPhongNodeMaterial') return 'phong'
  if (type === 'MeshLambertMaterial' || type === 'MeshLambertNodeMaterial') return 'lambert'
  return 'standard'
}

function createNodeMaterialClass(kind: NodeMaterialKind): new () => THREE.Material {
  switch (kind) {
    case 'physical':
      return THREE.MeshPhysicalNodeMaterial
    case 'basic':
      return THREE.MeshBasicNodeMaterial
    case 'phong':
      return THREE.MeshPhongNodeMaterial
    case 'lambert':
      return THREE.MeshLambertNodeMaterial
    default:
      return THREE.MeshStandardNodeMaterial
  }
}

/**
 * Build a NodeMaterial that carries over maps and PBR fields from a classic
 * (or already-node) material. Already-node materials are returned as-is.
 */
export function upgradeToNodeMaterial(
  source: THREE.Material,
  kind?: NodeMaterialKind
): THREE.Material {
  if (isNodeMaterial(source)) return source

  const resolved = resolveNodeKind(source, kind)
  const Ctor = createNodeMaterialClass(resolved)
  const next = new Ctor()

  // Same approach as the renderer's material library: copy enumerable fields
  // so maps, colours and flags survive the upgrade.
  const src = source as THREE.Material & Record<string, unknown>
  const dst = next as THREE.Material & Record<string, unknown>
  for (const key of Object.keys(src)) {
    if (key === 'uuid' || key === 'type' || key === 'isMaterial') continue
    try {
      dst[key] = src[key]
    } catch {
      // Some accessors are read-only on the node subclass.
    }
  }

  if (!next.name && source.name) next.name = source.name
  next.needsUpdate = true
  return next
}

function assignNodes(material: THREE.Material, nodes: MaterialNodes): void {
  const mat = material as THREE.Material & Record<string, unknown>
  for (const [key, value] of Object.entries(nodes)) {
    if (value === undefined) continue
    mat[key] = value
  }
  material.needsUpdate = true
}

function setMeshMaterialSlot(mesh: THREE.Mesh, index: number, next: THREE.Material): void {
  if (Array.isArray(mesh.material)) {
    mesh.material[index] = next
  } else {
    mesh.material = next
  }
}

function collectMeshMaterials(mesh: THREE.Mesh): THREE.Material[] {
  if (Array.isArray(mesh.material)) return mesh.material.filter(Boolean)
  return mesh.material ? [mesh.material] : []
}

function installMaterialOnContext(
  ctx: MaterialInterventionContext,
  next: THREE.Material
): void {
  setMeshMaterialSlot(ctx.mesh, ctx.materialIndex, next)
  ctx.material = next
  ctx.materialName = next.name || '(unnamed)'
}

/**
 * Create an intervention registry. Pass seed rules or add them later; call
 * `apply` once per imported model root.
 */
export function createMaterialIntervention(
  seed: MaterialInterventionRule[] = []
): MaterialInterventionHandle {
  const rules: MaterialInterventionRule[] = [...seed]

  const handle: MaterialInterventionHandle = {
    add(...next) {
      rules.push(...next)
      return handle
    },
    remove(id) {
      for (let i = rules.length - 1; i >= 0; i--) {
        if (rules[i].id === id) rules.splice(i, 1)
      }
      return handle
    },
    clear() {
      rules.length = 0
      return handle
    },
    rules() {
      return rules
    },
    apply(root, modelUrl) {
      const hits: MaterialInterventionHit[] = []
      const touched = new Set<THREE.Material>()
      /**
       * patch / nodes for a given rule run once per shared material. Keyed by
       * rule index so later rules on the same material still fire.
       */
      const onceByRule = new WeakMap<THREE.Material, Set<number>>()
      /** Classic → NodeMaterial upgrades reused across meshes in this pass. */
      const nodeUpgradeCache = new WeakMap<THREE.Material, THREE.Material>()

      const markOnce = (material: THREE.Material, ruleIndex: number): boolean => {
        let set = onceByRule.get(material)
        if (!set) {
          set = new Set()
          onceByRule.set(material, set)
        }
        if (set.has(ruleIndex)) return false
        set.add(ruleIndex)
        return true
      }

      root.traverse((object) => {
        const mesh = object as THREE.Mesh
        if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return

        const slots = collectMeshMaterials(mesh)
        for (let materialIndex = 0; materialIndex < slots.length; materialIndex++) {
          let material = slots[materialIndex]
          if (!material) continue

          const ctx: MaterialInterventionContext = {
            modelUrl,
            root,
            mesh,
            material,
            materialIndex,
            materialName: material.name || '(unnamed)',
            meshName: mesh.name || '(unnamed)',
            toNodeMaterial: (kind) => ensureNodeMaterial(kind),
            setNodes: (nodes) => {
              ensureNodeMaterial()
              assignNodes(material, nodes)
            },
            setNode: (key, node) => {
              ensureNodeMaterial()
              assignNodes(material, { [key]: node })
            }
          }

          const ensureNodeMaterial = (kind?: NodeMaterialKind): THREE.Material => {
            if (isNodeMaterial(material)) return material
            let upgraded = nodeUpgradeCache.get(material)
            if (!upgraded) {
              upgraded = upgradeToNodeMaterial(material, kind)
              nodeUpgradeCache.set(material, upgraded)
            }
            installMaterialOnContext(ctx, upgraded)
            material = upgraded
            return upgraded
          }

          for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex++) {
            const rule = rules[ruleIndex]
            if (!matchesRule(rule, ctx)) continue

            if (rule.replace) {
              const next = rule.replace(ctx)
              if (next) {
                installMaterialOnContext(ctx, next)
                material = next
              }
            }

            const wantsNode =
              Boolean(rule.nodes) ||
              rule.asNodeMaterial === true ||
              typeof rule.asNodeMaterial === 'string'
            if (wantsNode) {
              const kind =
                typeof rule.asNodeMaterial === 'string' ? rule.asNodeMaterial : undefined
              ensureNodeMaterial(kind)
            }

            // patch / nodes once per (rule, material); fn still runs every mesh.
            const runMaterialHooks = markOnce(material, ruleIndex)

            if (rule.patch && runMaterialHooks) {
              const patch =
                typeof rule.patch === 'function' ? rule.patch(ctx) : rule.patch
              if (patch) applyPatch(material, patch)
            }

            if (rule.nodes && runMaterialHooks) {
              ensureNodeMaterial(
                typeof rule.asNodeMaterial === 'string' ? rule.asNodeMaterial : undefined
              )
              const nodes =
                typeof rule.nodes === 'function' ? rule.nodes(ctx) : rule.nodes
              if (nodes) assignNodes(material, nodes)
            }

            const run = rule.fn ?? rule.apply
            if (run) run(ctx)

            touched.add(material)
            hits.push({
              ruleId: rule.id,
              modelUrl,
              meshName: ctx.meshName,
              materialName: ctx.materialName,
              material,
              mesh,
              materialIndex
            })
          }
        }
      })

      return { hits, materials: [...touched] }
    }
  }

  return handle
}

/** Unique materials under a root, for editors / inspection. */
export function collectModelMaterials(root: THREE.Object3D): THREE.Material[] {
  const seen = new Set<THREE.Material>()
  const list: THREE.Material[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    for (const material of collectMeshMaterials(mesh)) {
      if (seen.has(material)) continue
      seen.add(material)
      list.push(material)
    }
  })
  return list
}

export interface EditableMaterialFields {
  name: string
  color: string
  roughness: number
  metalness: number
  emissive: string
  emissiveIntensity: number
  opacity: number
  transparent: boolean
  envMapIntensity: number
}

/** Snapshot of editable fields; missing PBR channels fall back safely. */
export function readEditableMaterial(material: THREE.Material): EditableMaterialFields {
  const mat = material as THREE.Material & {
    color?: THREE.Color
    roughness?: number
    metalness?: number
    emissive?: THREE.Color
    emissiveIntensity?: number
    envMapIntensity?: number
  }
  return {
    name: material.name || '(unnamed)',
    color: mat.color ? `#${mat.color.getHexString()}` : '#ffffff',
    roughness: mat.roughness ?? 1,
    metalness: mat.metalness ?? 0,
    emissive: mat.emissive ? `#${mat.emissive.getHexString()}` : '#000000',
    emissiveIntensity: mat.emissiveIntensity ?? 0,
    opacity: material.opacity,
    transparent: material.transparent,
    envMapIntensity: mat.envMapIntensity ?? 1
  }
}

/** Write GUI / runtime edits back onto a material. */
export function writeEditableMaterial(
  material: THREE.Material,
  fields: Partial<EditableMaterialFields>
): void {
  const patch: MaterialPatch = {}
  if (fields.color !== undefined) patch.color = fields.color
  if (fields.roughness !== undefined) patch.roughness = fields.roughness
  if (fields.metalness !== undefined) patch.metalness = fields.metalness
  if (fields.emissive !== undefined) patch.emissive = fields.emissive
  if (fields.emissiveIntensity !== undefined) patch.emissiveIntensity = fields.emissiveIntensity
  if (fields.opacity !== undefined) patch.opacity = fields.opacity
  if (fields.transparent !== undefined) patch.transparent = fields.transparent
  if (fields.envMapIntensity !== undefined) patch.envMapIntensity = fields.envMapIntensity
  applyPatch(material, patch)
  if (fields.name !== undefined) material.name = fields.name
}

/** Serializable subset written into a patch package (no textures / nodes). */
export type MaterialPatchPackageFields = Omit<
  EditableMaterialFields,
  'name' | 'transparent'
> & {
  transparent?: boolean
}

export interface MaterialPatchPackageEntry {
  id?: string
  match: {
    model?: string
    mesh?: string
    material?: string
  }
  patch: MaterialPatchPackageFields
}

export interface MaterialPatchPackage {
  version: 1
  kind: 'material-patch-package'
  exportedAt: string
  patches: MaterialPatchPackageEntry[]
}

export interface MaterialOrigin {
  modelUrl: string
  modelName: string
  materialName: string
  /** One mesh that used this material when snapshotted (for match hints). */
  meshName: string
}

const materialBaselines = new WeakMap<THREE.Material, EditableMaterialFields>()
const materialOrigins = new WeakMap<THREE.Material, MaterialOrigin>()

function nearlyEqual(a: number, b: number, eps = 1e-4): boolean {
  return Math.abs(a - b) <= eps
}

function diffEditable(
  baseline: EditableMaterialFields,
  current: EditableMaterialFields
): MaterialPatchPackageFields | null {
  const patch: MaterialPatchPackageFields = {
    color: current.color,
    roughness: current.roughness,
    metalness: current.metalness,
    emissive: current.emissive,
    emissiveIntensity: current.emissiveIntensity,
    opacity: current.opacity,
    envMapIntensity: current.envMapIntensity
  }
  let changed = false
  if (baseline.color !== current.color) changed = true
  if (!nearlyEqual(baseline.roughness, current.roughness)) changed = true
  if (!nearlyEqual(baseline.metalness, current.metalness)) changed = true
  if (baseline.emissive !== current.emissive) changed = true
  if (!nearlyEqual(baseline.emissiveIntensity, current.emissiveIntensity)) changed = true
  if (!nearlyEqual(baseline.opacity, current.opacity)) changed = true
  if (!nearlyEqual(baseline.envMapIntensity, current.envMapIntensity)) changed = true
  if (baseline.transparent !== current.transparent) {
    patch.transparent = current.transparent
    changed = true
  }
  return changed ? patch : null
}

/** Remember baseline + origin right after load / intervention. */
export function rememberMaterialBaseline(
  material: THREE.Material,
  origin: MaterialOrigin
): void {
  if (materialBaselines.has(material)) return
  materialBaselines.set(material, readEditableMaterial(material))
  materialOrigins.set(material, origin)
}

/** Walk a model root and snapshot every unique material. */
export function snapshotModelMaterials(
  root: THREE.Object3D,
  modelUrl: string,
  modelName: string
): void {
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    for (const material of collectMeshMaterials(mesh)) {
      rememberMaterialBaseline(material, {
        modelUrl,
        modelName,
        materialName: material.name || '(unnamed)',
        meshName: mesh.name || '(unnamed)'
      })
    }
  })
}

/** Build a patch package from materials whose editable fields left the baseline. */
export function buildMaterialPatchPackage(root: THREE.Object3D): MaterialPatchPackage {
  const materials = collectModelMaterials(root)
  const patches: MaterialPatchPackageEntry[] = []

  for (const material of materials) {
    const baseline = materialBaselines.get(material)
    const origin = materialOrigins.get(material)
    if (!baseline || !origin) continue
    const current = readEditableMaterial(material)
    const patch = diffEditable(baseline, current)
    if (!patch) continue
    const namedMaterial = origin.materialName !== '(unnamed)'
    patches.push({
      id: `patch-${origin.modelName}-${origin.materialName}`.replace(/\s+/g, '_'),
      match: {
        model: origin.modelName,
        // Prefer material name; fall back to mesh when the material is unnamed.
        material: namedMaterial ? origin.materialName : undefined,
        mesh:
          namedMaterial || origin.meshName === '(unnamed)'
            ? undefined
            : origin.meshName
      },
      patch
    })
  }

  return {
    version: 1,
    kind: 'material-patch-package',
    exportedAt: new Date().toISOString(),
    patches
  }
}

/** Turn a patch package into intervention rules (serializable patches only). */
export function rulesFromMaterialPatchPackage(
  pkg: MaterialPatchPackage
): MaterialInterventionRule[] {
  return pkg.patches.map((entry, index) => ({
    id: entry.id ?? `imported-patch-${index}`,
    match: {
      model: entry.match.model,
      mesh: entry.match.mesh,
      material: entry.match.material
    },
    patch: entry.patch
  }))
}

/**
 * Merge file rules with code rules. Entries that share an `id` keep the code
 * rule; file-only rules stay. Code rules are appended last so their patches
 * win when both hit the same material.
 */
export function mergeMaterialRules(
  fileRules: MaterialInterventionRule[],
  codeRules: MaterialInterventionRule[]
): MaterialInterventionRule[] {
  const codeIds = new Set(
    codeRules.map((rule) => rule.id).filter((id): id is string => Boolean(id))
  )
  const fromFile = fileRules.filter((rule) => !rule.id || !codeIds.has(rule.id))
  const overridden = new Set([...codeIds, ...fromFile.map((rule) => rule.id)])
  const baseline = physicalBaselineRules().filter((rule) => !overridden.has(rule.id))
  // Baseline first: file patches and code rules still win on the same material.
  return [...baseline, ...fromFile, ...codeRules]
}

/** Photo-textured terrain tiles: near (`M_MS_DX_*`) and background (`M_DMS_DX_*`). */
const TERRAIN_MATERIAL = /^M_D?MS_DX_/
const BACKGROUND_TERRAIN_MATERIAL = /^M_DMS_DX_/
const ROAD_MODEL = /SM_DaoLu/i

/**
 * Physically plausible defaults for every imported (non-water) material.
 *
 * The source GLBs export every material with metalness 0.4 and many with
 * roughness ~0.2. Nothing in this scene is bare metal, and at 0.4 metalness
 * the diffuse term loses 40% while the specular picks up the albedo tint —
 * terrain turns muddy, concrete reads as a dark mirror and asphalt as plastic.
 * These rules reset everything to dielectric with roughness that matches the
 * surface class (Unreal-style reference values):
 *   terrain / dry soil ≈ 0.95, asphalt ≈ 0.88, concrete and the rest ≥ 0.75.
 */
export function physicalBaselineRules(): MaterialInterventionRule[] {
  return [
    {
      id: 'pbr-baseline-dielectric',
      patch: (ctx) => {
        const mat = ctx.material as THREE.MeshStandardMaterial
        if (!('metalness' in mat) || !('roughness' in mat)) return
        const name = ctx.materialName
        if (TERRAIN_MATERIAL.test(name)) {
          // Aerial photos already carry baked AO / sky light; keep the sky
          // reflection low so slopes facing away from the sun do not go grey.
          return { metalness: 0, roughness: 0.95, envMapIntensity: 0.85 }
        }
        if (ROAD_MODEL.test(ctx.modelUrl)) {
          return { metalness: 0, roughness: Math.max(mat.roughness, 0.88) }
        }
        return { metalness: 0, roughness: Math.max(mat.roughness, 0.75) }
      }
    },
    {
      // The near tiles get the same grade from the scene's own rule; the
      // 25 km background tile was left raw, so distant ridges read as flat
      // muddy brown next to the graded valley.
      id: 'dx-background-terrain-grade',
      match: { material: BACKGROUND_TERRAIN_MATERIAL },
      asNodeMaterial: 'standard',
      nodes: () => ({ colorNode: createDxTerrainColorGrade().colorNode })
    }
  ]
}

const DEFAULT_MATERIAL_CONFIG_URLS = [
  '/materialConfig/materialConfig.json',
  '/materialConfig.json'
]

/** Fetch the default materialConfig.json (first URL that responds OK). */
export async function loadMaterialConfigFile(
  urls: string[] = DEFAULT_MATERIAL_CONFIG_URLS
): Promise<{ rules: MaterialInterventionRule[]; url: string | null; package: MaterialPatchPackage | null }> {
  for (const url of urls) {
    try {
      const response = await fetch(url, { cache: 'no-cache' })
      if (!response.ok) continue
      const parsed: unknown = await response.json()
      if (!isMaterialPatchPackage(parsed)) {
        console.warn(`[materialConfig] ${url} is not a material-patch-package`)
        continue
      }
      return {
        rules: rulesFromMaterialPatchPackage(parsed),
        url,
        package: parsed
      }
    } catch (error) {
      console.warn(`[materialConfig] failed to load ${url}`, error)
    }
  }
  return { rules: [], url: null, package: null }
}

export function isMaterialPatchPackage(value: unknown): value is MaterialPatchPackage {
  if (!value || typeof value !== 'object') return false
  const pkg = value as MaterialPatchPackage
  return pkg.version === 1 && pkg.kind === 'material-patch-package' && Array.isArray(pkg.patches)
}

/** Download the package as a JSON file. */
export function downloadMaterialPatchPackage(
  pkg: MaterialPatchPackage,
  filename = 'material-patch-package.json'
): void {
  const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}
