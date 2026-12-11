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
  mix,
  pass,
  passTexture,
  perspectiveDepthToViewZ,
  screenSize,
  screenUV,
  select,
  texture,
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
  /**
   * Average the clouds over frames (default true). The march dithers its
   * start per pixel; without this the dither is a fixed screen pattern that
   * crawls over the clouds whenever the camera moves.
   */
  temporal?: boolean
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
 * - the march stops at scene geometry that reaches into the cloud slab (the
 *   farthest of a small neighbourhood, so a texel next to a peak still holds
 *   the cloud behind it);
 * - the blend, at full resolution, drops the clouds on pixels whose geometry is
 *   in front of the cloud slab. That keeps ridge lines sharp.
 *
 * The target is then averaged over frames. Each frame shifts the dither of the
 * march, and the previous result is fetched from where each cloud texel was on
 * screen a frame ago, so the grain averages out while the camera moves too.
 */
export function createCloudScreenPass(options: CloudScreenPassOptions): CloudScreenPassHandle {
  const { scenePass, camera, reversedDepth } = options
  const temporal = options.temporal ?? true
  const scene = new THREE.Scene()
  const cloudPass = pass(scene, camera)
  cloudPass.setResolutionScale(options.scale ?? 0.5)

  // The blend and the resolve run in quads whose camera is not the scene camera.
  const cameraWorld = uniform(new THREE.Matrix4()).onRenderUpdate(() => camera.matrixWorld)
  const projectionInverse = uniform(new THREE.Matrix4()).onRenderUpdate(
    () => camera.projectionMatrixInverse
  )
  const eye = uniform(new THREE.Vector3())
  const boxMin = uniform(new THREE.Vector3())
  const boxMax = uniform(new THREE.Vector3())

  // Distances at which a ray from the eye enters and leaves the cloud slab.
  const slabSpan = (direction: ShaderNode) => {
    const inverse = vec3(1).div(direction)
    const tA = boxMin.sub(eye).mul(inverse)
    const tB = boxMax.sub(eye).mul(inverse)
    const tMin = min(tA, tB)
    const tMax = max(tA, tB)
    return {
      entry: max(max(tMin.x, tMin.y), max(tMin.z, 0)),
      exit: min(min(tMax.x, tMax.y), tMax.z)
    }
  }

  // --- Accumulation over frames -------------------------------------------
  const ditherPhase = uniform(0)
  /** Clip-space position, a frame ago, of a point given relative to this frame's eye. */
  const reprojection = uniform(new THREE.Matrix4())
  /** 1 on frames whose history cannot be used (first frame, resize). */
  const historyReset = uniform(1)
  const makeHistoryTarget = () => {
    const target = new THREE.RenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType })
    target.texture.name = 'CloudScreenPass.history'
    return target
  }
  let historyRead = makeHistoryTarget()
  let historyWrite = makeHistoryTarget()
  const currentNode = texture(cloudPass.renderTarget.texture)
  const historyNode = texture(historyRead.texture)
  // What the blend reads: the accumulated clouds, tied to the pass so that
  // using it still makes the pass (and the resolve after it) run each frame.
  const resolvedNode = passTexture(cloudPass, historyWrite.texture)

  /** Share of the new frame in the average: about ten frames of memory. */
  const CURRENT_WEIGHT = 0.1
  const resolveMaterial = new THREE.NodeMaterial()
  resolveMaterial.name = 'CloudScreenPass.resolve'
  // Written as is: an opaque material with normal blending has its alpha forced to 1.
  resolveMaterial.blending = THREE.NoBlending
  resolveMaterial.depthTest = false
  resolveMaterial.depthWrite = false
  resolveMaterial.fragmentNode = Fn(() => {
    const current = currentNode.sample(screenUV).toVar()
    // Range of the new frame around this texel. History outside it is stale
    // (a cloud edge moved, the wind reshaped it) and is pulled back in.
    const texel = vec2(1).div(screenSize)
    const low = current.toVar()
    const high = current.toVar()
    for (const [x, y] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]) {
      const neighbour = currentNode.sample(screenUV.add(texel.mul(vec2(x, y))))
      low.assign(min(low, neighbour))
      high.assign(max(high, neighbour))
    }

    // Where this texel's cloud was a frame ago. Clouds have no depth buffer;
    // a point a little way into the slab stands in for them. Turning the
    // camera, by far the largest motion on screen, is exact at any distance.
    const viewPosition = getViewPosition(screenUV, float(0.5), projectionInverse)
    const direction = cameraWorld.mul(vec4(viewPosition, 0)).xyz.normalize()
    const { entry, exit } = slabSpan(direction)
    const through = max(exit.sub(entry), 0)
    const distance = select(
      exit.greaterThan(entry),
      entry.add(min(through.mul(0.3), 1500)),
      float(50000)
    )
    const previousClip = reprojection.mul(vec4(direction.mul(distance), 1))
    const previousNdc = previousClip.xy.div(previousClip.w)
    const previousUV = vec2(previousNdc.x.mul(0.5).add(0.5), previousNdc.y.mul(-0.5).add(0.5))
    const onScreen = previousClip.w
      .greaterThan(0)
      .and(previousUV.x.greaterThanEqual(0))
      .and(previousUV.x.lessThanEqual(1))
      .and(previousUV.y.greaterThanEqual(0))
      .and(previousUV.y.lessThanEqual(1))
    const history = historyNode.sample(previousUV).clamp(low, high)
    const weight = select(onScreen.and(historyReset.lessThan(0.5)), float(CURRENT_WEIGHT), float(1))
    return mix(history, current, weight)
  })()
  const resolveQuad = new THREE.QuadMesh(resolveMaterial)
  resolveQuad.name = 'CloudScreenPass.resolve'

  const previousViewProjection = new THREE.Matrix4()
  const viewProjection = new THREE.Matrix4()
  const eyeNow = new THREE.Vector3()
  const scratch = new THREE.Matrix4()
  let rendererState: ReturnType<typeof THREE.RendererUtils.resetRendererState> | undefined
  let frameIndex = 0

  const resolve = (renderer: THREE.Renderer) => {
    const { width, height } = cloudPass.renderTarget
    if (historyWrite.width !== width || historyWrite.height !== height) {
      historyRead.setSize(width, height)
      historyWrite.setSize(width, height)
      historyReset.value = 1
    }
    camera.updateMatrixWorld()
    eyeNow.setFromMatrixPosition(camera.matrixWorld)
    viewProjection.multiplyMatrices(
      camera.projectionMatrix,
      scratch.copy(camera.matrixWorld).invert()
    )
    // Relative to the eye, so the large world coordinates cancel in double
    // precision here and not in the shader's single precision.
    ;(reprojection.value as THREE.Matrix4)
      .copy(previousViewProjection)
      .multiply(scratch.makeTranslation(eyeNow.x, eyeNow.y, eyeNow.z))

    rendererState = THREE.RendererUtils.resetRendererState(
      renderer,
      rendererState as NonNullable<typeof rendererState>
    )
    historyNode.value = historyRead.texture
    renderer.setRenderTarget(historyWrite)
    resolveQuad.render(renderer)
    THREE.RendererUtils.restoreRendererState(renderer, rendererState)

    resolvedNode.value = historyWrite.texture
    const swap = historyRead
    historyRead = historyWrite
    historyWrite = swap
    previousViewProjection.copy(viewProjection)
    historyReset.value = 0
  }

  // The target must start empty: the renderer's own clear colour is opaque.
  const renderPass = cloudPass.updateBefore.bind(cloudPass)
  const savedClear = new THREE.Color()
  cloudPass.updateBefore = (frame) => {
    const renderer = frame.renderer as THREE.Renderer
    renderer.getClearColor(savedClear)
    const savedAlpha = renderer.getClearAlpha()
    renderer.setClearColor(0x000000, 0)
    if (temporal) ditherPhase.value = frameIndex++ % 64
    const result = renderPass(frame)
    renderer.setClearColor(savedClear, savedAlpha)
    if (temporal) resolve(renderer)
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

  let clouds: VolumeCloudLayerHandle | null = null
  let mesh: THREE.Mesh | null = null

  return {
    apply: (color) =>
      Fn(() => {
        const base = vec4(color as ShaderNode)
        const cloud = (
          temporal ? resolvedNode.sample(screenUV) : (cloudPass.getTextureNode() as ShaderNode)
        ).toVar()
        const depth = sceneDepth.r
        const viewPosition = getViewPosition(screenUV, depth, projectionInverse)
        const toPoint = cameraWorld.mul(vec4(viewPosition, 1)).xyz.sub(eye)
        const distance = length(toPoint)
        const { entry } = slabSpan(toPoint.div(distance))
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
      mesh = new THREE.Mesh(
        next.mesh.geometry,
        next.createClippedMaterial(clip, temporal ? ditherPhase : undefined)
      )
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
      historyRead.dispose()
      historyWrite.dispose()
      resolveMaterial.dispose()
    }
  }
}
