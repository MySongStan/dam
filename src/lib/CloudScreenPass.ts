import * as THREE from 'three/webgpu'
import {
  Fn,
  cameraFar,
  cameraNear,
  cameraViewMatrix,
  float,
  getViewPosition,
  length,
  max,
  min,
  pass,
  perspectiveDepthToViewZ,
  screenSize,
  screenUV,
  select,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import type { VolumeCloudLayerHandle } from './VolumeCloudLayer'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TSL nodes are untyped at this level
type ShaderNode = any

export interface CloudScreenPassOptions {
  /** The pass that draws the scene; its depth decides where clouds are hidden. */
  scenePass: ReturnType<typeof pass>
  /** The camera of that pass. */
  camera: THREE.PerspectiveCamera
  /** Cloud target size relative to the drawing buffer. */
  scale?: number
  /** Whether the renderer uses a reversed depth buffer (sky = 0 instead of 1). */
  reversedDepth: boolean
}

export interface CloudScreenPassHandle {
  /** `color` (the scene, a vec4 node) with the clouds blended over it. */
  apply: (color: unknown) => unknown
  /** The clouds to draw, or null for none. */
  setClouds: (clouds: VolumeCloudLayerHandle | null) => void
  /** Call once per frame, before rendering. */
  update: () => void
  dispose: () => void
}

/**
 * Draws the volumetric clouds to a reduced-resolution target of their own and
 * blends that over the scene, instead of ray-marching them at full resolution
 * inside the scene pass. Clouds are soft, so the lower resolution does not
 * show, and the march is by far the most expensive per-pixel work in a frame.
 *
 * Two things replace the depth test the clouds had in the scene pass:
 * - the march stops at the scene depth (the farthest of a small neighbourhood,
 *   so a cloud texel next to a ridge still holds the cloud behind the ridge);
 * - the blend, at full resolution, drops the clouds on pixels whose geometry is
 *   in front of the cloud slab. That keeps ridge lines sharp.
 */
export function createCloudScreenPass(options: CloudScreenPassOptions): CloudScreenPassHandle {
  const { scenePass, camera, reversedDepth } = options
  const scene = new THREE.Scene()
  const cloudPass = pass(scene, camera)
  cloudPass.setResolutionScale(options.scale ?? 0.5)

  // The target must start empty: the renderer's own clear colour is opaque.
  const renderPass = cloudPass.updateBefore.bind(cloudPass)
  const savedClear = new THREE.Color()
  cloudPass.updateBefore = (frame) => {
    const renderer = frame.renderer as THREE.Renderer
    renderer.getClearColor(savedClear)
    const savedAlpha = renderer.getClearAlpha()
    renderer.setClearColor(0x000000, 0)
    const result = renderPass(frame)
    renderer.setClearColor(savedClear, savedAlpha)
    return result
  }

  const sceneDepth: ShaderNode = scenePass.getTextureNode('depth')
  const isSky = (depth: ShaderNode): ShaderNode =>
    reversedDepth ? depth.lessThanEqual(0) : depth.greaterThanEqual(1)

  // Farthest scene distance along the ray, over this texel and its diagonal
  // neighbours: two drawing-buffer pixels each way, which is what bilinear
  // filtering of a half-resolution texel reaches.
  const clip = (rayDirection: ShaderNode): ShaderNode => {
    const viewDirectionZ = cameraViewMatrix.mul(vec4(rayDirection, 0)).z
    const texel = vec2(1).div(screenSize)
    const distanceAt = (x: number, y: number): ShaderNode => {
      const depth = sceneDepth.sample(screenUV.add(texel.mul(vec2(x, y)))).r
      const viewZ = perspectiveDepthToViewZ(depth, cameraNear, cameraFar)
      return select(isSky(depth), float(1e9), viewZ.div(viewDirectionZ))
    }
    return max(
      max(distanceAt(0, 0), distanceAt(1, 1)),
      max(max(distanceAt(-1, 1), distanceAt(1, -1)), distanceAt(-1, -1))
    ).mul(1.02)
  }

  // The blend runs in the output quad, whose camera is not the scene camera.
  const cameraWorld = uniform(new THREE.Matrix4()).onRenderUpdate(() => camera.matrixWorld)
  const projectionInverse = uniform(new THREE.Matrix4()).onRenderUpdate(
    () => camera.projectionMatrixInverse
  )
  const eye = uniform(new THREE.Vector3())
  const boxMin = uniform(new THREE.Vector3())
  const boxMax = uniform(new THREE.Vector3())

  let clouds: VolumeCloudLayerHandle | null = null
  let mesh: THREE.Mesh | null = null

  return {
    apply: (color) =>
      Fn(() => {
        const base = vec4(color as ShaderNode)
        const cloud = (cloudPass.getTextureNode() as ShaderNode).toVar()
        const depth = sceneDepth.r
        const viewPosition = getViewPosition(screenUV, depth, projectionInverse)
        const toPoint = cameraWorld.mul(vec4(viewPosition, 1)).xyz.sub(eye)
        const distance = length(toPoint)
        // Where the ray enters the cloud slab.
        const inverse = vec3(1).div(toPoint.div(distance))
        const tMin = min(boxMin.sub(eye).mul(inverse), boxMax.sub(eye).mul(inverse))
        const entry = max(max(tMin.x, tMin.y), max(tMin.z, 0))
        const hidden = isSky(depth).not().and(distance.lessThan(entry))
        const shown = select(hidden, float(0), float(1))
        // The target holds premultiplied colour.
        return vec4(
          base.rgb.mul(cloud.a.mul(shown).oneMinus()).add(cloud.rgb.mul(shown)),
          base.a
        )
      })(),
    setClouds: (next) => {
      if (mesh) scene.remove(mesh)
      mesh = null
      clouds = next
      if (!next) return
      mesh = new THREE.Mesh(next.mesh.geometry, next.createClippedMaterial(clip))
      mesh.position.copy(next.mesh.position)
      mesh.scale.copy(next.mesh.scale)
      mesh.frustumCulled = next.mesh.frustumCulled
      scene.add(mesh)
      const half = next.mesh.scale.clone().multiplyScalar(0.5)
      ;(boxMin.value as THREE.Vector3).copy(next.mesh.position).sub(half)
      ;(boxMax.value as THREE.Vector3).copy(next.mesh.position).add(half)
    },
    update: () => {
      ;(eye.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld)
      if (mesh && clouds) mesh.visible = clouds.mesh.visible
    },
    dispose: () => {
      if (mesh) scene.remove(mesh)
      mesh = null
      clouds = null
      cloudPass.dispose()
    }
  }
}
