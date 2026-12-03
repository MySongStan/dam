import type { PerspectiveCamera } from 'three'
import { Vector3 } from 'three'
import type { OrthoPlacement, OrthoSelectResult, OrthoTileCoord } from './types'

export type SelectTilesOptions = {
  /** 希望屏幕上约多少米/像素；越小越细 */
  desiredScreenGsd?: number
  /** 单次合成最多瓦片数 */
  maxTiles?: number
  /** 视锥脚印外扩（米） */
  padMeters?: number
  /** 地面高度（场景 Y）；默认用相机看向点或 2200 */
  groundY?: number
  /** 强制使用该级别（仍受 maxTiles 降级约束） */
  forceLevel?: number
}

const _origin = new Vector3()
const _dir = new Vector3()
const _hit = new Vector3()
const _corner = new Vector3()
const _ndc = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
  [0, 0]
] as const

function levelMeta(placement: OrthoPlacement, level: number) {
  const fromList = placement.levels?.find((l) => l.level === level)
  if (fromList) return fromList

  const tileSize = placement.tileSize
  const maxLevel = placement.maxLevel
  const bw = Math.max(1e-6, placement.bounds.maxX - placement.bounds.minX)
  const bh = Math.max(1e-6, placement.bounds.maxY - placement.bounds.minY)
  // 无 levels 时：假设 maxLevel 满幅最长边 ≈ tileSize * 2^maxLevel
  const fullLong = tileSize * 2 ** maxLevel
  const fullW = bw >= bh ? fullLong : Math.max(1, Math.round(fullLong * (bw / bh)))
  const fullH = bh >= bw ? fullLong : Math.max(1, Math.round(fullLong * (bh / bw)))
  const scale = 2 ** (maxLevel - level)
  const width = Math.max(1, Math.ceil(fullW / scale))
  const height = Math.max(1, Math.ceil(fullH / scale))
  return {
    level,
    width,
    height,
    cols: Math.ceil(width / tileSize),
    rows: Math.ceil(height / tileSize)
  }
}

function metersPerPixel(placement: OrthoPlacement, level: number): number {
  const meta = levelMeta(placement, level)
  const bw = placement.bounds.maxX - placement.bounds.minX
  return bw / meta.width
}

/** 4543 东/北 → 场景 XZ（Z = -north，与 crsConfig 一致） */
function geoToSceneXZ(placement: OrthoPlacement, east: number, north: number) {
  return {
    x: east - placement.origin.x,
    y: -(north - placement.origin.y)
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v))
}

/** 相机射线与水平地面 y=groundY 求交；失败则用 look 方向落点兜底。 */
function groundHit(camera: PerspectiveCamera, groundY: number, out: Vector3): boolean {
  camera.getWorldPosition(_origin)
  camera.getWorldDirection(_dir)
  if (Math.abs(_dir.y) < 1e-5) {
    out.set(_origin.x, groundY, _origin.z)
    return false
  }
  const t = (groundY - _origin.y) / _dir.y
  if (t <= 0) {
    out.set(_origin.x + _dir.x * 500, groundY, _origin.z + _dir.z * 500)
    return false
  }
  out.copy(_origin).addScaledVector(_dir, t)
  return true
}

function frustumFootprintXZ(
  camera: PerspectiveCamera,
  groundY: number
): { minX: number; maxX: number; minZ: number; maxZ: number } {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (const [nx, ny] of _ndc) {
    _corner.set(nx, ny, 0.5).unproject(camera)
    _dir.copy(_corner).sub(camera.position).normalize()
    if (Math.abs(_dir.y) < 1e-5) continue
    const t = (groundY - camera.position.y) / _dir.y
    if (t <= 0) continue
    _hit.copy(camera.position).addScaledVector(_dir, t)
    minX = Math.min(minX, _hit.x)
    maxX = Math.max(maxX, _hit.x)
    minZ = Math.min(minZ, _hit.z)
    maxZ = Math.max(maxZ, _hit.z)
  }

  if (!Number.isFinite(minX)) {
    groundHit(camera, groundY, _hit)
    const pad = Math.max(200, camera.position.y * 0.5)
    return {
      minX: _hit.x - pad,
      maxX: _hit.x + pad,
      minZ: _hit.z - pad,
      maxZ: _hit.z + pad
    }
  }
  return { minX, maxX, minZ, maxZ }
}

/**
 * 按相机距离与期望屏幕 GSD 选级，并列出覆盖窗口的瓦片（y=0 为北）。
 */
export function selectOrthoTiles(
  camera: PerspectiveCamera,
  placement: OrthoPlacement,
  options: SelectTilesOptions = {}
): OrthoSelectResult {
  const maxTiles = options.maxTiles ?? 36
  const padMeters = options.padMeters ?? 200
  const desiredGsd = options.desiredScreenGsd ?? 1.5

  groundHit(camera, options.groundY ?? 2200, _hit)
  const groundY = options.groundY ?? _hit.y
  const dist = camera.position.distanceTo(_hit)
  const fovRad = (camera.fov * Math.PI) / 180
  const screenGsd = (2 * dist * Math.tan(fovRad * 0.5)) / 1080
  const targetGsd = Math.max(desiredGsd, screenGsd)

  let level = 0
  if (options.forceLevel != null) {
    level = clamp(Math.round(options.forceLevel), 0, placement.maxLevel)
  } else {
    for (let l = 0; l <= placement.maxLevel; l++) {
      if (metersPerPixel(placement, l) <= targetGsd * 1.15) level = l
    }
  }

  const foot = frustumFootprintXZ(camera, groundY)
  // 场景 XZ → 地理 east/north（场景 Z = -(north - origin.y)）
  let minEast = foot.minX + placement.origin.x - padMeters
  let maxEast = foot.maxX + placement.origin.x + padMeters
  // sceneZ 越大越靠南 → north 越小
  let minNorth = placement.origin.y - foot.maxZ - padMeters
  let maxNorth = placement.origin.y - foot.minZ + padMeters

  const b = placement.bounds
  minEast = clamp(minEast, b.minX, b.maxX)
  maxEast = clamp(maxEast, b.minX, b.maxX)
  minNorth = clamp(minNorth, b.minY, b.maxY)
  maxNorth = clamp(maxNorth, b.minY, b.maxY)
  if (maxEast <= minEast || maxNorth <= minNorth) {
    const cx = (b.minX + b.maxX) * 0.5
    const cy = (b.minY + b.maxY) * 0.5
    minEast = cx - 500
    maxEast = cx + 500
    minNorth = cy - 500
    maxNorth = cy + 500
  }

  const shrinkToFit = (lv: number): OrthoTileCoord[] => {
    const meta = levelMeta(placement, lv)
    const mppX = (b.maxX - b.minX) / meta.width
    const mppY = (b.maxY - b.minY) / meta.height
    const tileW = placement.tileSize * mppX
    const tileH = placement.tileSize * mppY

    let x0 = Math.floor((minEast - b.minX) / tileW)
    let x1 = Math.floor((maxEast - b.minX) / tileW)
    let y0 = Math.floor((b.maxY - maxNorth) / tileH)
    let y1 = Math.floor((b.maxY - minNorth) / tileH)

    x0 = clamp(x0, 0, meta.cols - 1)
    x1 = clamp(x1, 0, meta.cols - 1)
    y0 = clamp(y0, 0, meta.rows - 1)
    y1 = clamp(y1, 0, meta.rows - 1)
    if (x1 < x0) [x0, x1] = [x1, x0]
    if (y1 < y0) [y0, y1] = [y1, y0]

    const tiles: OrthoTileCoord[] = []
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        tiles.push({ level: lv, x, y })
      }
    }
    return tiles
  }

  let tiles = shrinkToFit(level)
  // 降级直到盖满视锥；禁止中心裁剪（否则边缘会乱切）
  while (tiles.length > maxTiles && level > 0) {
    level -= 1
    tiles = shrinkToFit(level)
  }

  const meta = levelMeta(placement, level)
  const mppX = (b.maxX - b.minX) / meta.width
  const mppY = (b.maxY - b.minY) / meta.height
  const tileW = placement.tileSize * mppX
  const tileH = placement.tileSize * mppY

  let tx0 = Infinity
  let tx1 = -Infinity
  let ty0 = Infinity
  let ty1 = -Infinity
  for (const t of tiles) {
    tx0 = Math.min(tx0, t.x)
    tx1 = Math.max(tx1, t.x)
    ty0 = Math.min(ty0, t.y)
    ty1 = Math.max(ty1, t.y)
  }
  if (!Number.isFinite(tx0)) {
    tx0 = tx1 = ty0 = ty1 = 0
  }

  const winGeo = {
    minX: b.minX + tx0 * tileW,
    maxX: Math.min(b.maxX, b.minX + (tx1 + 1) * tileW),
    maxY: b.maxY - ty0 * tileH,
    minY: Math.max(b.minY, b.maxY - (ty1 + 1) * tileH)
  }

  // 北缘 → 更小场景 Z；南缘 → 更大场景 Z
  const zAtNorth = geoToSceneXZ(placement, winGeo.minX, winGeo.maxY).y
  const zAtSouth = geoToSceneXZ(placement, winGeo.maxX, winGeo.minY).y
  return {
    level,
    winGeo,
    winMinLocal: {
      x: winGeo.minX - placement.origin.x,
      y: Math.min(zAtNorth, zAtSouth)
    },
    winMaxLocal: {
      x: winGeo.maxX - placement.origin.x,
      y: Math.max(zAtNorth, zAtSouth)
    },
    tiles
  }
}
