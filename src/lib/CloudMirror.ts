import * as THREE from 'three/webgpu'
import { cubeTexture } from 'three/tsl'
import type { VolumeCloudLayerHandle } from './VolumeCloudLayer'

/**
 * The cloud layer as level water mirrors it.
 *
 * A level mirror shows what a camera at the mirrored position would see. Each
 * frame the clouds are drawn from the camera's mirror image below the water
 * into a small cube map, and the water looks each reflected ray up in it by
 * direction alone. The clouds are the only thing in the cube map: it is clear
 * wherever there is open sky.
 */

export interface CloudMirrorHandle {
  /**
   * Shader node for the clouds along a world-space direction: their radiance
   * premultiplied by their opacity in rgb, their opacity in a.
   */
  sample: (direction: unknown) => unknown
  /** The cloud layer to mirror, or null for none. */
  setClouds: (clouds: VolumeCloudLayerHandle | null) => void
  /** Redraws the cube map for a camera above water that lies at `waterHeight`. */
  update: (renderer: THREE.Renderer, camera: THREE.PerspectiveCamera, waterHeight: number) => void
  dispose: () => void
}

/**
 * Pixels along each face of the cube map: about a third of a degree each.
 * Ripples blur the reflection far more than that.
 */
const FACE_SIZE = 256

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShaderNode = any

export function createCloudMirror(): CloudMirrorHandle {
  const target = new THREE.CubeRenderTarget(FACE_SIZE, {
    type: THREE.HalfFloatType,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter
  })
  const cubeCamera = new THREE.CubeCamera(1, 1000, target)
  // A scene of its own: no sky behind the clouds, and nothing else in front.
  const scene = new THREE.Scene()

  let clouds: VolumeCloudLayerHandle | null = null
  let proxy: THREE.Mesh | null = null
  /** True once the cube map shows the clouds hidden, so it need not be drawn again. */
  let cleared = false

  const setClouds = (next: VolumeCloudLayerHandle | null) => {
    if (proxy) scene.remove(proxy)
    proxy = null
    clouds = next
    cleared = false
    if (!next) return
    // The cloud mesh itself belongs to the main scene; this one shares its
    // geometry and material.
    proxy = new THREE.Mesh(next.mesh.geometry, next.material)
    proxy.position.copy(next.mesh.position)
    proxy.scale.copy(next.mesh.scale)
    proxy.frustumCulled = false
    scene.add(proxy)
  }

  return {
    sample: (direction) => (cubeTexture as ShaderNode)(target.texture, direction),
    setClouds,
    update(renderer, camera, waterHeight) {
      if (!clouds || !proxy) return
      const shown = clouds.mesh.visible
      if (!shown && cleared) return
      proxy.visible = shown
      cleared = !shown

      const eye = camera.getWorldPosition(cubeCamera.position)
      eye.y = 2 * waterHeight - eye.y
      for (const face of cubeCamera.children as THREE.PerspectiveCamera[]) {
        if (face.near !== camera.near || face.far !== camera.far) {
          face.near = camera.near
          face.far = camera.far
          face.updateProjectionMatrix()
        }
      }

      // Open sky has to stay fully transparent in the cube map.
      const clearAlpha = renderer.getClearAlpha()
      renderer.setClearAlpha(0)
      cubeCamera.update(renderer, scene)
      renderer.setClearAlpha(clearAlpha)
    },
    dispose() {
      setClouds(null)
      target.dispose()
    }
  }
}
