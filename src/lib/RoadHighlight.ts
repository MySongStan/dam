import * as THREE from 'three/webgpu'
import { float, mix, mrt, oscSine, positionWorld, uniform, vec4 } from 'three/tsl'
import { floodSubmerged } from './ReservoirFlood'

/**
 * Selective bloom of the whole SM_DaoLu pavement mesh. Every asphalt fragment
 * writes `roadGlow`; the halo comes from that target, not from a centerline
 * carved out of the triangulation. The curb sheet (SM_MS_LuYa) is skipped —
 * it covers the whole valley.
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
  /**
   * How far into the night it is, 0 by day → 1 after dark. The roads are
   * highlighted only after dark: by day the highlight is not drawn at all.
   */
  setNight: (amount: number) => void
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

/** The road decks under `root`: everything but curbs, lane markings and the highlight itself. */
export function collectPavements(root: THREE.Object3D): THREE.Mesh[] {
  const pavements: THREE.Mesh[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || mesh.name === 'RoadHighlight') return
    if (isCurb(mesh, root) || isLaneMarking(mesh) || !mesh.geometry) return
    pavements.push(mesh)
  })
  return pavements
}

export function attachRoadHighlight(root: THREE.Object3D): RoadHighlightHandle {
  const elapsed = uniform(0)
  const enabled = uniform(1)
  const night = uniform(0)
  let wanted = true
  const intensity = uniform(1)
  const speed = uniform(0.7)
  const coreColor = uniform(new THREE.Color(0xffc21a))
  const rimColor = uniform(new THREE.Color(0xff2a12))

  // A road the raised reservoir has covered does not glow through the water.
  const dry = float(1).sub(floodSubmerged(positionWorld))
  const phase = positionWorld.x.add(positionWorld.z).mul(0.00035)
  const pulse = oscSine(elapsed.mul(speed).add(phase))
  const flash = mix(float(0.65), float(1), pulse)
  // The whole deck is the bloom source. A centerline mask breaks wherever the
  // mesh is split, so junctions and short spans drop out of the halo.
  const glowRgb = rimColor
    .mul(0.85)
    .add(coreColor.mul(0.4))
    .mul(flash)
    .mul(intensity)
    .mul(enabled)
    .mul(night)
    .mul(dry)
  const beautyRgb = coreColor.mul(BEAUTY_SCALE)
  const opacity = float(0.08).mul(flash).mul(enabled).mul(night).mul(dry)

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
  // No surface colour of its own: the lamp light after dark belongs to the deck under it.
  material.mrtNode = mrt({ roadGlow: vec4(glowRgb, float(1)), diffuseColor: vec4(0, 0, 0, 0) })

  const pavements = collectPavements(root)

  const overlays: THREE.Mesh[] = []
  for (const mesh of pavements) {
    const overlay = new THREE.Mesh(mesh.geometry, material)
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
    // Off until `setNight` says it is dark.
    overlay.visible = false
    overlays.push(overlay)
  }

  console.info(`道路高亮：${overlays.length} 段路面（整块网格）`)

  return {
    meshCount: overlays.length,
    update(elapsedSeconds: number) {
      elapsed.value = elapsedSeconds
    },
    setEnabled(value: boolean) {
      wanted = value
      enabled.value = value ? 1 : 0
      const shown = wanted && (night.value as number) > 0
      for (const overlay of overlays) overlay.visible = shown
    },
    setNight(amount: number) {
      night.value = Math.min(Math.max(amount, 0), 1)
      const shown = wanted && amount > 0
      for (const overlay of overlays) overlay.visible = shown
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
      material.dispose()
    }
  }
}
