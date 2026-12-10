import { MeshletDrawingPipeline } from 'three/addons/pipelines/MeshletDrawingPipeline.js'

/**
 * three.js MeshletDrawingPipeline turns itself off when logarithmicDepthBuffer
 * is on (HZB compares perspective NDC z to written depth). Re-enable meshlets
 * after begin(); keep occlusionCulling off when creating the pipeline.
 */
let patched = false

export function allowMeshletsWithLogarithmicDepth() {
  if (patched) return
  patched = true

  const proto = MeshletDrawingPipeline.prototype as MeshletDrawingPipeline & {
    begin: (camera: unknown, renderContext: unknown) => void
    _ready?: boolean
    _meshletsSupported?: boolean
    _meshletsEnabled?: boolean
    renderer: {
      logarithmicDepthBuffer: boolean
      reversedDepthBuffer: boolean
      localClippingEnabled: boolean
      clippingPlanes?: unknown[]
      backend: { isWebGPUBackend?: boolean }
      getRenderTarget: () => {
        isCubeRenderTarget?: boolean
        isRenderTarget?: boolean
        depth: number
      } | null
      getRenderObjectFunction: () => unknown
    }
  }

  const originalBegin = proto.begin
  proto.begin = function (this: typeof proto, camera: unknown, renderContext: unknown) {
    originalBegin.call(this, camera, renderContext)

    const renderer = this.renderer
    // Stock meshlets also switch themselves off under a reversed depth buffer.
    // Cluster LOD and frustum culling are depth-convention independent; only the
    // HZB occlusion test is not, so the pipeline must be created with it off.
    if (renderer.logarithmicDepthBuffer !== true && renderer.reversedDepthBuffer !== true) return
    if (this._ready !== true || renderer.backend.isWebGPUBackend !== true) return
    if (renderer.localClippingEnabled === true) return
    if (renderer.clippingPlanes !== undefined && renderer.clippingPlanes.length > 0) return

    const cam = camera as { isArrayCamera?: boolean; isPerspectiveCamera?: boolean }
    if (cam.isArrayCamera === true) return

    const renderTarget = renderer.getRenderTarget()
    if (
      renderTarget !== null &&
      ((renderTarget as { isCubeRenderTarget?: boolean }).isCubeRenderTarget === true ||
        renderTarget.depth > 1)
    ) {
      return
    }

    this._meshletsSupported = true
    this._meshletsEnabled =
      renderer.getRenderObjectFunction() === null && cam.isPerspectiveCamera === true
  }
}
