import * as THREE from 'three/webgpu'

const LAYER_NAME = /^SM_MSSK_JST_(\d+)/i

interface TowerLayer {
  object: THREE.Object3D
  order: number
  baseZ: number
  travel: number
  reveal: number
}

/** External entry. Present on `window` while the scene is mounted. */
export interface IntakeTowerApi {
  /** Floors on the intake tower. `0` before `SM_MS_BT` has loaded. */
  readonly count: number
  /** Floors requested from the bottom. `0` hides every `SM_MSSK_JST_*` floor. */
  readonly shown: number
  readonly playing: boolean
  /**
   * Hide the tower floors, then add them back from `SM_MSSK_JST_01` upward.
   * Returns false when the tower is not loaded yet.
   */
  play(): boolean
  /**
   * Keep the lowest `count` floors and hide the rest.
   * `0` hides the tower body. A count past the top floor shows every floor.
   */
  show(count: number): boolean
}

export interface TowerLayerHandle {
  readonly count: number
  /** How many layers are currently requested, from the bottom. */
  shown: number
  readonly playing: boolean
  /** Cumulative reveal: 1 shows only the lowest layer, `count` shows every layer. */
  show: (count: number) => void
  /** Hide every layer, then add them back one floor at a time. */
  play: () => void
  update: (deltaSeconds: number) => void
  /** The space the tower's layers take up, in world coordinates (hidden layers included). */
  bounds: () => THREE.Box3
  dispose: () => void
}

function layerOrder(name: string): number | null {
  const match = LAYER_NAME.exec(name)
  if (!match) return null
  const order = Number(match[1])
  return Number.isFinite(order) ? order : null
}

function layerTravel(object: THREE.Object3D): number {
  const geometry = (object as THREE.Mesh).geometry
  if (!geometry) return 0.12
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  const box = geometry.boundingBox
  const height = box ? box.max.z - box.min.z : 0
  return Math.max(height, 0.08)
}

/**
 * Cumulative floor reveal for the intake tower inside SM_MS_BT.
 * `SM_MSSK_JST_01` is the lowest floor; higher suffixes sit above it.
 * Other meshes on the same model stay visible.
 */
export function attachTowerLayerReveal(root: THREE.Object3D): TowerLayerHandle | null {
  const layers: TowerLayer[] = []
  root.traverse((object) => {
    const order = layerOrder(object.name)
    const mesh = object as THREE.Mesh
    if (order === null || !mesh.isMesh) return
    layers.push({
      object,
      order,
      baseZ: object.position.z,
      travel: layerTravel(object),
      reveal: 1
    })
  })
  layers.sort((a, b) => a.order - b.order)
  if (layers.length === 0) return null

  let shown = layers.length
  let playing = false
  let wait = 0

  const place = (layer: TowerLayer) => {
    const settled = layer.reveal > 0.985
    layer.object.visible = layer.reveal > 0.02
    layer.object.position.z = layer.baseZ + (settled ? 0 : (layer.reveal - 1) * layer.travel)
  }

  const retarget = (count: number) => {
    shown = THREE.MathUtils.clamp(Math.round(count), 0, layers.length)
  }

  for (const layer of layers) place(layer)

  return {
    count: layers.length,
    get shown() {
      return shown
    },
    get playing() {
      return playing
    },
    bounds() {
      const box = new THREE.Box3()
      const part = new THREE.Box3()
      for (const layer of layers) {
        const geometry = (layer.object as THREE.Mesh).geometry
        if (!geometry) continue
        if (!geometry.boundingBox) geometry.computeBoundingBox()
        layer.object.updateWorldMatrix(true, false)
        box.union(part.copy(geometry.boundingBox!).applyMatrix4(layer.object.matrixWorld))
      }
      return box
    },
    show(count: number) {
      playing = false
      retarget(count)
    },
    play() {
      playing = true
      wait = 0
      retarget(0)
      for (const layer of layers) layer.reveal = 0
      for (const layer of layers) place(layer)
      retarget(1)
    },
    update(deltaSeconds: number) {
      const dt = Math.min(Math.max(deltaSeconds, 0), 0.1)
      if (playing) {
        wait += dt
        const current = layers[shown - 1]
        const ready = !current || current.reveal > 0.72
        if (ready && wait >= 0.55 && shown < layers.length) {
          wait = 0
          retarget(shown + 1)
        } else if (shown >= layers.length && layers.every((layer) => layer.reveal > 0.98)) {
          playing = false
        }
      }
      for (let i = 0; i < layers.length; i += 1) {
        const layer = layers[i]
        const goal = i < shown ? 1 : 0
        layer.reveal = THREE.MathUtils.damp(layer.reveal, goal, 7.5, dt)
        place(layer)
      }
    },
    dispose() {
      playing = false
      for (const layer of layers) {
        layer.reveal = 1
        layer.object.visible = true
        layer.object.position.z = layer.baseZ
      }
      layers.length = 0
    }
  }
}
