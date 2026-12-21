import * as THREE from 'three/webgpu'
import {
  attribute,
  cameraPosition,
  clamp,
  fract,
  fwidth,
  max,
  min,
  mix,
  positionGeometry,
  positionLocal,
  pow,
  step,
  texture3D,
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

/** Which FE dataset is shown: the 1 m surface shell or the 2 m solid fill. */
export type DamFeDataset = 'shell1m' | 'solid2m'

export const DAM_FE_DEFAULT_DATASET: DamFeDataset = 'shell1m'

export const DAM_FE_DATASETS: Record<
  DamFeDataset,
  { label: string; shortLabel: string; baseDir: string; voxelSizeM: number }
> = {
  shell1m: { label: '1m 表面壳', shortLabel: '1 m 表面壳', baseDir: DAM_FE_BASE_DIR, voxelSizeM: 1 },
  solid2m: { label: '2m 实体', shortLabel: '2 m 实体', baseDir: 'models/dam_fe_solid_2m/', voxelSizeM: 2 }
}

/**
 * 2 m solid dataset files. Besides the exterior render quads, the loader also
 * reads the full internal element table (cells + per-cell stress/displacement)
 * and the complete unique-edge wire table (outer + interior edges).
 */
export const DAM_FE_SOLID_2M_FILES = {
  meta: 'dam_web_meta.json',
  render: 'dam_render_2m.bin',
  cells: 'dam_cells_2m.bin',
  vonMises: 'dam_von_mises_2m.bin',
  cellDisp: 'dam_cell_disp_2m.bin',
  wireIds: 'dam_wire_2m_ids.bin',
  wireVm: 'dam_wire_2m_vm.bin',
  wireDisp: 'dam_wire_2m_disp.bin',
  timeSeries: 'dam_stress_ts_2m.bin'
} as const

/** Expected von Mises range of the 2 m dataset before its meta JSON is read (matches meta). */
export const DAM_FE_SOLID_2M_EXPECTED_STRESS_RANGE_MPA = [0.014149595983326435, 3.5260770320892334] as const

/** Lattice of the 2 m solid node grid (nodes per axis): 330 × 272 × 61 at 2 m pitch. */
export const DAM_FE_SOLID_2M_WIRE_LATTICE = { X1: 330, Y1: 272, Z1: 61 } as const

/** Scale of the int16 edge/cell displacement fields in the 2 m solid files, metres. */
export const DAM_FE_SOLID_2M_DISP_SCALE_M = 0.04

/** Default wire stress quantisation range (Pa), used when the meta JSON omits it. */
export const DAM_FE_SOLID_2M_WIRE_VM_RANGE_PA = [14149.595703125, 3526077.0] as const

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

/**
 * Unlit wireframe lines write the stress ramp straight to the HDR target,
 * whereas the shaded stress surface multiplies it by scene lighting. Scaling
 * the ramp keeps the same hues and min/max mapping while avoiding ACES
 * wash-out at the scene exposure, so edges match the stress cloud's colours.
 */
export const DAM_FE_WIREFRAME_BRIGHTNESS = 0.12

export const DAM_FE_DEFORM_SCALE_MIN = 0
export const DAM_FE_DEFORM_SCALE_MAX = 300
export const DAM_FE_DEFORM_SCALE_DEFAULT = 100

/** plain: plain voxel shells; stress: von Mises ramp; wireframe: element edges only. */
export type DamFeViewMode = 'plain' | 'stress' | 'wireframe'

/** Axis of the section cut plane (local Z-up model axes). */
export type DamFeCutAxis = 'x' | 'y' | 'z'

/** Section-cut request: plane on `axis` at `positionM`, keeping the low side unless flipped. */
export interface DamFeCutState {
  enabled: boolean
  axis: DamFeCutAxis
  /** Local coordinate along `axis`, metres. */
  positionM: number
  /** Keep the high side instead of the low side. */
  flipped: boolean
}

/** Local bbox extents of the 2 m solid (x 0..658, y 0..542, z 0..120 m). */
export const DAM_FE_SOLID_2M_LOCAL_SIZE: readonly [number, number, number] = [658, 542, 120]

// TSL nodes are loosely typed in this repo's shader modules (see ReservoirWater, ColorGrade, …).
type ShaderNode = any

/** Outside-surface mesh of the voxel solid, in local Z-up coordinates. */
export interface DamFeSurfaceMesh {
  /** Quads kept (one per exposed voxel face). */
  faceCount: number
  /** Vertices stored in the buffers; 6 per face for the non-indexed 2 m surface. */
  vertexCount: number
  /** Local bounding box size in metres (min corner is the local origin). */
  size: [number, number, number]
  /** Local bounding box centre in metres (used for the culling sphere). */
  center: [number, number, number]
  /** Corner positions in local metres; corners are shared within each cell. */
  positions: Float32Array
  /** Element mean displacement (local metres) for the owning element, per vertex. */
  displacements: Float32Array
  /** Normalised von Mises stress (0..1) of the owning element, per vertex. */
  stressT: Float32Array
  /**
   * Triangle indices, counter-clockwise seen from outside the solid. `null` for
   * non-indexed geometry (one quad = two triangles = six vertices in the buffers).
   */
  indices: Uint32Array | null
}

/**
 * Complete internal element field of the 2 m solid (every element, interior
 * included). Kept in memory alongside the exterior surface so a future section
 * cut can build its cut faces straight from `cells` with per-cell stress colour
 * (`getCellStressMPa` / `getCellStressT`) and deformation (`getCellDisplacement`)
 * without downloading anything else.
 */
export interface DamFeSolidField {
  cellCount: number
  voxelSizeM: number
  /** Voxel grid index (x, y, z) of each cell's minimum corner, 3 uint16 per cell. */
  cells: Uint16Array
  /** Quantised von Mises per cell (0..255 over [stressMinMPa, stressMaxMPa]). */
  cellStressQ: Uint8Array
  /** Mean element displacement, 3 int16 per cell: metres = raw / 32767 * cellDispScaleM. */
  cellDispRaw: Int16Array
  cellDispScaleM: number
  stressMinMPa: number
  stressMaxMPa: number
  maxDisplacementM: number
  /** Element von Mises stress, MPa. */
  getCellStressMPa(index: number): number
  /** Normalised element stress 0..1, matching the shader ramp and the legend. */
  getCellStressT(index: number): number
  /** Element mean displacement in local metres (Z-up frame). */
  getCellDisplacement(index: number, target?: [number, number, number]): [number, number, number]
}

/**
 * Complete unique-edge table of the 2 m solid: every outer and interior lattice
 * edge, shared edges deduplicated. Stored compactly so 6.2M edges fit on the
 * GPU as instanced line segments (one segment per instance, no expanded vertices).
 */
export interface DamFeWireEdges {
  edgeCount: number
  /** Per edge: bits 0..23 linear lattice start index, bits 24..25 axis (0=+x, 1=+y, 2=+z). */
  ids: Uint32Array
  /**
   * GPU-ready per-edge attribute, 4 int16 per edge (normalised snorm16x4):
   * xyz = average incident-element displacement (raw, × dispScaleM metres),
   * w = quantised von Mises × 128 (q = w / 32767 × 32767 / 128).
   */
  dispAndStress: Int16Array
  dispScaleM: number
  /** Pa range of the quantised edge stress. */
  stressMinPa: number
  stressMaxPa: number
  lattice: { X1: number; Y1: number; Z1: number }
}

/** Time-series metadata (synthetic demo) from `time_series` in dam_web_meta.json. */
export interface DamFeTimeSeriesMeta {
  steps: number
  cellCount: number
  file: string
  times: string[]
  labels: string[]
  /** Reservoir water level per step, metres (absolute elevation). */
  waterLevelM: number[]
  /** Synthetic stress multiplier per step (static von Mises × factor). */
  stressFactors: number[]
  /** Default playback interval at 1× speed, milliseconds. */
  intervalMs: number
  synthetic: boolean
  description: string
}

/** Loaded 2 m stress time series: step-major Uint8 quantised over the fixed static range. */
export interface DamFeStressTimeSeries {
  meta: DamFeTimeSeriesMeta
  cellCount: number
  steps: number
  /** steps × cellCount bytes, step-major: step t, cell i at t * cellCount + i. */
  data: Uint8Array
  /** Zero-copy view of one step's quantised von Mises (0..255). */
  stepData(step: number): Uint8Array
}

export interface DamFeData {
  dataset: DamFeDataset
  voxelSizeM: number
  cellCount: number
  nodeCount: number
  stressMinMPa: number
  stressMaxMPa: number
  maxDisplacementM: number
  surface: DamFeSurfaceMesh
  /** Full internal element table; present for the 2 m solid, null for the 1 m shell. */
  solidField: DamFeSolidField | null
  /** Full-edge wire table; present for the 2 m solid, null when the surface quad edges are used. */
  wireEdges: DamFeWireEdges | null
  /** Time-series metadata for the 2 m solid, null on the 1 m shell or when absent. */
  timeSeriesMeta: DamFeTimeSeriesMeta | null
}

export interface DamFeLoadOptions {
  /** Which dataset to load; defaults to the 1 m surface shell. */
  dataset?: DamFeDataset
  signal?: AbortSignal
  /** `fraction` 0..1 and a short stage label for the loading UI. */
  onProgress?: (fraction: number, stage: string) => void
  /** Vite base URL, e.g. `/` or `/demo/`. */
  baseUrl?: string
}

export interface DamFeLayerHandle {
  group: THREE.Group
  mesh: THREE.Mesh
  /** Line overlay for the wireframe view; built on first use, otherwise null. */
  readonly wireframe: THREE.LineSegments | null
  readonly dataset: DamFeDataset
  readonly voxelSizeM: number
  readonly cellCount: number
  readonly nodeCount: number
  readonly stressMinMPa: number
  readonly stressMaxMPa: number
  readonly maxDisplacementM: number
  readonly faceCount: number
  readonly vertexCount: number
  /** Full internal element data for the 2 m solid (null on the 1 m shell). */
  readonly solidField: DamFeSolidField | null
  /**
   * Full 2 m unique-edge table (outer + interior), kept in memory for future
   * section cuts; null on the 1 m shell. Not drawn by the wireframe view.
   */
  readonly wireEdges: DamFeWireEdges | null
  /** Number of exterior quad edges the wireframe view draws (4 per exposed face). */
  readonly wireEdgeCount: number
  /** Section cut needs the full internal element field (2 m solid only). */
  readonly cutSupported: boolean
  /** Whether the cut plane is currently clipping the layer. */
  readonly cutActive: boolean
  setView(view: DamFeViewMode): void
  /**
   * Section cut: clips the solid (surface/wireframe/occluder) against a local
   * plane and closes the cross-section with a stencil-capped plane coloured
   * from the internal element stress field. Ignored on the 1 m shell.
   */
  setCut(cut: DamFeCutState): void
  /** `enabled=false` resets the mesh to its undeformed position. */
  setDeform(enabled: boolean, scale: number): void
  /** Current applied factor (0 when undeformed or switched off). */
  readonly deformFactor: number
  /**
   * Swap the displayed von Mises field of the 2 m solid to one time step's
   * quantised cell values (0..255 over the fixed stress range). Updates the
   * exterior surface / wireframe `aStress` attribute and the section-cut cap
   * field; pass `null` to restore the static dataset. Ignored on the 1 m shell.
   */
  setStressQuantized(cellStressQ: Uint8Array | null): void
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

function feAssetUrl(baseUrl: string, baseDir: string, file: string): string {
  const prefix = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return `${prefix}${baseDir}${file}`
}

async function fetchDamFeAsset(
  baseUrl: string,
  baseDir: string,
  file: string,
  signal: AbortSignal | undefined,
  onDone: () => void,
  label = '体素数据'
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(feAssetUrl(baseUrl, baseDir, file), { signal })
  } catch (error) {
    if (isAbortError(error)) { throw error }
    const reason = error instanceof Error ? error.message : '网络错误'
    throw new Error(`${label} ${file} 读取失败（${reason}）`)
  }
  if (!response.ok) {
    throw new Error(`${label} ${file} 读取失败（HTTP ${response.status}）`)
  }
  const contentType = response.headers.get('content-type') ?? ''
  // Dev servers (Vite's history fallback) answer a missing file with index.html and 200.
  if (contentType.includes('text/html')) {
    throw new Error(`${label} ${file} 读取失败（文件缺失或路径不可访问）`)
  }
  return response
}

async function fetchDamFeBuffer(
  baseUrl: string,
  baseDir: string,
  file: string,
  signal: AbortSignal | undefined,
  onDone: () => void,
  label = '体素数据'
): Promise<ArrayBuffer> {
  const response = await fetchDamFeAsset(baseUrl, baseDir, file, signal, () => {}, label)
  let buffer: ArrayBuffer
  try {
    buffer = await response.arrayBuffer()
  } catch (error) {
    if (isAbortError(error)) { throw error }
    throw new Error(`${label} ${file} 读取中断（${error instanceof Error ? error.message : '网络错误'}）`)
  }
  onDone()
  return buffer
}

async function fetchDamFeFile(
  baseUrl: string,
  key: DamFeFileKey,
  signal: AbortSignal | undefined,
  onDone: () => void
): Promise<ArrayBuffer> {
  return fetchDamFeBuffer(baseUrl, DAM_FE_BASE_DIR, DAM_FE_FILES[key], signal, onDone)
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

  const size: [number, number, number] = [maxX + 1, maxY + 1, maxZ + 1]
  return {
    faceCount: faceTotal,
    vertexCount: vertexTotal,
    size,
    center: [size[0] / 2, size[1] / 2, size[2] / 2],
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
    dataset: 'shell1m',
    voxelSizeM: DAM_FE_DATASETS.shell1m.voxelSizeM,
    cellCount,
    nodeCount,
    stressMinMPa,
    stressMaxMPa,
    maxDisplacementM,
    surface,
    solidField: null,
    wireEdges: null,
    timeSeriesMeta: null
  }
}

// ---------------------------------------------------------------------------
// 2 m solid fill: render mesh from dam_render_2m.bin (non-indexed exterior quads)
// ---------------------------------------------------------------------------

interface DamFeSolid2mMeta {
  counts?: { cells?: number; nodes?: number }
  exposed_faces?: number
  simulation?: {
    von_mises_min_MPa?: number
    von_mises_max_MPa?: number
    displacement_max_m?: number
  }
  three_js_alignment?: { local_data_bbox_max?: number[] }
  wire?: {
    edges?: number
    lattice_dims?: number[]
    files?: {
      vm?: { vm_min_Pa?: number; vm_max_Pa?: number }
      disp?: { DISP_SCALE_m?: number }
    }
  }
  time_series?: {
    steps?: number
    cell_count?: number
    file?: string
    times?: unknown
    labels?: unknown
    water_level_m?: unknown
    stress_factors?: unknown
    default_interval_ms?: number
    synthetic?: boolean
    description?: string
  }
}

/** Validate the embedded `time_series` metadata block; null when unusable. */
function parseDamFeTimeSeriesMeta(raw: unknown, cellCount: number): DamFeTimeSeriesMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const source = raw as NonNullable<DamFeSolid2mMeta['time_series']>
  const steps = source.steps
  if (typeof steps !== 'number' || !Number.isInteger(steps) || steps <= 0) return null
  const times = Array.isArray(source.times) ? source.times : null
  if (!times || times.length < steps || !times.slice(0, steps).every((item) => typeof item === 'string')) return null
  const water = Array.isArray(source.water_level_m) ? source.water_level_m : null
  if (
    !water ||
    water.length < steps ||
    !water.slice(0, steps).every((item) => typeof item === 'number' && Number.isFinite(item))
  ) {
    return null
  }
  const labelsRaw = Array.isArray(source.labels) ? source.labels : null
  const labels =
    labelsRaw && labelsRaw.length >= steps && labelsRaw.slice(0, steps).every((item) => typeof item === 'string')
      ? (labelsRaw.slice(0, steps) as string[])
      : (times.slice(0, steps) as string[])
  const factors = Array.isArray(source.stress_factors)
    ? source.stress_factors
        .slice(0, steps)
        .filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
    : []
  const metaCellCount =
    typeof source.cell_count === 'number' && Number.isInteger(source.cell_count) && source.cell_count > 0
      ? source.cell_count
      : cellCount
  const intervalMs =
    typeof source.default_interval_ms === 'number' &&
    Number.isFinite(source.default_interval_ms) &&
    source.default_interval_ms > 0
      ? source.default_interval_ms
      : 500
  const file =
    typeof source.file === 'string' && source.file.length > 0 ? source.file : DAM_FE_SOLID_2M_FILES.timeSeries
  return {
    steps,
    cellCount: metaCellCount,
    file,
    times: times.slice(0, steps) as string[],
    labels,
    waterLevelM: water.slice(0, steps) as number[],
    stressFactors: factors,
    intervalMs,
    synthetic: source.synthetic !== false,
    description:
      typeof source.description === 'string'
        ? source.description
        : '合成演示时间序列（非真实有限元演算结果）'
  }
}

const SOLID_2M_FLOATS_PER_FACE = 4 * 7
const SOLID_2M_BYTES_PER_FACE = SOLID_2M_FLOATS_PER_FACE * 4

/**
 * Build a non-indexed triangle surface from the 2 m exterior quads.
 * Each face is 4 corners × 7 interleaved floats `[px,py,pz, dx,dy,dz, vmPa]`
 * (CCW seen from outside); every quad becomes two triangles (0,1,2 / 0,2,3)
 * with six unshared vertices so three computes flat face normals.
 */
export function buildDamFeSolid2mSurface(
  renderFloats: Float32Array,
  stressRangeMPa?: readonly [number, number]
): {
  surface: DamFeSurfaceMesh
  stressMinMPa: number
  stressMaxMPa: number
  maxDisplacementM: number
} {
  if (renderFloats.length === 0 || renderFloats.length % SOLID_2M_FLOATS_PER_FACE !== 0) {
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.render} 大小异常（${renderFloats.length * 4} 字节）`)
  }
  const faceCount = renderFloats.length / SOLID_2M_FLOATS_PER_FACE
  const vertexCount = faceCount * 6
  const positions = new Float32Array(vertexCount * 3)
  const displacements = new Float32Array(vertexCount * 3)
  const stressMPa = new Float32Array(vertexCount)
  const triangleCorner = [0, 1, 2, 0, 2, 3] as const

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  let maxDisplacementM = 0
  let stressMinMPa = Infinity
  let stressMaxMPa = -Infinity

  for (let f = 0; f < faceCount; f++) {
    const base = f * SOLID_2M_FLOATS_PER_FACE
    // Validate every corner of the quad; displacement and stress are per-element,
    // so the first corner's values stand for the whole face.
    for (let c = 0; c < 4; c++) {
      const p = base + c * 7
      const px = renderFloats[p]
      const py = renderFloats[p + 1]
      const pz = renderFloats[p + 2]
      const cx = renderFloats[p + 3]
      const cy = renderFloats[p + 4]
      const cz = renderFloats[p + 5]
      const vm = renderFloats[p + 6]
      if (
        !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) ||
        !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz) ||
        !Number.isFinite(vm) || vm < 0
      ) {
        throw new Error(`数据损坏：第 ${f} 个外露面的顶点数据无效`)
      }
      if (px < minX) minX = px
      if (py < minY) minY = py
      if (pz < minZ) minZ = pz
      if (px > maxX) maxX = px
      if (py > maxY) maxY = py
      if (pz > maxZ) maxZ = pz
      if (c === 0) {
        const magnitude = Math.sqrt(cx * cx + cy * cy + cz * cz)
        if (magnitude > maxDisplacementM) maxDisplacementM = magnitude
        const mpa = vm / 1e6
        if (mpa < stressMinMPa) stressMinMPa = mpa
        if (mpa > stressMaxMPa) stressMaxMPa = mpa
      }
    }

    for (let t = 0; t < 6; t++) {
      const src = base + triangleCorner[t] * 7
      const v = f * 6 + t
      const p3 = v * 3
      positions[p3] = renderFloats[src]
      positions[p3 + 1] = renderFloats[src + 1]
      positions[p3 + 2] = renderFloats[src + 2]
      displacements[p3] = renderFloats[src + 3]
      displacements[p3 + 1] = renderFloats[src + 4]
      displacements[p3 + 2] = renderFloats[src + 5]
      stressMPa[v] = renderFloats[src + 6] / 1e6
    }
  }

  if (!Number.isFinite(stressMinMPa) || !Number.isFinite(stressMaxMPa)) {
    throw new Error('数据损坏：无法读取 von Mises 应力范围')
  }
  // Prefer the full-field range from meta when it is valid, so the shader
  // normalisation matches the legend exactly.
  const rangeMin =
    stressRangeMPa && Number.isFinite(stressRangeMPa[0]) && stressRangeMPa[0] <= stressMinMPa
      ? stressRangeMPa[0]
      : stressMinMPa
  const rangeMax =
    stressRangeMPa && Number.isFinite(stressRangeMPa[1]) && stressRangeMPa[1] >= stressMaxMPa
      ? stressRangeMPa[1]
      : stressMaxMPa
  const span = rangeMax - rangeMin
  const stressT = new Float32Array(vertexCount)
  if (span > 0) {
    for (let v = 0; v < vertexCount; v++) stressT[v] = clamp01((stressMPa[v] - rangeMin) / span)
  }

  const size: [number, number, number] = [maxX - minX, maxY - minY, maxZ - minZ]
  return {
    surface: {
      faceCount,
      vertexCount,
      size,
      center: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
      positions,
      displacements,
      stressT,
      indices: null
    },
    stressMinMPa: rangeMin,
    stressMaxMPa: rangeMax,
    maxDisplacementM
  }
}

interface DamFeSolidFieldBuild {
  field: DamFeSolidField
  maxDisplacementM: number
}

/**
 * Decode the complete internal element table: cell lattice indices, per-cell
 * quantised von Mises and per-cell displacement. This is what a future section
 * cut consumes; the wireframe and surface views share the same stress range.
 */
export function buildDamFeSolidField(
  cells: Uint16Array,
  vonMisesPa: Float32Array,
  cellDispRaw: Int16Array,
  stressRangeMPa: readonly [number, number],
  dispScaleM: number,
  voxelSizeM: number
): DamFeSolidFieldBuild {
  const cellCount = cells.length / 3
  if (cellCount <= 0) throw new Error('体素数据为空')
  if (vonMisesPa.length !== cellCount) {
    throw new Error(
      `数据条数不一致：单元 ${cellCount} 个，但 von Mises 应力有 ${vonMisesPa.length} 条`
    )
  }
  if (cellDispRaw.length !== cellCount * 3) {
    throw new Error(
      `数据条数不一致：单元 ${cellCount} 个，但单元位移有 ${cellDispRaw.length / 3} 条`
    )
  }

  const rangeMin = stressRangeMPa[0]
  const rangeMax = stressRangeMPa[1]
  const span = rangeMax - rangeMin
  const cellStressQ = new Uint8Array(cellCount)
  let maxDisplacementM = 0
  for (let i = 0; i < cellCount; i++) {
    const mpa = vonMisesPa[i] / 1e6
    if (!Number.isFinite(mpa) || mpa < 0) {
      throw new Error(`数据损坏：第 ${i} 个单元的 von Mises 应力无效（${vonMisesPa[i]}）`)
    }
    const t = span > 0 ? clamp01((mpa - rangeMin) / span) : 0
    cellStressQ[i] = Math.round(t * 255)
    const d = i * 3
    const dx = (cellDispRaw[d] / 32767) * dispScaleM
    const dy = (cellDispRaw[d + 1] / 32767) * dispScaleM
    const dz = (cellDispRaw[d + 2] / 32767) * dispScaleM
    const magnitude = Math.sqrt(dx * dx + dy * dy + dz * dz)
    if (magnitude > maxDisplacementM) maxDisplacementM = magnitude
  }

  const field: DamFeSolidField = {
    cellCount,
    voxelSizeM,
    cells,
    cellStressQ,
    cellDispRaw,
    cellDispScaleM: dispScaleM,
    stressMinMPa: rangeMin,
    stressMaxMPa: rangeMax,
    maxDisplacementM,
    getCellStressMPa(index: number): number {
      if (index < 0 || index >= cellCount) throw new RangeError(`单元下标 ${index} 超出范围`)
      return rangeMin + (cellStressQ[index] / 255) * span
    },
    getCellStressT(index: number): number {
      if (index < 0 || index >= cellCount) throw new RangeError(`单元下标 ${index} 超出范围`)
      return cellStressQ[index] / 255
    },
    getCellDisplacement(index: number, target?: [number, number, number]): [number, number, number] {
      if (index < 0 || index >= cellCount) throw new RangeError(`单元下标 ${index} 超出范围`)
      const out = target ?? [0, 0, 0]
      const d = index * 3
      out[0] = (cellDispRaw[d] / 32767) * dispScaleM
      out[1] = (cellDispRaw[d + 1] / 32767) * dispScaleM
      out[2] = (cellDispRaw[d + 2] / 32767) * dispScaleM
      return out
    }
  }
  return { field, maxDisplacementM }
}

/**
 * Pack the complete unique-edge table for instanced line rendering: one int16
 * displacement triplet + quantised stress per edge (see DamFeWireEdges).
 */
export function buildDamFeWireEdges(
  idsBuffer: ArrayBuffer,
  vmBuffer: ArrayBuffer,
  dispBuffer: ArrayBuffer,
  options: { dispScaleM?: number; stressMinPa?: number; stressMaxPa?: number; lattice?: { X1: number; Y1: number; Z1: number } } = {}
): DamFeWireEdges {
  if (idsBuffer.byteLength === 0 || idsBuffer.byteLength % 4 !== 0) {
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.wireIds} 大小异常（${idsBuffer.byteLength} 字节）`)
  }
  const edgeCount = idsBuffer.byteLength / 4
  if (vmBuffer.byteLength !== edgeCount) {
    throw new Error(
      `体素数据 ${DAM_FE_SOLID_2M_FILES.wireVm} 大小异常（${vmBuffer.byteLength} 字节，应为 ${edgeCount}）`
    )
  }
  if (dispBuffer.byteLength !== edgeCount * 3 * 2) {
    throw new Error(
      `体素数据 ${DAM_FE_SOLID_2M_FILES.wireDisp} 大小异常（${dispBuffer.byteLength} 字节，应为 ${edgeCount * 6}）`
    )
  }
  const ids = new Uint32Array(idsBuffer)
  const vmQ = new Uint8Array(vmBuffer)
  const dispRaw = new Int16Array(dispBuffer)
  const dispAndStress = new Int16Array(edgeCount * 4)
  for (let e = 0; e < edgeCount; e++) {
    if ((ids[e] >>> 24) > 2) {
      throw new Error(`数据损坏：第 ${e} 条边线的轴向编码无效（${ids[e]}）`)
    }
    const src = e * 3
    const dst = e * 4
    dispAndStress[dst] = dispRaw[src]
    dispAndStress[dst + 1] = dispRaw[src + 1]
    dispAndStress[dst + 2] = dispRaw[src + 2]
    // Normalised snorm16 on the GPU; q in 0..255 → 0..32640 stays positive.
    dispAndStress[dst + 3] = vmQ[e] * 128
  }

  const lattice = options.lattice ?? DAM_FE_SOLID_2M_WIRE_LATTICE
  const dispScaleM =
    typeof options.dispScaleM === 'number' && Number.isFinite(options.dispScaleM) && options.dispScaleM > 0
      ? options.dispScaleM
      : DAM_FE_SOLID_2M_DISP_SCALE_M
  const stressMinPa =
    typeof options.stressMinPa === 'number' && Number.isFinite(options.stressMinPa)
      ? options.stressMinPa
      : DAM_FE_SOLID_2M_WIRE_VM_RANGE_PA[0]
  const stressMaxPa =
    typeof options.stressMaxPa === 'number' && Number.isFinite(options.stressMaxPa)
      ? options.stressMaxPa
      : DAM_FE_SOLID_2M_WIRE_VM_RANGE_PA[1]
  return {
    edgeCount,
    ids,
    dispAndStress,
    dispScaleM,
    stressMinPa,
    stressMaxPa,
    lattice: { X1: lattice.X1, Y1: lattice.Y1, Z1: lattice.Z1 }
  }
}

const SOLID_2M_DOWNLOAD_COUNT = 8

/**
 * Fetch the 2 m solid dataset: exterior render quads (for the shaded view),
 * the complete internal element table (cells + stress + displacement, kept for
 * a future section cut) and the full unique-edge wire table (outer + interior).
 */
export async function loadDamFeSolid2mData(options: DamFeLoadOptions = {}): Promise<DamFeData> {
  const { signal, onProgress, baseUrl = import.meta.env.BASE_URL ?? '/' } = options
  const dir = DAM_FE_DATASETS.solid2m.baseDir
  let done = 0
  const report = (fraction: number, stage: string) => onProgress?.(fraction, stage)
  report(0, '读取 2m 实体数据…')

  const total = SOLID_2M_DOWNLOAD_COUNT
  const onDone = () => {
    done += 1
    report(0.05 + (done / total) * 0.8, `读取 2m 实体数据 ${done}/${total}…`)
  }

  const [metaResponse, renderBuffer, cellsBuffer, vonMisesBuffer, cellDispBuffer, wireIdsBuffer, wireVmBuffer, wireDispBuffer] =
    await Promise.all([
      fetchDamFeAsset(baseUrl, dir, DAM_FE_SOLID_2M_FILES.meta, signal, () => {}, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.render, signal, onDone, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.cells, signal, onDone, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.vonMises, signal, onDone, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.cellDisp, signal, onDone, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.wireIds, signal, onDone, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.wireVm, signal, onDone, '体素数据'),
      fetchDamFeBuffer(baseUrl, dir, DAM_FE_SOLID_2M_FILES.wireDisp, signal, onDone, '体素数据')
    ])
  let meta: DamFeSolid2mMeta
  try {
    meta = (await metaResponse.json()) as DamFeSolid2mMeta
  } catch (error) {
    if (isAbortError(error)) { throw error }
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.meta} 解析失败（${error instanceof Error ? error.message : 'JSON 无效'}）`)
  }
  onDone()

  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')
  report(0.88, '解析 2m 实体网格…')
  await nextFrame()
  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')

  if (renderBuffer.byteLength === 0 || renderBuffer.byteLength % SOLID_2M_BYTES_PER_FACE !== 0) {
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.render} 大小异常（${renderBuffer.byteLength} 字节）`)
  }
  const renderFloats = new Float32Array(renderBuffer)
  const renderFaces = renderFloats.length / SOLID_2M_FLOATS_PER_FACE
  const metaFaces = meta.exposed_faces
  if (typeof metaFaces === 'number' && Number.isFinite(metaFaces) && metaFaces > 0 && metaFaces !== renderFaces) {
    console.warn(`[dam-fe] 2m 外露面数不一致：meta ${metaFaces}，渲染文件 ${renderFaces}，以文件为准`)
  }

  const sim = meta.simulation ?? {}
  const stressRangeMPa: [number, number] | undefined =
    typeof sim.von_mises_min_MPa === 'number' &&
    typeof sim.von_mises_max_MPa === 'number' &&
    Number.isFinite(sim.von_mises_min_MPa) &&
    Number.isFinite(sim.von_mises_max_MPa) &&
    sim.von_mises_max_MPa > sim.von_mises_min_MPa
      ? [sim.von_mises_min_MPa, sim.von_mises_max_MPa]
      : undefined

  const surfaceBuild = buildDamFeSolid2mSurface(renderFloats, stressRangeMPa)
  const { surface, stressMinMPa, stressMaxMPa } = surfaceBuild

  if (cellsBuffer.byteLength === 0 || cellsBuffer.byteLength % 6 !== 0) {
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.cells} 大小异常（${cellsBuffer.byteLength} 字节）`)
  }
  if (vonMisesBuffer.byteLength === 0 || vonMisesBuffer.byteLength % 4 !== 0) {
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.vonMises} 大小异常（${vonMisesBuffer.byteLength} 字节）`)
  }
  if (cellDispBuffer.byteLength === 0 || cellDispBuffer.byteLength % 6 !== 0) {
    throw new Error(`体素数据 ${DAM_FE_SOLID_2M_FILES.cellDisp} 大小异常（${cellDispBuffer.byteLength} 字节）`)
  }
  const cells = new Uint16Array(cellsBuffer)
  const vonMisesPa = new Float32Array(vonMisesBuffer)
  const cellDispRaw = new Int16Array(cellDispBuffer)
  const cellCount = cells.length / 3
  const metaCells = meta.counts?.cells
  if (typeof metaCells === 'number' && metaCells > 0 && metaCells !== cellCount) {
    console.warn(`[dam-fe] 2m 单元数不一致：meta ${metaCells}，cells 文件 ${cellCount}，以文件为准`)
  }

  const { field: solidField, maxDisplacementM: cellMaxDisplacementM } = buildDamFeSolidField(
    cells,
    vonMisesPa,
    cellDispRaw,
    [stressMinMPa, stressMaxMPa],
    DAM_FE_SOLID_2M_DISP_SCALE_M,
    DAM_FE_DATASETS.solid2m.voxelSizeM
  )

  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')
  report(0.94, '整理 2m 全部边线…')
  await nextFrame()
  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')

  const metaWire = meta.wire
  const wireLattice =
    Array.isArray(metaWire?.lattice_dims) &&
    metaWire.lattice_dims.length === 3 &&
    metaWire.lattice_dims.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
      ? { X1: metaWire.lattice_dims[0], Y1: metaWire.lattice_dims[1], Z1: metaWire.lattice_dims[2] }
      : DAM_FE_SOLID_2M_WIRE_LATTICE
  const wireEdges = buildDamFeWireEdges(wireIdsBuffer, wireVmBuffer, wireDispBuffer, {
    dispScaleM: metaWire?.files?.disp?.DISP_SCALE_m,
    stressMinPa: metaWire?.files?.vm?.vm_min_Pa,
    stressMaxPa: metaWire?.files?.vm?.vm_max_Pa,
    lattice: wireLattice
  })
  if (
    typeof metaWire?.edges === 'number' &&
    Number.isFinite(metaWire.edges) &&
    metaWire.edges > 0 &&
    metaWire.edges !== wireEdges.edgeCount
  ) {
    console.warn(`[dam-fe] 2m 边线数不一致：meta ${metaWire.edges}，边线文件 ${wireEdges.edgeCount}，以文件为准`)
  }

  const nodeCount =
    typeof meta.counts?.nodes === 'number' && meta.counts.nodes > 0 ? meta.counts.nodes : 0
  const maxDisplacementM = Math.max(surfaceBuild.maxDisplacementM, cellMaxDisplacementM)
  const timeSeriesMeta = parseDamFeTimeSeriesMeta(meta.time_series, cellCount)
  if (!timeSeriesMeta) {
    console.warn('[dam-fe] 2m 实体元数据缺少有效的 time_series 段，时间序列动画不可用')
  } else if (timeSeriesMeta.cellCount !== cellCount) {
    console.warn(
      `[dam-fe] 时间序列单元数不一致：meta ${timeSeriesMeta.cellCount}，2m 实体 ${cellCount}`
    )
  }

  report(0.99, '2m 实体网格就绪')
  return {
    dataset: 'solid2m',
    voxelSizeM: DAM_FE_DATASETS.solid2m.voxelSizeM,
    cellCount,
    nodeCount,
    stressMinMPa,
    stressMaxMPa,
    maxDisplacementM,
    surface,
    solidField,
    wireEdges,
    timeSeriesMeta
  }
}

export interface DamFeTimeSeriesLoadOptions {
  /** Vite base URL, e.g. `/` or `/demo/`. */
  baseUrl?: string
  signal?: AbortSignal
  /** Bytes received share 0..1 and a short stage label. */
  onProgress?: (fraction: number, stage: string) => void
}

/**
 * Fetch the 2 m stress time series on first use. The file is step-major Uint8
 * (24 × 2,012,348 bytes ≈ 46 MB) quantised over the same fixed von Mises range
 * as the static surface, so the colour ramp and legend stay comparable across
 * steps. Only the bytes are downloaded here; the static dataset load is not
 * delayed by this file.
 */
export async function loadDamFeStressTimeSeries(
  meta: DamFeTimeSeriesMeta,
  expectedCellCount: number,
  options: DamFeTimeSeriesLoadOptions = {}
): Promise<DamFeStressTimeSeries> {
  const { signal, onProgress, baseUrl = import.meta.env.BASE_URL ?? '/' } = options
  const cellCount = expectedCellCount
  if (!Number.isInteger(meta.steps) || meta.steps <= 0) {
    throw new Error('时间序列元数据无效（步数）')
  }
  if (!Number.isInteger(cellCount) || cellCount <= 0) {
    throw new Error('时间序列加载失败：2m 实体数据尚未就绪')
  }
  if (meta.cellCount > 0 && meta.cellCount !== cellCount) {
    throw new Error(`时间序列单元数与 2m 实体不一致（${meta.cellCount} / ${cellCount}）`)
  }
  const expectedBytes = meta.steps * cellCount
  const file = meta.file || DAM_FE_SOLID_2M_FILES.timeSeries
  const dir = DAM_FE_DATASETS.solid2m.baseDir
  onProgress?.(0, '读取时间序列…')
  const response = await fetchDamFeAsset(baseUrl, dir, file, signal, () => {}, '时间序列数据')
  let data: Uint8Array
  if (response.body) {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    const totalHeader = Number(response.headers.get('content-length'))
    const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : expectedBytes
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        chunks.push(value)
        received += value.byteLength
        onProgress?.(
          Math.min(received / Math.max(total, 1), 0.99),
          `读取时间序列 ${(received / 1048576).toFixed(1)} / ${(expectedBytes / 1048576).toFixed(1)} MB…`
        )
      }
    } catch (error) {
      if (isAbortError(error)) throw error
      throw new Error(`时间序列数据 ${file} 读取中断（${error instanceof Error ? error.message : '网络错误'}）`)
    }
    if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')
    if (received !== expectedBytes) {
      throw new Error(
        `时间序列数据 ${file} 大小异常（${received} 字节，应为 ${expectedBytes} 字节：${meta.steps} 步 × ${cellCount} 单元）`
      )
    }
    data = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) {
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
  } else {
    let buffer: ArrayBuffer
    try {
      buffer = await response.arrayBuffer()
    } catch (error) {
      if (isAbortError(error)) throw error
      throw new Error(`时间序列数据 ${file} 读取中断（${error instanceof Error ? error.message : '网络错误'}）`)
    }
    if (buffer.byteLength !== expectedBytes) {
      throw new Error(
        `时间序列数据 ${file} 大小异常（${buffer.byteLength} 字节，应为 ${expectedBytes} 字节：${meta.steps} 步 × ${cellCount} 单元）`
      )
    }
    data = new Uint8Array(buffer)
  }
  if (signal?.aborted) throw new DOMException('加载已取消', 'AbortError')
  onProgress?.(1, '时间序列就绪')
  return {
    meta,
    cellCount,
    steps: meta.steps,
    data,
    stepData(step: number): Uint8Array {
      const s = Math.max(0, Math.min(meta.steps - 1, Math.trunc(step)))
      return data.subarray(s * cellCount, (s + 1) * cellCount)
    }
  }
}

/** Load whichever FE dataset is requested (defaults to the 1 m surface shell). */
export async function loadDamFeDataset(
  dataset: DamFeDataset,
  options: DamFeLoadOptions = {}
): Promise<DamFeData> {
  if (dataset === 'solid2m') return loadDamFeSolid2mData(options)
  return loadDamFeData(options)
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
 * Build the 3D lookup textures for section-cut caps (one texel per 2 m element):
 *   field.R = quantised element von Mises (cellStressQ, 0..255 → 0..1),
 *   field.G/B/A = element mean displacement x/y/z, each mapped over
 *     ±cellDispScaleM (0.5 = zero so empty texels do not shift the inverse),
 *   occupancy.R = 255 for a solid element, 0 for empty space (RGBA8: an R8
 *     3D texture sampled as 0 in the WebGPU renderer).
 * Nearest filtering keeps each element a flat colour, matching the per-element
 * colours of the exterior surface. The displacement channels convert a deformed
 * cut point back to its undeformed element before reading stress; the occupancy
 * texture closes thin cracks of the non-watertight deformed skin for the cap.
 */
export function buildDamFeCutField(
  field: DamFeSolidField,
  dims: readonly [number, number, number]
): { fieldTexture: THREE.Data3DTexture; occupancyTexture: THREE.Data3DTexture } {
  const [dimX, dimY, dimZ] = dims
  const texelCount = dimX * dimY * dimZ
  const data = new Uint8Array(texelCount * 4)
  const occupancy = new Uint8Array(texelCount * 4)
  // Neutral displacement (0.5 → 0 m) in empty texels.
  for (let i = 1; i < data.length; i += 4) {
    data[i] = 128
    data[i + 1] = 128
    data[i + 2] = 128
  }
  const cells = field.cells
  const stressQ = field.cellStressQ
  const dispRaw = field.cellDispRaw
  const count = field.cellCount
  const encode = (raw: number) => {
    const q = Math.round((raw / 32767) * 127.5 + 127.5)
    return q < 0 ? 0 : q > 255 ? 255 : q
  }
  for (let i = 0; i < count; i++) {
    const ix = cells[i * 3]
    const iy = cells[i * 3 + 1]
    const iz = cells[i * 3 + 2]
    if (ix >= dimX || iy >= dimY || iz >= dimZ) continue
    const texel = (iz * dimY + iy) * dimX + ix
    occupancy[texel * 4] = 255
    const o = texel * 4
    data[o] = stressQ[i]
    data[o + 1] = encode(dispRaw[i * 3])
    data[o + 2] = encode(dispRaw[i * 3 + 1])
    data[o + 3] = encode(dispRaw[i * 3 + 2])
  }
  const fieldTexture = new THREE.Data3DTexture(data, dimX, dimY, dimZ)
  fieldTexture.name = 'dam-fe-cut-field'
  fieldTexture.format = THREE.RGBAFormat
  fieldTexture.type = THREE.UnsignedByteType
  fieldTexture.minFilter = THREE.NearestFilter
  fieldTexture.magFilter = THREE.NearestFilter
  fieldTexture.wrapS = THREE.ClampToEdgeWrapping
  fieldTexture.wrapT = THREE.ClampToEdgeWrapping
  fieldTexture.wrapR = THREE.ClampToEdgeWrapping
  fieldTexture.unpackAlignment = 1
  fieldTexture.needsUpdate = true

  const occupancyTexture = new THREE.Data3DTexture(occupancy, dimX, dimY, dimZ)
  occupancyTexture.name = 'dam-fe-cut-occupancy'
  occupancyTexture.format = THREE.RGBAFormat
  occupancyTexture.type = THREE.UnsignedByteType
  occupancyTexture.minFilter = THREE.NearestFilter
  occupancyTexture.magFilter = THREE.NearestFilter
  occupancyTexture.wrapS = THREE.ClampToEdgeWrapping
  occupancyTexture.wrapT = THREE.ClampToEdgeWrapping
  occupancyTexture.wrapR = THREE.ClampToEdgeWrapping
  occupancyTexture.unpackAlignment = 1
  occupancyTexture.needsUpdate = true
  return { fieldTexture, occupancyTexture }
}

/**
 * Merged exposed-face mesh of every 1 m element. One draw call; the stress ramp
 * and plain colour are selected by a uniform, and the deformation exaggeration
 * is a uniform that displaces vertices in the shader (the group carries the
 * glTF alignment).
 *
 * Wireframe view: both datasets share the surface position/aDisp/aStress
 * buffers through a quad-edge index (8 indices per face, no triangle diagonal;
 * allocated only the first time wireframe is selected). The 2 m solid also
 * draws a depth-only exterior occluder so far-side and internal lattice edges
 * cannot show through the gaps between front-surface lines; its full 6.2M
 * internal edge table stays in memory (data.wireEdges) for future section
 * cuts. The same deform uniform drives the lines and the stress ramp colours
 * each edge by its element's von Mises value, matching the stress cloud and
 * its legend.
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
  if (indices) {
    geometry.setIndex(new THREE.BufferAttribute(indices, 1))
    // No `normal` attribute on purpose for the indexed 1 m mesh: every face is
    // planar, so three's flat shading path derives the face normal from
    // screen-space derivatives.
  } else {
    // Non-indexed 2 m quads: unshared triangle vertices give flat face normals.
    geometry.computeVertexNormals()
  }

  const deformUniform = uniform(0)
  const stressMixUniform = uniform(1)

  // Section cut (2 m solid only). General plane equation in local Z-up
  // coordinates: keep N·P ≤ D. N points to the removed side, so the cap normal
  // is also N. The 1 m shell has no internal element field: cut stays inactive.
  const solidField = data.solidField
  const cutSupported = solidField !== null
  const voxelSizeM = data.voxelSizeM
  const cutDimX = Math.max(1, Math.round(surface.size[0] / voxelSizeM))
  const cutDimY = Math.max(1, Math.round(surface.size[1] / voxelSizeM))
  const cutDimZ = Math.max(1, Math.round(surface.size[2] / voxelSizeM))
  const cutOnUniform = uniform(0)
  const cutNormalUniform = uniform(new THREE.Vector3(1, 0, 0))
  const cutDistUniform = uniform(0)
  // 1 on the plane's two tangent axes, 0 on the normal axis.
  const cutAxisMaskUniform = uniform(new THREE.Vector3(0, 1, 1))

  /**
   * Clip mask for every object that belongs to the solid body (opaque surface,
   * wireframe, depth occluder, stencil prepass). The plane is evaluated on the
   * deformed local position passed in (a dedicated varying from
   * `positionGeometry + aDisp · deform`, so clipping and the cap plane always
   * share the same deformed-local frame regardless of positionNode plumbing).
   */
  const makeCutMask = (localPos: ShaderNode): ShaderNode | null => {
    if (!cutSupported) return null
    return cutOnUniform
      .lessThan(0.5)
      .or(cutNormalUniform.dot(localPos).lessThanEqual(cutDistUniform))
  }

  const material = new THREE.MeshStandardNodeMaterial({
    roughness: 0.8,
    metalness: 0.02,
    side: THREE.FrontSide
  })
  material.name = 'dam-fe-voxels'

  const aDisp: ShaderNode = attribute('aDisp', 'vec3')
  material.positionNode = positionLocal.add(aDisp.mul(deformUniform))
  // Deformed local position for the solid body, sampled in the fragment stage
  // for the cut test. Built from the raw attribute so it is independent of how
  // positionLocal is rebound by setupPosition.
  const solidLocalPos: ShaderNode = positionGeometry
    .add(aDisp.mul(deformUniform))
    .toVarying('vDamFeSolidLocal')

  // THREE.Color converts the sRGB hex to the linear working space, the same
  // value the instanced colour buffer carried before.
  const plainColor = new THREE.Color(DAM_FE_PLAIN_COLOR)
  const plainNode = vec3(plainColor.r, plainColor.g, plainColor.b)
  const aStress: ShaderNode = attribute('aStress', 'float')
  const stressNode = stressRampNode(aStress)
  material.colorNode = mix(plainNode, stressNode, stressMixUniform)
  {
    const cutMask = makeCutMask(solidLocalPos)
    if (cutMask) material.maskNode = cutMask
  }

  // Local bounds seeded with the largest exaggeration so frustum culling stays
  // valid while deformed.
  const [sx, sy, sz] = surface.size
  const halfDiag = Math.hypot(sx, sy, sz) * 0.5
  const deformReach = data.maxDisplacementM * DAM_FE_DEFORM_SCALE_MAX
  geometry.boundingSphere = new THREE.Sphere(
    new THREE.Vector3(surface.center[0], surface.center[1], surface.center[2]),
    halfDiag + deformReach + 1
  )

  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'DamFeSurface'
  mesh.frustumCulled = true
  mesh.castShadow = false
  mesh.receiveShadow = false

  group.add(mesh)

  const wireEdges = data.wireEdges
  let wireframeObject: THREE.LineSegments | null = null

  /**
   * Depth-only exterior occluder for the 2 m solid wireframe. The solid exposes
   * top, side and bottom faces; without occlusion the far side, underside and
   * interior lattice edges show through the gaps between front-surface lines
   * (at a distance the dense overlapping 1 px lines read as a solid coloured
   * shell). This pass writes only depth from the exterior surface, which is the
   * same geometry and deformation the wire lines use, so a small polygon
   * offset lets the visible skin's edges pass while everything behind is
   * hidden. The full 6.2M internal edge table stays in memory (data.wireEdges)
   * for future section cuts, which can reveal interior edges by disabling
   * this occluder.
   */
  let occluder: THREE.Mesh | null = null
  if (wireEdges) {
    const occluderMaterial = new THREE.MeshBasicNodeMaterial({
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide
    })
    occluderMaterial.name = 'dam-fe-surface-occluder'
    occluderMaterial.positionNode = positionLocal.add(aDisp.mul(deformUniform))
    occluderMaterial.polygonOffset = true
    occluderMaterial.polygonOffsetFactor = 1
    occluderMaterial.polygonOffsetUnits = 1
    {
      const cutMask = makeCutMask(solidLocalPos)
      if (cutMask) occluderMaterial.maskNode = cutMask
    }
    occluder = new THREE.Mesh(geometry, occluderMaterial)
    occluder.name = 'DamFeSurfaceOccluder'
    occluder.visible = false
    // Before the cut cap (renderOrder -2) so the cap can depth-test against
    // the occluder's front-surface depth.
    occluder.renderOrder = -3
    occluder.castShadow = false
    occluder.receiveShadow = false
    group.add(occluder)
  }

  // -------------------------------------------------------------------------
  // Section cut: stencil-capped cut plane sampled from the 3D element field
  // -------------------------------------------------------------------------

  let cutTexture: THREE.Data3DTexture | null = null
  let cutOccupancy: THREE.Data3DTexture | null = null
  /** CPU-side RGBA texels of `cutTexture` (R = quantised stress, GBA = displacement). */
  let cutFieldData: Uint8Array | null = null
  let capGeometry: THREE.BufferGeometry | null = null
  let capFillMesh: THREE.Mesh | null = null
  let capGridMesh: THREE.Mesh | null = null
  let capFillCrackMesh: THREE.Mesh | null = null
  let capGridCrackMesh: THREE.Mesh | null = null
  let prepassFront: THREE.Mesh | null = null
  let prepassBack: THREE.Mesh | null = null
  let cutActive = false
  let cutRequested = false
  let cutAxis: DamFeCutAxis = 'x'
  let cutPositionM = 0
  let cutFlipped = false

  /**
   * Stress (0..1), bounds and element occupancy under a cut-plane fragment.
   * The cut happens in deformed local space, so a point q on the cap is the
   * image of the undeformed point p = q − u(p)·factor; the field is smooth
   * (adjacent-element delta × 300 stays below 0.15), so a few fixed-point
   * rounds converge well inside one 2 m element.
   */
  const capFieldNodes = (): {
    stressT: ShaderNode
    inBounds: ShaderNode
    occupied: ShaderNode
  } => {
    if (!cutTexture || !cutOccupancy || !solidField) {
      throw new Error('dam-fe: cut field texture is not available')
    }
    const tex = cutTexture
    const occTex = cutOccupancy
    const dims = vec3(cutDimX, cutDimY, cutDimZ)
    const maxIdx = vec3(cutDimX - 1, cutDimY - 1, cutDimZ - 1)
    const sampleDisp = (p: ShaderNode): ShaderNode => {
      const idx = clamp(p.div(voxelSizeM).floor(), vec3(0, 0, 0), maxIdx)
      return texture3D(tex, idx.add(0.5).div(dims)).yzw
    }
    const q: ShaderNode = positionLocal
    // Kept side is N·p ≤ D: nudge toward it in the deformed frame so a plane
    // exactly on a cell boundary reads the kept-side element.
    const qKept = q.sub(cutNormalUniform.mul(0.002))
    let p: ShaderNode = qKept
    for (let round = 0; round < 3; round++) {
      const disp = sampleDisp(p)
        .mul(2)
        .sub(1)
        .mul(solidField.cellDispScaleM)
        .mul(deformUniform)
      p = qKept.sub(disp)
    }
    const pos = p.div(voxelSizeM)
    const inBounds = pos.x
      .greaterThanEqual(0)
      .and(pos.x.lessThan(cutDimX))
      .and(pos.y.greaterThanEqual(0))
      .and(pos.y.lessThan(cutDimY))
      .and(pos.z.greaterThanEqual(0))
      .and(pos.z.lessThan(cutDimZ))
    const idx = clamp(pos.floor(), vec3(0, 0, 0), maxIdx)
    const uvw = idx.add(0.5).div(dims)
    const stressT = texture3D(tex, uvw).r
    const occupied = texture3D(occTex, uvw).r.greaterThan(0.5)
    return { stressT, inBounds, occupied }
  }

  /** True when the camera stands on the removed side, where the cut face shows. */
  const makeCameraSeesCut = (): ShaderNode => {
    const camLocal = vec3(
      cameraPosition.x.sub(DAM_FE_ALIGNMENT.position[0]),
      cameraPosition.z.sub(DAM_FE_ALIGNMENT.position[2]).negate(),
      cameraPosition.y.sub(DAM_FE_ALIGNMENT.position[1])
    )
    return cutNormalUniform.dot(camLocal).greaterThan(cutDistUniform)
  }

  /** 2 m element grid on the cut plane, drawn as lines in wireframe view. */
  const makeCapGridMask = (inBounds: ShaderNode): ShaderNode => {
    const cell = positionLocal.div(voxelSizeM)
    const fw = max(fwidth(cell), vec3(1e-5, 1e-5, 1e-5))
    const fr = fract(cell)
    const edge = min(fr, vec3(1, 1, 1).sub(fr))
    // On the plane's normal axis positionLocal is constant (fwidth ≈ 0), so
    // push that axis far away from the line test.
    const keepOffNormal = vec3(1, 1, 1).sub(cutAxisMaskUniform).mul(1000)
    const dist = edge.div(fw).add(keepOffNormal)
    const line = min(dist.x, min(dist.y, dist.z)).lessThan(0.7)
    return inBounds.and(line)
  }

  const configureCapStencil = (mat: THREE.Material) => {
    // Draw only where the stencil count pass found solid material behind the
    // cut plane: stencil != 0, read-only.
    mat.stencilWrite = true
    mat.stencilFunc = THREE.NotEqualStencilFunc
    mat.stencilRef = 0
    mat.stencilFuncMask = 0xff
    mat.stencilWriteMask = 0x00
    mat.stencilFail = THREE.KeepStencilOp
    mat.stencilZFail = THREE.KeepStencilOp
    mat.stencilZPass = THREE.KeepStencilOp
  }

  /**
   * Crack filler: draws only where the stencil count is 0 (stencil Equal 0).
   * Per-element rigid deformation opens thin gaps in the exterior face mesh,
   * so the count is 0 on some pixels that still belong to the deformed solid's
   * cross-section; the 3D element occupancy check fills exactly those.
   */
  const configureCrackStencil = (mat: THREE.Material) => {
    mat.stencilWrite = true
    mat.stencilFunc = THREE.EqualStencilFunc
    mat.stencilRef = 0
    mat.stencilFuncMask = 0xff
    mat.stencilWriteMask = 0x00
    mat.stencilFail = THREE.KeepStencilOp
    mat.stencilZFail = THREE.KeepStencilOp
    mat.stencilZPass = THREE.KeepStencilOp
  }

  const createPrepass = (side: THREE.Side, op: THREE.StencilOp, name: string): THREE.Mesh => {
    const mat = new THREE.MeshBasicNodeMaterial({
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      side,
      stencilWrite: true,
      stencilFunc: THREE.AlwaysStencilFunc,
      stencilRef: 0,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0xff,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: op
    })
    mat.name = name
    mat.positionNode = positionLocal.add(aDisp.mul(deformUniform))
    // Only count when the camera is on the removed side of the plane (the cut
    // face is back-facing from the kept side), and only for kept-side solid.
    const cameraSeesCut = makeCameraSeesCut()
    const cutMask = makeCutMask(solidLocalPos)
    mat.maskNode = cutMask ? cameraSeesCut.and(cutMask) : cameraSeesCut
    const prepass = new THREE.Mesh(geometry, mat)
    prepass.name = `${name}-mesh`
    prepass.visible = false
    prepass.renderOrder = -4
    prepass.frustumCulled = true
    prepass.castShadow = false
    prepass.receiveShadow = false
    group.add(prepass)
    return prepass
  }

  if (cutSupported && solidField) {
    const cutField = buildDamFeCutField(solidField, [cutDimX, cutDimY, cutDimZ])
    cutTexture = cutField.fieldTexture
    cutOccupancy = cutField.occupancyTexture
    cutFieldData = cutTexture.image.data as Uint8Array

    // Stencil count: kept-side back faces +1, front faces −1 (depth off).
    // Non-zero where the kept body lies immediately behind the cut plane.
    prepassFront = createPrepass(THREE.FrontSide, THREE.DecrementWrapStencilOp, 'dam-fe-cut-stencil-front')
    prepassBack = createPrepass(THREE.BackSide, THREE.IncrementWrapStencilOp, 'dam-fe-cut-stencil-back')

    // Cap plane: four vertices in group-local coordinates, rewritten whenever
    // the axis/position/flip changes (the group transform is rigid).
    capGeometry = new THREE.BufferGeometry()
    capGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3))
    capGeometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(12), 3))
    capGeometry.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1))
    const capSphere = geometry.boundingSphere?.clone()
    if (capSphere) capGeometry.boundingSphere = capSphere

    const capFillMaterial = new THREE.MeshStandardNodeMaterial({
      roughness: 0.8,
      metalness: 0.02,
      side: THREE.DoubleSide
    })
    capFillMaterial.name = 'dam-fe-cut-cap'
    {
      const { stressT, inBounds } = capFieldNodes()
      capFillMaterial.colorNode = mix(plainNode, stressRampNode(stressT), stressMixUniform)
      capFillMaterial.maskNode = inBounds
    }
    configureCapStencil(capFillMaterial)
    capFillMaterial.polygonOffset = true
    capFillMaterial.polygonOffsetFactor = 1
    capFillMaterial.polygonOffsetUnits = 1
    capFillMesh = new THREE.Mesh(capGeometry, capFillMaterial)
    capFillMesh.name = 'DamFeCutCap'
    capFillMesh.visible = false
    capFillMesh.renderOrder = -2
    capFillMesh.frustumCulled = true
    capFillMesh.castShadow = false
    capFillMesh.receiveShadow = false
    group.add(capFillMesh)

    const capGridMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide })
    capGridMaterial.name = 'dam-fe-cut-grid'
    {
      const { stressT, inBounds } = capFieldNodes()
      capGridMaterial.colorNode = stressRampNode(stressT).mul(DAM_FE_WIREFRAME_BRIGHTNESS)
      capGridMaterial.maskNode = makeCapGridMask(inBounds)
    }
    configureCapStencil(capGridMaterial)
    capGridMaterial.polygonOffset = true
    capGridMaterial.polygonOffsetFactor = 1
    capGridMaterial.polygonOffsetUnits = 1
    capGridMesh = new THREE.Mesh(capGeometry, capGridMaterial)
    capGridMesh.name = 'DamFeCutGrid'
    capGridMesh.visible = false
    capGridMesh.renderOrder = -2
    capGridMesh.frustumCulled = true
    capGridMesh.castShadow = false
    capGridMesh.receiveShadow = false
    group.add(capGridMesh)

    // Crack fillers (stencil == 0 only) use the element occupancy texture so
    // per-element deformation gaps on the cut face stay closed.
    const makeCrackMask = (occupied: ShaderNode, inBounds: ShaderNode): ShaderNode =>
      makeCameraSeesCut().and(inBounds).and(occupied)

    const capFillCrackMaterial = new THREE.MeshStandardNodeMaterial({
      roughness: 0.8,
      metalness: 0.02,
      side: THREE.DoubleSide
    })
    capFillCrackMaterial.name = 'dam-fe-cut-cap-crack'
    {
      const { stressT, inBounds, occupied } = capFieldNodes()
      capFillCrackMaterial.colorNode = mix(plainNode, stressRampNode(stressT), stressMixUniform)
      capFillCrackMaterial.maskNode = makeCrackMask(occupied, inBounds)
    }
    configureCrackStencil(capFillCrackMaterial)
    capFillCrackMaterial.polygonOffset = true
    capFillCrackMaterial.polygonOffsetFactor = 1
    capFillCrackMaterial.polygonOffsetUnits = 1
    capFillCrackMesh = new THREE.Mesh(capGeometry, capFillCrackMaterial)
    capFillCrackMesh.name = 'DamFeCutCapCrackFill'
    capFillCrackMesh.visible = false
    capFillCrackMesh.renderOrder = -2
    capFillCrackMesh.frustumCulled = true
    capFillCrackMesh.castShadow = false
    capFillCrackMesh.receiveShadow = false
    group.add(capFillCrackMesh)

    const capGridCrackMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide })
    capGridCrackMaterial.name = 'dam-fe-cut-grid-crack'
    {
      const { stressT, inBounds, occupied } = capFieldNodes()
      capGridCrackMaterial.colorNode = stressRampNode(stressT).mul(DAM_FE_WIREFRAME_BRIGHTNESS)
      capGridCrackMaterial.maskNode = makeCrackMask(occupied, inBounds).and(makeCapGridMask(inBounds))
    }
    configureCrackStencil(capGridCrackMaterial)
    capGridCrackMaterial.polygonOffset = true
    capGridCrackMaterial.polygonOffsetFactor = 1
    capGridCrackMaterial.polygonOffsetUnits = 1
    capGridCrackMesh = new THREE.Mesh(capGeometry, capGridCrackMaterial)
    capGridCrackMesh.name = 'DamFeCutGridCrackFill'
    capGridCrackMesh.visible = false
    capGridCrackMesh.renderOrder = -2
    capGridCrackMesh.frustumCulled = true
    capGridCrackMesh.castShadow = false
    capGridCrackMesh.receiveShadow = false
    group.add(capGridCrackMesh)
  }

  /** Build the line overlay on first wireframe use: the four perimeter edges of every exposed quad. */
  const ensureWireframe = (): THREE.LineSegments => {
    if (wireframeObject) return wireframeObject
    // Four edges per exposed quad; the diagonal of the two triangles is skipped
    // so each voxel face reads as a clean rectangle.
    const edgeIndices = new Uint32Array(faceCount * 8)
    if (indices) {
      for (let f = 0, src = 0, dst = 0; f < faceCount; f++, src += 6, dst += 8) {
        // Quad corners in perimeter order: g0, g1, g2, g3 (two triangles g0-g1-g2, g0-g2-g3).
        const g0 = indices[src]
        const g1 = indices[src + 1]
        const g2 = indices[src + 2]
        const g3 = indices[src + 5]
        edgeIndices[dst] = g0
        edgeIndices[dst + 1] = g1
        edgeIndices[dst + 2] = g1
        edgeIndices[dst + 3] = g2
        edgeIndices[dst + 4] = g2
        edgeIndices[dst + 5] = g3
        edgeIndices[dst + 6] = g3
        edgeIndices[dst + 7] = g0
      }
    } else {
      // Non-indexed 2 m quads: six vertices per face (c0, c1, c2, c0, c2, c3).
      // b / b+1 / b+2 / b+5 are the four quad corners in perimeter order.
      for (let f = 0, dst = 0; f < faceCount; f++, dst += 8) {
        const b = f * 6
        edgeIndices[dst] = b
        edgeIndices[dst + 1] = b + 1
        edgeIndices[dst + 2] = b + 1
        edgeIndices[dst + 3] = b + 2
        edgeIndices[dst + 4] = b + 2
        edgeIndices[dst + 5] = b + 5
        edgeIndices[dst + 6] = b + 5
        edgeIndices[dst + 7] = b
      }
    }
    const wireGeometry = new THREE.BufferGeometry()
    wireGeometry.setAttribute('position', geometry.getAttribute('position'))
    wireGeometry.setAttribute('aDisp', geometry.getAttribute('aDisp'))
    wireGeometry.setAttribute('aStress', geometry.getAttribute('aStress'))
    wireGeometry.setIndex(new THREE.BufferAttribute(edgeIndices, 1))
    const boundingSphere = geometry.boundingSphere?.clone()
    if (boundingSphere) wireGeometry.boundingSphere = boundingSphere

    const wireMaterial = new THREE.LineBasicNodeMaterial()
    wireMaterial.name = 'dam-fe-wireframe'
    wireMaterial.positionNode = positionLocal.add(aDisp.mul(deformUniform))
    // Same per-element stress ramp as the stress cloud: every edge of an
    // exposed face carries that element's von Mises value at both endpoints,
    // and the same deformation uniform, so the wireframe matches the cloud.
    wireMaterial.colorNode = stressRampNode(aStress).mul(DAM_FE_WIREFRAME_BRIGHTNESS)
    {
      const cutMask = makeCutMask(solidLocalPos)
      if (cutMask) wireMaterial.maskNode = cutMask
    }

    wireframeObject = new THREE.LineSegments(wireGeometry, wireMaterial)
    wireframeObject.name = 'DamFeWireframe'
    wireframeObject.frustumCulled = true
    wireframeObject.castShadow = false
    wireframeObject.receiveShadow = false
    wireframeObject.visible = false
    wireframeObject.renderOrder = 0
    group.add(wireframeObject)
    return wireframeObject
  }

  let view: DamFeViewMode = 'stress'
  let deformFactor = 0
  let disposed = false

  // -------------------------------------------------------------------------
  // Time-series stress swap (2 m solid): rewrite aStress + cut-cap field
  // -------------------------------------------------------------------------

  const stressAttr = geometry.getAttribute('aStress') as THREE.BufferAttribute
  /** Untouched static aStress values (allocated on first time-series step). */
  let staticStressT: Float32Array | null = null
  /** Surface vertex → internal element index, built lazily on first step. */
  let vertexCellIndex: Uint32Array | null = null
  /** Internal element index → cut field texel index, built lazily. */
  let cutCellTexel: Int32Array | null = null

  /**
   * The 2 m exterior quads are emitted from the same voxel field as `cells`,
   * so each quad belongs to the element at its lattice cell. Derive the owning
   * element from the quad's axis-aligned plane and outward normal (the first
   * triangle winds CCW seen from outside).
   */
  const ensureVertexCellIndex = (): Uint32Array => {
    if (vertexCellIndex) return vertexCellIndex
    if (!solidField) throw new Error('dam-fe: 时间序列仅支持 2 m 实体')
    const cells = solidField.cells
    const cellCount = solidField.cellCount
    const dimX = cutDimX
    const dimY = cutDimY
    const dimZ = cutDimZ
    const lookup = new Int32Array(dimX * dimY * dimZ).fill(-1)
    for (let i = 0; i < cellCount; i++) {
      const x = cells[i * 3]
      const y = cells[i * 3 + 1]
      const z = cells[i * 3 + 2]
      if (x < dimX && y < dimY && z < dimZ) lookup[(z * dimY + y) * dimX + x] = i
    }
    const map = new Uint32Array(vertexCount)
    const inv = 1 / voxelSizeM
    let missing = 0
    for (let f = 0; f < faceCount; f++) {
      const p0 = f * 18 // 6 unshared vertices × 3 floats
      let minX = Infinity
      let minY = Infinity
      let minZ = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let maxZ = -Infinity
      for (let v = 0; v < 6; v++) {
        const p = p0 + v * 3
        const x = positions[p]
        const y = positions[p + 1]
        const z = positions[p + 2]
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        if (z < minZ) minZ = z
        if (z > maxZ) maxZ = z
      }
      const ax = positions[p0 + 3] - positions[p0]
      const ay = positions[p0 + 4] - positions[p0 + 1]
      const az = positions[p0 + 5] - positions[p0 + 2]
      const bx = positions[p0 + 6] - positions[p0]
      const by = positions[p0 + 7] - positions[p0 + 1]
      const bz = positions[p0 + 8] - positions[p0 + 2]
      const nx = ay * bz - az * by
      const ny = az * bx - ax * bz
      const nz = ax * by - ay * bx
      const ex = maxX - minX
      const ey = maxY - minY
      const ez = maxZ - minZ
      let gx = -1
      let gy = -1
      let gz = -1
      if (ez === 0) {
        gx = minX * inv
        gy = minY * inv
        gz = minZ * inv - (nz > 0 ? 1 : 0)
      } else if (ey === 0) {
        gx = minX * inv
        gy = minY * inv - (ny > 0 ? 1 : 0)
        gz = minZ * inv
      } else if (ex === 0) {
        gx = minX * inv - (nx > 0 ? 1 : 0)
        gy = minY * inv
        gz = minZ * inv
      }
      gx = Math.round(gx)
      gy = Math.round(gy)
      gz = Math.round(gz)
      let index = -1
      if (gx >= 0 && gy >= 0 && gz >= 0 && gx < dimX && gy < dimY && gz < dimZ) {
        index = lookup[(gz * dimY + gy) * dimX + gx]
      }
      if (index < 0) {
        missing += 1
        index = 0
      }
      for (let t = 0; t < 6; t++) map[f * 6 + t] = index
    }
    if (missing > 0) {
      console.warn(`[dam-fe] 时间序列：${missing}/${faceCount} 个外露面未能匹配内部单元，已回退到单元 0`)
    }
    vertexCellIndex = map
    return map
  }

  const ensureCutCellTexel = (): Int32Array | null => {
    if (!solidField || !cutTexture) return null
    if (cutCellTexel) return cutCellTexel
    const count = solidField.cellCount
    const cells = solidField.cells
    const map = new Int32Array(count).fill(-1)
    for (let i = 0; i < count; i++) {
      const ix = cells[i * 3]
      const iy = cells[i * 3 + 1]
      const iz = cells[i * 3 + 2]
      if (ix >= cutDimX || iy >= cutDimY || iz >= cutDimZ) continue
      map[i] = (iz * cutDimY + iy) * cutDimX + ix
    }
    cutCellTexel = map
    return map
  }

  const setStressQuantized = (cellStressQ: Uint8Array | null) => {
    if (disposed || !solidField) return
    if (!staticStressT) staticStressT = stressT.slice()
    if (cellStressQ) {
      if (cellStressQ.length !== solidField.cellCount) {
        throw new Error(`时间序列单元数不一致（${cellStressQ.length} / ${solidField.cellCount}）`)
      }
      const map = ensureVertexCellIndex()
      const inv = 1 / 255
      for (let v = 0; v < vertexCount; v++) stressT[v] = cellStressQ[map[v]] * inv
    } else {
      stressT.set(staticStressT)
    }
    stressAttr.needsUpdate = true
    if (cutFieldData && cutTexture) {
      const texelMap = ensureCutCellTexel()
      if (texelMap) {
        const source = cellStressQ ?? solidField.cellStressQ
        const count = solidField.cellCount
        for (let i = 0; i < count; i++) {
          const texel = texelMap[i]
          if (texel >= 0) cutFieldData[texel * 4] = source[i]
        }
        cutTexture.needsUpdate = true
      }
    }
  }

  const syncVisibility = () => {
    const wire = view === 'wireframe'
    if (wire) {
      ensureWireframe().visible = true
      mesh.visible = false
      if (occluder) occluder.visible = true
    } else {
      if (wireframeObject) wireframeObject.visible = false
      if (occluder) occluder.visible = false
      mesh.visible = true
      stressMixUniform.value = view === 'stress' ? 1 : 0
    }
    if (prepassFront) prepassFront.visible = cutActive
    if (prepassBack) prepassBack.visible = cutActive
    if (capFillMesh) capFillMesh.visible = cutActive && !wire
    if (capGridMesh) capGridMesh.visible = cutActive && wire
    if (capFillCrackMesh) capFillCrackMesh.visible = cutActive && !wire
    if (capGridCrackMesh) capGridCrackMesh.visible = cutActive && wire
  }

  /** Rewrite the cap quad in group-local coordinates for the current plane. */
  const updateCapGeometry = (axisIndex: number, positionM: number, flipped: boolean) => {
    if (!capGeometry) return
    const posAttr = capGeometry.getAttribute('position') as THREE.BufferAttribute
    const normAttr = capGeometry.getAttribute('normal') as THREE.BufferAttribute
    const pos = posAttr.array as Float32Array
    const norm = normAttr.array as Float32Array
    const size = surface.size
    // Cover the displaced body at full exaggeration, not only the rest bbox.
    const margin = data.maxDisplacementM * DAM_FE_DEFORM_SCALE_MAX + 2
    const u = (axisIndex + 1) % 3
    const v = (axisIndex + 2) % 3
    const u0 = -margin
    const u1 = size[u] + margin
    const v0 = -margin
    const v1 = size[v] + margin
    const sign = flipped ? -1 : 1
    // Corner order gives an outward normal of `sign · e_axis` (CCW seen from
    // the removed side) so the cap normals match its winding.
    const uv: Array<[number, number]> =
      sign > 0
        ? [
            [u0, v0],
            [u1, v0],
            [u1, v1],
            [u0, v1]
          ]
        : [
            [u0, v0],
            [u0, v1],
            [u1, v1],
            [u1, v0]
          ]
    for (let c = 0; c < 4; c++) {
      const o = c * 3
      pos[o] = 0
      pos[o + 1] = 0
      pos[o + 2] = 0
      pos[o + axisIndex] = positionM
      pos[o + u] = uv[c][0]
      pos[o + v] = uv[c][1]
      norm[o] = 0
      norm[o + 1] = 0
      norm[o + 2] = 0
      norm[o + axisIndex] = sign
    }
    posAttr.needsUpdate = true
    normAttr.needsUpdate = true
  }

  const applyCut = () => {
    if (disposed) return
    const active = cutSupported && cutRequested
    const axisIndex = cutAxis === 'x' ? 0 : cutAxis === 'y' ? 1 : 2
    const limit = surface.size[axisIndex]
    const clamped = THREE.MathUtils.clamp(cutPositionM, 0, limit)
    cutOnUniform.value = active ? 1 : 0
    cutActive = active
    if (active) {
      const sign = cutFlipped ? -1 : 1
      const normal = cutNormalUniform.value as THREE.Vector3
      normal.set(0, 0, 0)
      normal.setComponent(axisIndex, sign)
      cutDistUniform.value = sign * clamped
      const axisMask = cutAxisMaskUniform.value as THREE.Vector3
      axisMask.set(axisIndex === 0 ? 0 : 1, axisIndex === 1 ? 0 : 1, axisIndex === 2 ? 0 : 1)
      updateCapGeometry(axisIndex, clamped, cutFlipped)
    }
    syncVisibility()
  }

  const setView = (next: DamFeViewMode) => {
    if (disposed) return
    const target: DamFeViewMode =
      next === 'plain' ? 'plain' : next === 'wireframe' ? 'wireframe' : 'stress'
    if (target === view) return
    view = target
    syncVisibility()
  }

  syncVisibility()

  return {
    group,
    mesh,
    get wireframe() {
      return wireframeObject
    },
    dataset: data.dataset,
    voxelSizeM: data.voxelSizeM,
    cellCount,
    nodeCount: data.nodeCount,
    faceCount,
    vertexCount,
    solidField: data.solidField,
    wireEdges: data.wireEdges,
    wireEdgeCount: faceCount * 4,
    cutSupported,
    get cutActive() {
      return cutActive
    },
    stressMinMPa: data.stressMinMPa,
    stressMaxMPa: data.stressMaxMPa,
    maxDisplacementM: data.maxDisplacementM,
    get deformFactor() {
      return deformFactor
    },
    setView,
    setCut(cut: DamFeCutState) {
      if (disposed) return
      const enabled = !!cut.enabled
      const axis: DamFeCutAxis = cut.axis === 'y' ? 'y' : cut.axis === 'z' ? 'z' : 'x'
      const position = Number.isFinite(cut.positionM) ? cut.positionM : 0
      const flipped = !!cut.flipped
      if (
        enabled === cutRequested &&
        axis === cutAxis &&
        position === cutPositionM &&
        flipped === cutFlipped
      ) {
        return
      }
      cutRequested = enabled
      cutAxis = axis
      cutPositionM = position
      cutFlipped = flipped
      applyCut()
    },
    setDeform(enabled: boolean, scale: number) {
      if (disposed) return
      const factor = enabled ? THREE.MathUtils.clamp(scale, DAM_FE_DEFORM_SCALE_MIN, DAM_FE_DEFORM_SCALE_MAX) : 0
      if (factor === deformFactor) return
      deformFactor = factor
      deformUniform.value = factor
    },
    setStressQuantized,
    dispose() {
      if (disposed) return
      disposed = true
      staticStressT = null
      vertexCellIndex = null
      cutCellTexel = null
      cutFieldData = null
      group.removeFromParent()
      group.remove(mesh)
      if (wireframeObject) {
        group.remove(wireframeObject)
        wireframeObject.geometry.dispose()
        ;(wireframeObject.material as THREE.Material).dispose()
        wireframeObject = null
      }
      if (occluder) {
        group.remove(occluder)
        ;(occluder.material as THREE.Material).dispose()
        occluder = null
      }
      const disposeCutMesh = (target: THREE.Mesh | null) => {
        if (!target) return
        group.remove(target)
        ;(target.material as THREE.Material).dispose()
      }
      disposeCutMesh(prepassFront)
      disposeCutMesh(prepassBack)
      disposeCutMesh(capFillMesh)
      disposeCutMesh(capGridMesh)
      disposeCutMesh(capFillCrackMesh)
      disposeCutMesh(capGridCrackMesh)
      prepassFront = null
      prepassBack = null
      capFillMesh = null
      capGridMesh = null
      capFillCrackMesh = null
      capGridCrackMesh = null
      capGeometry?.dispose()
      capGeometry = null
      cutTexture?.dispose()
      cutTexture = null
      cutOccupancy?.dispose()
      cutOccupancy = null
      geometry.dispose()
      material.dispose()
    }
  }
}
