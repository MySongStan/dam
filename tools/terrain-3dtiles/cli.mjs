#!/usr/bin/env node
/**
 * Terrain 3D Tiles builder
 *
 * Usage:
 *   node tools/terrain-3dtiles/cli.mjs --help
 *   node tools/terrain-3dtiles/cli.mjs init
 *   node tools/terrain-3dtiles/cli.mjs check
 *   node tools/terrain-3dtiles/cli.mjs warp --ortho <tif> --dem <tif>
 *   node tools/terrain-3dtiles/cli.mjs tiles
 *   node tools/terrain-3dtiles/cli.mjs all --ortho <tif> --dem <tif>
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildTiles } from './lib/build-tiles.mjs'
import { applyGdalEnv, findGdal, runGdal } from './lib/gdal.mjs'
import { DEMO_ROOT, TOOL_ROOT, loadJson, resolveFromCwd, writeJson } from './lib/paths.mjs'
import { warpInputs } from './lib/warp.mjs'

function printHelp() {
  console.log(`米市水库 · 地形 3D Tiles 处理工具

命令:
  init                         在当前目录写出 config.json（可改）
  check                        检查 GDAL / 配置 / 输入
  warp --ortho <tif> --dem <tif>
                               重投影到 EPSG:4543（默认全幅 source；可 cropToBounds）
  tiles                        从 workDir 内 ortho/dem 切四叉树 GLB + tileset.json
  all --ortho <tif> --dem <tif>
                               warp + tiles 一条龙

选项:
  --config <path>              配置文件（默认 ./config.json 或工具内置 default）
  --work-dir <path>            覆盖 output.workDir
  --out <path>                 覆盖 output.tilesetDir
  --max-depth <n>              覆盖 tiles.maxDepth
  --help                       显示帮助

warp.boundsMode / cropToBounds:
  "source" / cropToBounds:false  → 全幅源影像（DEM 对齐 ortho）
  "model"  / cropToBounds:true   → 裁到 config.bounds（+ padMeters）

示例:
  node tools/terrain-3dtiles/cli.mjs init
  node tools/terrain-3dtiles/cli.mjs all ^
    --ortho "E:/2026/米市水库/米市大地图/Rectangle-23161_大图：拼接/L17.tif" ^
    --dem "E:/2026/米市水库/米市大地图/DEM.tif" ^
    --out "public/tiles/terrain"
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

function loadConfig(args) {
  const defaultPath = path.join(TOOL_ROOT, 'config.default.json')
  const base = loadJson(defaultPath)
  const localToolConfig = path.join(TOOL_ROOT, 'config.json')
  const configPath = resolveFromCwd(
    args.config || (fs.existsSync(localToolConfig) ? localToolConfig : 'config.json')
  )
  let cfg = { ...base }
  if (fs.existsSync(configPath) && path.resolve(configPath) !== path.resolve(defaultPath)) {
    const user = loadJson(configPath)
    cfg = {
      ...base,
      ...user,
      origin: { ...base.origin, ...user.origin },
      bounds: { ...base.bounds, ...user.bounds },
      axis: { ...base.axis, ...user.axis },
      warp: { ...base.warp, ...user.warp },
      tiles: { ...base.tiles, ...user.tiles },
      inputs: { ...base.inputs, ...user.inputs },
      output: { ...base.output, ...user.output }
    }
  }
  if (args['work-dir']) cfg.output.workDir = args['work-dir']
  if (args.out) cfg.output.tilesetDir = args.out
  if (args['max-depth']) cfg.tiles.maxDepth = Number(args['max-depth'])
  if (args.ortho) cfg.inputs.ortho = args.ortho
  if (args.dem) cfg.inputs.dem = args.dem

  cfg.output.workDir = resolveFromCwd(cfg.output.workDir)
  cfg.output.tilesetDir = resolveFromCwd(cfg.output.tilesetDir)
  if (cfg.inputs.ortho) cfg.inputs.ortho = resolveFromCwd(cfg.inputs.ortho)
  if (cfg.inputs.dem) cfg.inputs.dem = resolveFromCwd(cfg.inputs.dem)
  cfg.__configPath = configPath
  return cfg
}

function cmdInit(args) {
  const target = resolveFromCwd(args.config || path.join(TOOL_ROOT, 'config.json'))
  if (fs.existsSync(target) && !args.force) {
    console.error(`已存在 ${target}，如需覆盖加 --force`)
    process.exit(1)
  }
  const def = loadJson(path.join(TOOL_ROOT, 'config.default.json'))
  // Sensible inputs for this project
  def.inputs.ortho = path.join(
    DEMO_ROOT,
    '..',
    '米市大地图',
    'Rectangle-23161_大图：拼接',
    'L17.tif'
  )
  def.inputs.dem = path.join(DEMO_ROOT, '..', '米市大地图', 'DEM.tif')
  def.output.workDir = path.join(DEMO_ROOT, 'terrain_build')
  def.output.tilesetDir = path.join(DEMO_ROOT, 'public', 'tiles', 'terrain')
  writeJson(target, def)
  console.log('wrote', target)
}

function cmdCheck(cfg) {
  const gdal = findGdal()
  if (gdal) {
    applyGdalEnv(gdal.binDir)
    try {
      const ver = runGdal(gdal.gdalinfo, ['--version']).trim()
      console.log('GDAL:', `OK (${gdal.binDir})`)
      console.log('GDAL version:', ver)
    } catch (err) {
      console.log('GDAL:', `FOUND but failed: ${err.message}`)
    }
  } else {
    console.log('GDAL: MISSING')
  }
  console.log('config:', cfg.__configPath)
  console.log('crs:', cfg.crs)
  console.log('origin:', cfg.origin)
  console.log('boundsMode:', cfg.warp?.boundsMode ?? (cfg.warp?.cropToBounds === false ? 'source' : 'model'))
  console.log('bounds:', cfg.bounds)
  console.log('maxDepth:', cfg.tiles?.maxDepth, 'textureSize:', cfg.tiles?.textureSize)
  console.log('ortho:', cfg.inputs.ortho, cfg.inputs.ortho && fs.existsSync(cfg.inputs.ortho) ? 'OK' : 'MISSING')
  console.log('dem:', cfg.inputs.dem, cfg.inputs.dem && fs.existsSync(cfg.inputs.dem) ? 'OK' : 'MISSING')
  console.log('workDir:', cfg.output.workDir)
  console.log('tilesetDir:', cfg.output.tilesetDir)
  if (!gdal) process.exitCode = 2
}

function persistBoundsToConfig(cfg, bounds) {
  const configPath = cfg.__configPath
  if (!configPath || !fs.existsSync(configPath)) return
  try {
    const raw = loadJson(configPath)
    raw.bounds = {
      ...(typeof raw.bounds === 'object' && raw.bounds?._comment
        ? { _comment: raw.bounds._comment }
        : { _comment: 'warp 后精确 4543 范围（ortho_4543）' }),
      west: bounds.west,
      east: bounds.east,
      south: bounds.south,
      north: bounds.north
    }
    writeJson(configPath, raw)
    console.log('[warp] updated bounds in', configPath)
  } catch (err) {
    console.warn('[warp] could not persist bounds:', err.message)
  }
}

async function cmdWarp(cfg) {
  if (!cfg.inputs.ortho || !cfg.inputs.dem) {
    throw new Error('需要 --ortho 与 --dem（或在 config.inputs 中配置）')
  }
  if (!fs.existsSync(cfg.inputs.ortho)) throw new Error(`ortho 不存在: ${cfg.inputs.ortho}`)
  if (!fs.existsSync(cfg.inputs.dem)) throw new Error(`dem 不存在: ${cfg.inputs.dem}`)
  const result = warpInputs(cfg, {
    orthoIn: cfg.inputs.ortho,
    demIn: cfg.inputs.dem,
    workDir: cfg.output.workDir
  })
  if (result?.bounds) persistBoundsToConfig(cfg, result.bounds)
  return result
}

async function cmdTiles(cfg) {
  const demPath = path.join(cfg.output.workDir, 'dem_4543.tif')
  const orthoPath = path.join(cfg.output.workDir, 'ortho_4543.tif')
  if (!fs.existsSync(demPath) || !fs.existsSync(orthoPath)) {
    throw new Error(`缺少 ${demPath} 或 ${orthoPath}，请先运行 warp`)
  }
  return buildTiles(cfg, {
    demPath,
    orthoPath,
    tilesetDir: cfg.output.tilesetDir
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || args._.length === 0) {
    printHelp()
    return
  }
  const cmd = args._[0]
  if (cmd === 'init') {
    cmdInit(args)
    return
  }
  const cfg = loadConfig(args)
  if (cmd === 'check') {
    cmdCheck(cfg)
    return
  }
  if (cmd === 'warp') {
    await cmdWarp(cfg)
    console.log('[done] warp')
    return
  }
  if (cmd === 'tiles') {
    await cmdTiles(cfg)
    console.log('[done] tiles')
    return
  }
  if (cmd === 'all') {
    await cmdWarp(cfg)
    await cmdTiles(cfg)
    console.log('[done] all →', cfg.output.tilesetDir)
    return
  }
  console.error('未知命令:', cmd)
  printHelp()
  process.exit(1)
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
