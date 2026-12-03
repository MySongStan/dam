import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const CANDIDATES = [
  process.env.GDAL_BIN,
  'C:\\OSGeo4W64\\bin',
  'C:\\OSGeo4W\\bin',
  'D:\\OSGeo4W64\\bin',
  'D:\\OSGeo4W\\bin',
  'D:\\Program Files\\QGIS 3.10\\bin',
  'C:\\Program Files\\QGIS 3.40\\bin',
  'C:\\Program Files\\QGIS 3.38\\bin',
  'C:\\Program Files\\QGIS 3.34\\bin',
  'C:\\Program Files\\QGIS 3.28\\bin',
  'C:\\Program Files\\QGIS 3.22\\bin',
  'C:\\Program Files\\QGIS 3.16\\bin',
  'C:\\Program Files\\QGIS 3.10\\bin'
].filter(Boolean)

/** QGIS / OSGeo installs often need GDAL_DATA + PROJ_LIB on the process env. */
export function applyGdalEnv(binDir) {
  if (!binDir || binDir === 'PATH') return
  const root = path.resolve(binDir, '..')
  const gdalData = [
    path.join(root, 'share', 'gdal'),
    path.join(root, 'apps', 'gdal', 'share', 'gdal'),
    path.join(binDir, 'gdal-data')
  ].find((p) => fs.existsSync(p))
  const projLib = [
    path.join(root, 'share', 'proj'),
    path.join(root, 'apps', 'proj', 'share', 'proj')
  ].find((p) => fs.existsSync(p))
  if (gdalData) process.env.GDAL_DATA = gdalData
  if (projLib) process.env.PROJ_LIB = projLib
  // Prefer this bin when spawning bare names.
  process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH || ''}`
}

function which(cmd) {
  const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', shell: false })
  if (r.status === 0) return cmd
  return null
}

export function findGdal() {
  const fromPath = which('gdalinfo') || which('gdalinfo.exe')
  if (fromPath) {
    return {
      binDir: 'PATH',
      gdalinfo: 'gdalinfo',
      gdalwarp: 'gdalwarp',
      gdal_translate: 'gdal_translate'
    }
  }

  for (const dir of CANDIDATES) {
    const info = path.join(dir, 'gdalinfo.exe')
    if (fs.existsSync(info)) {
      return {
        binDir: dir,
        gdalinfo: info,
        gdalwarp: path.join(dir, 'gdalwarp.exe'),
        gdal_translate: path.join(dir, 'gdal_translate.exe')
      }
    }
  }
  return null
}

export function requireGdal() {
  const gdal = findGdal()
  if (!gdal) {
    throw new Error(
      '未找到 GDAL（gdalinfo）。请安装 OSGeo4W 或 QGIS，并将 bin 加入 PATH，或设置环境变量 GDAL_BIN。'
    )
  }
  applyGdalEnv(gdal.binDir)
  return gdal
}

export function runGdal(exe, args, { cwd } = {}) {
  const result = spawnSync(exe, args, {
    cwd,
    encoding: 'utf8',
    shell: false
  })
  if (result.status !== 0) {
    const msg = [result.stdout, result.stderr].filter(Boolean).join('\n')
    throw new Error(`${path.basename(exe)} failed (${result.status})\n${msg}`)
  }
  return result.stdout
}

/** Parse `gdalinfo -json` for a raster. */
export function gdalInfoJson(gdal, rasterPath) {
  const raw = runGdal(gdal.gdalinfo, ['-json', rasterPath])
  return JSON.parse(raw)
}

/**
 * Axis-aligned geographic bounds from a GeoTIFF (EPSG units of the file).
 * Prefers cornerCoordinates; falls back to geoTransform + size.
 */
export function readRasterBounds(gdal, rasterPath) {
  const info = gdalInfoJson(gdal, rasterPath)
  const c = info.cornerCoordinates
  if (c?.upperLeft && c?.lowerRight) {
    const xs = [c.upperLeft[0], c.upperRight[0], c.lowerLeft[0], c.lowerRight[0]]
    const ys = [c.upperLeft[1], c.upperRight[1], c.lowerLeft[1], c.lowerRight[1]]
    return {
      west: Math.min(...xs),
      east: Math.max(...xs),
      south: Math.min(...ys),
      north: Math.max(...ys),
      widthPx: info.size?.[0],
      heightPx: info.size?.[1]
    }
  }
  const gt = info.geoTransform
  const [w, h] = info.size || []
  if (!gt || !w || !h) throw new Error(`无法读取范围: ${rasterPath}`)
  const x0 = gt[0]
  const y0 = gt[3]
  const x1 = gt[0] + gt[1] * w + gt[2] * h
  const y1 = gt[3] + gt[4] * w + gt[5] * h
  return {
    west: Math.min(x0, x1),
    east: Math.max(x0, x1),
    south: Math.min(y0, y1),
    north: Math.max(y0, y1),
    widthPx: w,
    heightPx: h
  }
}
