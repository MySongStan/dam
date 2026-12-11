import * as THREE from 'three/webgpu'
import { positionWorld, vec4 } from 'three/tsl'

/**
 * Height of the ground on a grid, read from the scene itself: the ground is
 * drawn from straight above with a material that writes each pixel's world
 * position, and the picture is read back.
 *
 * A cell holds the highest surface over its centre, so a roof or a bridge deck
 * counts as ground and whatever is under it is not seen.
 */

export interface GroundHeightOptions {
  renderer: THREE.WebGPURenderer
  scene: THREE.Scene
  /** The only part of the scene that is drawn; everything else is left out. */
  ground: THREE.Object3D
  /** Objects inside `ground` to leave out (water, trees). */
  exclude: THREE.Object3D[]
  /** World x of the grid's west edge and world z of its north edge. */
  minX: number
  minZ: number
  /** Size of a cell in metres. */
  cell: number
  /** Cells along x and along z. */
  width: number
  height: number
}

/**
 * World height of the ground for each cell (`z * width + x`), `-Infinity`
 * where nothing was drawn. Resolves to null when the picture could not be
 * read back.
 */
export async function bakeGroundHeights(options: GroundHeightOptions): Promise<Float32Array | null> {
  const { renderer, scene, ground, minX, minZ, cell, width, height } = options
  const sizeX = width * cell
  const sizeZ = height * cell

  const target = new THREE.RenderTarget(width, height, { type: THREE.FloatType, depthBuffer: true })
  target.texture.minFilter = THREE.NearestFilter
  target.texture.magFilter = THREE.NearestFilter
  const camera = new THREE.OrthographicCamera(-sizeX / 2, sizeX / 2, sizeZ / 2, -sizeZ / 2, 1, 60000)
  camera.position.set(minX + sizeX / 2, 30000, minZ + sizeZ / 2)
  camera.up.set(0, 0, -1)
  camera.lookAt(minX + sizeX / 2, 0, minZ + sizeZ / 2)
  camera.updateMatrixWorld()

  // Each pixel carries its own world position, so nothing here depends on
  // which way up the target is read back.
  const material = new THREE.NodeMaterial()
  material.name = 'GroundHeightBake'
  material.fragmentNode = vec4(positionWorld.y, positionWorld.x, positionWorld.z, 1)
  material.blending = THREE.NoBlending
  material.side = THREE.DoubleSide
  material.fog = false
  material.lights = false

  // Only `ground` is drawn: its ancestors stay, their other children go.
  const keep = new Set<THREE.Object3D>()
  for (let node: THREE.Object3D | null = ground; node; node = node.parent) keep.add(node)
  const hidden: THREE.Object3D[] = []
  const hide = (object: THREE.Object3D) => {
    if (!object.visible) return
    object.visible = false
    hidden.push(object)
  }
  for (const node of keep) {
    if (node === ground) continue
    for (const child of node.children) {
      if (!keep.has(child) && !(child as THREE.Light).isLight) hide(child)
    }
  }
  for (const object of options.exclude) hide(object)

  const savedOverride = scene.overrideMaterial
  const savedBackground = scene.background
  const savedBackgroundNode = scene.backgroundNode
  const state = THREE.RendererUtils.resetRendererState(
    renderer,
    undefined as unknown as Parameters<typeof THREE.RendererUtils.resetRendererState>[1]
  )
  try {
    scene.overrideMaterial = material
    scene.background = null
    scene.backgroundNode = null
    // Alpha 0 marks pixels nothing was drawn to.
    renderer.setClearColor(0x000000, 0)
    renderer.setRenderTarget(target)
    renderer.render(scene, camera)
  } finally {
    scene.overrideMaterial = savedOverride
    scene.background = savedBackground
    scene.backgroundNode = savedBackgroundNode
    for (const object of hidden) object.visible = true
    THREE.RendererUtils.restoreRendererState(renderer, state)
  }

  let pixels: Float32Array | null = null
  try {
    const read = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)
    if (read instanceof Float32Array) pixels = read
  } catch (error) {
    console.warn('读取地形高程失败', error)
  }
  target.dispose()
  material.dispose()
  if (!pixels || pixels.length < width * height * 4) return null

  const heights = new Float32Array(width * height).fill(-Infinity)
  for (let i = 0; i < width * height; i++) {
    if (pixels[i * 4 + 3] < 0.5) continue
    const ix = Math.floor((pixels[i * 4 + 1] - minX) / cell)
    const iz = Math.floor((pixels[i * 4 + 2] - minZ) / cell)
    if (ix < 0 || iz < 0 || ix >= width || iz >= height) continue
    heights[iz * width + ix] = pixels[i * 4]
  }
  return heights
}
