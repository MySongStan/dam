import fs from 'node:fs'
import path from 'node:path'
import { Document, NodeIO } from '@gltf-transform/core'
import { toLocal } from './geo.mjs'
import { requireGdal, runGdal } from './gdal.mjs'
import { ensureDir } from './paths.mjs'

/**
 * Read a single-band GeoTIFF via gdal_translate → GTiff crop already done;
 * use gdalinfo -json + VRT/ENVI is heavy. Instead translate to XYZ ASCII for DEM.
 */
export function extractTileRasters(gdal, { demPath, orthoPath, bounds, outDir, textureSize, jpegQuality }) {
  ensureDir(outDir)
  const demTile = path.join(outDir, 'dem.tif')
  const orthoTile = path.join(outDir, 'ortho.jpg')
  const demXyz = path.join(outDir, 'dem.xyz')

  // -projwin ulx uly lrx lry  (north is top)
  const projwin = [
    String(bounds.west),
    String(bounds.north),
    String(bounds.east),
    String(bounds.south)
  ]

  runGdal(gdal.gdal_translate, [
    '-projwin',
    ...projwin,
    '-of',
    'GTiff',
    demPath,
    demTile
  ])

  runGdal(gdal.gdal_translate, [
    '-projwin',
    ...projwin,
    '-of',
    'JPEG',
    '-outsize',
    String(textureSize),
    String(textureSize),
    '-co',
    `QUALITY=${jpegQuality}`,
    orthoPath,
    orthoTile
  ])

  runGdal(gdal.gdal_translate, ['-of', 'XYZ', demTile, demXyz])

  return { demTile, orthoTile, demXyz }
}

/** Parse GDAL XYZ: X Y Z lines. */
export function parseXyz(filePath) {
  const text = fs.readFileSync(filePath, 'utf8')
  const points = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    const x = Number(parts[0])
    const y = Number(parts[1])
    const z = Number(parts[2])
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
    points.push({ x, y, z })
  }
  return points
}

/**
 * Build a regular grid from scattered XYZ by nearest cell binning.
 */
export function xyzToGrid(points, bounds, gridSize) {
  const cols = gridSize
  const rows = gridSize
  const heights = new Float32Array(cols * rows)
  const counts = new Uint16Array(cols * rows)
  heights.fill(Number.NaN)

  const w = bounds.east - bounds.west
  const h = bounds.north - bounds.south

  for (const p of points) {
    const u = (p.x - bounds.west) / w
    const v = (p.y - bounds.south) / h
    const c = Math.min(cols - 1, Math.max(0, Math.round(u * (cols - 1))))
    const r = Math.min(rows - 1, Math.max(0, Math.round(v * (rows - 1))))
    const i = r * cols + c
    if (!Number.isFinite(heights[i])) {
      heights[i] = p.z
      counts[i] = 1
    } else {
      heights[i] += p.z
      counts[i] += 1
    }
  }

  for (let i = 0; i < heights.length; i++) {
    if (counts[i] > 0) heights[i] /= counts[i]
  }

  // Fill holes from neighbours
  for (let pass = 0; pass < 4; pass++) {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c
        if (Number.isFinite(heights[i])) continue
        let sum = 0
        let n = 0
        for (const [dr, dc] of [
          [0, 1],
          [0, -1],
          [1, 0],
          [-1, 0]
        ]) {
          const rr = r + dr
          const cc = c + dc
          if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue
          const hgt = heights[rr * cols + cc]
          if (!Number.isFinite(hgt)) continue
          sum += hgt
          n++
        }
        if (n) heights[i] = sum / n
      }
    }
  }

  let fill = 0
  for (const hgt of heights) if (Number.isFinite(hgt)) fill = hgt
  for (let i = 0; i < heights.length; i++) if (!Number.isFinite(heights[i])) heights[i] = fill

  return { cols, rows, heights }
}

export async function writeTerrainGlb({
  bounds,
  grid,
  origin,
  axis,
  skirtDepth,
  texturePath,
  outGlb
}) {
  const { cols, rows, heights } = grid
  const positions = []
  const uvs = []
  const indices = []

  const vertIndex = (r, c) => r * cols + c

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = bounds.west + (c / (cols - 1)) * (bounds.east - bounds.west)
      const y = bounds.south + (r / (rows - 1)) * (bounds.north - bounds.south)
      const z = heights[vertIndex(r, c)]
      const [lx, ly, lz] = toLocal(x, y, z, origin, axis)
      positions.push(lx, ly, lz)
      uvs.push(c / (cols - 1), 1 - r / (rows - 1))
    }
  }

  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = vertIndex(r, c)
      const b = vertIndex(r, c + 1)
      const d = vertIndex(r + 1, c)
      const e = vertIndex(r + 1, c + 1)
      indices.push(a, d, b, b, d, e)
    }
  }

  // Simple skirt along border
  if (skirtDepth > 0) {
    const baseCount = positions.length / 3
    const addSkirtEdge = (points) => {
      // points: array of [r,c]
      const start = positions.length / 3
      for (const [r, c] of points) {
        const top = vertIndex(r, c)
        const x = positions[top * 3]
        const y = positions[top * 3 + 1]
        const z = positions[top * 3 + 2]
        positions.push(x, y - skirtDepth, z)
        uvs.push(uvs[top * 2], uvs[top * 2 + 1])
      }
      for (let i = 0; i < points.length - 1; i++) {
        const t0 = vertIndex(points[i][0], points[i][1])
        const t1 = vertIndex(points[i + 1][0], points[i + 1][1])
        const b0 = start + i
        const b1 = start + i + 1
        indices.push(t0, b0, t1, t1, b0, b1)
      }
    }

    const bottom = []
    const top = []
    const left = []
    const right = []
    for (let c = 0; c < cols; c++) {
      bottom.push([0, c])
      top.push([rows - 1, c])
    }
    for (let r = 0; r < rows; r++) {
      left.push([r, 0])
      right.push([r, cols - 1])
    }
    addSkirtEdge(bottom)
    addSkirtEdge(top)
    addSkirtEdge(left)
    addSkirtEdge(right)
    void baseCount
  }

  const document = new Document()
  const buffer = document.createBuffer()
  const positionAcc = document
    .createAccessor()
    .setType('VEC3')
    .setArray(new Float32Array(positions))
    .setBuffer(buffer)
  const uvAcc = document
    .createAccessor()
    .setType('VEC2')
    .setArray(new Float32Array(uvs))
    .setBuffer(buffer)
  const indexAcc = document
    .createAccessor()
    .setType('SCALAR')
    .setArray(new Uint32Array(indices))
    .setBuffer(buffer)

  const prim = document
    .createPrimitive()
    .setAttribute('POSITION', positionAcc)
    .setAttribute('TEXCOORD_0', uvAcc)
    .setIndices(indexAcc)

  const texture = document.createTexture('ortho')
  texture.setMimeType('image/jpeg')
  texture.setImage(fs.readFileSync(texturePath))

  const material = document
    .createMaterial('terrain')
    .setBaseColorTexture(texture)
    .setMetallicFactor(0)
    .setRoughnessFactor(1)

  prim.setMaterial(material)
  const mesh = document.createMesh('terrain').addPrimitive(prim)
  const node = document.createNode('terrain').setMesh(mesh)
  document.createScene('terrain').addChild(node)

  ensureDir(path.dirname(outGlb))
  const io = new NodeIO()
  await io.write(outGlb, document)

  // Local height range for BV
  let minH = Infinity
  let maxH = -Infinity
  for (const h of heights) {
    minH = Math.min(minH, h)
    maxH = Math.max(maxH, h)
  }
  return { minH, maxH }
}
