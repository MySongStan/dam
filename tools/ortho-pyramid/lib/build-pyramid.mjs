import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, writeJson } from './paths.mjs'
import { gdalInfoJson, readRasterBounds, runGdal } from '../../terrain-3dtiles/lib/gdal.mjs'

/**
 * 从 EPSG:4543 正射 TIFF 生成 Deep Zoom 式金字塔：
 *   out/placement.json
 *   out/L{level}/{x}_{y}.jpg
 *
 * level 越高越精细；maxLevel 使满幅最长边 ≈ tileSize * 2^maxLevel。
 * 瓦片 y=0 为北（影像行 0）。
 */
export function buildOrthoPyramid(gdal, options) {
  const {
    input,
    outDir,
    origin,
    tileSize = 256,
    format = 'jpg',
    jpegQuality = 85,
    maxLevel: maxLevelOpt,
    baseUrl = '/ortho/pyramid',
    crs = 'EPSG:4543',
    workDir
  } = options

  if (!fs.existsSync(input)) throw new Error(`输入不存在: ${input}`)
  ensureDir(outDir)
  const work = workDir || path.join(outDir, '_work')
  ensureDir(work)

  const boundsRaw = readRasterBounds(gdal, input)
  const info = gdalInfoJson(gdal, input)
  const srcW = boundsRaw.widthPx || info.size?.[0]
  const srcH = boundsRaw.heightPx || info.size?.[1]
  if (!srcW || !srcH) throw new Error('无法读取影像像素尺寸')

  const bounds = {
    minX: boundsRaw.west,
    minY: boundsRaw.south,
    maxX: boundsRaw.east,
    maxY: boundsRaw.north
  }

  const maxDim = Math.max(srcW, srcH)
  const computedMax = Math.max(0, Math.ceil(Math.log2(maxDim / tileSize)))
  const maxLevel = maxLevelOpt != null ? Number(maxLevelOpt) : computedMax

  console.log(
    `[ortho-pyramid] ${srcW}×${srcH} px | bounds ` +
      `${bounds.minX.toFixed(1)}…${bounds.maxX.toFixed(1)} × ` +
      `${bounds.minY.toFixed(1)}…${bounds.maxY.toFixed(1)}`
  )
  console.log(
    `[ortho-pyramid] maxLevel=${maxLevel} (native≈${computedMax}) tileSize=${tileSize} format=${format}`
  )

  const levels = []

  for (let level = 0; level <= maxLevel; level++) {
    const scale = 2 ** (maxLevel - level)
    const width = Math.max(1, Math.ceil(srcW / scale))
    const height = Math.max(1, Math.ceil(srcH / scale))
    const cols = Math.ceil(width / tileSize)
    const rows = Math.ceil(height / tileSize)
    levels.push({ level, width, height, cols, rows })

    const levelDir = path.join(outDir, `L${level}`)
    ensureDir(levelDir)

    const levelTif = path.join(work, `level_${level}.tif`)
    console.log(`[ortho-pyramid] L${level}: ${width}×${height} → ${cols}×${rows} tiles`)

    // 逐级从原图 outsize（避免级联质量损失；大图时略慢但更稳）
    runGdal(gdal.gdal_translate, [
      '-of',
      'GTiff',
      '-outsize',
      String(width),
      String(height),
      '-r',
      'bilinear',
      '-co',
      'TILED=YES',
      '-co',
      'COMPRESS=LZW',
      input,
      levelTif
    ])

    let written = 0
    for (let ty = 0; ty < rows; ty++) {
      for (let tx = 0; tx < cols; tx++) {
        const srcX = tx * tileSize
        const srcY = ty * tileSize
        const w = Math.min(tileSize, width - srcX)
        const h = Math.min(tileSize, height - srcY)
        const outName = `${tx}_${ty}.${format}`
        const outPath = path.join(levelDir, outName)

        if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
          written += 1
          continue
        }

        const args = [
          '-of',
          format === 'png' ? 'PNG' : format === 'webp' ? 'WEBP' : 'JPEG',
          '-srcwin',
          String(srcX),
          String(srcY),
          String(w),
          String(h)
        ]
        if (format === 'jpg') {
          args.push('-co', `QUALITY=${jpegQuality}`)
        }
        // 边缘不足 tileSize 时补到固定尺寸，便于运行时网格对齐
        if (w < tileSize || h < tileSize) {
          args.push('-outsize', String(tileSize), String(tileSize))
        }
        args.push(levelTif, outPath)
        runGdal(gdal.gdal_translate, args)
        written += 1
      }
      if ((ty + 1) % 8 === 0 || ty === rows - 1) {
        console.log(`  … L${level} rows ${ty + 1}/${rows} (${written} tiles)`)
      }
    }

    // 释放中间 tif 磁盘（可选保留便于断点）
    try {
      fs.unlinkSync(levelTif)
    } catch {
      /* ignore */
    }
  }

  const l0 = levels[0]
  const tileExtent0 = ((bounds.maxX - bounds.minX) / l0.width) * tileSize

  const placement = {
    crs,
    origin: { x: origin.x, y: origin.y },
    bounds,
    tileSize,
    maxLevel,
    format,
    baseUrl,
    tileExtent: tileExtent0,
    source: {
      path: input,
      widthPx: srcW,
      heightPx: srcH,
      gsd: (bounds.maxX - bounds.minX) / srcW
    },
    levels
  }

  const placementPath = path.join(outDir, 'placement.json')
  writeJson(placementPath, placement)
  console.log(`[ortho-pyramid] wrote ${placementPath}`)
  return placement
}
