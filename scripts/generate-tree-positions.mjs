#!/usr/bin/env node
/**
 * Generate random tree positions on the surfaces of one or more GLB models.
 *
 * The models are loaded without their materials/textures (geometry only), a
 * three-mesh-bvh is built for every mesh, and candidate points are ray-cast
 * straight down. Candidates that do not hit the model are in empty space and
 * are rejected and retried.
 *
 * Usage:
 *   node scripts/generate-tree-positions.mjs \
 *     --models public/models/qx/SM_MS_ZS_A_bc.glb public/models/qx/SM_MS_ZS_B_bc.glb \
 *     --count 3000 --seed 20261112 --out public/data/tree-positions.json
 *
 * Output format:
 *   {
 *     "points": [{ "x": ..., "y": ..., "z": ... }, ...],
 *     "count": 3000,
 *     "models": [...],
 *     "coordinateSpace": "world" | "centered",
 *     "bounds": { "min": [...], "max": [...] },
 *     ...
 *   }
 */

import fs from 'node:fs'
import path from 'node:path'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { CENTER, MeshBVH } from 'three-mesh-bvh'

const DEFAULTS = {
  count: 3000,
  seed: 20261112,
  out: 'tree-positions.json',
  maxSlope: 0.55,
  maxAttempts: 80,
  sink: 0,
  minY: null,
  spacing: null,
  centered: false,
  quiet: false
}

function printHelp() {
  console.log(`Generate random tree positions on GLB surfaces.

Usage:
  node scripts/generate-tree-positions.mjs --models <model.glb> [more.glb ...] [options]
  node scripts/generate-tree-positions.mjs <model.glb> [more.glb ...] [options]

Options:
  --models <files...>   Surface model files (also accepts comma-separated / repeated).
  --count <n>           Number of points to generate. Default: ${DEFAULTS.count}
  --out <file>          Output JSON file. Default: ${DEFAULTS.out}
  --seed <n>            Random seed. Default: ${DEFAULTS.seed}
  --max-slope <0..1>    Minimum world-space normal Y. Default: ${DEFAULTS.maxSlope}
  --max-attempts <n>    Attempts per point. Default: ${DEFAULTS.maxAttempts}
  --spacing <units>     Minimum XZ spacing. Default: derived from bbox/count.
  --min-y <n>           Reject surface points below this world Y.
  --sink <units>        Lower every output point by this amount. Default: 0
  --centered            Output in app-centered space (XZ centered, min Y = 0).
  --quiet               Only print the final summary.
  --help                Show this help.

Notes:
  - Only GLB files are supported. Geometry is read without textures/materials.
  - If several models overlap, the highest surface hit is used.
  - "world" is the raw glTF world space. "centered" matches the demo's
    setupGroundForModels() centering for the same input model set.
`)
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS, models: [] }

  const readValue = (index, option) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`缺少 ${option} 的值`)
    }
    return value
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]

    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    } else if (arg === '--models') {
      let consumed = false
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        const values = argv[++i].split(',').map((value) => value.trim()).filter(Boolean)
        opts.models.push(...values)
        consumed = true
      }
      if (!consumed) throw new Error('--models 后面至少需要一个 .glb 文件')
    } else if (arg === '--count') {
      opts.count = Number(readValue(i, arg))
      i++
    } else if (arg === '--out') {
      opts.out = readValue(i, arg)
      i++
    } else if (arg === '--seed') {
      opts.seed = Number(readValue(i, arg))
      i++
    } else if (arg === '--max-slope') {
      opts.maxSlope = Number(readValue(i, arg))
      i++
    } else if (arg === '--max-attempts') {
      opts.maxAttempts = Number(readValue(i, arg))
      i++
    } else if (arg === '--spacing') {
      opts.spacing = Number(readValue(i, arg))
      i++
    } else if (arg === '--min-y') {
      opts.minY = Number(readValue(i, arg))
      i++
    } else if (arg === '--sink') {
      opts.sink = Number(readValue(i, arg))
      i++
    } else if (arg === '--centered') {
      opts.centered = true
    } else if (arg === '--quiet') {
      opts.quiet = true
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数: ${arg}`)
    } else {
      opts.models.push(arg)
    }
  }

  opts.models = [...new Set(opts.models.map((model) => model.trim()).filter(Boolean))]

  if (opts.models.length === 0) throw new Error('请用 --models 指定至少一个 .glb 文件')
  if (!Number.isInteger(opts.count) || opts.count <= 0) throw new Error('--count 必须是正整数')
  if (!Number.isInteger(opts.seed)) throw new Error('--seed 必须是整数')
  if (!Number.isFinite(opts.maxSlope) || opts.maxSlope < 0 || opts.maxSlope > 1) {
    throw new Error('--max-slope 必须在 0 到 1 之间')
  }
  if (!Number.isInteger(opts.maxAttempts) || opts.maxAttempts <= 0) {
    throw new Error('--max-attempts 必须是正整数')
  }
  if (opts.spacing !== null && (!Number.isFinite(opts.spacing) || opts.spacing < 0)) {
    throw new Error('--spacing 必须是非负数')
  }

  return opts
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function readGlb(file) {
  const buffer = fs.readFileSync(file)
  if (buffer.length < 12 || buffer.readUInt32LE(0) !== 0x46546c67) {
    throw new Error(`不是有效的 GLB 文件: ${file}`)
  }

  let offset = 12
  let json = null
  let bin = null

  while (offset < buffer.length) {
    const chunkLength = buffer.readUInt32LE(offset)
    const chunkType = buffer.readUInt32LE(offset + 4)
    const chunk = buffer.subarray(offset + 8, offset + 8 + chunkLength)

    if (chunkType === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'))
    else if (chunkType === 0x004e4942) bin = chunk

    offset += 8 + chunkLength
  }

  if (!json) throw new Error(`GLB 缺少 JSON 块: ${file}`)
  return { json, bin }
}

/** Remove texture/material references so GLTFLoader needs no DOM image decoder. */
function sanitizeGlbJson(source) {
  const json = structuredClone(source)

  if (json.extensionsUsed?.includes('KHR_draco_mesh_compression')) {
    throw new Error('暂不支持 Draco 压缩的 GLB，请使用 meshopt 压缩或未压缩模型。')
  }

  delete json.textures
  delete json.images
  delete json.samplers
  delete json.materials

  const stripExtensions = (list) =>
    (list ?? []).filter(
      (name) => name !== 'KHR_texture_basisu' && name !== 'KHR_texture_transform'
    )

  json.extensionsUsed = stripExtensions(json.extensionsUsed)
  json.extensionsRequired = stripExtensions(json.extensionsRequired)
  if (json.extensionsUsed.length === 0) delete json.extensionsUsed
  if (json.extensionsRequired.length === 0) delete json.extensionsRequired

  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) delete primitive.material
  }

  return json
}

/** Rebuild a GLB with a sanitized JSON chunk and the original BIN chunk. */
function buildGlb(json, bin) {
  let jsonBuffer = Buffer.from(JSON.stringify(json))
  const jsonPadding = (4 - (jsonBuffer.length % 4)) % 4
  if (jsonPadding > 0) jsonBuffer = Buffer.concat([jsonBuffer, Buffer.alloc(jsonPadding, 0x20)])

  let binBuffer = bin ? Buffer.from(bin) : null
  if (binBuffer) {
    const binPadding = (4 - (binBuffer.length % 4)) % 4
    if (binPadding > 0) binBuffer = Buffer.concat([binBuffer, Buffer.alloc(binPadding)])
  }

  const totalLength = 12 + 8 + jsonBuffer.length + (binBuffer ? 8 + binBuffer.length : 0)
  const output = Buffer.alloc(totalLength)

  output.writeUInt32LE(0x46546c67, 0)
  output.writeUInt32LE(2, 4)
  output.writeUInt32LE(totalLength, 8)

  let offset = 12
  output.writeUInt32LE(jsonBuffer.length, offset)
  output.writeUInt32LE(0x4e4f534a, offset + 4)
  jsonBuffer.copy(output, offset + 8)
  offset += 8 + jsonBuffer.length

  if (binBuffer) {
    output.writeUInt32LE(binBuffer.length, offset)
    output.writeUInt32LE(0x004e4942, offset + 4)
    binBuffer.copy(output, offset + 8)
  }

  return output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength)
}

async function loadSurfaceModel(glbPath, loader) {
  const { json, bin } = readGlb(glbPath)
  const sanitized = sanitizeGlbJson(json)
  const glb = buildGlb(sanitized, bin)

  const gltf = await new Promise((resolve, reject) => {
    loader.parse(glb, '', resolve, reject)
  })

  gltf.scene.updateMatrixWorld(true)
  return gltf.scene
}

function collectSurfacePatches(scenes) {
  const patches = []
  let triangles = 0

  for (const scene of scenes) {
    scene.traverse((object) => {
      const mesh = object
      if (!mesh.isMesh || !mesh.geometry) return

      const geometry = mesh.geometry
      const position = geometry.getAttribute('position')
      if (!position || !geometry.index) return

      const bvh = new MeshBVH(geometry, {
        strategy: CENTER,
        targetLeafSize: 20
      })

      patches.push({
        bvh,
        matrixWorld: mesh.matrixWorld.clone(),
        inverseMatrixWorld: mesh.matrixWorld.clone().invert(),
        normalMatrix: new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld)
      })
      triangles += geometry.index.count / 3
    })
  }

  return { patches, triangles }
}

function createSampler(patches, bounds) {
  const worldRay = new THREE.Ray()
  const localRay = new THREE.Ray()
  const worldPoint = new THREE.Vector3()
  const worldNormal = new THREE.Vector3()
  const down = new THREE.Vector3(0, -1, 0)

  const width = Math.max(bounds.max.x - bounds.min.x, 0.0001)
  const depth = Math.max(bounds.max.z - bounds.min.z, 0.0001)
  const height = Math.max(bounds.max.y - bounds.min.y, 1)
  const top = bounds.max.y + height * 0.05

  return (random) => {
    const x = bounds.min.x + random() * width
    const z = bounds.min.z + random() * depth
    worldRay.origin.set(x, top, z)
    worldRay.direction.copy(down)

    let bestPoint = null
    let bestNormal = null
    let bestY = -Infinity

    for (const patch of patches) {
      localRay.copy(worldRay).applyMatrix4(patch.inverseMatrixWorld)
      const hit = patch.bvh.raycastFirst(localRay, THREE.DoubleSide)
      if (!hit) continue

      worldPoint.copy(hit.point).applyMatrix4(patch.matrixWorld)
      if (worldPoint.y <= bestY) continue

      const localNormal = hit.normal ?? hit.face?.normal
      bestY = worldPoint.y
      bestPoint = worldPoint.clone()
      bestNormal = localNormal
        ? worldNormal.copy(localNormal).applyMatrix3(patch.normalMatrix).normalize().clone()
        : null
    }

    if (!bestPoint) return null
    return { point: bestPoint, normal: bestNormal ?? new THREE.Vector3(0, 1, 0) }
  }
}

function roundCoordinate(value) {
  return Number(value.toFixed(3))
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const modelPaths = opts.models.map((model) => path.resolve(process.cwd(), model))

  for (const modelPath of modelPaths) {
    if (!fs.existsSync(modelPath)) throw new Error(`模型不存在: ${modelPath}`)
    if (!/\.glb$/i.test(modelPath)) throw new Error(`只支持 .glb 模型: ${modelPath}`)
  }

  if (!opts.quiet) {
    console.log(`加载 ${modelPaths.length} 个模型（仅几何，不加载贴图）…`)
  }

  await MeshoptDecoder.ready
  const loader = new GLTFLoader()
  loader.setMeshoptDecoder(MeshoptDecoder)

  const scenes = []
  for (let i = 0; i < modelPaths.length; i++) {
    const modelPath = modelPaths[i]
    if (!opts.quiet) console.log(`  [${i + 1}/${modelPaths.length}] ${path.basename(modelPath)}`)
    scenes.push(await loadSurfaceModel(modelPath, loader))
  }

  const bounds = new THREE.Box3()
  for (const scene of scenes) bounds.union(new THREE.Box3().setFromObject(scene))
  if (bounds.isEmpty()) throw new Error('模型包围盒为空，无法采样')

  const { patches, triangles } = collectSurfacePatches(scenes)
  if (patches.length === 0) throw new Error('模型中没有可采样的三角网格')

  if (!opts.quiet) {
    const min = bounds.min
    const max = bounds.max
    console.log(
      `  ${patches.length} 个网格，${Math.round(triangles)} 个三角面，` +
        `范围 [${min.x.toFixed(1)}, ${min.y.toFixed(1)}, ${min.z.toFixed(1)}] ~ ` +
        `[${max.x.toFixed(1)}, ${max.y.toFixed(1)}, ${max.z.toFixed(1)}]`
    )
  }

  const width = Math.max(bounds.max.x - bounds.min.x, 1)
  const depth = Math.max(bounds.max.z - bounds.min.z, 1)
  const spacing =
    opts.spacing ?? Math.sqrt((width * depth) / Math.max(opts.count, 1)) * 0.35
  const spacingSq = spacing * spacing

  const sampler = createSampler(patches, bounds)
  const random = mulberry32(opts.seed)
  const points = []
  const placed = []

  for (let i = 0; i < opts.count; i++) {
    let accepted = false

    for (let attempt = 0; attempt < opts.maxAttempts && !accepted; attempt++) {
      const sample = sampler(random)
      if (!sample) continue
      if (sample.normal.y < opts.maxSlope) continue
      if (opts.minY !== null && sample.point.y < opts.minY) continue

      let tooClose = false
      for (const other of placed) {
        if (other.distanceToSquared(sample.point) < spacingSq) {
          tooClose = true
          break
        }
      }
      if (tooClose) continue

      placed.push(sample.point)
      points.push(sample.point)
      accepted = true
    }

    if (!opts.quiet && (i + 1) % 500 === 0) {
      console.log(`  已放置 ${points.length}/${opts.count} …`)
    }
  }

  const center = bounds.getCenter(new THREE.Vector3())
  const offset = opts.centered
    ? { x: -center.x, y: -bounds.min.y, z: -center.z }
    : { x: 0, y: 0, z: 0 }

  const outputPoints = points.map((point) => ({
    x: roundCoordinate(point.x + offset.x),
    y: roundCoordinate(point.y + offset.y - opts.sink),
    z: roundCoordinate(point.z + offset.z)
  }))

  const output = {
    generatedAt: new Date().toISOString(),
    seed: opts.seed,
    requestedCount: opts.count,
    count: outputPoints.length,
    models: modelPaths.map((modelPath) =>
      path.relative(process.cwd(), modelPath).split(path.sep).join('/')
    ),
    coordinateSpace: opts.centered ? 'centered' : 'world',
    centeringOffset: opts.centered ? offset : null,
    bounds: {
      min: [roundCoordinate(bounds.min.x), roundCoordinate(bounds.min.y), roundCoordinate(bounds.min.z)],
      max: [roundCoordinate(bounds.max.x), roundCoordinate(bounds.max.y), roundCoordinate(bounds.max.z)]
    },
    spacing: roundCoordinate(spacing),
    maxSlopeNormalY: opts.maxSlope,
    points: outputPoints
  }

  const outPath = path.resolve(process.cwd(), opts.out)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n', 'utf8')

  if (outputPoints.length < opts.count) {
    console.warn(
      `警告：请求 ${opts.count} 个点，仅放置 ${outputPoints.length} 个（空白处/坡度/间距/高度过滤）。`
    )
  }

  console.log(
    `完成：${outputPoints.length} 个点 → ${outPath}（${(fs.statSync(outPath).size / 1024).toFixed(1)} KB）`
  )
}

main().catch((error) => {
  console.error(`错误：${error instanceof Error ? error.message : error}`)
  process.exitCode = 1
})
