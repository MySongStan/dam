import fs from 'node:fs'
import path from 'node:path'
import { leafGroundResolution, suggestMaxDepth } from './geo.mjs'
import { readRasterBounds, requireGdal } from './gdal.mjs'
import {
  extractTileRasters,
  parseXyz,
  writeTerrainGlb,
  xyzToGrid
} from './mesh-glb.mjs'
import { ensureDir, loadJson } from './paths.mjs'
import { buildQuadtree, summarizeTree } from './quadtree.mjs'
import { buildTilesetJson } from './tileset.mjs'

function resolveRootBounds(config, { demPath, orthoPath, gdal }) {
  const metaPath = path.join(config.output.workDir, 'warp_meta.json')
  if (fs.existsSync(metaPath)) {
    const meta = loadJson(metaPath)
    if (meta?.bounds) {
      console.log('[tiles] root bounds from warp_meta.json')
      return { ...meta.bounds }
    }
  }
  // Prefer exact warped ortho extent (source mode / after warp).
  if (fs.existsSync(orthoPath)) {
    const b = readRasterBounds(gdal, orthoPath)
    console.log('[tiles] root bounds from ortho_4543.tif')
    return { west: b.west, east: b.east, south: b.south, north: b.north }
  }
  const pad = config.padMeters || 0
  return {
    west: config.bounds.west - pad,
    east: config.bounds.east + pad,
    south: config.bounds.south - pad,
    north: config.bounds.north + pad
  }
}

export async function buildTiles(config, { demPath, orthoPath, tilesetDir }) {
  const gdal = requireGdal()
  ensureDir(tilesetDir)

  const rootBounds = resolveRootBounds(config, { demPath, orthoPath, gdal })
  // Keep tileset extras / origin alignment using the actual tile root.
  config.bounds = { ...rootBounds }

  const textureSize = config.tiles.textureSize || 1024
  const orthoRes = config.warp?.orthoResolution
  if (orthoRes) {
    const suggested = suggestMaxDepth(rootBounds, orthoRes, textureSize)
    const leaf = leafGroundResolution(rootBounds, config.tiles.maxDepth, textureSize)
    console.log(
      `[tiles] maxDepth=${config.tiles.maxDepth} (suggested=${suggested});`,
      `leaf ≈ ${leaf.leafWidth.toFixed(1)}×${leaf.leafHeight.toFixed(1)} m →`,
      `${leaf.mPerPxMax.toFixed(3)} m/px (source ${orthoRes.toFixed(3)})`
    )
  }

  const nodes = buildQuadtree(rootBounds, config.tiles.maxDepth)
  console.log('[tiles] quadtree', summarizeTree(nodes))

  const tileMeta = new Map()
  const tmpRoot = path.join(tilesetDir, '_tmp')
  ensureDir(tmpRoot)

  let done = 0
  for (const node of nodes) {
    const outGlb = path.join(tilesetDir, String(node.depth), String(node.x), `${node.y}.glb`)
    const work = path.join(tmpRoot, node.depth.toString(), node.x.toString(), node.y.toString())
    ensureDir(work)

    const rasters = extractTileRasters(gdal, {
      demPath,
      orthoPath,
      bounds: node.bounds,
      outDir: work,
      textureSize: config.tiles.textureSize,
      jpegQuality: config.tiles.jpegQuality ?? 85
    })

    const points = parseXyz(rasters.demXyz)
    if (points.length === 0) {
      console.warn(`[tiles] empty DEM for ${node.id}, skip`)
      continue
    }

    const grid = xyzToGrid(points, node.bounds, config.tiles.gridSize)
    const { minH, maxH } = await writeTerrainGlb({
      bounds: node.bounds,
      grid,
      origin: config.origin,
      axis: config.axis,
      skirtDepth: config.tiles.skirtDepth ?? 0,
      texturePath: rasters.orthoTile,
      outGlb
    })

    tileMeta.set(node.id, { minH, maxH, glb: outGlb })
    done += 1
    if (done % 4 === 0 || done === nodes.length) {
      console.log(`[tiles] ${done}/${nodes.length} ${node.id}`)
    }
  }

  const tilesetPath = buildTilesetJson({ config, nodes, tileMeta, tilesetDir })
  console.log('[tiles] wrote', tilesetPath)

  // Drop temp rasters to save disk; keep GLBs + tileset.json
  fs.rmSync(tmpRoot, { recursive: true, force: true })

  return { nodes, tileMeta, tilesetPath }
}
