import * as THREE from 'three/webgpu'

export type ModelPriorityKind = 'critical' | 'near' | 'far' | 'other'

const PRIORITY_RULES: Array<{ test: RegExp; kind: ModelPriorityKind; rank: number }> = [
  { test: /SM_MS_DaBa/i, kind: 'critical', rank: 0 },
  { test: /SM_MS_Shui/i, kind: 'critical', rank: 1 },
  { test: /SM_MS_BT/i, kind: 'critical', rank: 2 },
  { test: /SM_MS_ZS_A/i, kind: 'near', rank: 10 },
  { test: /SM_MS_ZS_B/i, kind: 'near', rank: 11 },
  { test: /SM_MS_ZS_C/i, kind: 'near', rank: 12 },
  { test: /SM_DaoLu/i, kind: 'near', rank: 13 },
  { test: /SM_MS_WXYX/i, kind: 'far', rank: 20 },
  { test: /SM_MS_FC/i, kind: 'other', rank: 30 }
]

export function modelLoadRank(url: string): number {
  for (const rule of PRIORITY_RULES) {
    if (rule.test.test(url)) return rule.rank
  }
  return 100
}

export function sortModelUrlsByPriority(urls: string[]): string[] {
  return [...urls].sort((a, b) => {
    const d = modelLoadRank(a) - modelLoadRank(b)
    return d !== 0 ? d : a.localeCompare(b, 'zh-CN')
  })
}

/**
 * Map a full / hi-res model URL to its low-res textured preview, if we ship one.
 * Preview lives under /models/_proxy/ and keeps materials — just smaller maps.
 */
export function proxyUrlForModel(url: string): string | null {
  // /models/qx/SM_MS_ZS_A_bc.glb → /models/_proxy/qx/SM_MS_ZS_A_bc.glb
  const marker = '/models/'
  const idx = url.indexOf(marker)
  if (idx < 0) return null
  const rest = url.slice(idx + marker.length)
  if (!rest || rest.startsWith('_proxy/')) return null
  if (!/SM_MS_ZS_[ABC]_bc|SM_MS_WXYX_bc/i.test(rest)) return null
  return `${url.slice(0, idx + marker.length)}_proxy/${rest}`
}

/**
 * 大范围地形：先用 proxy 出图，后台加载高清模型后整体替换。
 * proxy 与高清模型网格相同（约 108 万三角面），区别只在贴图：约 1MB vs 84MB KTX2。
 * 正射贴地目前关闭，高清模型自带的贴图就是最终效果。
 */
export function swapToFullModel(url: string): boolean {
  return /SM_MS_WXYX_bc/i.test(url)
}

/** Camera distance below this → allow hi-res dissolve over the preview. */
export const HIRES_SWAP_DISTANCE = 8000

const MAP_KEYS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'alphaMap'
] as const

type MapKey = (typeof MAP_KEYS)[number]
type TexturedMaterial = THREE.Material & Partial<Record<MapKey, THREE.Texture | null>>

function isMesh(object: THREE.Object3D): object is THREE.Mesh {
  return Boolean((object as THREE.Mesh & { isMesh?: boolean }).isMesh)
}

function materialList(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material]
}

function collectMaterialsByName(root: THREE.Object3D): Map<string, TexturedMaterial> {
  const byName = new Map<string, TexturedMaterial>()
  root.traverse((object) => {
    if (!isMesh(object)) return
    for (const material of materialList(object)) {
      if (!material?.name || byName.has(material.name)) continue
      byName.set(material.name, material as TexturedMaterial)
    }
  })
  return byName
}

/** Every texture the model's materials point at, each once. */
export function collectModelTextures(root: THREE.Object3D): THREE.Texture[] {
  const textures = new Set<THREE.Texture>()
  root.traverse((object) => {
    if (!isMesh(object)) return
    for (const material of materialList(object)) {
      if (!material) continue
      for (const value of Object.values(material as unknown as Record<string, unknown>)) {
        if ((value as THREE.Texture | null)?.isTexture === true) textures.add(value as THREE.Texture)
      }
    }
  })
  return [...textures]
}

/**
 * Pairs every mesh of `fresh` with the meshes of `stale` drawn with a material
 * of the same name, so one model can take over from the other a part at a
 * time. Null unless both models pair up completely.
 */
export function pairModelParts(
  fresh: THREE.Object3D,
  stale: THREE.Object3D
): Array<{ fresh: THREE.Mesh; stale: THREE.Mesh[] }> | null {
  const staleByName = new Map<string, THREE.Mesh[]>()
  let complete = true
  stale.traverse((object) => {
    if (!isMesh(object)) return
    const name = Array.isArray(object.material) ? '' : object.material?.name
    if (!name) {
      complete = false
      return
    }
    const list = staleByName.get(name)
    if (list) list.push(object)
    else staleByName.set(name, [object])
  })
  const parts: Array<{ fresh: THREE.Mesh; stale: THREE.Mesh[] }> = []
  const used = new Set<string>()
  fresh.traverse((object) => {
    if (!isMesh(object)) return
    const name = Array.isArray(object.material) ? '' : object.material?.name
    const match = name ? staleByName.get(name) : undefined
    if (!name || !match) {
      complete = false
      return
    }
    // Two fresh meshes with one material: the stale ones go with the first.
    parts.push({ fresh: object, stale: used.has(name) ? [] : match })
    used.add(name)
  })
  if (!complete || parts.length === 0 || used.size !== staleByName.size) return null
  return parts
}

/**
 * Copy hi-res maps onto the live preview materials (same mesh stays put).
 * Returns how many map slots were replaced. Donor geometries are disposed;
 * transferred textures are kept alive on the target materials.
 */
export function upgradeMaterialMaps(targetRoot: THREE.Object3D, donorRoot: THREE.Object3D): number {
  const donors = collectMaterialsByName(donorRoot)
  if (donors.size === 0) return 0

  const transferred = new Set<THREE.Texture>()
  const retired: THREE.Texture[] = []
  const seen = new Set<THREE.Material>()
  let replaced = 0

  targetRoot.traverse((object) => {
    if (!isMesh(object)) return
    for (const material of materialList(object)) {
      if (!material || seen.has(material)) continue
      seen.add(material)
      const donor = material.name ? donors.get(material.name) : undefined
      if (!donor) continue

      const live = material as TexturedMaterial
      for (const key of MAP_KEYS) {
        const next = donor[key] ?? null
        const prev = live[key] ?? null
        if (!next || next === prev) continue
        if (prev) retired.push(prev)
        live[key] = next
        transferred.add(next)
        replaced += 1
      }
      live.needsUpdate = true
    }
  })

  for (const texture of retired) {
    if (!transferred.has(texture)) texture.dispose()
  }
  disposeDonorModel(donorRoot, transferred)
  return replaced
}

/** Drop a temporary hi-res GLB after its maps were stolen onto the live meshes. */
export function disposeDonorModel(root: THREE.Object3D, keepTextures: Set<THREE.Texture>): void {
  root.traverse((object) => {
    if (!isMesh(object)) return
    object.geometry?.dispose()
    for (const material of materialList(object)) {
      if (!material) continue
      const mat = material as TexturedMaterial
      for (const key of MAP_KEYS) {
        const texture = mat[key]
        if (texture && !keepTextures.has(texture)) texture.dispose()
        mat[key] = null
      }
      material.dispose()
    }
  })
}

/** Run async tasks with a fixed concurrency ceiling. */
export async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0

  async function run() {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  }

  const agents = Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, () =>
    run()
  )
  await Promise.all(agents)
  return results
}
