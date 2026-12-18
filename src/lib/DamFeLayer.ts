import * as THREE from 'three/webgpu'
import {
  attribute,
  clamp,
  mix,
  positionLocal,
  pow,
  step,
  uniform,
  vec3
} from 'three/tsl'

/**
 * Voxel finite-element view of the dam (1 m C3D8 grid, synthetic demo data).
 *
 * The binary files live in `public/models/dam_fe/` and use a local Z-up frame
 * whose origin is the minimum corner of the voxel bounding box. `SM_MS_DaBa.glb`
 * carries a -90° X rotation and a 100× scale on its nodes, so the same world
 * transform is put on the group that holds the voxels; the local data then lands
 * on the original dam without touching the rest of the scene.
 *
 * Drawing: instead of one instanced cube per element (393,652 × 12 = 4.72M
 * triangles, 9.4M vertices), the render mesh only carries the voxel faces that
 * touch empty space. Every cell of this dataset sits on the outer shell, so the
 * exposed faces are ~985k quads (1.97M triangles), one indexed draw call, with
 * corners shared inside each cell. Normals are left to three's flat-shading
 * derivative path because every face is planar, which keeps the vertex layout
 * to position + element displacement + stress parameter.
 *
 * Deformation: each vertex stores the mean displacement of its element's 8
 * nodes. The exaggeration factor is a shader uniform, so the slider only writes
 * one float instead of rewriting ~394k instance matrices.
 */

export const DAM_FE_BASE_DIR = 'models/dam_fe/'

export const DAM_FE_FILES = {
  cells: 'dam_cells_1m.bin',
  hexes: 'dam_hexes_1m.bin',
  displacement: 'dam_displacement_1m.bin',
  vonMises: 'dam_von_mises_1m.bin'
} as const

type DamFeFileKey = keyof typeof DAM_FE_FILES

/** Transform that puts the local Z-up data where the original dam mesh stands. */
export const DAM_FE_ALIGNMENT = {
  rotationX: -Math.PI / 2,
  /** World position of the local origin (voxel bbox min corner). */
  position: [3.9515, 2087.5697, -274.4005] as const
}

/** Range the UI shows before the data has been read (matches dam_web_meta.json). */
export const DAM_FE_EXPECTED_STRESS_RANGE_MPA = [0.007081048563122749, 2.656383514404297] as const

/** Blue → green → yellow → red ramp for von Mises stress, sRGB hex. */
export const DAM_FE_STRESS_STOPS = ['#2c5be6', '#1fc07a', '#ffd93b', '#e6392f'] as const

/** Plain voxel colour ("普通体素"). */
export const DAM_FE_PLAIN_COLOR = '#8f989f'

export const DAM_FE_DEFORM_SCALE_MIN = 0
export const DAM_FE_DEFORM_SCALE_MAX = 300
export const DAM_FE_DEFORM_SCALE_DEFAULT = 100

export type DamFeViewMode = 'plain' | 'stress'

// TSL nodes are loosely typed in this repo's shader modules (see ReservoirWater, ColorGrade, …).
type ShaderNode = any

/** Outside-surface mesh of the voxel solid, in local Z-up coordinates. */
export interface DamFeSurfaceMesh {
  /** Quads kept (one per exposed voxel face). */
  faceCount: number
  vertexCount: number
  /** Local bounding box size in metres (min corner is the local origin). */
  size: [number, number, number]
  /** Corner positions in local metres; corners are shared within each cell. */
  positions: Float32Array
  /** Element mean displacement (local metres) for the owning element, per vertex. */
  displacements: Float32Array
  /** Normalised von Mises stress (0..1) of the owning element, per vertex. */
  stressT: Float32Array
  /** Triangle indices, counter-clockwise seen from outside the solid. */
  indices: Uint32Array
}

export interface DamFeData {
  cellCount: number
  nodeCount: number
  stressMinMPa: number
  stressMaxMPa: number
  maxDisplacementM: number
  surface: DamFeSurfaceMesh
}

export interface DamFeLoadOptions {
  signal?: AbortSignal
  /** `fraction` 0..1 and a short stage label for the loading UI. */
  onProgress?: (fraction: number, stage: string) => void
  /** Vite base URL, e.g. `/` or `/demo/`. */
  baseUrl?: string
}

export interface DamFeLayerHandle {
  group: THREE.Group
  mesh: THREE.Mesh
  readonly cellCount: number
  readonly stressMinMPa: number
  readonly stressMaxMPa: number
  readonly maxDisplacementM: number
  readonly faceCount: number
  readonly vertexCount: number
  setView(view: DamFeViewMode): void
  /** `enabled=false` resets the mesh to its undeformed position. */
  setDeform(enabled: boolean, scale: number): void
  /** Current applied factor (0 when undeformed or switched off). */
  readonly deformFactor: number
  dispose(): void
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError')
  )
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 0)
  })
}

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '')
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value
  const int = parseInt(full, 16)
  return [((int >> 16) & 255) / 255, ((int >> 8) & 255) / 255, (int & 255) / 255]
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

/** sRGB components (0..1) of the stress ramp at `t` in 0..1. */
export function sampleDamFeStressRgb(t: number): [number, number, number] {
  const stops = DAM_FE_STRESS_STOPS.map(hexToRgb)
  const s = clamp01(t) * (stops.length - 1)
  const index = Math.min(Math.floor(s), stops.length - 2)
  const f = s - index
  const a = stops[index]
  const b = stops[index + 1]
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
}

/** CSS colour of the stress ramp at `t` in 0..1. */
export function damFeStressCssColor(t: number): string {
  const [r, g, b] = sampleDamFeStressRgb(t)
  const toHex = (c: number) => Math.round(clamp01(c) * 255).toString(16).padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

function formatStressValue(value: number): string {
  return value < 0.1 ? value.toFixed(3) : value.toFixed(2)
}

/** Four legend classes across the stress range (blue, green, yellow, red), with units on the last one. */
export function damFeStressLegend(minMPa: number, maxMPa: number): Array<{ label: string; color: string }> {
  const ticks = [0, 1 / 3, 2 / 3, 1]
  const span = maxMPa - minMPa
  return ticks.map((t, index) => {
    const value = minMPa + span * t
    const label = index === ticks.length - 1 ? `${formatStressValue(value)} MPa` : formatStressValue(value)
    return { label, color: damFeStressCssColor(t) }
  })
}

function feAssetUrl(baseUrl: string, file: string): string {
  const prefix = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return `${prefix}${DAM_FE_BASE_DIR}${file}`
}

async function fetchDamFeFile(
  baseUrl: string,
  key: DamFeFileKey,
  signal: AbortSignal | undefined,
  onDone: () => void
): Promise<ArrayBuffer> {
  const file = DAM_FE_FILES[key]
  let response: Response
  try {
    response = await fetch(feAssetUrl(baseUrl, file), { signal })
  } catch (error) {
    if (isAbortError(error)) throw error
    const reason = error instanceof Error ? error.message : '网络错误'
    throw new Error(`体素数据 ${file} 读取失败（${reason}）`)
  }
  if (!response.ok) {
    throw new Error(`体素数据 ${file} 读取失败（HTTP ${response.status}）`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  // Dev servers (Vite's history fallback) answer a missing file with index.html and 200.
  if (contentType.includes('text/html')) {
    throw new Error(`体素数据 ${file} 读取失败（文件缺失或路径不可访问）`)
  }
  let buffer: ArrayBuffer
  try {
    buffer = await response.arrayBuffer()
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new Error(`体素数据 ${file} 读取中断（${error instanceof Error ? error.message : '网络错误'}）`)
  }
  onDone()
  return buffer
}

/**
 * Face corner layout of a unit voxel, corner index = xbit | ybit<<1 | zbit<<2.
 * Directions: 0 −X, 1 +X, 2 −Y, 3 +Y, 4 −Z, 5 +Z. Each quad is listed
 * counter-clockwise as seen from outside the cell.
 */
const FACE_CORNERS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 4, 6, 2],
  [1, 3, 7, 5],
  [0, 1, 5, 4],
  [2, 6, 7, 3],
  [0, 2, 3, 1],
  [4, 5, 7, 6]
]
const FACE_CORNER_MASK = [0x55, 0xaa, 0x33, 0xcc, 0x0f, 0xf0]

/**
 * Extract the exposed voxel faces and build an indexed surface mesh.
 *
 * The occupancy grid has a one-voxel empty border so the six neighbour tests
 * need no bounds checks. Pass 1 masks every cell and counts vertices/indices;
 * pass 2 writes exact-size typed arrays. Every vertex carries the owning
 * element's mean displacement and normalised stress, so deformation and stress
 * colouring stay per-element even where neighbouring cells share a plane.
 */
export function buildDamFeSurface(
  cells: Uint16Array,
  elementDisplacement: Float32Array,
  cellStressT: Float32Array
): DamFeSurfaceMesh {
  const cellCount = cells.length / 3

  let maxX = 0
  let maxY = 0
  let maxZ = 0
  for (let i = 0; i < cellCount; i++) {
    const x = cells[i * 3]
    const y = cells[i * 3 + 1]
    const z = cells[i * 3 + 2]
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const px = maxX + 3
  const py = maxY + 3
  const plane = px * py
  const gridSize = plane * (maxZ + 3)

  const pop = new Uint8Array(256)
  for (let m = 1; m < 256; m++) pop[m] = pop[m >> 1] + (m & 1)
  const faceUnion = new Uint8Array(64)
  const faceCountOf = new Uint8Array(64)
  for (let fm = 1; fm < 64; fm++) {
    let union = 0
    let count = 0
    for (let d = 0; d < 6; d++) {
      if (fm & (1 << d)) {
        union |= FACE_CORNER_MASK[d]
        count++
      }
    }
    faceUnion[fm] = union
    faceCountOf[fm] = count
  }
  // Local vertex slot of corner c inside a cell whose used-corner mask is `um`.
  const rank = new Uint8Array(256 * 8)
  for (let m = 0; m < 256; m++) {
    for (let c = 0; c < 8; c++) rank[m * 8 + c] = pop[m & ((1 << c) - 1)]
  }

  let grid: Uint8Array | null = new Uint8Array(gridSize)
  for (let i = 0; i < cellCount; i++) {
    const x = cells[i * 3] + 1
    const y = cells[i * 3 + 1] + 1
    const z = cells[i * 3 + 2] + 1
    grid[x + px * (y + py * z)] = 1
  }

  const faceMask = new Uint8Array(cellCount)
  let faceTotal = 0
  let vertexTotal = 0
  for (let i = 0; i < cellCount; i++) {
    const x = cells[i * 3] + 1
    const y = cells[i * 3 + 1] + 1
    const z = cells[i * 3 + 2] + 1
    const b = x + px * (y + py * z)
    let fm = 0
    if (grid[b - 1] === 0) fm |= 1
    if (grid[b + 1] === 0) fm |= 2
    if (grid[b - px] === 0) fm |= 4
    if (grid[b + px] === 0) fm |= 8
    if (grid[b - plane] === 0) fm |= 16
    if (grid[b + plane] === 0) fm |= 32
    faceMask[i] = fm
    faceTotal += faceCountOf[fm]
    if (fm !== 0) vertexTotal += pop[faceUnion[fm]]
  }
  // The occupancy grid is ~43 MB; drop it before allocating the mesh buffers.
  grid = null

  const positions = new Float32Array(vertexTotal * 3)
  const displacements = new Float32Array(vertexTotal * 3)
  const stressT = new Float32Array(vertexTotal)
  const indices = new Uint32Array(faceTotal * 6)

  let v = 0
  let idx = 0
  for (let i = 0; i < cellCount; i++) {
    const fm = faceMask[i]
    if (fm === 0) continue
    const um = faceUnion[fm]
    const x = cells[i * 3]
    const y = cells[i * 3 + 1]
    const z = cells[i * 3 + 2]
    const base = v
    const d = i * 3
    const dx = elementDisplacement[d]
    const dy = elementDisplacement[d + 1]
    const dz = elementDisplacement[d + 2]
    const st = cellStressT[i]
    for (let c = 0; c < 8; c++) {
      if ((um & (1 << c)) === 0) continue
      const p = v * 3
      positions[p] = x + (c & 1)
      positions[p + 1] = y + ((c >> 1) & 1)
      positions[p + 2] = z + ((c >> 2) & 1)
      displacements[p] = dx
      displacements[p + 1] = dy
      displacements[p + 2] = dz
      stressT[v] = st
      v++
    }
    const umOffset = um * 8
    for (let dir = 0; dir < 6; dir++) {
      if ((fm & (1 << dir)) === 0) continue
      const corners = FACE_CORNERS[dir]
      const g0 = base + rank[umOffset + corners[0]]
      const g1 = base + rank[umOffset + corners[1]]
      const g2 = base + rank[umOffset + corners[2]]
      const g3 = base + rank[umOffset + corners[3]]
      indices[idx++] = g0
      indices[idx++] = g1
      indices[idx++] = g2
      indices[idx++] = g0
      indices[idx++] = g2
      indices[idx++] = g3
    }
  }

  return {
    faceCount: faceTotal,
    vertexCount: vertexTotal,
    size: [maxX + 1, maxY + 1, maxZ + 1],
    positions,
    displacements,
    stressT,
    indices
  }
}

/**
 * Fetch and decode the voxel FE demo data, then build the exposed-face surface
 * mesh. Only the four arrays needed for the display (cell indices, hex
 * connectivity, nodal displacement, von Mises stress) are downloaded;
 * nodes/stress tensors stay on disk.
 */
export async function loadDamFeData(options: DamFeLoadOptions = {}): Promise<DamFeData> {
  const { signal, onProgress, baseUrl = import.meta.env.BASE_URL ?? '/' } = options
  const keys = Object.keys(DAM_FE_FILES) as DamFeFileKey[]
  let done = 0
  const report = (fraction: number, stage: string) => onProgress?.(fraction, stage)
  report(0, '读取体素数据…')

  const onDone = () => {
    done += 1
    report(0.05 + (done / keys.length) * 0.8, `读取体素数据 ${done}/${keys.length}…`)
  }

  const [cellsBuffer, hexesBuffer, displacementBuffer, vonMisesBuffer] = await Promise.all([
    fetchDamFeFile(baseUrl, 'cells', signal, onDone),
    fetchDamFeFile(baseUrl, 'hexes', signal, onDone),
    fetchDamFeFile(baseUrl, 'displacement', signal, onDone),
    fetchDamFeFile(baseUrl, 'vonMises', signal, onDone)
  ])

  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')
  report(0.88, '解析体素网格…')
  // Let the loading state paint before the synchronous decode loop.
  await nextFrame()
  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')

  const cellsFile = DAM_FE_FILES.cells
  const hexesFile = DAM_FE_FILES.hexes
  const displacementFile = DAM_FE_FILES.displacement
  const vonMisesFile = DAM_FE_FILES.vonMises

  if (cellsBuffer.byteLength === 0 || cellsBuffer.byteLength % 6 !== 0) {
    throw new Error(`体素数据 ${cellsFile} 大小异常（${cellsBuffer.byteLength} 字节）`)
  }
  if (hexesBuffer.byteLength === 0 || hexesBuffer.byteLength % 32 !== 0) {
    throw new Error(`体素数据 ${hexesFile} 大小异常（${hexesBuffer.byteLength} 字节）`)
  }
  if (displacementBuffer.byteLength === 0 || displacementBuffer.byteLength % 12 !== 0) {
    throw new Error(`体素数据 ${displacementFile} 大小异常（${displacementBuffer.byteLength} 字节）`)
  }
  if (vonMisesBuffer.byteLength === 0 || vonMisesBuffer.byteLength % 4 !== 0) {
    throw new Error(`体素数据 ${vonMisesFile} 大小异常（${vonMisesBuffer.byteLength} 字节）`)
  }

  const cells = new Uint16Array(cellsBuffer)
  const hexes = new Uint32Array(hexesBuffer)
  const displacement = new Float32Array(displacementBuffer)
  const vonMisesPa = new Float32Array(vonMisesBuffer)

  const cellCount = cells.length / 3
  const hexCount = hexes.length / 8
  const nodeCount = displacement.length / 3

  if (cellCount <= 0) throw new Error('体素数据为空')
  if (hexCount !== cellCount) {
    throw new Error(`数据条数不一致：单元 ${cellCount} 个，但节点索引有 ${hexCount} 组`)
  }
  if (vonMisesPa.length !== cellCount) {
    throw new Error(`数据条数不一致：单元 ${cellCount} 个，但 von Mises 应力有 ${vonMisesPa.length} 条`)
  }

  const elementDisplacement = new Float32Array(cellCount * 3)
  const vonMisesMPa = new Float32Array(cellCount)
  let maxDisplacementM = 0
  let stressMinMPa = Infinity
  let stressMaxMPa = -Infinity

  for (let i = 0; i < cellCount; i++) {
    const h = i * 8
    let dx = 0
    let dy = 0
    let dz = 0
    for (let k = 0; k < 8; k++) {
      const node = hexes[h + k]
      if (node >= nodeCount) {
        throw new Error(`数据损坏：第 ${i} 个单元的节点下标 ${node} 超出节点总数 ${nodeCount}`)
      }
      const n = node * 3
      dx += displacement[n]
      dy += displacement[n + 1]
      dz += displacement[n + 2]
    }
    dx /= 8
    dy /= 8
    dz /= 8
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) {
      throw new Error(`数据损坏：第 ${i} 个单元的节点位移不是有效数值`)
    }
    const c = i * 3
    elementDisplacement[c] = dx
    elementDisplacement[c + 1] = dy
    elementDisplacement[c + 2] = dz
    const magnitude = Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (magnitude > maxDisplacementM) maxDisplacementM = magnitude

    const pa = vonMisesPa[i]
    if (!Number.isFinite(pa) || pa < 0) {
      throw new Error(`数据损坏：第 ${i} 个单元的 von Mises 应力无效（${pa}）`)
    }
    const mpa = pa / 1e6
    vonMisesMPa[i] = mpa
    if (mpa < stressMinMPa) stressMinMPa = mpa
    if (mpa > stressMaxMPa) stressMaxMPa = mpa
  }

  if (!Number.isFinite(stressMinMPa) || !Number.isFinite(stressMaxMPa)) {
    throw new Error('数据损坏：无法读取 von Mises 应力范围')
  }

  // Normalised stress per element; the shader turns it into the linear RGB
  // colour through the same ramp the legend uses.
  const cellStressT = new Float32Array(cellCount)
  const span = stressMaxMPa - stressMinMPa
  if (span > 0) {
    for (let i = 0; i < cellCount; i++) cellStressT[i] = clamp01((vonMisesMPa[i] - stressMinMPa) / span)
  }

  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')
  report(0.92, '生成外露面网格…')
  await nextFrame()
  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')

  const surface = buildDamFeSurface(cells, elementDisplacement, cellStressT)

  report(0.99, '体素网格就绪')
  return {
    cellCount,
    nodeCount,
    stressMinMPa,
    stressMaxMPa,
    maxDisplacementM,
    surface
  }
}

/** Linear RGB of the stress ramp for the shader; mirrors sampleDamFeStressRgb + sRGB→linear. */
function stressRampNode(t: ShaderNode): ShaderNode {
  const stops = DAM_FE_STRESS_STOPS.map(hexToRgb)
  const c0 = vec3(stops[0][0], stops[0][1], stops[0][2])
  const c1 = vec3(stops[1][0], stops[1][1], stops[1][2])
  const c2 = vec3(stops[2][0], stops[2][1], stops[2][2])
  const c3 = vec3(stops[3][0], stops[3][1], stops[3][2])
  const s = clamp(t, 0, 1).mul(stops.length - 1)
  const seg0 = mix(c0, c1, clamp(s, 0, 1))
  const seg1 = mix(c1, c2, clamp(s.sub(1), 0, 1))
  const seg2 = mix(c2, c3, clamp(s.sub(2), 0, 1))
  // Piecewise segment pick: 0 below s=1, 1 in [1,2), 2 above s=2.
  const srgb = mix(mix(seg0, seg1, step(1, s)), seg2, step(2, s))
  const low = srgb.div(12.92)
  const high = pow(srgb.add(0.055).div(1.055), vec3(2.4))
  return mix(low, high, step(vec3(0.04045), srgb))
}

/**
 * Merged exposed-face mesh of every 1 m element. One draw call; the stress ramp
 * and plain colour are selected by a uniform, and the deformation exaggeration
 * is a uniform that displaces vertices in the shader (the group carries the
 * glTF alignment).
 */
export function createDamFeLayer(data: DamFeData): DamFeLayerHandle {
  const { cellCount, surface } = data
  const { positions, displacements, stressT, indices, faceCount, vertexCount } = surface

  const group = new THREE.Group()
  group.name = 'DamFeVoxels'
  group.rotation.x = DAM_FE_ALIGNMENT.rotationX
  group.position.set(DAM_FE_ALIGNMENT.position[0], DAM_FE_ALIGNMENT.position[1], DAM_FE_ALIGNMENT.position[2])
  group.visible = false

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('aDisp', new THREE.BufferAttribute(displacements, 3))
  geometry.setAttribute('aStress', new THREE.BufferAttribute(stressT, 1))
  geometry.setIndex(new THREE.BufferAttribute(indices, 1))
  // No `normal` attribute on purpose: every face is planar, so three's flat
  // shading path derives the face normal from screen-space derivatives.

  const deformUniform = uniform(0)
  const stressMixUniform = uniform(1)

  const material = new THREE.MeshStandardNodeMaterial({
    roughness: 0.8,
    metalness: 0.02,
    side: THREE.FrontSide
  })
  material.name = 'dam-fe-voxels'

  const aDisp: ShaderNode = attribute('aDisp', 'vec3')
  material.positionNode = positionLocal.add(aDisp.mul(deformUniform))

  // THREE.Color converts the sRGB hex to the linear working space, the same
  // value the instanced colour buffer carried before.
  const plainColor = new THREE.Color(DAM_FE_PLAIN_COLOR)
  const plainNode = vec3(plainColor.r, plainColor.g, plainColor.b)
  const aStress: ShaderNode = attribute('aStress', 'float')
  const stressNode = stressRampNode(aStress)
  material.colorNode = mix(plainNode, stressNode, stressMixUniform)

  // Local bounds seeded with the largest exaggeration so frustum culling stays
  // valid while deformed.
  const [sx, sy, sz] = surface.size
  const halfDiag = Math.hypot(sx, sy, sz) * 0.5
  const deformReach = data.maxDisplacementM * DAM_FE_DEFORM_SCALE_MAX
  geometry.boundingSphere = new THREE.Sphere(
    new THREE.Vector3(sx * 0.5, sy * 0.5, sz * 0.5),
    halfDiag + deformReach + 1
  )

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'DamFeSurface'
  mesh.frustumCulled = true
  mesh.castShadow = false
  mesh.receiveShadow = false

  group.add(mesh)

  let view: DamFeViewMode = 'stress'
  let deformFactor = 0
  let disposed = false

  const setView = (next: DamFeViewMode) => {
    if (disposed) return
    const target = next === 'plain' ? 'plain' : 'stress'
    if (target === view) return
    view = target
    stressMixUniform.value = target === 'stress' ? 1 : 0
  }

  return {
    group,
    mesh,
    cellCount,
    faceCount,
    vertexCount,
    stressMinMPa: data.stressMinMPa,
    stressMaxMPa: data.stressMaxMPa,
    maxDisplacementM: data.maxDisplacementM,
    get deformFactor() {
      return deformFactor
    },
    setView,
    setDeform(enabled: boolean, scale: number) {
      if (disposed) return
      const factor = enabled ? THREE.MathUtils.clamp(scale, DAM_FE_DEFORM_SCALE_MIN, DAM_FE_DEFORM_SCALE_MAX) : 0
      if (factor === deformFactor) return
      deformFactor = factor
      deformUniform.value = factor
    },
    dispose() {
      if (disposed) return
      disposed = true
      group.removeFromParent()
      group.remove(mesh)
      geometry.dispose()
      material.dispose()
    }
  }
}
