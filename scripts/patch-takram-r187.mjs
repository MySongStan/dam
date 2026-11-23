/**
 * Compatibility shim for @takram/three-atmosphere + @takram/three-geospatial
 * with three r187.
 *
 * Both packages were built against the older TSL struct API:
 *   - three/tsl struct() returned a layout object with `.layout.name`
 *   - FnLayout inputs accepted that layout object
 * In r187 struct() returns a callable proxy whose type name is `.name`, and the
 * geospatial FnLayout type guard only accepts strings / old layout objects.
 *
 * This script applies two idempotent patches after npm install:
 *   1. atmosphere build: `.layout.name` -> `.name`
 *   2. geospatial build: let Je() accept the callable struct proxy by `.name`
 *
 * Run manually with: node scripts/patch-takram-r187.mjs
 */

import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()

function patchFile(relativePath, patcher) {
  const file = path.join(root, relativePath)
  if (!fs.existsSync(file)) return 'missing'
  const source = fs.readFileSync(file, 'utf8')
  const next = patcher(source)
  if (next === source) return 'unchanged'
  fs.writeFileSync(file, next)
  return 'patched'
}

const atmosphereFiles = [
  'node_modules/@takram/three-atmosphere/build/webgpu.js',
  'node_modules/@takram/three-atmosphere/build/webgpu.cjs'
]

const geospatialFiles = [
  'node_modules/@takram/three-geospatial/build/webgpu.js',
  'node_modules/@takram/three-geospatial/build/webgpu.cjs'
]

for (const file of atmosphereFiles) {
  const result = patchFile(file, (source) =>
    source.includes('.layout.name') ? source.replaceAll('.layout.name', '.name') : source
  )
  console.log(`[takram-r187] atmosphere ${file}: ${result}`)
}

for (const file of geospatialFiles) {
  const result = patchFile(file, (source) => {
    if (source.includes('typeof s == "function" && typeof s.name == "string"')) {
      return source
    }
    const pattern =
      /function Je\(s\) \{\s*if \(typeof s == "string"\)\s*return s;/
    if (!pattern.test(source)) return source
    return source.replace(
      pattern,
      (match) =>
        `${match}\n  if (typeof s == "function" && typeof s.name == "string")\n    return s.name;`
    )
  })
  console.log(`[takram-r187] geospatial ${file}: ${result}`)
}
