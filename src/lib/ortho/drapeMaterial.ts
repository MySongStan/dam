import {
  ClampToEdgeWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  SRGBColorSpace,
  Texture,
  type Material,
  type Mesh,
  type Object3D
} from 'three'
import {
  Fn,
  float,
  materialColor,
  max,
  min,
  mix,
  positionWorld,
  texture,
  uniform,
  vec2
} from 'three/tsl'
import { upgradeToNodeMaterial } from '../ModelMaterialIntervention'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TslUniform = any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TslNode = any

export type OrthoDrapeUniforms = {
  map: Texture
  uWinMinX: TslUniform
  uWinMinZ: TslUniform
  uSpanX: TslUniform
  uSpanZ: TslUniform
  uReady: TslUniform
  uOpacity: TslUniform
}

/**
 * 世界 XZ 采样正射。轴向与 crsConfig 一致：X=东，Z=-(北)。
 * canvas 行 0 = 北，flipY=false → uv.y = (pz - minZ) / spanZ。
 *
 * 仅窗口内混入正射；窗外保持原材质。
 * （若整模 Clamp 采样，25km 地形会被窗口边缘色拉花，拖动就像材质乱切。）
 */
function drapeMix(u: OrthoDrapeUniforms, base: TslNode) {
  const px = positionWorld.x
  const pz = positionWorld.z
  const uvX = px.sub(u.uWinMinX).div(u.uSpanX)
  const uvY = pz.sub(u.uWinMinZ).div(u.uSpanZ)
  const uv = vec2(uvX, uvY)
  const sample = texture(u.map, uv)
  const outside = min(uvX, uvY)
    .lessThan(0)
    .or(max(uvX, uvY).greaterThan(1))
  const w = outside.select(float(0), sample.a.mul(u.uOpacity).mul(u.uReady))
  return (mix as (a: TslNode, b: TslNode, t: TslNode) => TslNode)(base, sample.rgb, w)
}

export function createOrthoDrapeColorNode(u: OrthoDrapeUniforms) {
  return Fn(() => drapeMix(u, materialColor))()
}

export function createOrthoDrapeTexture(): Texture {
  const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null
  if (canvas) {
    canvas.width = 1
    canvas.height = 1
  }
  const map = new Texture(canvas ?? undefined)
  map.colorSpace = SRGBColorSpace
  map.flipY = false
  map.generateMipmaps = true
  map.minFilter = LinearMipmapLinearFilter
  map.magFilter = LinearFilter
  map.wrapS = ClampToEdgeWrapping
  map.wrapT = ClampToEdgeWrapping
  map.needsUpdate = true
  return map
}

export function createOrthoDrapeUniforms(map: Texture): OrthoDrapeUniforms {
  return {
    map,
    uWinMinX: uniform(0),
    uWinMinZ: uniform(0),
    uSpanX: uniform(1),
    uSpanZ: uniform(1),
    uReady: uniform(0),
    uOpacity: uniform(1)
  }
}

function isMesh(object: Object3D): object is Mesh {
  return Boolean((object as Mesh & { isMesh?: boolean }).isMesh)
}

function materialSlots(mesh: Mesh): Material[] {
  return Array.isArray(mesh.material) ? mesh.material.filter(Boolean) : mesh.material ? [mesh.material] : []
}

function isWxyxModelRoot(object: Object3D): boolean {
  let walk: Object3D | null = object
  while (walk) {
    const blob = `${walk.userData?.modelUrl ?? ''} ${walk.userData?.modelName ?? ''} ${walk.name}`
    if (/WXYX/i.test(blob)) return true
    walk = walk.parent
  }
  return false
}

/**
 * 只挂到 WXYX 大地形；保留烘焙 map 作为窗外底图。
 */
export function applyOrthoDrapeToRoot(
  root: Object3D,
  uniforms: OrthoDrapeUniforms,
  _meshNamePattern?: RegExp
): Material[] {
  void _meshNamePattern
  const touched: Material[] = []
  const drapeNode = createOrthoDrapeColorNode(uniforms)
  const seen = new WeakSet<Material>()

  root.traverse((object) => {
    if (!isMesh(object)) return
    if (!isWxyxModelRoot(object)) return

    const mats = materialSlots(object)
    for (let i = 0; i < mats.length; i++) {
      let mat = mats[i]
      if (!mat || seen.has(mat)) continue
      seen.add(mat)

      const upgraded = upgradeToNodeMaterial(mat)
      if (upgraded !== mat) {
        if (Array.isArray(object.material)) object.material[i] = upgraded
        else object.material = upgraded
        mat = upgraded
      }

      const nodeMat = mat as Material & { colorNode?: unknown; needsUpdate: boolean }
      const prev = nodeMat.colorNode
      nodeMat.colorNode = prev ? Fn(() => drapeMix(uniforms, prev))() : drapeNode
      nodeMat.needsUpdate = true
      touched.push(mat)
    }
  })

  return touched
}

export function uploadOrthoComposite(
  map: Texture,
  image: CanvasImageSource,
  winMinLocal: { x: number; y: number },
  winMaxLocal: { x: number; y: number },
  uniforms: OrthoDrapeUniforms
) {
  map.image = image as never
  map.colorSpace = SRGBColorSpace
  map.flipY = false
  map.needsUpdate = true

  const spanX = Math.max(1e-3, winMaxLocal.x - winMinLocal.x)
  const spanZ = Math.max(1e-3, winMaxLocal.y - winMinLocal.y)
  uniforms.uWinMinX.value = winMinLocal.x
  uniforms.uWinMinZ.value = winMinLocal.y
  uniforms.uSpanX.value = spanX
  uniforms.uSpanZ.value = spanZ
  uniforms.uReady.value = 1
}
