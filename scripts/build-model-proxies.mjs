/**
 * Build low-res textured preview GLBs for fast first paint.
 * Output: public/models/_proxy/<same relative path>.glb
 *
 * Full 8K assets stay in public/models/; runtime swaps when the camera zooms in.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const modelsDir = path.join(root, 'public', 'models')
const proxyDir = path.join(modelsDir, '_proxy')
const gltfpack =
  process.env.GLTFPACK_EXE ||
  path.join(os.homedir(), '.cursor', 'skills', 'gltfpack', 'gltfpack.exe')

/** Preview texel cap — sharp enough far away, light enough for init. */
const PREVIEW_SIZE = 1024
const PREVIEW_QUALITY = 96

const HEAVY = [
  'qx/SM_MS_ZS_A_bc.glb',
  'qx/SM_MS_ZS_B_bc.glb',
  'qx/SM_MS_ZS_C_bc.glb',
  'wxyx/SM_MS_WXYX_bc.glb'
]

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: true })
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with code ${result.status}`)
  }
}

function buildPreview(inputPath, outputPath, tmpDir) {
  const base = path.basename(inputPath, path.extname(inputPath))
  const decoded = path.join(tmpDir, `${base}.decoded.glb`)
  const encoded = path.join(tmpDir, `${base}.etc1s.glb`)

  run('gltf-transform', ['ktxdecompress', inputPath, decoded])
  run('gltf-transform', [
    'etc1s',
    decoded,
    encoded,
    '--quality',
    String(PREVIEW_QUALITY),
    '--compression',
    '1',
    '--resize',
    String(PREVIEW_SIZE)
  ])
  ensureDir(path.dirname(outputPath))
  run(gltfpack, ['-i', encoded, '-o', outputPath, '-c', '-kn', '-km', '-ke'])

  const before = fs.statSync(inputPath).size
  const after = fs.statSync(outputPath).size
  console.log(
    `${path.relative(modelsDir, inputPath)}: ${(before / 1e6).toFixed(2)} MB -> preview ${(after / 1e6).toFixed(2)} MB @${PREVIEW_SIZE}`
  )
}

async function main() {
  if (!fs.existsSync(gltfpack)) {
    throw new Error(`gltfpack not found: ${gltfpack}`)
  }
  ensureDir(proxyDir)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mishi-preview-'))
  try {
    for (const rel of HEAVY) {
      const input = path.join(modelsDir, rel)
      if (!fs.existsSync(input)) {
        console.warn(`skip missing ${rel}`)
        continue
      }
      await Promise.resolve()
      buildPreview(input, path.join(proxyDir, rel), tmpDir)
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
