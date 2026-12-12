/*
 * @Author: MySongStan 641281086@msn.cn
 * @Date: 2026-11-11 17:34:00
 * @LastEditors: MySongStan 641281086@msn.cn
 * @LastEditTime: 2026-11-12 11:13:38
 * @FilePath: \demo\vite.config.ts
 * @Description: 这是默认设置,请设置`customMade`, 打开koroFileHeader查看配置 进行设置: https://github.com/OBKoro1/koro1FileHeader/wiki/%E9%85%8D%E7%BD%AE
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Connect, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

const MODEL_EXTENSIONS = new Set(['.glb', '.gltf'])

const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * 大地形 3D Tiles 产出目录（不进 git，约 341 个 .glb）。
 * 绝对路径：E:\2026\米市水库\米市大地图\terrain_3dtiles
 * 相对 demo 根：../米市大地图/terrain_3dtiles
 * 开发/preview 通过中间件挂到 /tiles/terrain → 该目录。
 */
const TERRAIN_TILES_DIR = path.resolve(__dirname, '../米市大地图/terrain_3dtiles')
const TERRAIN_TILES_MOUNT = '/tiles/terrain'

/** 正射金字塔（工程 CRS）；场景 /ortho/pyramid → 该目录。 */
const ORTHO_PYRAMID_DIR = path.resolve(__dirname, '../米市大地图/ortho_pyramid')
const ORTHO_PYRAMID_MOUNT = '/ortho/pyramid'

const TILE_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2'
}

function toPublicUrl(filePath: string, publicDir: string): string {
  const relative = path.relative(publicDir, filePath).split(path.sep).join('/')
  return '/' + relative.split('/').map(encodeURIComponent).join('/')
}

function collectModelUrls(dir: string, publicDir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const urls: string[] = []
  for (const entry of entries) {
    // Skip private / proxy folders so they are loaded explicitly, not twice.
    if (entry.name.startsWith('_')) continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      urls.push(...collectModelUrls(fullPath, publicDir))
    } else if (
      entry.isFile() &&
      MODEL_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) &&
      !entry.name.toLowerCase().includes('.proxy.')
    ) {
      urls.push(toPublicUrl(fullPath, publicDir))
    }
  }
  return urls.sort((a, b) => a.localeCompare(b, 'zh-CN'))
}

/** Serve an external directory at a URL mount without copying into public/. */
function externalStaticPlugin(name: string, mount: string, rootDir: string): Plugin {
  const attach = (middlewares: Connect.Server) => {
    if (!fs.existsSync(rootDir)) {
      console.warn(`[${name}] missing directory: ${rootDir}`)
      return
    }
    console.info(`[${name}] ${mount} → ${rootDir}`)

    const handler: Connect.NextHandleFunction = (req, res, next) => {
      const raw = (req.url ?? '').split('?')[0] ?? ''
      let rel = decodeURIComponent(raw)
      if (!rel || rel === '/') {
        res.statusCode = 404
        res.end('Not Found')
        return
      }
      if (rel.includes('\0') || rel.includes('..')) {
        res.statusCode = 400
        res.end('Bad Request')
        return
      }
      const filePath = path.resolve(rootDir, `.${rel}`)
      if (filePath !== rootDir && !filePath.startsWith(rootDir + path.sep)) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) {
          next()
          return
        }
        const ext = path.extname(filePath).toLowerCase()
        res.setHeader('Content-Type', TILE_MIME[ext] ?? 'application/octet-stream')
        res.setHeader('Cache-Control', 'public, max-age=0')
        res.setHeader('Content-Length', String(stat.size))
        fs.createReadStream(filePath).pipe(res)
      })
    }

    middlewares.use(mount, handler)
  }

  return {
    name,
    configureServer(server) {
      attach(server.middlewares)
    },
    configurePreviewServer(server) {
      attach(server.middlewares)
    }
  }
}

function modelManifestPlugin(): Plugin {
  const virtualModuleId = 'virtual:model-manifest'
  const resolvedVirtualModuleId = `\0${virtualModuleId}`
  let publicDir = ''
  let modelsDir = ''

  const generate = () => {
    const urls = collectModelUrls(modelsDir, publicDir)
    return `export default ${JSON.stringify(urls)};`
  }

  return {
    name: 'model-manifest',
    configResolved(config) {
      publicDir = config.publicDir
      modelsDir = path.join(publicDir, 'models')
    },
    resolveId(id) {
      if (id === virtualModuleId) return resolvedVirtualModuleId
    },
    load(id) {
      if (id === resolvedVirtualModuleId) return generate()
    },
    configureServer(server) {
      const invalidate = () => {
        const mod = server.moduleGraph.getModuleById(resolvedVirtualModuleId)
        if (mod) server.moduleGraph.invalidateModule(mod)
        server.ws.send({ type: 'full-reload' })
      }
      const isInModelsDir = (file: string) => {
        const rel = path.relative(modelsDir, file)
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
      }
      const isModelFile = (file: string) => MODEL_EXTENSIONS.has(path.extname(file).toLowerCase())
      server.watcher.add(modelsDir)
      server.watcher.on('add', (file) => {
        if (isInModelsDir(file) && isModelFile(file)) invalidate()
      })
      server.watcher.on('unlink', (file) => {
        if (isInModelsDir(file) && isModelFile(file)) invalidate()
      })
    },
  }
}

export default defineConfig({
  plugins: [
    vue(),
    modelManifestPlugin(),
    externalStaticPlugin('terrain-tiles-static', TERRAIN_TILES_MOUNT, TERRAIN_TILES_DIR),
    externalStaticPlugin('ortho-pyramid-static', ORTHO_PYRAMID_MOUNT, ORTHO_PYRAMID_DIR)
  ],
  resolve: {
    dedupe: ['three']
  },
  // troika-three-text-webgpu ships functions to its worker as source text; lowering
  // class fields would leave them calling a `__publicField` helper the worker lacks.
  // Every WebGPU browser runs ES2022 as is.
  optimizeDeps: {
    esbuildOptions: { target: 'es2022' }
  },
  build: {
    target: 'es2022'
  },
  server: {
    port: 5175,
    // Allow Vite internals to read the out-of-repo dirs if needed.
    fs: {
      allow: [path.resolve(__dirname), TERRAIN_TILES_DIR, ORTHO_PYRAMID_DIR]
    },
    watch: {
      // Binary assets sometimes lock on Windows and crash chokidar with EBUSY.
      ignored: [
        '**/public/models/**',
        '**/public/textures/**',
        '**/_backup_pre_ktx/**',
        '**/_texture_work/**',
        // External tilesets are huge; never watch them.
        TERRAIN_TILES_DIR.replace(/\\/g, '/'),
        ORTHO_PYRAMID_DIR.replace(/\\/g, '/')
      ]
    }
  }
})
