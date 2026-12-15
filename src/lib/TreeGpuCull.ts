import * as THREE from 'three/webgpu'
import {
  Fn,
  If,
  atomicAdd,
  atomicLoad,
  atomicStore,
  float,
  instanceIndex,
  int,
  storage,
  uint,
  uniform
} from 'three/tsl'

/**
 * GPU frustum cull + LOD pick + matrix compact → indirect draws.
 *
 * Single compact pass writes into one shared out-matrix buffer at
 * `offsets[bucket] + slot`. Each mesh keeps `count = bucket.capacity` (not the
 * shared buffer length) so shadow passes that ignore indirect args do not
 * multiply into totalCapacity×cascades.
 */

const WORKGROUP = 64
const INDIRECT_STRIDE = 5

export interface TreeGpuBucketTarget {
  species: number
  lod: number
  capacity: number
  leaf: THREE.InstancedMesh
  bark: THREE.InstancedMesh | null
  leafIndexCount: number
  barkIndexCount: number
}

export interface TreeGpuCullHandle {
  ready: boolean
  update: (renderer: THREE.WebGPURenderer, camera: THREE.Camera) => void
  writeSourceMatrices: (matrices: Float32Array) => void
  dispose: () => void
}

export interface TreeGpuCullOptions {
  positions: Float32Array
  radii: Float32Array
  matrices: Float32Array
  species: Uint32Array
  speciesCount: number
  lodCount: number
  lodDistances: number[]
  /** Metres; trees at or beyond this are culled (no LOD bucket). */
  farEnd?: number
  buckets: TreeGpuBucketTarget[]
}

function extractFrustumPlanes(camera: THREE.Camera, planes: THREE.Vector4[]) {
  const m = new THREE.Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse
  )
  const e = m.elements
  const rows: Array<[number, number, number, number]> = [
    [e[3] + e[0], e[7] + e[4], e[11] + e[8], e[15] + e[12]],
    [e[3] - e[0], e[7] - e[4], e[11] - e[8], e[15] - e[12]],
    [e[3] + e[1], e[7] + e[5], e[11] + e[9], e[15] + e[13]],
    [e[3] - e[1], e[7] - e[5], e[11] - e[9], e[15] - e[13]],
    [e[3] + e[2], e[7] + e[6], e[11] + e[10], e[15] + e[14]],
    [e[3] - e[2], e[7] - e[6], e[11] - e[10], e[15] - e[14]]
  ]
  for (let i = 0; i < 6; i++) {
    const [a, b, c, d] = rows[i]
    const len = Math.hypot(a, b, c) || 1
    planes[i].set(a / len, b / len, c / len, d / len)
  }
}

export function createTreeGpuCull(options: TreeGpuCullOptions): TreeGpuCullHandle | null {
  const {
    positions,
    radii,
    matrices,
    species,
    speciesCount,
    lodCount,
    lodDistances,
    buckets
  } = options
  const farEnd = options.farEnd ?? Number.POSITIVE_INFINITY

  const count = species.length
  const bucketCount = speciesCount * lodCount
  if (count === 0 || buckets.length !== bucketCount || lodCount < 1) return null
  if (lodDistances.length < lodCount) return null
  if (
    positions.length < count * 3 ||
    radii.length < count ||
    matrices.length < count * 16
  ) {
    return null
  }

  const posRadius = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) {
    posRadius[i * 4] = positions[i * 3]
    posRadius[i * 4 + 1] = positions[i * 3 + 1]
    posRadius[i * 4 + 2] = positions[i * 3 + 2]
    posRadius[i * 4 + 3] = radii[i]
  }

  const offsets = new Uint32Array(bucketCount)
  const capacityConsts = buckets.map((bucket) => Math.max(bucket.capacity, 1))
  let totalCapacity = 0
  for (let b = 0; b < bucketCount; b++) {
    offsets[b] = totalCapacity
    totalCapacity += capacityConsts[b]
  }

  const posRadiusAttr = new THREE.StorageBufferAttribute(posRadius, 4)
  const speciesAttr = new THREE.StorageBufferAttribute(new Uint32Array(species), 1)
  const sourceMatrixAttr = new THREE.StorageBufferAttribute(matrices.slice(), 16)
  const counterAttr = new THREE.StorageBufferAttribute(new Uint32Array(bucketCount), 1)
  const capacityAttr = new THREE.StorageBufferAttribute(new Uint32Array(capacityConsts), 1)
  const outMatrixAttr = new THREE.StorageInstancedBufferAttribute(totalCapacity, 16)

  const drawCount = bucketCount * 2
  const indirectArray = new Uint32Array(drawCount * INDIRECT_STRIDE)
  for (let b = 0; b < bucketCount; b++) {
    const leafBase = (b * 2 + 0) * INDIRECT_STRIDE
    const barkBase = (b * 2 + 1) * INDIRECT_STRIDE
    indirectArray[leafBase] = Math.max(buckets[b].leafIndexCount, 0)
    indirectArray[leafBase + 4] = offsets[b]
    indirectArray[barkBase] = Math.max(buckets[b].barkIndexCount, 0)
    indirectArray[barkBase + 4] = offsets[b]
  }
  const indirectAttr = new THREE.IndirectStorageBufferAttribute(indirectArray, INDIRECT_STRIDE)

  const posRadiusNode = storage(posRadiusAttr, 'vec4', count)
  const speciesNode = storage(speciesAttr, 'uint', count)
  const sourceMatrixNode = storage(sourceMatrixAttr, 'mat4', count)
  const counterNode = storage(counterAttr, 'uint', bucketCount).toAtomic()
  const capacityNode = storage(capacityAttr, 'uint', bucketCount)
  const outMatrixNode = storage(outMatrixAttr, 'mat4', totalCapacity)
  const indirectNode = storage(indirectAttr, 'uint', drawCount * INDIRECT_STRIDE)

  const planeValues = Array.from({ length: 6 }, () => new THREE.Vector4())
  const planeUniforms = planeValues.map((plane) => uniform(plane))
  const cameraPosUniform = uniform(new THREE.Vector3())
  const lodDistUniforms = lodDistances.map((d) => uniform(d))
  const farEndUniform = uniform(farEnd)

  const sharedMatrix = outMatrixAttr as unknown as THREE.InstancedBufferAttribute
  for (let b = 0; b < bucketCount; b++) {
    const bucket = buckets[b]
    const leafOffset = (b * 2 + 0) * INDIRECT_STRIDE * 4
    const barkOffset = (b * 2 + 1) * INDIRECT_STRIDE * 4
    // Per-bucket capacity — never totalCapacity (shadow passes ignore indirect).
    const meshCount = capacityConsts[b]

    bucket.leaf.instanceMatrix = sharedMatrix
    bucket.leaf.count = meshCount
    bucket.leaf.visible = true
    bucket.leaf.frustumCulled = false
    bucket.leaf.geometry.setIndirect(indirectAttr, leafOffset)

    if (bucket.bark) {
      bucket.bark.instanceMatrix = sharedMatrix
      bucket.bark.count = meshCount
      bucket.bark.visible = true
      bucket.bark.frustumCulled = false
      // Shadows ignore indirect firstInstance and would draw the wrong slice
      // (and at full capacity). Keep tree shadows off on the GPU path.
      bucket.bark.castShadow = false
      bucket.bark.geometry.setIndirect(indirectAttr, barkOffset)
    }
    bucket.leaf.castShadow = false
  }

  const resetNode = Fn(() => {
    const i = instanceIndex
    If(i.lessThan(uint(bucketCount)), () => {
      atomicStore(counterNode.element(i), uint(0))
    })
    If(i.lessThan(uint(drawCount)), () => {
      const base = i.mul(uint(INDIRECT_STRIDE))
      indirectNode.element(base.add(uint(1))).assign(uint(0))
    })
  })()
    .compute(Math.max(drawCount, bucketCount), [WORKGROUP])
    .setName('TreeCullReset')

  const cullNode = Fn(() => {
    const i = instanceIndex
    If(i.lessThan(uint(count)), () => {
      const pr = posRadiusNode.element(i).toVar('pr')
      const center = pr.xyz.toVar('center')
      const radius = pr.w.toVar('radius')
      const culled = int(0).toVar('culled')

      for (let p = 0; p < 6; p++) {
        const plane = planeUniforms[p]
        If(plane.xyz.dot(center).add(plane.w).lessThan(radius.negate()), () => {
          culled.assign(int(1))
        })
      }

      If(culled.equal(int(0)), () => {
        const dist = float(center.distance(cameraPosUniform)).toVar('dist')
        If(dist.greaterThanEqual(farEndUniform), () => {
          culled.assign(int(1))
        })
        If(culled.equal(int(0)), () => {
          const lod = int(0).toVar('lod')
          // Cascading thresholds: same order as CPU assignLOD (higher distance wins).
          for (let level = 1; level < lodCount; level++) {
            If(dist.greaterThanEqual(lodDistUniforms[level]), () => {
              lod.assign(int(level))
            })
          }

          const speciesId = speciesNode.element(i).toVar('speciesId')
          const bucket = speciesId.mul(uint(lodCount)).add(uint(lod)).toVar('bucket')
          const slot = atomicAdd(counterNode.element(bucket), uint(1)).toVar('slot')
          const matrix = sourceMatrixNode.element(i).toVar('matrix')

          for (let b = 0; b < bucketCount; b++) {
            If(bucket.equal(uint(b)), () => {
              If(slot.lessThan(uint(capacityConsts[b])), () => {
                outMatrixNode.element(uint(offsets[b]).add(slot)).assign(matrix)
              })
            })
          }
        })
      })
    })
  })()
    .compute(count, [WORKGROUP])
    .setName('TreeCullCompact')

  const finalizeNode = Fn(() => {
    const b = instanceIndex
    If(b.lessThan(uint(bucketCount)), () => {
      const raw = atomicLoad(counterNode.element(b)).toVar('raw')
      const cap = capacityNode.element(b).toVar('cap')
      const clipped = raw.greaterThan(cap).select(cap, raw).toVar('n')
      const leafCountIndex = b.mul(uint(2)).mul(uint(INDIRECT_STRIDE)).add(uint(1))
      const barkCountIndex = b
        .mul(uint(2))
        .add(uint(1))
        .mul(uint(INDIRECT_STRIDE))
        .add(uint(1))
      indirectNode.element(leafCountIndex).assign(clipped)
      indirectNode.element(barkCountIndex).assign(clipped)
    })
  })()
    .compute(bucketCount, [WORKGROUP])
    .setName('TreeCullFinalize')

  let disposed = false

  return {
    ready: true,
    update(renderer, camera) {
      if (disposed) return
      extractFrustumPlanes(camera, planeValues)
      cameraPosUniform.value.copy(camera.position)
      renderer.compute(resetNode)
      renderer.compute(cullNode)
      renderer.compute(finalizeNode)
    },
    writeSourceMatrices(next: Float32Array) {
      if (disposed || next.length < count * 16) return
      ;(sourceMatrixAttr.array as Float32Array).set(next.subarray(0, count * 16))
      sourceMatrixAttr.needsUpdate = true
    },
    dispose() {
      disposed = true
      const dummy = new THREE.InstancedBufferAttribute(new Float32Array(16), 16)
      for (const bucket of buckets) {
        if (bucket.bark && bucket.bark.instanceMatrix === sharedMatrix) {
          bucket.bark.instanceMatrix = dummy
        }
        if (bucket.leaf.instanceMatrix === sharedMatrix) {
          bucket.leaf.instanceMatrix = dummy
        }
      }
    }
  }
}
