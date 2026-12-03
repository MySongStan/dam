/**
 * 影像金字塔贴地：工程坐标系（EPSG:4543）下的 Deep Zoom 式瓦片树描述。
 *
 * 与 public/sceneConfig/crsConfig.json 的 localFrom4543 一致：
 *   X = east - origin.x
 *   Y = 高程
 *   Z = -(north - origin.y)   // +Z 朝南，-Z 朝北
 *
 * winMinLocal / winMaxLocal 为场景 XZ（米）。
 */
export type OrthoPlacement = {
  crs: string
  origin: { x: number; y: number }
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  tileSize: number
  maxLevel: number
  format: 'jpg' | 'png' | 'webp'
  baseUrl: string
  tileExtent?: number
  levels?: Array<{
    level: number
    width: number
    height: number
    cols: number
    rows: number
  }>
}

export type OrthoTileCoord = {
  level: number
  x: number
  y: number
}

export type OrthoSelectResult = {
  level: number
  winGeo: { minX: number; minY: number; maxX: number; maxY: number }
  /** 场景 XZ：x=东，y=场景 Z（北缘更小） */
  winMinLocal: { x: number; y: number }
  winMaxLocal: { x: number; y: number }
  tiles: OrthoTileCoord[]
}

export type OrthoCompositeResult = {
  image: CanvasImageSource
  width: number
  height: number
  winMinLocal: { x: number; y: number }
  winMaxLocal: { x: number; y: number }
}
