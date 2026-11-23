import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  Mesh,
  NodeMaterial,
  NodeUpdateType,
  Node,
  Object3D,
  PlaneGeometry,
  Vector2,
  Vector3
} from 'three/webgpu'
import {
  Fn,
  abs,
  cameraPosition,
  dot,
  float,
  max,
  mix,
  normalize,
  positionWorld,
  pow,
  screenUV,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  viewportSafeUV,
  viewportSharedTexture
} from 'three/tsl'
import { reservoirReflector } from './ReservoirReflectorNode'

export interface ReservoirWaterOptions {
  color?: number | string | Color
  flowDirection?: Vector2
  flowSpeed?: number
  reflectivity?: number
  scale?: number
  flowMap?: any
  normalMap0: any
  normalMap1: any
}

function ensurePlanarUV(geometry: BufferGeometry) {
  if (geometry.getAttribute('uv')) return
  const pos = geometry.getAttribute('position')
  if (!pos) return
  geometry.computeBoundingBox()
  const box = geometry.boundingBox ?? new Box3().setFromBufferAttribute(pos as BufferAttribute)
  const minX = box.min.x
  const minZ = box.min.z
  const rangeX = Math.max(box.max.x - minX, 1e-3)
  const rangeZ = Math.max(box.max.z - minZ, 1e-3)
  // Reservoir spans kilometers in world units; scale UV so flow normals tile at a reasonable frequency.
  // ~1 repeat per 256 local/world units gives visible but not overly dense waves over large area.
  const uvs = new Float32Array(pos.count * 2)
  for (let i = 0; i < pos.count; i++) {
    const x = (pos as any).getX(i)
    const z = (pos as any).getZ(i)
    uvs[i * 2] = ((x - minX) / rangeX) * (rangeX / 256)
    uvs[i * 2 + 1] = ((z - minZ) / rangeZ) * (rangeZ / 256)
  }
  geometry.setAttribute('uv', new BufferAttribute(uvs, 2))
}

export class ReservoirWaterFlowNode extends Node {
  waterBody: ReservoirWaterMesh
  normalMap0: any
  normalMap1: any
  flowMap: any
  color: any
  flowDirection: any
  flowSpeed: any
  reflectivity: any
  scale: any
  flowConfig: any
  updateBeforeType: any
  _cycle = 0.15
  _halfCycle = 0.075
  _USE_FLOW: boolean

  constructor(options: ReservoirWaterOptions, waterBody: ReservoirWaterMesh) {
    super('vec4')
    this.waterBody = waterBody

    this.normalMap0 = texture(options.normalMap0)
    this.normalMap1 = texture(options.normalMap1)
    this.flowMap = texture(options.flowMap)

    this.color = uniform(options.color !== undefined ? new Color(options.color as any) : new Color(0xffffff))
    this.flowDirection = uniform(options.flowDirection !== undefined ? options.flowDirection : new Vector2(1, 0))
    this.flowSpeed = uniform(options.flowSpeed !== undefined ? options.flowSpeed : 0.03)
    this.reflectivity = uniform(options.reflectivity !== undefined ? options.reflectivity : 0.02)
    this.scale = uniform(options.scale !== undefined ? options.scale : 1)
    this.flowConfig = uniform(new Vector3())

    this.updateBeforeType = NodeUpdateType.RENDER
    this._USE_FLOW = options.flowMap !== undefined
  }

  updateFlow(delta: number) {
    this.flowConfig.value.x += this.flowSpeed.value * delta
    this.flowConfig.value.y = this.flowConfig.value.x + this._halfCycle

    if (this.flowConfig.value.x >= this._cycle) {
      this.flowConfig.value.x = 0
      this.flowConfig.value.y = this._halfCycle
    } else if (this.flowConfig.value.y >= this._cycle) {
      this.flowConfig.value.y = this.flowConfig.value.y - this._cycle
    }

    this.flowConfig.value.z = this._halfCycle
  }

  updateBefore(frame: any) {
    this.updateFlow(frame.deltaTime)
    return undefined
  }

  setup() {
    const outputNode = Fn(() => {
      const flowMapOffset0 = this.flowConfig.x
      const flowMapOffset1 = this.flowConfig.y
      const halfCycle = this.flowConfig.z

      const toEye = normalize(cameraPosition.sub(positionWorld))

      let flow: any
      if (this._USE_FLOW === true) {
        flow = this.flowMap.rg.mul(2).sub(1)
      } else {
        flow = vec2(this.flowDirection.x, this.flowDirection.y)
      }

      flow.x.mulAssign(-1)

      const uvs = uv()
      const normalUv0 = uvs.mul(this.scale).add(flow.mul(flowMapOffset0))
      const normalUv1 = uvs.mul(this.scale).add(flow.mul(flowMapOffset1))

      const normalColor0 = this.normalMap0.sample(normalUv0)
      const normalColor1 = this.normalMap1.sample(normalUv1)

      const flowLerp = abs(halfCycle.sub(flowMapOffset0)).div(halfCycle)
      const normalColor = mix(normalColor0, normalColor1, flowLerp)

      const normal = normalize(vec3((normalColor as any).r.mul(2).sub(1), (normalColor as any).b, (normalColor as any).g.mul(2).sub(1)))

      const theta = max(dot(toEye, normal), 0)
      const reflectance = pow(float(1.0).sub(theta), 5.0).mul(float(1.0).sub(this.reflectivity)).add(this.reflectivity)

      const offset = normal.xz.mul(0.05).toVar()

      // Reflection is sampled from a dedicated horizontal reflector helper.
      const reflectionSampler = this.waterBody.reflectionNode
      reflectionSampler.uvNode = reflectionSampler.uvNode.add(offset)

      const refractorUV = screenUV.add(offset)
      const refractionSampler = viewportSharedTexture(viewportSafeUV(refractorUV))

      return vec4(this.color, 1.0).mul(mix(refractionSampler, reflectionSampler, reflectance))
    })()

    return outputNode
  }
}

/**
 * Every water body in the scene. None of them is drawn in a reflection pass:
 * each one copies the framebuffer into a texture they all share, and doing
 * that at the reflection's resolution in the middle of a frame replaces the
 * texture the main pass has already bound, which makes the GPU reject the
 * whole frame.
 */
const waterBodies = new Set<ReservoirWaterMesh>()

export class ReservoirWaterMesh extends Mesh {
  reflectionNode: any
  reflectorTarget: Object3D
  flowNode: ReservoirWaterFlowNode | null = null

  constructor(geometry: BufferGeometry, options: ReservoirWaterOptions) {
    const geo = geometry.clone()
    ensurePlanarUV(geo)

    const material = new NodeMaterial()
    material.transparent = true

    super(geo, material)

    geo.computeBoundingBox()
    const box = geo.boundingBox ?? new Box3()
    const center = box.getCenter(new Vector3())
    const avgY = (box.min.y + box.max.y) * 0.5

    // Horizontal reflector helper: local +Z becomes world +Y, matching ReflectorNode's (0,0,1) normal.
    this.reflectorTarget = new Object3D()
    this.reflectorTarget.position.set(center.x, avgY, center.z)
    this.reflectorTarget.rotation.x = -Math.PI / 2
    this.reflectorTarget.updateMatrixWorld(true)
    this.add(this.reflectorTarget)

    const sceneSpan = Math.max(box.max.x - box.min.x, box.max.z - box.min.z, box.max.y - box.min.y, 1)
    this.reflectionNode = reservoirReflector({
      target: this.reflectorTarget,
      bounces: false,
      resolutionScale: 0.5,
      enabled: false,
      reflectorNear: Math.max(sceneSpan * 0.001, 1),
      reflectorFar: Math.max(sceneSpan * 30, 20000),
      hidden: waterBodies
    })
    waterBodies.add(this)
    // Target must be in the scene graph so its world matrix follows model centering/transforms.
    this.add(this.reflectorTarget)

    ;(material as any).colorNode = this.flowNode = new ReservoirWaterFlowNode(options, this)

    this.castShadow = false
    this.receiveShadow = false
  }

  setWaterColor(value: number | string | Color) {
    if (!this.flowNode) return
    this.flowNode.color.value.set(value)
  }

  setReflectivity(value: number) {
    if (!this.flowNode) return
    this.flowNode.reflectivity.value = value
  }

  setFlowSpeed(value: number) {
    if (!this.flowNode) return
    this.flowNode.flowSpeed.value = value
  }

  setWaveScale(value: number) {
    if (!this.flowNode) return
    this.flowNode.scale.value = value
  }

  setFlowDirection(x: number, y: number) {
    if (!this.flowNode) return
    this.flowNode.flowDirection.value.set(x, y)
  }

  setReflectionEnabled(enabled: boolean) {
    if (this.reflectionNode?.reflector) {
      this.reflectionNode.reflector.enabled = enabled
      if (enabled) this.reflectionNode.reflector.forceUpdate = true
    } else if (this.reflectionNode) {
      this.reflectionNode.enabled = enabled
    }
  }

  disposeWaterResources(disposedTextures?: WeakSet<any>) {
    waterBodies.delete(this)
    // Dispose generated geometry
    if (this.geometry) this.geometry.dispose()
    // Dispose reflector render targets
    try {
      this.reflectionNode?.dispose?.()
    } catch {}
    // Remove target helper
    if (this.reflectorTarget?.parent) this.reflectorTarget.parent.remove(this.reflectorTarget)
    // Material textures/uniforms handled by generic disposer in scene; keep safe.
    void disposedTextures
  }
}

export default ReservoirWaterMesh
