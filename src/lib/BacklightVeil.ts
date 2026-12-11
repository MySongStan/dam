import * as THREE from 'three/webgpu'
import {
  Fn,
  cameraProjectionMatrixInverse,
  cameraWorldMatrix,
  float,
  length,
  luminance,
  normalize,
  positionGeometry,
  pow,
  uniform,
  varying,
  vec4,
  mrt
} from 'three/tsl'
import { getSplitScalarIlluminance, type AtmosphereContext } from '@takram/three-atmosphere/webgpu'

export interface BacklightVeilOptions {
  /** Atmosphere that lights the scene; the veil takes the sun's colour from it. */
  atmosphere: AtmosphereContext
  /**
   * Shader node for the fraction of the sun that reaches the camera through
   * clouds (1 = clear). Evaluated per vertex, so it may be expensive.
   */
  sunVisibility?: unknown
  /**
   * Must be above every other object, so the veil lies over the finished
   * frame. The veil takes this value and the one after it.
   */
  renderOrder: number
}

export interface BacklightVeilHandle {
  /** Add to the scene. Hiding it switches the effect off. */
  object: THREE.Group
  /** Overall strength; 1 is the tuned look, 0 draws nothing. */
  strength: ReturnType<typeof uniform>
  update: (camera: THREE.PerspectiveCamera, deltaSeconds: number) => void
  dispose: () => void
}

// The veil is the sunlight at the camera times two lobes around the sun
// direction: a tight one that spills the sun's glow over nearby terrain
// and clouds, and a wide one that lifts the shadows on that side of the view.
const CORE_STRENGTH = 0.06
const CORE_ANGLE = THREE.MathUtils.degToRad(6)
const WIDE_STRENGTH = 0.006
const WIDE_ANGLE = THREE.MathUtils.degToRad(25)
/**
 * Sunlight is several times weaker near the horizon than at noon, yet a low
 * sun is where backlight shows. Dividing by (luminance + knee) keeps the
 * sun's colour and most of the strength for a low sun, and still takes the
 * veil to zero as the sun sets.
 */
const LIGHT_KNEE = 0.03

/** Angular radius of the proxy that tests whether terrain hides the sun. */
const PROXY_ANGLE = THREE.MathUtils.degToRad(0.6)
/** Proxy distance as a fraction of the far plane: beyond all terrain, inside the frustum. */
const PROXY_DISTANCE = 0.5
/** Seconds for the veil to follow the sun going behind or coming out from terrain. */
const OCCLUSION_EASE = 0.25
/**
 * Occlusion results arrive a couple of frames late. The proxy has to be on
 * screen this many frames in a row before its result is trusted.
 */
const OCCLUSION_SETTLE_FRAMES = 4

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShaderNode = any

/**
 * Veiling glare for looking toward the sun: a soft glow drawn over the finished
 * frame, strongest at the sun and fading away from it, that washes out
 * whatever lies in that direction the way a camera lens does.
 *
 * It fades when clouds or terrain cover the sun and after sunset, and is left
 * out of every pass other than the one for the camera given to `update`
 * (water reflections in particular).
 */
export function createBacklightVeil(options: BacklightVeilOptions): BacklightVeilHandle {
  const atmosphere = options.atmosphere as ShaderNode

  const strength = uniform(1)
  /** 1 while drawing for the view camera, 0 in any other pass. */
  const inViewPass = uniform(0)
  /** Eased 0..1: 0 while terrain hides the sun. */
  const terrainVisibility = uniform(1)

  // One triangle covering the screen.
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)
  )

  const material = new THREE.NodeMaterial()
  material.depthTest = false
  material.depthWrite = false
  material.fog = false
  material.transparent = true
  // The veil is light in the air, not a surface: it leaves the scene pass's
  // surface-colour target as it is.
  material.mrtNode = mrt({ diffuseColor: vec4(0, 0, 0, 0) })
  // Screen blend: brightens dark areas the most and cannot push past white.
  material.blending = THREE.CustomBlending
  material.blendSrc = THREE.OneMinusDstColorFactor
  material.blendDst = THREE.OneFactor
  material.blendSrcAlpha = THREE.ZeroFactor
  material.blendDstAlpha = THREE.OneFactor

  material.vertexNode = vec4(positionGeometry.xy, 0.5, 1)

  // World-space view ray, exact under interpolation since the triangle is flat on screen.
  const viewPosition = cameraProjectionMatrixInverse.mul(vec4(positionGeometry.xy, 0.5, 1))
  const ray = varying(cameraWorldMatrix.mul(vec4(viewPosition.xyz.div(viewPosition.w), 0)).xyz)

  // Sunlight reaching the camera: goes to zero as the sun sets, and takes on
  // the colour of the low sun. The same for every pixel, so worked out per vertex.
  const light: ShaderNode = varying(
    Fn(() => {
      const illuminance = (getSplitScalarIlluminance as ShaderNode)(
        atmosphere.cameraPositionUnit.add(atmosphere.altitudeCorrectionUnit),
        atmosphere.sunDirectionECEF
      ).toConst()
      const direct = illuminance.get('direct').toVar()
      const sunlight = direct.div(luminance(direct).add(LIGHT_KNEE))
      return options.sunVisibility ? sunlight.mul(options.sunVisibility as ShaderNode) : sunlight
    })()
  )

  const lobe = (angle: ShaderNode, amplitude: number, width: number): ShaderNode =>
    float(amplitude).div(pow(angle.div(width).pow2().add(1), 1.5))

  material.colorNode = Fn(() => {
    const sunDirection = atmosphere.matrixECEFToWorld.mul(vec4(atmosphere.sunDirectionECEF, 0)).xyz
    // Chord length; close to the angle in radians, and exact where it matters, near the sun.
    const angle = length(normalize(ray).sub(sunDirection)).toVar()
    const veil = lobe(angle, CORE_STRENGTH, CORE_ANGLE).add(lobe(angle, WIDE_STRENGTH, WIDE_ANGLE))
    return vec4(light.mul(veil).mul(strength).mul(terrainVisibility).mul(inViewPass), 1)
  })()

  const mesh = new THREE.Mesh(geometry, material)
  mesh.frustumCulled = false
  mesh.castShadow = false
  mesh.receiveShadow = false

  // Invisible ball in the sun's direction, far behind the terrain. The GPU
  // reports whether any of it passed the depth test, i.e. whether terrain
  // leaves any of the sun in view.
  const proxyGeometry = new THREE.IcosahedronGeometry(1, 1)
  const proxyMaterial = new THREE.MeshBasicNodeMaterial()
  proxyMaterial.colorWrite = false
  proxyMaterial.depthWrite = false
  proxyMaterial.fog = false
  // Drawn with the transparent objects, after all terrain has written depth.
  proxyMaterial.transparent = true
  const proxy = new THREE.Mesh(proxyGeometry, proxyMaterial)
  proxy.castShadow = false
  proxy.receiveShadow = false
  // Just before the veil, which is always drawn after it: three ends an
  // occlusion query when the next object is drawn, and the query must not be
  // open when another object copies the framebuffer (the water does).
  proxy.renderOrder = options.renderOrder
  mesh.renderOrder = options.renderOrder + 1
  ;(proxy as ShaderNode).occlusionTest = true

  const object = new THREE.Group()
  object.add(proxy, mesh)

  let viewCamera: THREE.Camera | null = null
  let proxyOccluded = false
  let settledFrames = 0

  mesh.onBeforeRender = ((renderer: THREE.Renderer, _scene: unknown, renderCamera: THREE.Camera) => {
    const isViewPass = renderCamera === viewCamera
    inViewPass.value = isViewPass ? 1 : 0
    if (isViewPass) proxyOccluded = renderer.isOccluded(proxy)
  }) as unknown as typeof mesh.onBeforeRender

  const worldFromECEF = new THREE.Matrix4()
  const sunDirection = new THREE.Vector3()
  const projected = new THREE.Vector3()
  const forward = new THREE.Vector3()

  return {
    object,
    strength,
    update: (camera, deltaSeconds) => {
      viewCamera = camera

      worldFromECEF.copy(atmosphere.matrixWorldToECEF.value as THREE.Matrix4).invert()
      sunDirection
        .copy(atmosphere.sunDirectionECEF.value as THREE.Vector3)
        .transformDirection(worldFromECEF)

      const distance = camera.far * PROXY_DISTANCE
      proxy.position.copy(camera.position).addScaledVector(sunDirection, distance)
      proxy.scale.setScalar(distance * Math.tan(PROXY_ANGLE))

      // Off screen there is no result; keep the last known state until the
      // sun is back in view.
      projected.copy(proxy.position).project(camera)
      const onScreen =
        sunDirection.dot(camera.getWorldDirection(forward)) > 0 &&
        Math.abs(projected.x) < 1 &&
        Math.abs(projected.y) < 1
      settledFrames = onScreen ? settledFrames + 1 : 0
      if (settledFrames >= OCCLUSION_SETTLE_FRAMES) {
        const target = proxyOccluded ? 0 : 1
        const current = terrainVisibility.value as number
        terrainVisibility.value =
          current + (target - current) * (1 - Math.exp(-deltaSeconds / OCCLUSION_EASE))
      }
    },
    dispose: () => {
      geometry.dispose()
      material.dispose()
      proxyGeometry.dispose()
      proxyMaterial.dispose()
    }
  }
}
