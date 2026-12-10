import * as THREE from 'three/webgpu'

/**
 * A top-down map of where tree crowns are, for darkening the ground under and
 * behind them. The leaf cards cast no shadows (a shadow pass over every card
 * would cost as much as drawing them again), so without this the trees stand
 * on evenly lit ground and look pasted on.
 */
export interface TreeShadeMask {
  /** One channel: 0 = open ground, 1 = fully under crowns. */
  texture: THREE.DataTexture
  /** World x/z of the texture's (0, 0) corner. */
  origin: THREE.Vector2
  /** World size covered along x and z. */
  size: THREE.Vector2
  /** Mean tree height in metres, for how far the shade is thrown. */
  meanHeight: number
}

/** Floats per tree in the footprint list: x, z, crown radius, tree height. */
export const TREE_FOOTPRINT_STRIDE = 4

const TEXEL_METRES = 2.5
const MAX_SIZE = 2048
/** Clear border, so sampling outside the map (clamped) reads open ground. */
const MARGIN_METRES = 40
/** The shade reaches a little past the crown's own radius. */
const RADIUS_SCALE = 1.25
/** A single crown is not opaque. */
const CROWN_OPACITY = 0.85

export function bakeTreeShadeMask(footprints: Float32Array): TreeShadeMask | null {
  const count = Math.floor(footprints.length / TREE_FOOTPRINT_STRIDE)
  if (count === 0) return null

  let minX = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxZ = -Infinity
  let heightSum = 0
  for (let i = 0; i < count; i++) {
    const x = footprints[i * TREE_FOOTPRINT_STRIDE]
    const z = footprints[i * TREE_FOOTPRINT_STRIDE + 1]
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
    heightSum += footprints[i * TREE_FOOTPRINT_STRIDE + 3]
  }
  minX -= MARGIN_METRES
  minZ -= MARGIN_METRES
  const sizeX = maxX + MARGIN_METRES - minX
  const sizeZ = maxZ + MARGIN_METRES - minZ
  const texel = Math.max(TEXEL_METRES, Math.max(sizeX, sizeZ) / MAX_SIZE)
  const width = Math.max(1, Math.ceil(sizeX / texel))
  const height = Math.max(1, Math.ceil(sizeZ / texel))

  // Light that gets through: crowns multiply, so overlapping trees deepen the
  // shade without ever passing fully black.
  const through = new Float32Array(width * height).fill(1)
  for (let i = 0; i < count; i++) {
    const cx = (footprints[i * TREE_FOOTPRINT_STRIDE] - minX) / texel
    const cz = (footprints[i * TREE_FOOTPRINT_STRIDE + 1] - minZ) / texel
    // Never thinner than a texel, or small crowns would fall between samples.
    const radius = Math.max((footprints[i * TREE_FOOTPRINT_STRIDE + 2] * RADIUS_SCALE) / texel, 1)
    const x0 = Math.max(0, Math.floor(cx - radius))
    const x1 = Math.min(width - 1, Math.ceil(cx + radius))
    const z0 = Math.max(0, Math.floor(cz - radius))
    const z1 = Math.min(height - 1, Math.ceil(cz + radius))
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, z + 0.5 - cz) / radius
        if (d >= 1) continue
        // Solid to 40% of the radius, then a smooth edge.
        const t = Math.min(1, (1 - d) / 0.6)
        through[z * width + x] *= 1 - CROWN_OPACITY * t * t * (3 - 2 * t)
      }
    }
  }

  const data = new Uint8Array(width * height)
  for (let i = 0; i < data.length; i++) data[i] = Math.round((1 - through[i]) * 255)

  const texture = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.UnsignedByteType)
  texture.name = 'TreeShadeMask'
  texture.wrapS = THREE.ClampToEdgeWrapping
  texture.wrapT = THREE.ClampToEdgeWrapping
  texture.magFilter = THREE.LinearFilter
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.generateMipmaps = true
  texture.needsUpdate = true

  return {
    texture,
    origin: new THREE.Vector2(minX, minZ),
    size: new THREE.Vector2(width * texel, height * texel),
    meanHeight: heightSum / count
  }
}
