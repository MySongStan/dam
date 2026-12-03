import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const TOOL_ROOT = path.resolve(__dirname, '..')
export const DEMO_ROOT = path.resolve(TOOL_ROOT, '..', '..')

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export function resolveFromCwd(p) {
  if (!p) return p
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p)
}

export function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

export function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath))
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}
