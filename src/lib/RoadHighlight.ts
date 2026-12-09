import * as THREE from 'three/webgpu'
import {
  attribute,
  float,
  max,
  min,
  mix,
  mrt,
  oscSine,
  positionLocal,
  positionWorld,
  smoothstep,
  uniform,
  vec3,
  vec4
} from 'three/tsl'

/**
 * Thin yellow core and red rim on SM_DaoLu pavement. The halo is a selective
 * bloom of the `roadGlow` target. From the air the source is widened to about
 * two pixels so it still rasterizes; up close that extra width drops to zero.
 *
 * A distance-from-boundary field marks the medial line (1) and the asphalt
 * edge (0). The curb sheet (SM_MS_LuYa) is skipped — it covers the whole valley.
 */

/** Counters the scene exposure of 5 so the painted core stays gold. */
const BEAUTY_SCALE = 0.6 / 5

const CURB_NAME = /LuYa|路牙|路沿|路缘/i
/** Geometric lane paint spawned beside the asphalt deck in Blender. */
const MARKING_NAME = /_marks[YW]|__dash|__edge|M_RoadYellow|M_RoadWhite/i

export interface RoadHighlightHandle {
  readonly meshCount: number
  update: (
    elapsedSeconds: number,
    view?: { distance: number; fovDeg: number; heightPx: number } | null
  ) => void
  setEnabled: (value: boolean) => void
  setCoreColor: (hex: string) => void
  setRimColor: (hex: string) => void
  setIntensity: (value: number) => void
  setSpeed: (value: number) => void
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

function isLaneMarking(object: THREE.Object3D): boolean {
  if (MARKING_NAME.test(object.name)) return true
  const mesh = object as THREE.Mesh
  const mat = mesh.material
  if (!mat) return false
  const mats = Array.isArray(mat) ? mat : [mat]
  return mats.some((m) => MARKING_NAME.test(m?.name ?? ''))
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

/** 0 at the pavement edge, 1 on the medial line. Positions stay on the asphalt. */
function ribbonGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.clone()
  const position = geometry.getAttribute('position')
  const index = geometry.getIndex()
  const count = position.count
  const positions = new Float32Array(count * 3)
  for (let i = 0; i < count; i += 1) {
    positions[i * 3] = position.getX(i)
    positions[i * 3 + 1] = position.getY(i)
    positions[i * 3 + 2] = position.getZ(i)
  }
  const glow = new Float32Array(count)
  if (!index || count === 0) {
    glow.fill(1)
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('glow', new THREE.BufferAttribute(glow, 1))
    return geometry
  }

  const indices = index.array
  const neighbors: Array<Array<[number, number]>> = Array.from({ length: count }, () => [])
  const edgeUses = new Map<string, number>()
  const link = (a: number, b: number) => {
    const key = edgeKey(a, b)
    const uses = edgeUses.get(key) ?? 0
    edgeUses.set(key, uses + 1)
    if (uses > 0) return
    const dx = positions[a * 3] - positions[b * 3]
    const dy = positions[a * 3 + 1] - positions[b * 3 + 1]
    const len = Math.hypot(dx, dy) || 1e-6
    neighbors[a].push([b, len])
    neighbors[b].push([a, len])
  }
  for (let i = 0; i < indices.length; i += 3) {
    link(indices[i], indices[i + 1])
    link(indices[i + 1], indices[i + 2])
    link(indices[i + 2], indices[i])
  }

  const dist = new Float64Array(count).fill(Number.POSITIVE_INFINITY)
  const heap: Array<[number, number]> = []
  const push = (d: number, v: number) => {
    heap.push([d, v])
    let i = heap.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (heap[parent][0] <= heap[i][0]) break
      const swap = heap[parent]
      heap[parent] = heap[i]
      heap[i] = swap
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
        const swap = heap[smallest]
        heap[smallest] = heap[i]
        heap[i] = swap
        i = smallest
      }
    }
    return top
  }

  for (const [key, uses] of edgeUses) {
    if (uses !== 1) continue
    const [aText, bText] = key.split(':')
    const a = Number(aText)
    const b = Number(bText)
    if (dist[a] !== 0) {
      dist[a] = 0
      push(0, a)
    }
    if (dist[b] !== 0) {
      dist[b] = 0
      push(0, b)
    }
  }

  while (heap.length > 0) {
    const next = pop()
    if (!next) break
    const [d, v] = next
    if (d !== dist[v]) continue
    for (const [neighbor, len] of neighbors[v]) {
      const nd = d + len
      if (nd < dist[neighbor]) {
        dist[neighbor] = nd
        push(nd, neighbor)
      }
    }
  }

  const finite: number[] = []
  for (const d of dist) if (d < Number.POSITIVE_INFINITY) finite.push(d)
  finite.sort((a, b) => a - b)
  const limit = finite.length > 0 ? finite[Math.floor(0.9 * (finite.length - 1))] : 1
  const halfWidth = Math.max(limit, 1e-4)

  for (let v = 0; v < count; v += 1) {
    const d = dist[v]
    glow[v] = d < Number.POSITIVE_INFINITY ? Math.min(1, d / halfWidth) : 0
  }
  // A few averages take the triangulation noise out of the stripe.
  for (let pass = 0; pass < 2; pass += 1) {
    const next = new Float32Array(glow)
    for (let v = 0; v < count; v += 1) {
      if (dist[v] === 0) continue
      let sum = glow[v]
      let n = 1
      for (const [neighbor] of neighbors[v]) {
        sum += glow[neighbor]
        n += 1
      }
      next[v] = sum / n
    }
    glow.set(next)
  }
  let peak = 0
  for (const value of glow) if (value > peak) peak = value
  if (peak > 1e-4) {
    for (let v = 0; v < count; v += 1) glow[v] = Math.min(1, glow[v] / peak)
  }

  const side = new Float32Array(count * 2)
  for (let v = 0; v < count; v += 1) {
    const d = dist[v]
    if (d === Number.POSITIVE_INFINITY) continue
    let inwardX = 0
    let inwardY = 0
    for (const [neighbor] of neighbors[v]) {
      const rise = dist[neighbor] - d
      if (!(rise > 0) || dist[neighbor] === Number.POSITIVE_INFINITY) continue
      inwardX += positions[neighbor * 3] - positions[v * 3]
      inwardY += positions[neighbor * 3 + 1] - positions[v * 3 + 1]
    }
    const len = Math.hypot(inwardX, inwardY)
    if (len < 1e-8) continue
    side[v * 2] = -inwardX / len
    side[v * 2 + 1] = -inwardY / len
  }
  for (let pass = 0; pass < 2; pass += 1) {
    const next = new Float32Array(side)
    for (let v = 0; v < count; v += 1) {
      let x = side[v * 2]
      let y = side[v * 2 + 1]
      if (x === 0 && y === 0) continue
      let n = 1
      for (const [neighbor] of neighbors[v]) {
        const nx = side[neighbor * 2]
        const ny = side[neighbor * 2 + 1]
        if (nx === 0 && ny === 0) continue
        x += nx
        y += ny
        n += 1
      }
      const len = Math.hypot(x, y)
      if (len < 1e-8) continue
      next[v * 2] = x / len
      next[v * 2 + 1] = y / len
    }
    side.set(next)
  }
  const half = new Float32Array(count).fill(halfWidth)

  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('glow', new THREE.BufferAttribute(glow, 1))
  geometry.setAttribute('side', new THREE.BufferAttribute(side, 2))
  geometry.setAttribute('half', new THREE.BufferAttribute(half, 1))
  geometry.computeBoundingSphere()
  return geometry
}

export function attachRoadHighlight(root: THREE.Object3D): RoadHighlightHandle {
  const elapsed = uniform(0)
  const enabled = uniform(1)
  const intensity = uniform(1)
  const speed = uniform(0.7)
  const coreColor = uniform(new THREE.Color(0xffc21a))
  const rimColor = uniform(new THREE.Color(0xff2a12))
  // Full width, in metres, of the bloom source. The frame loop sets this to
  // about two pixels so a distant road still rasterizes. Bloom supplies the halo.
  const coverMeters = uniform(8)

  const phase = positionWorld.x.add(positionWorld.z).mul(0.00035)
  const pulse = oscSine(elapsed.mul(speed).add(phase))
  const across = attribute('glow', 'float')
  const side = attribute('side', 'vec2')
  const half = attribute('half', 'float')
  const coverLocal = max(float(0), coverMeters.mul(0.5).div(100).sub(half))
  const push = side.mul(coverLocal.mul(float(1).sub(across)))
  const shifted = positionLocal.add(vec3(push.x, push.y, float(0)))
  // Narrow filament on the medial line. The red shoulder is only a bloom source.
  const core = smoothstep(0.62, 0.9, across)
  const rim = smoothstep(0.28, 0.62, across).mul(float(1).sub(core))
  const flash = mix(float(0.4), float(1), pulse)
  const glowRgb = coreColor
    .mul(core.mul(1.35))
    .add(rimColor.mul(rim.mul(1.15)))
    .mul(flash)
    .mul(intensity)
    .mul(enabled)
  const beautyWeight = core.add(rim.mul(0.45))
  const beautyRgb = coreColor
    .mul(core)
    .add(rimColor.mul(rim.mul(0.45)))
    .div(max(beautyWeight, float(0.001)))
    .mul(BEAUTY_SCALE)
  const opacity = min(beautyWeight.mul(flash), float(1)).mul(enabled)

  const material = new THREE.MeshBasicNodeMaterial()
  material.name = 'RoadHighlight'
  material.transparent = true
  material.depthWrite = false
  material.depthTest = true
  material.fog = false
  material.blending = THREE.NormalBlending
  material.side = THREE.DoubleSide
  material.polygonOffset = true
  material.polygonOffsetFactor = -8
  material.polygonOffsetUnits = -8
  material.colorNode = beautyRgb
  material.opacityNode = opacity
  material.positionNode = shifted
  // Selective bloom reads this target. Beauty stays a dim gold thread.
  material.mrtNode = mrt({ roadGlow: vec4(glowRgb, float(1)) })

  const geometries: THREE.BufferGeometry[] = []
  const overlays: THREE.Mesh[] = []
  const pavements: THREE.Mesh[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isCurb(mesh, root) || isLaneMarking(mesh) || !mesh.geometry) return
    pavements.push(mesh)
  })
  for (const mesh of pavements) {
    const geometry = ribbonGeometry(mesh.geometry)
    geometries.push(geometry)
    const overlay = new THREE.Mesh(geometry, material)
    overlay.name = 'RoadHighlight'
    overlay.userData.noFade = true
    overlay.frustumCulled = false
    overlay.castShadow = false
    overlay.receiveShadow = false
    overlay.renderOrder = 3
    overlay.raycast = () => {}
    // Local +Z is world up. 0.008 * scale 100 is about 0.8 metres, enough to clear the asphalt.
    overlay.position.z = 0.008
    mesh.add(overlay)
    overlays.push(overlay)
  }

  console.info(`道路高亮：${overlays.length} 段路面`)

  return {
    meshCount: overlays.length,
    update(
      elapsedSeconds: number,
      view?: { distance: number; fovDeg: number; heightPx: number } | null
    ) {
      elapsed.value = elapsedSeconds
      if (!view || !(view.heightPx > 0) || !(view.distance > 0)) return
      const fov = (view.fovDeg * Math.PI) / 180
      const metersPerPixel = (2 * view.distance * Math.tan(fov / 2)) / view.heightPx
      // Two pixels of source. Anything wider is the bloom, not the mesh.
      coverMeters.value = Math.max(metersPerPixel * 1.6, 1.2)
    },
    setEnabled(value: boolean) {
      enabled.value = value ? 1 : 0
      for (const overlay of overlays) overlay.visible = value
    },
    setCoreColor(hex: string) {
      coreColor.value.set(hex)
    },
    setRimColor(hex: string) {
      rimColor.value.set(hex)
    },
    setIntensity(value: number) {
      intensity.value = Math.max(0, value)
    },
    setSpeed(value: number) {
      speed.value = Math.max(0, value)
    },
    dispose() {
      for (const overlay of overlays) overlay.removeFromParent()
      overlays.length = 0
      for (const geometry of geometries) geometry.dispose()
      geometries.length = 0
      material.dispose()
    }
  }
}
