import {
  DepthTexture,
  HalfFloatType,
  LinearMipMapLinearFilter,
  Matrix4,
  Node,
  NodeUpdateType,
  Object3D,
  Plane,
  RenderTarget,
  TextureNode,
  Vector2,
  Vector3,
  Vector4,
  WebGPUCoordinateSystem
} from 'three/webgpu'
import { screenUV } from 'three/tsl'

const _reflectorPlane = new Plane()
const _normal = new Vector3()
const _reflectorWorldPosition = new Vector3()
const _cameraWorldPosition = new Vector3()
const _rotationMatrix = new Matrix4()
const _lookAtPosition = new Vector3(0, 0, -1)
const clipPlane = new Vector4()

const _view = new Vector3()
const _target = new Vector3()
const _q = new Vector4()

const _size = new Vector2()
const _hiddenObjects: Object3D[] = []

const _defaultRT = new RenderTarget()
const _defaultUV = screenUV.flipX()

_defaultRT.depthTexture = new DepthTexture(1, 1)

let _inReflector = false

/**
 * Local adaptation of three's ReflectorNode for the reservoir water:
 * - supports `enabled` to defer reflection rendering until scene is ready
 * - supports custom virtual camera near/far for large-scene stability
 * - supports `excludeLayers` to hide specific layers from the reflection pass
 * - supports `hidden`: objects left out of the reflection pass
 */
class ReservoirReflectorNode extends TextureNode {
  _reflectorBaseNode: ReservoirReflectorBaseNode
  _depthNode: ReservoirReflectorNode | null = null

  constructor(parameters: any = {}) {
    super(parameters.defaultTexture || _defaultRT.texture, _defaultUV)
    this._reflectorBaseNode = parameters.reflector || new ReservoirReflectorBaseNode(this, parameters)
    ;(this as any).setUpdateMatrix(false)
  }

  get reflector() {
    return this._reflectorBaseNode
  }

  get target() {
    return this._reflectorBaseNode.target
  }

  get enabled() {
    return this._reflectorBaseNode.enabled
  }

  set enabled(value: boolean) {
    this._reflectorBaseNode.enabled = value
  }

  setup(builder: any) {
    if (!builder.object.isQuadMesh) this._reflectorBaseNode.build(builder)
    return super.setup(builder)
  }

  dispose() {
    super.dispose()
    this._reflectorBaseNode.dispose()
  }
}

class ReservoirReflectorBaseNode extends Node {
  textureNode: TextureNode
  target: Object3D
  resolutionScale: number
  generateMipmaps: boolean
  bounces: boolean
  depth: boolean
  samples: number
  enabled: boolean
  reflectorNear?: number
  reflectorFar?: number
  excludeLayers?: number[]
  hidden?: Iterable<Object3D>
  updateBeforeType: any
  virtualCameras: WeakMap<any, any>
  renderTargets: Map<any, RenderTarget>
  forceUpdate = false
  hasOutput = false

  constructor(textureNode: TextureNode, parameters: any = {}) {
    super()

    const {
      target = new Object3D(),
      resolutionScale = 1,
      generateMipmaps = false,
      bounces = true,
      depth = false,
      samples = 0,
      enabled = true,
      reflectorNear,
      reflectorFar,
      excludeLayers,
      hidden
    } = parameters

    this.textureNode = textureNode
    this.target = target
    this.resolutionScale = resolutionScale
    this.generateMipmaps = generateMipmaps
    this.bounces = bounces
    this.depth = depth
    this.samples = samples
    this.enabled = enabled
    this.reflectorNear = reflectorNear
    this.reflectorFar = reflectorFar
    this.excludeLayers = excludeLayers
    this.hidden = hidden

    this.updateBeforeType = bounces ? NodeUpdateType.RENDER : NodeUpdateType.FRAME

    this.virtualCameras = new WeakMap()
    this.renderTargets = new Map()
  }

  isCacheable() {
    return false
  }

  _updateResolution(renderTarget: RenderTarget, renderer: any) {
    renderer.getDrawingBufferSize(_size)
    renderTarget.setSize(
      Math.max(Math.round(_size.width * this.resolutionScale), 1),
      Math.max(Math.round(_size.height * this.resolutionScale), 1)
    )
  }

  setup(builder: any) {
    this._updateResolution(_defaultRT, builder.renderer)
    return super.setup(builder)
  }

  dispose() {
    super.dispose()
    for (const renderTarget of this.renderTargets.values()) {
      renderTarget.dispose()
    }
    this.renderTargets.clear()
  }

  getVirtualCamera(camera: any) {
    let virtualCamera = this.virtualCameras.get(camera)
    if (virtualCamera === undefined) {
      virtualCamera = camera.clone()
      this.virtualCameras.set(camera, virtualCamera)
    }
    return virtualCamera
  }

  getRenderTarget(camera: any) {
    let renderTarget = this.renderTargets.get(camera)
    if (renderTarget === undefined) {
      renderTarget = new RenderTarget(1, 1, { type: HalfFloatType, samples: this.samples })
      if (this.generateMipmaps === true) {
        ;(renderTarget.texture as any).minFilter = LinearMipMapLinearFilter
        renderTarget.texture.generateMipmaps = true
      }
      if (this.depth === true) {
        renderTarget.depthTexture = new DepthTexture()
      }
      this.renderTargets.set(camera, renderTarget)
    }
    return renderTarget
  }

  updateReference(state: any) {
    return this.getVirtualCamera(state.camera)
  }

  updateBefore(frame: any) {
    if (this.bounces === false && _inReflector) return false

    _inReflector = true

    const { scene, camera, renderer, material } = frame
    const { target } = this

    const virtualCamera = this.getVirtualCamera(camera)
    const renderTarget = this.getRenderTarget(virtualCamera)

    // Keep reflection virtual camera in sync and optionally hide specific layers (e.g. volumetric clouds).
    virtualCamera.layers.mask = camera.layers.mask
    if (this.excludeLayers) {
      for (const layer of this.excludeLayers) {
        virtualCamera.layers.disable(layer)
      }
    }

    this._updateResolution(renderTarget, renderer)

    _reflectorWorldPosition.setFromMatrixPosition(target.matrixWorld)
    _cameraWorldPosition.setFromMatrixPosition(camera.matrixWorld)

    _rotationMatrix.extractRotation(target.matrixWorld)

    _normal.set(0, 0, 1)
    _normal.applyMatrix4(_rotationMatrix)

    _view.subVectors(_reflectorWorldPosition, _cameraWorldPosition)

    const isFacingAway = _view.dot(_normal) > 0
    let needsClear = false

    if (this.enabled === false || (isFacingAway === true && this.forceUpdate === false)) {
      if (this.hasOutput === false) {
        _inReflector = false
        return
      }
      needsClear = true
    }

    _view.reflect(_normal).negate()
    _view.add(_reflectorWorldPosition)

    _rotationMatrix.extractRotation(camera.matrixWorld)

    _lookAtPosition.set(0, 0, -1)
    _lookAtPosition.applyMatrix4(_rotationMatrix)
    _lookAtPosition.add(_cameraWorldPosition)

    _target.subVectors(_reflectorWorldPosition, _lookAtPosition)
    _target.reflect(_normal).negate()
    _target.add(_reflectorWorldPosition)

    virtualCamera.coordinateSystem = camera.coordinateSystem
    virtualCamera.position.copy(_view)
    virtualCamera.up.set(0, 1, 0)
    virtualCamera.up.applyMatrix4(_rotationMatrix)
    virtualCamera.up.reflect(_normal)
    virtualCamera.lookAt(_target)

    const near = this.reflectorNear ?? Math.max(camera.near, 0.1)
    let far = this.reflectorFar ?? camera.far
    if (far <= near + 1) far = near + 1000
    virtualCamera.near = near
    virtualCamera.far = far

    virtualCamera.updateMatrixWorld()
    virtualCamera.projectionMatrix.copy(camera.projectionMatrix)
    if (typeof virtualCamera.updateProjectionMatrix === 'function') {
      virtualCamera.updateProjectionMatrix()
    }

    virtualCamera.projectionMatrix.elements[8] *= -1
    virtualCamera.projectionMatrix.elements[12] *= -1

    _reflectorPlane.setFromNormalAndCoplanarPoint(_normal, _reflectorWorldPosition)
    _reflectorPlane.applyMatrix4(virtualCamera.matrixWorldInverse)

    clipPlane.set(_reflectorPlane.normal.x, _reflectorPlane.normal.y, _reflectorPlane.normal.z, _reflectorPlane.constant)

    const projectionMatrix = virtualCamera.projectionMatrix

    _q.x = (Math.sign(clipPlane.x) + projectionMatrix.elements[8]) / projectionMatrix.elements[0]
    _q.y = (Math.sign(clipPlane.y) + projectionMatrix.elements[9]) / projectionMatrix.elements[5]
    _q.z = -1.0
    _q.w = (1.0 + projectionMatrix.elements[10]) / projectionMatrix.elements[14]

    clipPlane.multiplyScalar(1.0 / clipPlane.dot(_q))

    const clipBias = 0

    projectionMatrix.elements[2] = clipPlane.x
    projectionMatrix.elements[6] = clipPlane.y
    projectionMatrix.elements[10] =
      renderer.coordinateSystem === WebGPUCoordinateSystem ? clipPlane.z - clipBias : clipPlane.z + 1.0 - clipBias
    projectionMatrix.elements[14] = clipPlane.w

    this.textureNode.value = renderTarget.texture
    if (this.depth === true) {
      ;(this.textureNode as any).getDepthNode().value = renderTarget.depthTexture
    }

    const prevVisible = material.visible
    material.visible = false

    _hiddenObjects.length = 0
    if (this.hidden) {
      for (const object of this.hidden) {
        if (object.visible) {
          object.visible = false
          _hiddenObjects.push(object)
        }
      }
    }

    const currentRenderTarget = renderer.getRenderTarget()
    const currentMRT = renderer.getMRT()
    const currentAutoClear = renderer.autoClear

    renderer.setMRT(null)
    renderer.setRenderTarget(renderTarget)
    renderer.autoClear = true

    const previousName = scene.name
    scene.name = (scene.name || 'Scene') + ' [ ReservoirReflector ]'

    if (needsClear) {
      renderer.clear()
      if (!this.enabled) this.hasOutput = false
    } else {
      renderer.render(scene, virtualCamera)
      this.hasOutput = true
    }

    scene.name = previousName

    renderer.setMRT(currentMRT)
    renderer.setRenderTarget(currentRenderTarget)
    renderer.autoClear = currentAutoClear

    material.visible = prevVisible
    for (const object of _hiddenObjects) object.visible = true
    _hiddenObjects.length = 0

    _inReflector = false
    this.forceUpdate = false
  }
}

export const reservoirReflector = (parameters?: any) => new ReservoirReflectorNode(parameters)
export { ReservoirReflectorNode, ReservoirReflectorBaseNode }
export default ReservoirReflectorNode
