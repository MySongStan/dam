import type { OrthoCompositeResult, OrthoPlacement, OrthoTileCoord } from './types'

export type CompositeTilesOptions = {
  /** 合成纹理最长边上限（默认 2048） */
  maxTextureSize?: number
  /** 并发拉取上限 */
  concurrency?: number
  /** 自定义 fetch（测试用） */
  fetchImpl?: typeof fetch
}

function tileUrl(placement: OrthoPlacement, tile: OrthoTileCoord): string {
  const base = placement.baseUrl.replace(/\/$/, '')
  return `${base}/L${tile.level}/${tile.x}_${tile.y}.${placement.format}`
}

function levelSize(placement: OrthoPlacement, level: number) {
  const fromList = placement.levels?.find((l) => l.level === level)
  if (fromList) {
    return {
      width: fromList.width,
      height: fromList.height,
      cols: fromList.cols,
      rows: fromList.rows
    }
  }
  const tileSize = placement.tileSize
  const maxLevel = placement.maxLevel
  const bw = Math.max(1e-6, placement.bounds.maxX - placement.bounds.minX)
  const bh = Math.max(1e-6, placement.bounds.maxY - placement.bounds.minY)
  const fullLong = tileSize * 2 ** maxLevel
  const fullW = bw >= bh ? fullLong : Math.max(1, Math.round(fullLong * (bw / bh)))
  const fullH = bh >= bw ? fullLong : Math.max(1, Math.round(fullLong * (bh / bw)))
  const scale = 2 ** (maxLevel - level)
  const width = Math.max(1, Math.ceil(fullW / scale))
  const height = Math.max(1, Math.ceil(fullH / scale))
  return {
    width,
    height,
    cols: Math.ceil(width / tileSize),
    rows: Math.ceil(height / tileSize)
  }
}

async function loadImage(
  url: string,
  fetchImpl: typeof fetch
): Promise<CanvasImageSource | null> {
  try {
    const res = await fetchImpl(url)
    if (!res.ok) return null
    const blob = await res.blob()
    if (typeof createImageBitmap === 'function') {
      return await createImageBitmap(blob)
    }
    const objUrl = URL.createObjectURL(blob)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = objUrl
      })
      return img
    } finally {
      URL.revokeObjectURL(objUrl)
    }
  } catch {
    return null
  }
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await worker(items[i], i)
    }
  })
  await Promise.all(runners)
  return out
}

/**
 * 拉取选中瓦片并拼成一张合成图。
 * canvas 行 0 = 北（maxY）；返回窗口为场景 XZ（Z = -north）。
 */
export async function compositeOrthoTiles(
  placement: OrthoPlacement,
  tiles: OrthoTileCoord[],
  _winMinLocal: { x: number; y: number },
  _winMaxLocal: { x: number; y: number },
  options: CompositeTilesOptions = {}
): Promise<OrthoCompositeResult | null> {
  // 窗口以瓦片网格重新对齐，忽略传入的近似 win*（保留参数便于调用方透传 select 结果）
  void _winMinLocal
  void _winMaxLocal
  if (tiles.length === 0) return null

  const maxTextureSize = options.maxTextureSize ?? 2048
  const concurrency = options.concurrency ?? 8
  const fetchImpl = options.fetchImpl ?? fetch
  const tileSize = placement.tileSize
  const level = tiles[0].level

  let x0 = Infinity
  let x1 = -Infinity
  let y0 = Infinity
  let y1 = -Infinity
  for (const t of tiles) {
    x0 = Math.min(x0, t.x)
    x1 = Math.max(x1, t.x)
    y0 = Math.min(y0, t.y)
    y1 = Math.max(y1, t.y)
  }

  const cols = x1 - x0 + 1
  const rows = y1 - y0 + 1
  const meta = levelSize(placement, level)
  const b = placement.bounds
  const mppX = (b.maxX - b.minX) / meta.width
  const mppY = (b.maxY - b.minY) / meta.height
  const tileW = tileSize * mppX
  const tileH = tileSize * mppY

  // 与瓦片网格对齐的地理窗（避免部分瓦片导致 UV 漂移）
  const winGeoMinX = b.minX + x0 * tileW
  const winGeoMaxX = Math.min(b.maxX, b.minX + (x1 + 1) * tileW)
  const winGeoMaxY = b.maxY - y0 * tileH
  const winGeoMinY = Math.max(b.minY, b.maxY - (y1 + 1) * tileH)

  const zNorth = -(winGeoMaxY - placement.origin.y)
  const zSouth = -(winGeoMinY - placement.origin.y)
  const alignedMinLocal = {
    x: winGeoMinX - placement.origin.x,
    y: Math.min(zNorth, zSouth)
  }
  const alignedMaxLocal = {
    x: winGeoMaxX - placement.origin.x,
    y: Math.max(zNorth, zSouth)
  }

  let outW = cols * tileSize
  let outH = rows * tileSize
  let scale = 1
  const long = Math.max(outW, outH)
  if (long > maxTextureSize) {
    scale = maxTextureSize / long
    outW = Math.max(1, Math.round(outW * scale))
    outH = Math.max(1, Math.round(outH * scale))
  }
  const cell = tileSize * scale

  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d', { alpha: true })
  if (!ctx) return null
  ctx.clearRect(0, 0, outW, outH)

  const images = await mapPool(tiles, concurrency, (tile) =>
    loadImage(tileUrl(placement, tile), fetchImpl)
  )

  let drawn = 0
  for (let i = 0; i < tiles.length; i++) {
    const img = images[i]
    if (!img) continue
    const t = tiles[i]
    const dx = (t.x - x0) * cell
    const dy = (t.y - y0) * cell
    ctx.drawImage(img as CanvasImageSource, dx, dy, cell, cell)
    drawn += 1
    if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) {
      img.close()
    }
  }

  if (drawn === 0) return null

  return {
    image: canvas,
    width: outW,
    height: outH,
    winMinLocal: alignedMinLocal,
    winMaxLocal: alignedMaxLocal
  }
}
