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
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

const MODEL_EXTENSIONS = new Set(['.glb', '.gltf'])

function toPublicUrl(filePath: string, publicDir: string): string {
  const relative = path.relative(publicDir, filePath).split(path.sep).join('/')
  return '/' + relative.split('/').map(encodeURIComponent).join('/')
}

function collectModelUrls(dir: string, publicDir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const urls: string[] = []
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      urls.push(...collectModelUrls(fullPath, publicDir))
    } else if (entry.isFile() && MODEL_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      urls.push(toPublicUrl(fullPath, publicDir))
    }
  }
  return urls.sort((a, b) => a.localeCompare(b, 'zh-CN'))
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
  plugins: [vue(), modelManifestPlugin()],
  resolve: {
    dedupe: ['three']
  },
  server:{
    port:5175
  }
})
