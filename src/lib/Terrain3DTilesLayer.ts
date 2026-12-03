import * as THREE from 'three/webgpu'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import type { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'

/**
 * 约定 URL。开发时由 vite `terrain-tiles-static` 中间件映射到
 * `E:\2026\米市水库\米市大地图\terrain_3dtiles`（见 vite.config.ts）。
 */
export const DEFAULT_TERRAIN_TILESET_URL = '/tiles/terrain/tileset.json'

export type TerrainTilesetAxis = {
  east: string
  up: string
  north: string
}

export type TerrainTilesetExtras = {
  crs?: string
  origin?: { x: number; y: number; z: number }
  bounds?: { west: number; east: number; south: number; north: number }
  axis?: TerrainTilesetAxis
  [key: string]: unknown
}

export type Terrain3DTilesTransform = {
  position?: THREE.Vector3 | readonly [number, number, number]
  rotation?: THREE.Euler | readonly [number, number, number]
  /** 欧拉角单位：默认 rad；传 deg 时按度解释 rotation 元组 */
  rotationUnit?: 'rad' | 'deg'
  scale?: THREE.Vector3 | readonly [number, number, number] | number
  matrix?: THREE.Matrix4
}

export type Terrain3DTilesOptions = {
  /** tileset.json URL，如 `/tiles/terrain/tileset.json` */
  url: string
  /** 挂到场景前的可选 group 变换（应对 north 轴向等） */
  transform?: Terrain3DTilesTransform
  /** 大地形默认不投射阴影 */
  castShadow?: boolean
  receiveShadow?: boolean
  /**
   * 深度偏移，把大地形推后，减少与近景 ZS/大坝的 z-fight。
   * `false` 关闭；默认 `{ factor: 2, units: 2 }`（与现有 WXYX 一致）。
   */
  polygonOffset?: false | { factor: number; units: number }
  /** 屏幕空间误差阈值（像素），越小越细 */
  maximumScreenSpaceError?: number
  /** 同时加载的 GLB 上限 */
  maxConcurrentLoads?: number
  /** 非激活瓦片在缓存中保留的上限（按最近使用淘汰） */
  maxCachedTiles?: number
  /** 计算 SSE 时用的画布高度（像素）；可在 resize 后改 `layer.screenHeight` */
  screenHeight?: number
  /** 复用场景里的 loader；不传则内部新建并挂 Meshopt */
  gltfLoader?: GLTFLoader
  ktx2Loader?: KTX2Loader | null
  dracoLoader?: import('three/addons/loaders/DRACOLoader.js').DRACOLoader | null
}

export type Terrain3DTilesLayer = {
  readonly group: THREE.Group
  readonly tilesetUrl: string
  /** tileset asset.extras（origin / bounds / axis 等） */
  readonly extras: TerrainTilesetExtras | null
  /** tileset.json 解析完成（尚未等全部瓦片） */
  readonly ready: Promise<void>
  /** 可在 resize 时更新，影响 SSE */
  screenHeight: number
  update(camera: THREE.Camera): void
  setVisible(visible: boolean): void
  dispose(): void
}

type TilesetJson = {
  asset?: { version?: string; extras?: TerrainTilesetExtras }
  geometricError?: number
  root: TileJson
}

type TileJson = {
  boundingVolume?: { box?: number[]; sphere?: number[]; region?: number[] }
  geometricError?: number
  refine?: 'REPLACE' | 'ADD' | string
  content?: { uri?: string }
  children?: TileJson[]
}

type TileLoadState = 'idle' | 'loading' | 'loaded' | 'failed'

type RuntimeTile = {
  id: string
  geometricError: number
  refine: 'REPLACE' | 'ADD'
  contentUri: string | null
  children: RuntimeTile[]
  parent: RuntimeTile | null
  /** 瓦片局部 AABB（tileset 坐标，尚未乘 group 矩阵） */
  box: THREE.Box3
  center: THREE.Vector3
  radius: number
  content: THREE.Object3D | null
  state: TileLoadState
  /** 本帧调度是否希望显示内容 */
  desiredVisible: boolean
  /** 子树是否处于 refine（由子节点替代） */
  refined: boolean
  lastUsedFrame: number
}

function resolveUrl(base: string, relative: string): string {
  try {
    return new URL(relative, base).href
  } catch {
    const root = base.replace(/[^/]*$/, '')
    return root + relative.replace(/^\.\//, '')
  }
}

function tilesetBaseUrl(tilesetUrl: string): string {
  try {
    const u = new URL(tilesetUrl, typeof window !== 'undefined' ? window.location.href : 'http://localhost/')
    u.hash = ''
    u.search = ''
    const path = u.pathname
    u.pathname = path.endsWith('/') ? path : path.replace(/[^/]+$/, '')
    return u.href
  } catch {
    return tilesetUrl.replace(/[^/]+$/, '')
  }
}

/** 3D Tiles box → AABB（本工具产出的 box 半轴与坐标轴对齐） */
function boxVolumeToBox3(box: number[], target: THREE.Box3): THREE.Box3 {
  const cx = box[0] ?? 0
  const cy = box[1] ?? 0
  const cz = box[2] ?? 0
  const hx = Math.hypot(box[3] ?? 0, box[4] ?? 0, box[5] ?? 0)
  const hy = Math.hypot(box[6] ?? 0, box[7] ?? 0, box[8] ?? 0)
  const hz = Math.hypot(box[9] ?? 0, box[10] ?? 0, box[11] ?? 0)
  target.min.set(cx - hx, cy - hy, cz - hz)
  target.max.set(cx + hx, cy + hy, cz + hz)
  return target
}

function sphereVolumeToBox3(sphere: number[], target: THREE.Box3): THREE.Box3 {
  const cx = sphere[0] ?? 0
  const cy = sphere[1] ?? 0
  const cz = sphere[2] ?? 0
  const r = sphere[3] ?? 0
  target.min.set(cx - r, cy - r, cz - r)
  target.max.set(cx + r, cy + r, cz + r)
  return target
}

function applyTuple(
  target: THREE.Vector3,
  value: THREE.Vector3 | readonly [number, number, number] | undefined,
  fallback: number
) {
  if (!value) {
    target.set(fallback, fallback, fallback)
    return
  }
  if (value instanceof THREE.Vector3) {
    target.copy(value)
    return
  }
  target.set(value[0], value[1], value[2])
}

function applyGroupTransform(group: THREE.Group, transform?: Terrain3DTilesTransform) {
  if (!transform) return
  if (transform.matrix) {
    group.matrix.copy(transform.matrix)
    group.matrixAutoUpdate = false
    group.matrixWorldNeedsUpdate = true
    return
  }
  if (transform.position) applyTuple(group.position, transform.position, 0)
  if (transform.rotation) {
    if (transform.rotation instanceof THREE.Euler) {
      group.rotation.copy(transform.rotation)
    } else {
      const unit = transform.rotationUnit ?? 'rad'
      const s = unit === 'deg' ? Math.PI / 180 : 1
      group.rotation.set(transform.rotation[0] * s, transform.rotation[1] * s, transform.rotation[2] * s)
    }
  }
  if (transform.scale !== undefined) {
    if (typeof transform.scale === 'number') group.scale.setScalar(transform.scale)
    else applyTuple(group.scale, transform.scale, 1)
  }
}

function disposeObjectResources(root: THREE.Object3D) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if ((mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) {
      mesh.geometry?.dispose?.()
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const mat of mats) {
        if (!mat) continue
        for (const key of Object.keys(mat) as (keyof typeof mat)[]) {
          const value = mat[key] as { isTexture?: boolean; dispose?: () => void } | null
          if (value && value.isTexture && typeof value.dispose === 'function') value.dispose()
        }
        mat.dispose?.()
      }
    }
  })
}

function applyTerrainPresentation(
  root: THREE.Object3D,
  castShadow: boolean,
  receiveShadow: boolean,
  polygonOffset: false | { factor: number; units: number }
) {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    mesh.castShadow = castShadow
    mesh.receiveShadow = receiveShadow
    if (polygonOffset === false) return
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const mat of mats) {
      if (!mat) continue
      mat.polygonOffset = true
      mat.polygonOffsetFactor = polygonOffset.factor
      mat.polygonOffsetUnits = polygonOffset.units
    }
  })
}

function buildRuntimeTree(json: TileJson, parent: RuntimeTile | null, id: string): RuntimeTile {
  const box = new THREE.Box3()
  if (json.boundingVolume?.box?.length) boxVolumeToBox3(json.boundingVolume.box, box)
  else if (json.boundingVolume?.sphere?.length) sphereVolumeToBox3(json.boundingVolume.sphere, box)
  else box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1))

  const center = new THREE.Vector3()
  box.getCenter(center)
  const size = new THREE.Vector3()
  box.getSize(size)
  const radius = size.length() * 0.5

  const refineRaw = String(json.refine || parent?.refine || 'REPLACE').toUpperCase()
  const tile: RuntimeTile = {
    id,
    geometricError: json.geometricError ?? parent?.geometricError ?? 0,
    refine: refineRaw === 'ADD' ? 'ADD' : 'REPLACE',
    contentUri: json.content?.uri ?? null,
    children: [],
    parent,
    box,
    center,
    radius,
    content: null,
    state: 'idle',
    desiredVisible: false,
    refined: false,
    lastUsedFrame: 0
  }

  tile.children = (json.children ?? []).map((child, index) =>
    buildRuntimeTree(child, tile, `${id}/${index}`)
  )
  return tile
}

/**
 * 轻量 3D Tiles（GLB 子集）图层：读 tileset.json → geometricError / 视锥调度 → GLTF 加载。
 *
 * 未使用 `3d-tiles-renderer`：其核心声称可跑 WebGPU，但插件大量依赖 ShaderMaterial，
 * 且库从 `three` 导入、本工程主路径是 `three/webgpu`，双模块风险高于自研子集。
 * 本仓库地形 tileset 为 box + geometricError + REPLACE + GLB，足够自研覆盖。
 */
export function createTerrain3DTilesLayer(options: Terrain3DTilesOptions): Terrain3DTilesLayer {
  const castShadow = options.castShadow ?? false
  const receiveShadow = options.receiveShadow ?? true
  const polygonOffset = options.polygonOffset === undefined ? { factor: 2, units: 2 } : options.polygonOffset
  const maximumScreenSpaceError = options.maximumScreenSpaceError ?? 16
  const maxConcurrentLoads = Math.max(1, options.maxConcurrentLoads ?? 4)
  const maxCachedTiles = Math.max(4, options.maxCachedTiles ?? 48)

  const group = new THREE.Group()
  group.name = 'Terrain3DTiles'
  applyGroupTransform(group, options.transform)

  const ownsLoader = !options.gltfLoader
  const loader = options.gltfLoader ?? new GLTFLoader()
  if (ownsLoader) {
    if (options.ktx2Loader) loader.setKTX2Loader(options.ktx2Loader)
    if (options.dracoLoader) loader.setDRACOLoader(options.dracoLoader)
    loader.setMeshoptDecoder(MeshoptDecoder)
  }

  const frustum = new THREE.Frustum()
  const projScreenMatrix = new THREE.Matrix4()
  const worldBox = new THREE.Box3()
  const worldCenter = new THREE.Vector3()

  let root: RuntimeTile | null = null
  let extras: TerrainTilesetExtras | null = null
  let disposed = false
  let frame = 0
  let activeLoads = 0
  const loadQueue: RuntimeTile[] = []
  const loadGeneration = new WeakMap<RuntimeTile, number>()
  let gen = 0

  let resolveReady!: () => void
  let rejectReady!: (err: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  const layer: Terrain3DTilesLayer = {
    group,
    tilesetUrl: options.url,
    get extras() {
      return extras
    },
    ready,
    screenHeight: options.screenHeight ?? (typeof window !== 'undefined' ? window.innerHeight : 1080),
    update(camera: THREE.Camera) {
      if (disposed || !root) return
      frame += 1
      group.updateMatrixWorld(true)
      projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      frustum.setFromProjectionMatrix(projScreenMatrix)

      clearDesired(root)
      selectTiles(root, camera)
      applyVisibility(root)
      pumpLoads()
      trimCache(root)
    },
    setVisible(visible: boolean) {
      group.visible = visible
    },
    dispose() {
      disposed = true
      gen += 1
      loadQueue.length = 0
      if (root) disposeTileTree(root)
      root = null
      group.removeFromParent()
      disposeObjectResources(group)
      while (group.children.length) group.remove(group.children[0]!)
    }
  }

  void (async () => {
    try {
      const res = await fetch(options.url)
      if (!res.ok) throw new Error(`tileset fetch failed: ${res.status} ${options.url}`)
      const json = (await res.json()) as TilesetJson
      if (disposed) return
      extras = json.asset?.extras ?? null
      const base = tilesetBaseUrl(options.url)
      root = buildRuntimeTree(json.root, null, 'root')
      // 把相对 content.uri 解析成绝对 URL，挂在 contentUri 上
      const resolveAll = (tile: RuntimeTile, raw: TileJson) => {
        if (raw.content?.uri) tile.contentUri = resolveUrl(base, raw.content.uri)
        ;(raw.children ?? []).forEach((child, i) => resolveAll(tile.children[i]!, child))
      }
      resolveAll(root, json.root)
      resolveReady()
    } catch (err) {
      rejectReady(err)
      console.error('[Terrain3DTiles] tileset 加载失败', err)
    }
  })()

  function clearDesired(tile: RuntimeTile) {
    tile.desiredVisible = false
    tile.refined = false
    for (const child of tile.children) clearDesired(child)
  }

  function tileInFrustum(tile: RuntimeTile): boolean {
    worldBox.copy(tile.box).applyMatrix4(group.matrixWorld)
    return frustum.intersectsBox(worldBox)
  }

  function screenSpaceError(tile: RuntimeTile, camera: THREE.Camera): number {
    if (tile.geometricError <= 0) return 0
    worldCenter.copy(tile.center).applyMatrix4(group.matrixWorld)
    const distance = Math.max(camera.position.distanceTo(worldCenter) - tile.radius, 1e-3)
    const perspective = camera as THREE.PerspectiveCamera
    const fov = perspective.isPerspectiveCamera
      ? THREE.MathUtils.degToRad(perspective.fov)
      : Math.PI / 3
    const sseDenom = 2 * distance * Math.tan(fov * 0.5)
    return (tile.geometricError * layer.screenHeight) / sseDenom
  }

  function childrenReady(tile: RuntimeTile): boolean {
    if (tile.children.length === 0) return false
    return tile.children.every((child) => {
      if (!child.contentUri) return child.children.length === 0 || childrenReady(child)
      return child.state === 'loaded' || child.state === 'failed'
    })
  }

  function selectTiles(tile: RuntimeTile, camera: THREE.Camera) {
    if (!tileInFrustum(tile)) return

    tile.lastUsedFrame = frame
    const sse = screenSpaceError(tile, camera)
    const canRefine = tile.children.length > 0 && sse > maximumScreenSpaceError

    if (canRefine) {
      for (const child of tile.children) selectTiles(child, camera)
      if (tile.refine === 'REPLACE') {
        if (childrenReady(tile)) {
          tile.refined = true
          tile.desiredVisible = false
        } else {
          // 子节点未齐时保留父级，避免空洞
          tile.refined = false
          tile.desiredVisible = Boolean(tile.contentUri)
          enqueueLoad(tile)
        }
      } else {
        tile.refined = true
        tile.desiredVisible = Boolean(tile.contentUri)
        if (tile.desiredVisible) enqueueLoad(tile)
      }
      return
    }

    tile.refined = false
    tile.desiredVisible = Boolean(tile.contentUri)
    if (tile.desiredVisible) enqueueLoad(tile)
  }

  function applyVisibility(tile: RuntimeTile) {
    if (tile.content) tile.content.visible = tile.desiredVisible && !tile.refined
    for (const child of tile.children) applyVisibility(child)
  }

  function enqueueLoad(tile: RuntimeTile) {
    if (!tile.contentUri) return
    if (tile.state === 'loaded' || tile.state === 'loading' || tile.state === 'failed') return
    if (loadQueue.includes(tile)) return
    loadQueue.push(tile)
  }

  function pumpLoads() {
    while (activeLoads < maxConcurrentLoads && loadQueue.length > 0) {
      const tile = loadQueue.shift()!
      if (tile.state !== 'idle' || !tile.contentUri) continue
      void loadTileContent(tile)
    }
  }

  async function loadTileContent(tile: RuntimeTile) {
    const uri = tile.contentUri
    if (!uri || disposed) return
    tile.state = 'loading'
    activeLoads += 1
    const myGen = gen
    loadGeneration.set(tile, myGen)
    try {
      const gltf = await loader.loadAsync(uri)
      if (disposed || loadGeneration.get(tile) !== myGen) {
        disposeObjectResources(gltf.scene)
        return
      }
      const content = gltf.scene
      content.name = `tile:${tile.id}`
      applyTerrainPresentation(content, castShadow, receiveShadow, polygonOffset)
      tile.content = content
      tile.state = 'loaded'
      group.add(content)
      content.visible = tile.desiredVisible && !tile.refined
    } catch (err) {
      if (!disposed && loadGeneration.get(tile) === myGen) {
        tile.state = 'failed'
        console.warn('[Terrain3DTiles] 瓦片加载失败', uri, err)
      }
    } finally {
      activeLoads = Math.max(0, activeLoads - 1)
      if (!disposed) pumpLoads()
    }
  }

  function collectCached(tile: RuntimeTile, out: RuntimeTile[]) {
    if (tile.content && tile.state === 'loaded' && !tile.desiredVisible) out.push(tile)
    for (const child of tile.children) collectCached(child, out)
  }

  function unloadContent(tile: RuntimeTile) {
    if (!tile.content) return
    group.remove(tile.content)
    disposeObjectResources(tile.content)
    tile.content = null
    tile.state = 'idle'
  }

  function trimCache(tile: RuntimeTile) {
    const cached: RuntimeTile[] = []
    collectCached(tile, cached)
    if (cached.length <= maxCachedTiles) return
    cached.sort((a, b) => a.lastUsedFrame - b.lastUsedFrame)
    const excess = cached.length - maxCachedTiles
    for (let i = 0; i < excess; i++) unloadContent(cached[i]!)
  }

  function disposeTileTree(tile: RuntimeTile) {
    unloadContent(tile)
    for (const child of tile.children) disposeTileTree(child)
  }

  return layer
}
