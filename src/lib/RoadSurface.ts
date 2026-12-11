import * as THREE from 'three/webgpu'
import {
  abs,
  attribute,
  diffuseColor,
  float,
  floor,
  Fn,
  fwidth,
  materialColor,
  max,
  min,
  mix,
  mrt,
  mx_noise_float,
  smoothstep,
  texture as textureNode,
  uv,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import { weatherState } from './WeatherState'

/**
 * Asphalt surface for SM_DaoLu pavement meshes.
 *
 * Authored UVs are a world planar projection, so markings would not follow
 * bends. Each connected strip is parameterized as:
 *   u = signed across (0 left edge → 1 right edge)
 *   v = geodesic metres along the strip / tile length
 *
 * Y/T junctions are wider than a normal ribbon: edge-distance there exceeds
 * the typical half-width, so centre dashes smear into the gore. Those verts
 * get roadMark→0 and sample plain asphalt instead of lane markings.
 */

const CURB_NAME = /LuYa|路牙|路沿|路缘/i

/** Metres of roadway covered by one V-tile of the asphalt map. */
const TILE_LENGTH_M = 14

/** Texture U of a markings-free asphalt column (between edge line and centre). */
const PLAIN_ASPHALT_U = 0.34

export interface RoadSurfaceHandle {
  readonly meshCount: number
  dispose: () => void
}

function isCurb(object: THREE.Object3D, root: THREE.Object3D): boolean {
  let current: THREE.Object3D | null = object
  while (current && current !== root) {
    if (CURB_NAME.test(current.name)) return true
    current = current.parent
  }
  return false
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

/**
 * Seamless asphalt strip: dark base, white edge lines, yellow centre dashes,
 * white direction arrows pointing +V.
 */
export function createRoadAsphaltTexture(): THREE.CanvasTexture {
  const width = 512
  const height = 1024
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!

  ctx.fillStyle = '#3a3c40'
  ctx.fillRect(0, 0, width, height)

  const grain = ctx.getImageData(0, 0, width, height)
  for (let i = 0; i < grain.data.length; i += 4) {
    const n = (Math.random() - 0.5) * 14
    grain.data[i] = Math.min(255, Math.max(0, grain.data[i] + n))
    grain.data[i + 1] = Math.min(255, Math.max(0, grain.data[i + 1] + n))
    grain.data[i + 2] = Math.min(255, Math.max(0, grain.data[i + 2] + n * 0.9))
  }
  ctx.putImageData(grain, 0, 0)

  // Soften shoulders so noisy edge UVs do not flash a hard white seam.
  const edgeGrad = ctx.createLinearGradient(0, 0, width, 0)
  edgeGrad.addColorStop(0, '#2e3034')
  edgeGrad.addColorStop(0.04, '#3a3c40')
  edgeGrad.addColorStop(0.96, '#3a3c40')
  edgeGrad.addColorStop(1, '#2e3034')
  ctx.fillStyle = edgeGrad
  ctx.globalAlpha = 0.55
  ctx.fillRect(0, 0, width, height)
  ctx.globalAlpha = 1

  const edgeX = width * 0.08
  const edgeW = Math.max(3, width * 0.018)
  ctx.fillStyle = '#e8eaee'
  ctx.fillRect(edgeX, 0, edgeW, height)
  ctx.fillRect(width - edgeX - edgeW, 0, edgeW, height)

  // Leave U≈0.28–0.40 as clean asphalt for junction fill (PLAIN_ASPHALT_U).
  const dashH = height * 0.1
  const gapH = height * 0.12
  const period = dashH + gapH
  const centreW = Math.max(3, width * 0.022)
  ctx.fillStyle = '#efbf2a'
  for (let y = gapH * 0.5; y < height + period; y += period) {
    ctx.fillRect((width - centreW) * 0.5, y, centreW, dashH)
  }

  // Arrows in the right lane only (U≈0.72), tip toward +V.
  const drawArrow = (cx: number, cy: number) => {
    const aw = width * 0.08
    const ah = height * 0.06
    ctx.beginPath()
    ctx.moveTo(cx, cy - ah * 0.55)
    ctx.lineTo(cx + aw * 0.5, cy + ah * 0.28)
    ctx.lineTo(cx + aw * 0.16, cy + ah * 0.28)
    ctx.lineTo(cx + aw * 0.16, cy + ah * 0.55)
    ctx.lineTo(cx - aw * 0.16, cy + ah * 0.55)
    ctx.lineTo(cx - aw * 0.16, cy + ah * 0.28)
    ctx.lineTo(cx - aw * 0.5, cy + ah * 0.28)
    ctx.closePath()
    ctx.fillStyle = '#f0f2f5'
    ctx.fill()
  }
  const laneX = width * 0.72
  drawArrow(laneX, height * 0.3)
  drawArrow(laneX, height * 0.78)

  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  map.wrapS = THREE.ClampToEdgeWrapping
  map.wrapT = THREE.RepeatWrapping
  map.anisotropy = 8
  map.needsUpdate = true
  return map
}

type Graph = {
  positions: Float32Array
  neighbors: Array<Array<[number, number]>>
  boundary: boolean[]
  count: number
  /** Spatial weld: original vert → canonical vert index. */
  remap: Int32Array
}

/**
 * Only keep faces that face mostly up. Dam decks (SM_DaBa_3) include tall
 * vertical walls; feeding those into the ribbon graph inflates half-width and
 * pins every UV.u to the texture edge.
 */
const DECK_UP_DOT = 0.55

/** World-metre snap used to weld hard edges so deck tris share connectivity. */
const WELD_EPS_M = 0.08

function weldVertexMap(positions: Float32Array, count: number, eps: number): Int32Array {
  const remap = new Int32Array(count)
  const cell = eps
  const buckets = new Map<string, number[]>()
  const keyOf = (x: number, y: number, z: number) =>
    `${Math.floor(x / cell)}:${Math.floor(y / cell)}:${Math.floor(z / cell)}`

  for (let i = 0; i < count; i += 1) {
    const x = positions[i * 3]
    const y = positions[i * 3 + 1]
    const z = positions[i * 3 + 2]
    const cx = Math.floor(x / cell)
    const cy = Math.floor(y / cell)
    const cz = Math.floor(z / cell)
    let found = -1
    for (let dx = -1; dx <= 1 && found < 0; dx += 1) {
      for (let dy = -1; dy <= 1 && found < 0; dy += 1) {
        for (let dz = -1; dz <= 1 && found < 0; dz += 1) {
          const list = buckets.get(`${cx + dx}:${cy + dy}:${cz + dz}`)
          if (!list) continue
          for (const j of list) {
            const ox = positions[j * 3] - x
            const oy = positions[j * 3 + 1] - y
            const oz = positions[j * 3 + 2] - z
            if (ox * ox + oy * oy + oz * oz <= eps * eps) {
              found = j
              break
            }
          }
        }
      }
    }
    if (found >= 0) {
      remap[i] = found
    } else {
      remap[i] = i
      const k = keyOf(x, y, z)
      const list = buckets.get(k)
      if (list) list.push(i)
      else buckets.set(k, [i])
    }
  }
  return remap
}

function buildGraph(
  geometry: THREE.BufferGeometry,
  matrixWorld?: THREE.Matrix4
): Graph | null {
  const position = geometry.getAttribute('position')
  const index = geometry.getIndex()
  if (!position || position.count === 0) return null

  const count = position.count
  const positions = new Float32Array(count * 3)
  const world = new THREE.Vector3()
  for (let i = 0; i < count; i += 1) {
    world.set(position.getX(i), position.getY(i), position.getZ(i))
    if (matrixWorld) world.applyMatrix4(matrixWorld)
    positions[i * 3] = world.x
    positions[i * 3 + 1] = world.y
    positions[i * 3 + 2] = world.z
  }

  const remap = weldVertexMap(positions, count, WELD_EPS_M)

  const ab = new THREE.Vector3()
  const ac = new THREE.Vector3()
  const faceNormal = new THREE.Vector3()
  const isDeck = (a: number, b: number, c: number): boolean => {
    ab.set(
      positions[b * 3] - positions[a * 3],
      positions[b * 3 + 1] - positions[a * 3 + 1],
      positions[b * 3 + 2] - positions[a * 3 + 2]
    )
    ac.set(
      positions[c * 3] - positions[a * 3],
      positions[c * 3 + 1] - positions[a * 3 + 1],
      positions[c * 3 + 2] - positions[a * 3 + 2]
    )
    faceNormal.crossVectors(ab, ac).normalize()
    return Math.abs(faceNormal.y) >= DECK_UP_DOT
  }

  type Tri = [number, number, number]
  const allTris: Tri[] = []
  if (index) {
    const indices = index.array
    for (let i = 0; i < indices.length; i += 3) {
      allTris.push([indices[i], indices[i + 1], indices[i + 2]])
    }
  } else {
    for (let i = 0; i + 2 < count; i += 3) allTris.push([i, i + 1, i + 2])
  }

  let deckTris = allTris.filter(([a, b, c]) => isDeck(a, b, c))
  // Thin road sheets are almost all deck; solids with walls need the filter.
  if (deckTris.length < Math.max(8, allTris.length * 0.05)) deckTris = allTris

  const neighbors: Array<Array<[number, number]>> = Array.from({ length: count }, () => [])
  const edgeUses = new Map<string, number>()
  const link = (rawA: number, rawB: number) => {
    const a = remap[rawA]
    const b = remap[rawB]
    if (a === b) return
    const key = edgeKey(a, b)
    const uses = edgeUses.get(key) ?? 0
    edgeUses.set(key, uses + 1)
    if (uses > 0) return
    const dx = positions[a * 3] - positions[b * 3]
    const dy = positions[a * 3 + 1] - positions[b * 3 + 1]
    const dz = positions[a * 3 + 2] - positions[b * 3 + 2]
    const len = Math.hypot(dx, dy, dz) || 1e-6
    neighbors[a].push([b, len])
    neighbors[b].push([a, len])
  }

  for (const [a, b, c] of deckTris) {
    link(a, b)
    link(b, c)
    link(c, a)
  }

  const boundary = new Array<boolean>(count).fill(false)
  for (const [key, uses] of edgeUses) {
    if (uses !== 1) continue
    const [aText, bText] = key.split(':')
    boundary[Number(aText)] = true
    boundary[Number(bText)] = true
  }

  // Scatter weld-canonical boundary/neighbors onto duplicate verts so UV
  // fill that iterates originals still sees connectivity via remap reps.
  // Duplicates keep empty neighbor lists; fillComponent copies via remap after.
  return { positions, neighbors, boundary, count, remap }
}

function distanceField(
  graph: Graph,
  seeds: number[],
  seedDist: number[] = seeds.map(() => 0),
  mask?: boolean[]
): Float64Array {
  const dist = new Float64Array(graph.count).fill(Number.POSITIVE_INFINITY)
  const heap: Array<[number, number]> = []
  const push = (d: number, v: number) => {
    heap.push([d, v])
    let i = heap.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (heap[parent][0] <= heap[i][0]) break
      ;[heap[parent], heap[i]] = [heap[i], heap[parent]]
      i = parent
    }
  }
  const pop = (): [number, number] | undefined => {
    const top = heap[0]
    const last = heap.pop()
    if (heap.length > 0 && last) {
      heap[0] = last
      let i = 0
      for (;;) {
        const left = i * 2 + 1
        const right = left + 1
        let smallest = i
        if (left < heap.length && heap[left][0] < heap[smallest][0]) smallest = left
        if (right < heap.length && heap[right][0] < heap[smallest][0]) smallest = right
        if (smallest === i) break
        ;[heap[smallest], heap[i]] = [heap[i], heap[smallest]]
        i = smallest
      }
    }
    return top
  }

  for (let i = 0; i < seeds.length; i += 1) {
    const v = seeds[i]
    if (mask && !mask[v]) continue
    dist[v] = seedDist[i] ?? 0
    push(dist[v], v)
  }

  while (heap.length > 0) {
    const next = pop()
    if (!next) break
    const [d, v] = next
    if (d !== dist[v]) continue
    for (const [neighbor, len] of graph.neighbors[v]) {
      if (mask && !mask[neighbor]) continue
      const nd = d + len
      if (nd < dist[neighbor]) {
        dist[neighbor] = nd
        push(nd, neighbor)
      }
    }
  }
  return dist
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))
  return sorted[i]
}

function connectedComponents(graph: Graph): boolean[][] {
  const seen = new Uint8Array(graph.count)
  const comps: boolean[][] = []
  for (let start = 0; start < graph.count; start += 1) {
    if (seen[start] || graph.neighbors[start].length === 0) continue
    const mask = new Array<boolean>(graph.count).fill(false)
    const stack = [start]
    seen[start] = 1
    mask[start] = true
    while (stack.length > 0) {
      const v = stack.pop()!
      for (const [n] of graph.neighbors[v]) {
        if (seen[n]) continue
        seen[n] = 1
        mask[n] = true
        stack.push(n)
      }
    }
    comps.push(mask)
  }
  return comps
}

/** Project a vertex into the road's dominant horizontal plane (drop the thin axis). */
function planeAxes(positions: Float32Array, mask: boolean[]): [number, number] {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (let v = 0; v < mask.length; v += 1) {
    if (!mask[v]) continue
    const x = positions[v * 3]
    const y = positions[v * 3 + 1]
    const z = positions[v * 3 + 2]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const ex = maxX - minX
  const ey = maxY - minY
  const ez = maxZ - minZ
  // Thin axis is thickness; keep the other two as the road plane.
  if (ey <= ex && ey <= ez) return [0, 2] // Y-up → XZ
  if (ez <= ex && ez <= ey) return [0, 1] // Z-up → XY
  return [1, 2] // X-thin → YZ
}

function planarDelta(
  positions: Float32Array,
  a: number,
  b: number,
  axis0: number,
  axis1: number
): [number, number] {
  return [
    positions[b * 3 + axis0] - positions[a * 3 + axis0],
    positions[b * 3 + axis1] - positions[a * 3 + axis1]
  ]
}

/**
 * Typical strip half-width for a normal arm.
 * Uses a high percentile of edge-distance, but not the absolute max — a Y/T
 * gore sits much farther from the outer boundary and would otherwise stretch U.
 */
function estimateStripHalfWidth(edgeVals: number[]): number {
  if (edgeVals.length === 0) return 1e-4
  // ~arm centre on a ribbon; gore outliers live above ~p95.
  return Math.max(percentile(edgeVals, 0.84), 1e-4)
}

/**
 * Ribbon UV for one connected component:
 *   V = geodesic distance from a road end
 *   U = signed across from edge-distance + along tangent
 *   roadMark = 0 in over-wide junction interiors (plain asphalt)
 */
function fillComponentUVs(
  graph: Graph,
  mask: boolean[],
  uvs: Float32Array,
  marks: Float32Array
): boolean {
  const { positions, neighbors, boundary, count } = graph
  const boundarySeeds: number[] = []
  for (let v = 0; v < count; v += 1) {
    if (mask[v] && boundary[v]) boundarySeeds.push(v)
  }
  if (boundarySeeds.length < 2) return false

  const [axis0, axis1] = planeAxes(positions, mask)

  const distEdge = distanceField(graph, boundarySeeds, undefined, mask)
  const edgeVals: number[] = []
  for (let v = 0; v < count; v += 1) {
    if (mask[v] && distEdge[v] < Number.POSITIVE_INFINITY) edgeVals.push(distEdge[v])
  }
  const halfWidth = estimateStripHalfWidth(edgeVals)

  // Eccentricity: seed any boundary vert → farthest → that is a road end.
  const seed = boundarySeeds[0]
  const dSeed = distanceField(graph, [seed], undefined, mask)
  let endA = seed
  let best = -1
  for (let v = 0; v < count; v += 1) {
    if (!mask[v] || dSeed[v] === Number.POSITIVE_INFINITY) continue
    if (dSeed[v] > best) {
      best = dSeed[v]
      endA = v
    }
  }
  const along = distanceField(graph, [endA], undefined, mask)

  // Smooth along lightly so triangulation does not wrinkle dashes.
  let alongSmooth = Float64Array.from(along)
  for (let pass = 0; pass < 3; pass += 1) {
    const next = Float64Array.from(alongSmooth)
    for (let v = 0; v < count; v += 1) {
      if (!mask[v] || alongSmooth[v] === Number.POSITIVE_INFINITY) continue
      let sum = alongSmooth[v]
      let n = 1
      for (const [nb] of neighbors[v]) {
        if (!mask[nb] || alongSmooth[nb] === Number.POSITIVE_INFINITY) continue
        sum += alongSmooth[nb]
        n += 1
      }
      next[v] = sum / n
    }
    alongSmooth = next
  }

  // Tangent ≈ direction of increasing along in the road plane.
  const tangent = new Float32Array(count * 2)
  for (let v = 0; v < count; v += 1) {
    if (!mask[v] || alongSmooth[v] === Number.POSITIVE_INFINITY) continue
    let tx = 0
    let ty = 0
    for (const [nb] of neighbors[v]) {
      if (!mask[nb] || alongSmooth[nb] === Number.POSITIVE_INFINITY) continue
      const rise = alongSmooth[nb] - alongSmooth[v]
      if (!(Math.abs(rise) > 1e-8)) continue
      const [dx, dy] = planarDelta(positions, v, nb, axis0, axis1)
      tx += dx * rise
      ty += dy * rise
    }
    const len = Math.hypot(tx, ty)
    if (len < 1e-8) continue
    tangent[v * 2] = tx / len
    tangent[v * 2 + 1] = ty / len
  }
  for (let pass = 0; pass < 3; pass += 1) {
    const next = new Float32Array(tangent)
    for (let v = 0; v < count; v += 1) {
      if (!mask[v]) continue
      let x = tangent[v * 2]
      let y = tangent[v * 2 + 1]
      if (x === 0 && y === 0) continue
      for (const [nb] of neighbors[v]) {
        if (!mask[nb]) continue
        const nx = tangent[nb * 2]
        const ny = tangent[nb * 2 + 1]
        if (nx === 0 && ny === 0) continue
        const s = x * nx + y * ny < 0 ? -1 : 1
        x += nx * s
        y += ny * s
      }
      const len = Math.hypot(x, y)
      if (len < 1e-8) continue
      next[v * 2] = x / len
      next[v * 2 + 1] = y / len
    }
    tangent.set(next)
  }

  // Inward (toward medial) from rising edge-distance; side = cross(T, inward).
  const sideSign = new Float32Array(count)
  for (let v = 0; v < count; v += 1) {
    if (!mask[v] || distEdge[v] === Number.POSITIVE_INFINITY) continue
    let ix = 0
    let iy = 0
    for (const [nb] of neighbors[v]) {
      if (!mask[nb] || distEdge[nb] === Number.POSITIVE_INFINITY) continue
      const rise = distEdge[nb] - distEdge[v]
      if (!(rise > 0)) continue
      const [dx, dy] = planarDelta(positions, v, nb, axis0, axis1)
      ix += dx
      iy += dy
    }
    const ilen = Math.hypot(ix, iy)
    const tx = tangent[v * 2]
    const ty = tangent[v * 2 + 1]
    if (ilen < 1e-8 || (tx === 0 && ty === 0)) continue
    ix /= ilen
    iy /= ilen
    // +1 ⇒ inward is left of T ⇒ vertex sits on the right half of the road.
    sideSign[v] = Math.sign(tx * iy - ty * ix) || 0
  }
  for (let pass = 0; pass < 4; pass += 1) {
    const next = new Float32Array(sideSign)
    for (let v = 0; v < count; v += 1) {
      if (!mask[v]) continue
      let sum = sideSign[v]
      let n = sideSign[v] === 0 ? 0 : 1
      for (const [nb] of neighbors[v]) {
        if (!mask[nb] || sideSign[nb] === 0) continue
        sum += sideSign[nb]
        n += 1
      }
      if (n === 0) continue
      next[v] = Math.sign(sum) || next[v]
    }
    sideSign.set(next)
  }

  // One-triangle-wide decks (common on SM_DaBa_3): every vert is a boundary
  // vert, so edge-distance is 0 and sideSign never forms. Fall back to a
  // strip-across projection onto the mean left normal (fine for a straight crest).
  const maxEdge = edgeVals.reduce((m, d) => (d > m ? d : m), 0)
  const useProjectedAcross = maxEdge < halfWidth * 0.05 || maxEdge < 0.2

  let projMin = Infinity
  let projMax = -Infinity
  const proj = useProjectedAcross ? new Float32Array(count) : null
  if (proj) {
    let meanTx = 0
    let meanTy = 0
    let meanN = 0
    for (let v = 0; v < count; v += 1) {
      if (!mask[v]) continue
      const tx = tangent[v * 2]
      const ty = tangent[v * 2 + 1]
      if (tx === 0 && ty === 0) continue
      // Keep tangents in one hemisphere so the mean does not cancel.
      const s = meanN > 0 && meanTx * tx + meanTy * ty < 0 ? -1 : 1
      meanTx += tx * s
      meanTy += ty * s
      meanN += 1
    }
    const meanLen = Math.hypot(meanTx, meanTy) || 1
    meanTx /= meanLen
    meanTy /= meanLen
    const nx = -meanTy
    const ny = meanTx
    for (let v = 0; v < count; v += 1) {
      if (!mask[v] || alongSmooth[v] === Number.POSITIVE_INFINITY) continue
      proj[v] =
        positions[v * 3 + axis0] * nx + positions[v * 3 + axis1] * ny
      if (proj[v] < projMin) projMin = proj[v]
      if (proj[v] > projMax) projMax = proj[v]
    }
    if (!(projMax > projMin)) {
      projMin = 0
      projMax = 1
    }
  }

  for (let v = 0; v < count; v += 1) {
    if (!mask[v]) continue
    const d = distEdge[v]
    const a = alongSmooth[v]
    if (d === Number.POSITIVE_INFINITY || a === Number.POSITIVE_INFINITY) {
      uvs[v * 2] = PLAIN_ASPHALT_U
      uvs[v * 2 + 1] = 0
      marks[v] = 0
      continue
    }

    let across: number
    if (proj) {
      across = THREE.MathUtils.clamp(
        (proj[v] - projMin) / (projMax - projMin),
        0.02,
        0.98
      )
    } else {
      const t = THREE.MathUtils.clamp(d / halfWidth, 0, 1)
      const sign = sideSign[v] === 0 ? 1 : sideSign[v]
      across = THREE.MathUtils.clamp(0.5 + sign * 0.5 * (1 - t), 0.02, 0.98)
    }

    // Over-wide = junction gore / merge flare: drop lane markings.
    // THREE.MathUtils.smoothstep(x, min, max) — unlike GLSL's (edge0, edge1, x).
    const junction = useProjectedAcross
      ? 0
      : THREE.MathUtils.smoothstep(d, halfWidth * 1.1, halfWidth * 1.5)
    uvs[v * 2] = across
    uvs[v * 2 + 1] = a / TILE_LENGTH_M
    marks[v] = 1 - junction
  }
  return true
}

/**
 * Rebuild mesh UVs as ribbon coordinates in world metres.
 * SM_DaoLu local units are ~cm with a ×100 root scale; world space keeps
 * tile length and road width consistent across every strip.
 */
export function applyRoadRibbonUVs(
  geometry: THREE.BufferGeometry,
  matrixWorld?: THREE.Matrix4
): boolean {
  const graph = buildGraph(geometry, matrixWorld)
  if (!graph) return false

  const uvs = new Float32Array(graph.count * 2)
  const marks = new Float32Array(graph.count)
  // Side-wall verts (not on the deck graph) stay plain asphalt.
  for (let i = 0; i < graph.count; i += 1) {
    uvs[i * 2] = PLAIN_ASPHALT_U
    uvs[i * 2 + 1] = 0
    marks[i] = 0
  }
  const comps = connectedComponents(graph)
  let ok = false
  for (const mask of comps) {
    if (fillComponentUVs(graph, mask, uvs, marks)) ok = true
  }
  if (!ok) return false

  // Push canonical (welded) UVs onto hard-edge duplicates.
  const { remap } = graph
  for (let i = 0; i < graph.count; i += 1) {
    const rep = remap[i]
    if (rep === i) continue
    uvs[i * 2] = uvs[rep * 2]
    uvs[i * 2 + 1] = uvs[rep * 2 + 1]
    marks[i] = marks[rep]
  }

  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geometry.setAttribute('roadMark', new THREE.BufferAttribute(marks, 1))
  geometry.attributes.uv.needsUpdate = true
  return true
}

function makeRoadMaterial(map: THREE.Texture): THREE.MeshStandardNodeMaterial {
  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'RoadAsphalt'
  material.map = map
  material.color.set(0xffffff)
  material.roughness = 0.92
  material.metalness = 0
  material.side = THREE.FrontSide
  // Junction interiors (roadMark→0) sample a markings-free asphalt column.
  material.colorNode = Fn(() => {
    const mark = attribute('roadMark', 'float')
    const marked = textureNode(map, uv())
    const plain = textureNode(map, vec2(float(PLAIN_ASPHALT_U), uv().y))
    return mix(plain, marked, mark).mul(materialColor).mul(1.12)
  })()
  return material
}

export interface RoadSurfaceOptions {
  /**
   * When set, only matching meshes are textured.
   * Default: every mesh under root except curb sheets (LuYa).
   */
  includeMesh?: (mesh: THREE.Mesh) => boolean
}

function materialNameOf(mesh: THREE.Mesh): string {
  const mat = mesh.material
  if (Array.isArray(mat)) return mat.map((m) => m.name || '').join('|')
  return mat?.name || ''
}

/**
 * Rebuild pavement UVs and swap in the asphalt material.
 * Skips the curb sheet (SM_MS_LuYa) unless includeMesh overrides.
 */
export function attachRoadSurface(
  root: THREE.Object3D,
  options?: RoadSurfaceOptions
): RoadSurfaceHandle {
  const map = createRoadAsphaltTexture()
  const material = makeRoadMaterial(map)
  const previous = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>()
  let meshCount = 0
  const include = options?.includeMesh

  root.updateMatrixWorld(true)
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    if (!mesh.geometry?.getAttribute('position')) return
    if (include) {
      if (!include(mesh)) return
    } else if (isCurb(mesh, root)) {
      return
    }

    const ok = applyRoadRibbonUVs(mesh.geometry, mesh.matrixWorld)
    if (!ok) return

    previous.set(mesh, mesh.material)
    mesh.material = material
    meshCount += 1
  })

  console.info(
    `道路沥青贴图：${meshCount} 段路面（${root.name || 'root'}，测地线 UV + 标线/箭头）`
  )

  return {
    meshCount,
    dispose() {
      for (const [mesh, mat] of previous) mesh.material = mat
      previous.clear()
      material.dispose()
      map.dispose()
    }
  }
}

/** Dam crest road deck on SM_MS_DaBa. */
export function isDaBaRoadMesh(mesh: THREE.Mesh): boolean {
  if (/SM_DaBa_3/i.test(mesh.name)) return true
  if (/Navisworks material3/i.test(materialNameOf(mesh))) return true
  return isRoadAsphaltMaterial(mesh)
}

/** Blender-authored asphalt material baked into the road GLBs. */
export function isRoadAsphaltMaterial(mesh: THREE.Mesh): boolean {
  return /M_RoadAsphalt|RoadAsphalt/i.test(materialNameOf(mesh))
}

// --- Roads in snowfall -----------------------------------------------------------
//
// Lying snow is laid over the finished picture by a screen pass
// (`WeatherGround.ts`), which knows where a pixel is in the world but not where
// it is on a road. A road in use is not a white ribbon: tyres keep two ruts per
// lane clear. So the road's own material works out, from its across-the-road
// coordinate, how much of the snow traffic has cleared at each point (the
// "hold-off"), and hands that to the screen pass inside the surface colour it
// already writes for it.

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
type ShaderNode = any

/**
 * The hold-off rides on the surface colour as whole steps of this size, a few
 * on each of red, green and blue: a surface colour never reaches 2, so the
 * whole part of a channel is hold-off and the rest is the colour. No hold-off
 * leaves the colour exactly as it was. (Spread over three channels the numbers
 * stay small, and the 16-bit target keeps the colour to a fraction of a percent.)
 */
const HOLD_STEP = 2
/** Steps per channel, and so `HOLD_PER_CHANNEL ** 3 - 1` levels of hold-off in all. */
const HOLD_PER_CHANNEL = 4
const HOLD_LEVELS = HOLD_PER_CHANNEL ** 3 - 1

/** `albedo` (vec3) with `hold` (0 snow lies as anywhere → 1 kept clear) folded in. */
export function withSnowHold(albedo: ShaderNode, hold: ShaderNode): ShaderNode {
  const level = floor(hold.clamp(0, 1).mul(HOLD_LEVELS).add(0.5)).toVar()
  const high = floor(level.div(HOLD_PER_CHANNEL * HOLD_PER_CHANNEL)).toVar()
  const rest = level.sub(high.mul(HOLD_PER_CHANNEL * HOLD_PER_CHANNEL)).toVar()
  const middle = floor(rest.div(HOLD_PER_CHANNEL)).toVar()
  const low = rest.sub(middle.mul(HOLD_PER_CHANNEL))
  const ceiling = HOLD_STEP - 1 / 256
  return min(albedo, vec3(ceiling)).add(vec3(low, middle, high).mul(HOLD_STEP))
}

/**
 * Takes a surface colour from the scene's surface-colour target apart again:
 * the colour itself, and how much of the snow is held off there (0 anywhere
 * but on a road in snowfall). `surface` (a vec3 variable) must not be below 0.
 */
export function readSnowHold(surface: ShaderNode): { albedo: ShaderNode; hold: ShaderNode } {
  const steps: ShaderNode = floor(surface.div(HOLD_STEP)).toVar()
  return {
    albedo: surface.sub(steps.mul(HOLD_STEP)),
    hold: steps
      .dot(vec3(1, HOLD_PER_CHANNEL, HOLD_PER_CHANNEL * HOLD_PER_CHANNEL))
      .div(HOLD_LEVELS)
      .clamp(0, 1)
  }
}

/**
 * The road sheets and where their edge lines are painted: distance from the
 * centre line to an edge line, as a share of the sheet's width (the across
 * coordinate runs 0..1 over the sheet). All three are painted as two lanes of
 * about 3.7 m; the sheets differ in how much shoulder lies outside the lines.
 */
const ROAD_SHEETS: ReadonlyArray<{ material: RegExp; edgeLine: number }> = [
  // road_daba_12m: the dam crest, wide shoulders.
  { material: /^RoadMarkingDaBa$/i, edgeLine: 0.303 },
  // road_madao_10m: the berm roads on the dam.
  { material: /^RoadMarkingMaDao$/i, edgeLine: 0.368 },
  // road_two_way_2lane_8m: every other road.
  { material: /^RoadMarking$/i, edgeLine: 0.465 }
]
/**
 * Metres from the centre line to an edge line as painted. Roads are modelled
 * from 4.5 to 12 m wide with the same sheet stretched over them, so on those
 * a "metre" below is that much shorter or longer: the tracks keep their place
 * between the painted lines rather than their true size.
 */
const HALF_CARRIAGEWAY = 3.7
/** Metres of road along one repeat of a sheet's along coordinate (all three sheets). */
const SHEET_TILE = 16
/** Metres from the middle of a lane to each of its two wheel tracks. */
const WHEEL_OFFSET = 0.8
/** `snowCover` at which snow begins to lie between the tracks, and at which the tracks are at their narrowest. */
const TRACK_COVER_THIN = 0.4
const TRACK_COVER_HEAVY = 1
/**
 * Half the width of a wheel track, metres, in thin snow and in heavy. In thin
 * snow the two tracks of a lane run together and most of the lane is bare.
 */
const TRACK_HALF_THIN = 0.74
const TRACK_HALF_HEAVY = 0.3
/** Width of the slush at the side of a track, metres: the hold-off falls from all to none across it. */
const TRACK_SLUSH = 0.2
/** How far a track drifts off its line, metres, and over what length of road. */
const TRACK_WANDER = 0.1
const TRACK_WANDER_METRES = 30
/**
 * How ragged the side of a track is, metres, and the size of the bites out of
 * it, across the road and along it: tyres drag everything out along the road.
 */
const TRACK_RAGGED = 0.2
const TRACK_RAGGED_ACROSS = 0.3
const TRACK_RAGGED_ALONG = 2.2
/** The bites are left out where a pixel covers more road than this (across, along), and by the second gone: they would flicker. */
const TRACK_RAGGED_PIXEL_ACROSS = [0.08, 0.25] as const
const TRACK_RAGGED_PIXEL_ALONG = [0.7, 2] as const
/**
 * Snow keeps falling into the tracks: share of a track's hold-off lost in the
 * streaks where it has settled since the last tyre (heavy snow only), and the
 * size of a streak across and along, metres.
 */
const TRACK_STREAKS = 0.4
const TRACK_STREAK_ACROSS = 0.55
const TRACK_STREAK_ALONG = 9
/**
 * Between the wheel tracks traffic packs the snow down and some of the road
 * shows through: hold-off there in thin snow and in heavy, and metres from
 * the middle of a lane within which it applies.
 */
const PACKED_THIN = 0.7
const PACKED_HEAVY = 0.16
const PACKED_HALF = 1.35
/**
 * From far away the tracks are finer than a pixel. Where a pixel covers more
 * than the first of these (metres across the road) the pattern fades into an
 * even hold-off over both lanes, complete by the second: the road reads as a
 * dark line with white edges instead of flickering.
 */
const TRACK_PIXEL_START = 0.22
const TRACK_PIXEL_END = 0.7
/** That even hold-off, in thin snow and in heavy. */
const FAR_HOLD_THIN = 0.95
const FAR_HOLD_HEAVY = 0.8
/** Metres from the centre line at which the even hold-off starts to give way to the snow on the edges, and is gone. */
const FAR_EDGE_START = 2.5
const FAR_EDGE_END = 3.6

/**
 * How much of the snow traffic keeps off a point of a road sheet, 0..1.
 * Nothing at all in weather without snow.
 */
function roadSnowHold(edgeLine: number): ShaderNode {
  return Fn(() => {
    const cover = weatherState.snowCover
    const heavy = smoothstep(TRACK_COVER_THIN, TRACK_COVER_HEAVY, cover).toVar()
    // The sheets are mapped by the second set of coordinates: x runs across
    // the road (0..1 over the sheet), y along it (one repeat of the sheet per unit).
    const sheet = uv(1)
    const across = sheet.x.sub(0.5).mul(HALF_CARRIAGEWAY / edgeLine).toVar()
    const along = sheet.y.mul(SHEET_TILE).toVar()
    const fromCentre = abs(across).toVar()
    /** Metres of road under one pixel, across the road and along it. */
    const pixelAcross = fwidth(across).toVar()
    const pixelAlong = fwidth(along).toVar()

    // Each side of the road drifts by itself.
    const side = across.greaterThan(0).select(float(7.3), float(-3.1))
    const wander = mx_noise_float(vec2(along.div(TRACK_WANDER_METRES), side)).mul(TRACK_WANDER)
    const ragged = mx_noise_float(vec2(across.div(TRACK_RAGGED_ACROSS), along.div(TRACK_RAGGED_ALONG)))
      .mul(TRACK_RAGGED)
      .mul(float(1).sub(smoothstep(...TRACK_RAGGED_PIXEL_ACROSS, pixelAcross)))
      .mul(float(1).sub(smoothstep(...TRACK_RAGGED_PIXEL_ALONG, pixelAlong)))
      .toVar()
    const streak = smoothstep(
      -0.25,
      0.55,
      mx_noise_float(vec2(across.div(TRACK_STREAK_ACROSS), along.div(TRACK_STREAK_ALONG)).add(31.7))
    ).toVar()

    const fromLane = abs(fromCentre.sub(HALF_CARRIAGEWAY / 2).add(wander)).toVar()
    const fromTrack = abs(fromLane.sub(WHEEL_OFFSET)).add(ragged)
    const half = mix(float(TRACK_HALF_THIN), float(TRACK_HALF_HEAVY), heavy).toVar()
    const track = float(1)
      .sub(smoothstep(half.sub(TRACK_SLUSH), half.add(TRACK_SLUSH), fromTrack))
      .mul(float(1).sub(streak.mul(heavy).mul(TRACK_STREAKS)))
    const packed = float(1)
      .sub(smoothstep(PACKED_HALF - 0.3, PACKED_HALF + 0.2, fromLane.add(ragged)))
      .mul(mix(float(PACKED_THIN), float(PACKED_HEAVY), heavy))
      .mul(float(1).sub(streak.mul(0.5)))
    const near = max(track, packed)

    const far = float(1)
      .sub(smoothstep(FAR_EDGE_START, FAR_EDGE_END, fromCentre))
      .mul(mix(float(FAR_HOLD_THIN), float(FAR_HOLD_HEAVY), heavy))
    const hold = mix(near, far, smoothstep(TRACK_PIXEL_START, TRACK_PIXEL_END, pixelAcross))
    return cover.greaterThan(0).select(hold, float(0))
  })()
}

/**
 * Has the road sheets under `root` keep their wheel tracks clear of snow.
 * Only what the sheets write for the weather's screen pass changes; their own
 * picture is untouched. Call once, before the model is first drawn. Returns
 * the number of materials it applies to.
 */
export function attachRoadSnowTracks(root: THREE.Object3D): number {
  const done = new Set<THREE.Material>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || !mesh.geometry?.getAttribute('uv1')) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const material of materials) {
      if (!material || done.has(material)) continue
      const sheet = ROAD_SHEETS.find((entry) => entry.material.test(material.name ?? ''))
      if (!sheet) continue
      done.add(material)
      // The renderer carries this over when it turns the loaded material into a node material.
      ;(material as THREE.Material & { mrtNode?: unknown }).mrtNode = mrt({
        diffuseColor: vec4(withSnowHold(diffuseColor.rgb, roadSnowHold(sheet.edgeLine)), diffuseColor.a)
      })
    }
  })
  return done.size
}
