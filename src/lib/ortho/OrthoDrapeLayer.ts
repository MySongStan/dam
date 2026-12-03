import type { Object3D, PerspectiveCamera, Material } from 'three'
import { Vector3 } from 'three'
import { compositeOrthoTiles } from './compositeTiles'
import {
  applyOrthoDrapeToRoot,
  createOrthoDrapeTexture,
  createOrthoDrapeUniforms,
  uploadOrthoComposite,
  type OrthoDrapeUniforms
} from './drapeMaterial'
import { selectOrthoTiles } from './selectTiles'
import type { OrthoPlacement } from './types'

export type OrthoDrapeLayerOptions = {
  placementUrl?: string
  meshNamePattern?: RegExp
  /** 选瓦 / 合成节流（ms） */
  updateIntervalMs?: number
  /** 相机位移超过该值（米）才强制刷新 */
  moveThreshold?: number
  maxTiles?: number
  maxTextureSize?: number
  opacity?: number
}

export type OrthoDrapeLayer = {
  attach(root: Object3D): void
  update(camera: PerspectiveCamera): void
  dispose(): void
}

const DEFAULT_PLACEMENT_URL = '/ortho/pyramid/placement.json'
/** 仅按模型 URL/名匹配大地形；材质名 M_DMS_* 不再作为全局条件 */
const DEFAULT_MESH_PATTERN = /WXYX/i

function isPlacement(json: unknown): json is OrthoPlacement {
  if (!json || typeof json !== 'object') return false
  const o = json as Record<string, unknown>
  const bounds = o.bounds as Record<string, unknown> | undefined
  const origin = o.origin as Record<string, unknown> | undefined
  return Boolean(
    bounds &&
      origin &&
      typeof o.baseUrl === 'string' &&
      typeof o.tileSize === 'number' &&
      typeof o.maxLevel === 'number' &&
      typeof o.format === 'string' &&
      typeof origin.x === 'number' &&
      typeof origin.y === 'number' &&
      typeof bounds.minX === 'number' &&
      typeof bounds.minY === 'number' &&
      typeof bounds.maxX === 'number' &&
      typeof bounds.maxY === 'number'
  )
}

/**
 * 独立正射金字塔贴地层：attach 找网格并注入 TSL；update 按相机选瓦合成。
 * placement 缺失或非 JSON 时打日志并 no-op（常见于 Vite 未挂载 /ortho/pyramid）。
 */
export function createOrthoDrapeLayer(options: OrthoDrapeLayerOptions = {}): OrthoDrapeLayer {
  const placementUrl = options.placementUrl ?? DEFAULT_PLACEMENT_URL
  const meshNamePattern = options.meshNamePattern ?? DEFAULT_MESH_PATTERN
  const updateIntervalMs = options.updateIntervalMs ?? 700
  const moveThreshold = options.moveThreshold ?? 120
  const maxTiles = options.maxTiles ?? 36
  const maxTextureSize = options.maxTextureSize ?? 2048

  let placement: OrthoPlacement | null = null
  let placementPromise: Promise<OrthoPlacement | null> | null = null
  let root: Object3D | null = null
  let attached = false
  let disposed = false
  let busy = false
  let lastUpdate = 0
  let lastCam = new Vector3(Number.NaN, Number.NaN, Number.NaN)
  let lastKey = ''
  let lastLevel = -1
  let generation = 0
  let touchedMaterials: Material[] = []

  const map = createOrthoDrapeTexture()
  const uniforms: OrthoDrapeUniforms = createOrthoDrapeUniforms(map)
  if (options.opacity != null) uniforms.uOpacity.value = options.opacity

  async function ensurePlacement(): Promise<OrthoPlacement | null> {
    if (placement) return placement
    if (!placementPromise) {
      placementPromise = (async () => {
        try {
          const res = await fetch(placementUrl, { cache: 'no-cache' })
          if (!disposed) {
            console.info(`[ortho-drape] fetch ${placementUrl} → ${res.status}`)
          }
          if (!res.ok) {
            console.warn(`[ortho-drape] placement 不可用: ${placementUrl} (${res.status})`)
            return null
          }
          const ct = (res.headers.get('content-type') || '').toLowerCase()
          const text = await res.text()
          if (ct.includes('text/html') || text.trimStart().startsWith('<!')) {
            console.warn(
              `[ortho-drape] ${placementUrl} 返回了 HTML，而不是 JSON。` +
                '请重启 Vite，确认已挂载 /ortho/pyramid → 米市大地图/ortho_pyramid'
            )
            return null
          }
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            console.warn('[ortho-drape] placement.json 无法解析为 JSON')
            return null
          }
          if (!isPlacement(json)) {
            console.warn('[ortho-drape] placement.json 字段不完整')
            return null
          }
          console.info(
            `[ortho-drape] placement ok maxLevel=${json.maxLevel} baseUrl=${json.baseUrl}`
          )
          return json
        } catch (err) {
          console.warn('[ortho-drape] 读取 placement 失败', err)
          return null
        }
      })()
    }
    placement = await placementPromise
    return placement
  }

  function tryAttach() {
    if (disposed || !root || !placement) return
    if (attached && touchedMaterials.length > 0) return
    touchedMaterials = applyOrthoDrapeToRoot(root, uniforms, meshNamePattern)
    attached = touchedMaterials.length > 0
    if (touchedMaterials.length === 0) {
      console.warn('[ortho-drape] 未匹配到网格，pattern=', meshNamePattern)
    } else {
      console.info(`[ortho-drape] 已附着 ${touchedMaterials.length} 个材质`)
    }
  }

  async function refresh(camera: PerspectiveCamera) {
    if (disposed || busy) return
    busy = true
    try {
      const p = await ensurePlacement()
      if (disposed || !p) return
      tryAttach()
      if (!attached || touchedMaterials.length === 0) return

      const ideal = selectOrthoTiles(camera, p, {
        maxTiles,
        groundY: camera.position.y > 5000 ? 2200 : undefined
      })
      // 级别迟滞：每次最多升降 1 级，减轻拖动跳切
      let level = ideal.level
      if (lastLevel >= 0 && level !== lastLevel) {
        level = level > lastLevel ? lastLevel + 1 : lastLevel - 1
        level = Math.max(0, Math.min(p.maxLevel, level))
      }
      const selected =
        level === ideal.level
          ? ideal
          : selectOrthoTiles(camera, p, {
              maxTiles,
              groundY: camera.position.y > 5000 ? 2200 : undefined,
              forceLevel: level
            })

      if (selected.tiles.length === 0) {
        console.warn('[ortho-drape] 选瓦为空')
        return
      }
      const key = `${selected.level}:${selected.tiles.map((t) => `${t.x}_${t.y}`).join(',')}`
      if (key === lastKey && uniforms.uReady.value === 1) return

      const gen = ++generation
      console.info(
        `[ortho-drape] 拉取 L${selected.level} × ${selected.tiles.length} 瓦片`
      )

      const composite = await compositeOrthoTiles(
        p,
        selected.tiles,
        selected.winMinLocal,
        selected.winMaxLocal,
        { maxTextureSize }
      )
      if (disposed || gen !== generation) return
      if (!composite) {
        console.warn('[ortho-drape] 合成失败（瓦片全空？）')
        return
      }

      // 纹理与窗口 uniforms 同一帧提交，避免拖动时旧图配新窗
      uploadOrthoComposite(
        map,
        composite.image,
        composite.winMinLocal,
        composite.winMaxLocal,
        uniforms
      )
      lastKey = key
      lastLevel = selected.level
    } catch (err) {
      console.warn('[ortho-drape] 更新失败', err)
    } finally {
      busy = false
    }
  }

  return {
    attach(nextRoot: Object3D) {
      if (disposed) return
      root = nextRoot
      attached = false
      touchedMaterials = []
      void ensurePlacement().then(() => {
        if (!disposed) tryAttach()
      })
    },

    update(camera: PerspectiveCamera) {
      if (disposed || !root) return
      const now = performance.now()
      const moved =
        !Number.isFinite(lastCam.x) || lastCam.distanceTo(camera.position) >= moveThreshold
      if (!moved && now - lastUpdate < updateIntervalMs) return
      if (busy) return
      lastUpdate = now
      lastCam.copy(camera.position)
      void refresh(camera)
    },

    dispose() {
      disposed = true
      generation += 1
      root = null
      attached = false
      touchedMaterials = []
      placement = null
      placementPromise = null
      uniforms.uReady.value = 0
      map.dispose()
    }
  }
}
