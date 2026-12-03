#!/usr/bin/env node
/**
 * 米市水库 · 正射影像金字塔（工程 CRS Deep Zoom）
 *
 * Usage:
 *   node tools/ortho-pyramid/cli.mjs info
 *   node tools/ortho-pyramid/cli.mjs build
 *   node tools/ortho-pyramid/cli.mjs build --max-level 4
 *   node tools/ortho-pyramid/cli.mjs --help
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findGdal, gdalInfoJson, readRasterBounds, requireGdal } from '../terrain-3dtiles/lib/gdal.mjs'
import { buildOrthoPyramid } from './lib/build-pyramid.mjs'
import { DEMO_ROOT, resolveFromCwd } from './lib/paths.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_INPUT = path.resolve(DEMO_ROOT, '../米市大地图/terrain_build/ortho_4543.tif')
const DEFAULT_OUT = path.resolve(DEMO_ROOT, '../米市大地图/ortho_pyramid')
const DEFAULT_ORIGIN = {
  x: 550600.36875,
  y: 3114511.844140625
}

function printHelp() {
  console.log(`米市水库 · 正射影像金字塔工具

命令:
  info                         显示 GDAL / 输入 TIFF 范围与建议 maxLevel
  build                        切金字塔到输出目录（placement.json + L*/x_y.jpg）

选项:
  --input <tif>                默认 ${DEFAULT_INPUT}
  --out <dir>                  默认 ${DEFAULT_OUT}
  --tile-size <n>              默认 256
  --max-level <n>              覆盖自动计算（最细级）
  --format jpg|png             默认 jpg
  --quality <n>                JPEG 质量，默认 85
  --base-url <url>             placement.baseUrl，默认 /ortho/pyramid
  --origin-x <m> --origin-y <m>
                               场景原点 4543（默认 crsConfig）
  --help                       显示帮助

示例:
  npm run ortho-pyramid -- info
  npm run ortho-pyramid -- build --max-level 4
  npm run ortho-pyramid -- build
`)
}

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') args.help = true
    else if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) args[key] = true
      else {
        args[key] = next
        i++
      }
    } else args._.push(a)
  }
  return args
}

function cmdInfo(args) {
  const gdal = requireGdal()
  const input = resolveFromCwd(args.input || DEFAULT_INPUT)
  console.log(`[ortho-pyramid] GDAL bin: ${gdal.binDir}`)
  console.log(`[ortho-pyramid] input: ${input}`)
  if (!fs.existsSync(input)) {
    console.error('输入 TIFF 不存在')
    process.exitCode = 1
    return
  }
  const b = readRasterBounds(gdal, input)
  const info = gdalInfoJson(gdal, input)
  const tileSize = Number(args['tile-size'] || 256)
  const maxDim = Math.max(b.widthPx || 1, b.heightPx || 1)
  const suggest = Math.max(0, Math.ceil(Math.log2(maxDim / tileSize)))
  console.log(`size: ${b.widthPx}×${b.heightPx}`)
  console.log(`bounds: W=${b.west} E=${b.east} S=${b.south} N=${b.north}`)
  console.log(`geoTransform: ${JSON.stringify(info.geoTransform)}`)
  console.log(`bands: ${info.bands?.length ?? '?'}`)
  console.log(`suggested maxLevel (tileSize=${tileSize}): ${suggest}`)
  console.log(`out default: ${DEFAULT_OUT}`)
}

function cmdBuild(args) {
  const gdal = requireGdal()
  const input = resolveFromCwd(args.input || DEFAULT_INPUT)
  const outDir = resolveFromCwd(args.out || DEFAULT_OUT)
  const origin = {
    x: Number(args['origin-x'] ?? DEFAULT_ORIGIN.x),
    y: Number(args['origin-y'] ?? DEFAULT_ORIGIN.y)
  }
  buildOrthoPyramid(gdal, {
    input,
    outDir,
    origin,
    tileSize: Number(args['tile-size'] || 256),
    format: args.format === 'png' ? 'png' : 'jpg',
    jpegQuality: Number(args.quality || 85),
    maxLevel: args['max-level'] != null ? Number(args['max-level']) : undefined,
    baseUrl: args['base-url'] || '/ortho/pyramid',
    crs: 'EPSG:4543'
  })
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || args._.length === 0) {
    printHelp()
    if (!findGdal()) console.log('\n(提示: 当前未检测到 GDAL)')
    return
  }
  const cmd = args._[0]
  if (cmd === 'info') cmdInfo(args)
  else if (cmd === 'build') cmdBuild(args)
  else {
    console.error(`未知命令: ${cmd}`)
    printHelp()
    process.exitCode = 1
  }
}

main()
