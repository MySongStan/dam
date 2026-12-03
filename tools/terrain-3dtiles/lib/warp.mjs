import path from 'node:path'
import { leafGroundResolution, paddedBounds, suggestMaxDepth } from './geo.mjs'
import { readRasterBounds, requireGdal, runGdal } from './gdal.mjs'
import { ensureDir, writeJson } from './paths.mjs'

function cropToModelBounds(config) {
  const mode = config.warp?.boundsMode
  if (mode === 'source') return false
  if (mode === 'model') return true
  if (typeof config.warp?.cropToBounds === 'boolean') return config.warp.cropToBounds
  return true
}

function warpOne(gdal, { src, dst, sSrs, tSrs, resolution, resample, te }) {
  const args = [
    '-s_srs',
    sSrs,
    '-t_srs',
    tSrs,
    '-tr',
    String(resolution),
    String(resolution),
    '-r',
    resample,
    '-co',
    'TILED=YES',
    '-co',
    'COMPRESS=DEFLATE',
    '-overwrite'
  ]
  if (te) {
    args.push('-te', ...te.map(String))
  }
  args.push(src, dst)
  runGdal(gdal.gdalwarp, args)
}

/**
 * Reproject ortho + DEM to config.crs.
 * - cropToBounds / boundsMode:"model" (default): clip to padded config.bounds
 * - cropToBounds:false / boundsMode:"source": full source extent after reprojection
 *
 * Writes workDir/warp_meta.json with exact 4543 bounds from the warped ortho.
 * Mutates config.bounds to that extent when in source mode (tiles use it next).
 */
export function warpInputs(config, { orthoIn, demIn, workDir }) {
  const gdal = requireGdal()
  ensureDir(workDir)

  const orthoOut = path.join(workDir, 'ortho_4543.tif')
  const demOut = path.join(workDir, 'dem_4543.tif')
  const resample = config.warp.resample || 'bilinear'
  const useModelCrop = cropToModelBounds(config)

  let te = null
  if (useModelCrop) {
    const pad = paddedBounds(config.bounds, config.padMeters || 0)
    te = [pad.west, pad.south, pad.east, pad.north]
    console.log('[warp] mode=model crop te=', te.join(', '))
  } else {
    console.log('[warp] mode=source (full ortho extent, no model crop)')
  }

  console.log('[warp] ortho →', orthoOut)
  warpOne(gdal, {
    src: orthoIn,
    dst: orthoOut,
    sSrs: config.warp.orthoSourceCrs,
    tSrs: config.crs,
    resolution: config.warp.orthoResolution,
    resample,
    te
  })

  const orthoBounds = readRasterBounds(gdal, orthoOut)
  const extentTe = [orthoBounds.west, orthoBounds.south, orthoBounds.east, orthoBounds.north]

  console.log('[warp] dem →', demOut, useModelCrop ? '(model te)' : '(match ortho te)')
  warpOne(gdal, {
    src: demIn,
    dst: demOut,
    sSrs: config.warp.demSourceCrs,
    tSrs: config.crs,
    resolution: config.warp.demResolution,
    resample,
    // Always align DEM to the same 4543 window as ortho (model te or full ortho).
    te: useModelCrop ? te : extentTe
  })

  const bounds = {
    west: orthoBounds.west,
    east: orthoBounds.east,
    south: orthoBounds.south,
    north: orthoBounds.north
  }

  // Source mode: tiles root = full warped ortho; keep origin unchanged.
  if (!useModelCrop) {
    config.bounds = { ...bounds }
  }

  const textureSize = config.tiles?.textureSize || 1024
  const orthoRes = config.warp.orthoResolution
  const suggested = suggestMaxDepth(bounds, orthoRes, textureSize)
  const leaf = leafGroundResolution(bounds, config.tiles?.maxDepth ?? suggested, textureSize)

  const meta = {
    mode: useModelCrop ? 'model' : 'source',
    crs: config.crs,
    origin: config.origin,
    bounds,
    ortho: {
      path: orthoOut,
      widthPx: orthoBounds.widthPx,
      heightPx: orthoBounds.heightPx,
      resolution: orthoRes
    },
    dem: { path: demOut, resolution: config.warp.demResolution },
    tilesHint: {
      textureSize,
      suggestedMaxDepth: suggested,
      configuredMaxDepth: config.tiles?.maxDepth ?? null,
      leafEdgeTarget: orthoRes * textureSize,
      leaf
    }
  }
  const metaPath = path.join(workDir, 'warp_meta.json')
  writeJson(metaPath, meta)

  console.log(
    '[warp] exact 4543 bounds:',
    `W=${bounds.west} E=${bounds.east} S=${bounds.south} N=${bounds.north}`
  )
  console.log(
    '[warp] size m:',
    `${(bounds.east - bounds.west).toFixed(1)} × ${(bounds.north - bounds.south).toFixed(1)}`
  )
  console.log(
    `[warp] suggested maxDepth=${suggested} (leafEdge≈${(orthoRes * textureSize).toFixed(1)} m);`,
    `configured=${config.tiles?.maxDepth}; leaf m/px≈${leaf.mPerPxMax.toFixed(3)}`
  )
  console.log('[warp] meta →', metaPath)

  return { orthoOut, demOut, bounds, meta, metaPath }
}
