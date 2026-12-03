/** Expand bounds by pad meters. */
export function paddedBounds(bounds, pad) {
  return {
    west: bounds.west - pad,
    east: bounds.east + pad,
    south: bounds.south - pad,
    north: bounds.north + pad
  }
}

export function boundsWidth(b) {
  return b.east - b.west
}

export function boundsHeight(b) {
  return b.north - b.south
}

/**
 * Quadtree depth so leaf edge ≤ orthoResolution * textureSize
 * (finest tile ground sampling ≤ source ortho m/px).
 */
export function suggestMaxDepth(bounds, orthoResolution, textureSize = 1024) {
  const leafEdge = orthoResolution * textureSize
  const rootEdge = Math.max(boundsWidth(bounds), boundsHeight(bounds))
  if (!(leafEdge > 0) || !(rootEdge > 0)) return 0
  return Math.max(0, Math.ceil(Math.log2(rootEdge / leafEdge)))
}

export function leafGroundResolution(bounds, maxDepth, textureSize = 1024) {
  const w = boundsWidth(bounds) / 2 ** maxDepth
  const h = boundsHeight(bounds) / 2 ** maxDepth
  return {
    leafWidth: w,
    leafHeight: h,
    mPerPxX: w / textureSize,
    mPerPxY: h / textureSize,
    mPerPxMax: Math.max(w, h) / textureSize
  }
}

/** Map EPSG:4543 (X east, Y north) → local ENU meters relative to origin. */
export function toLocal(x, y, z, origin, axis) {
  const east = x - origin.x
  const north = y - origin.y
  const up = z - (origin.z || 0)

  const sign = (spec) => (String(spec).startsWith('-') ? -1 : 1)
  const out = [0, 0, 0]
  const put = (spec, value) => {
    const a = String(spec).replace('-', '').replace('+', '').toUpperCase()
    const s = sign(spec)
    if (a === 'X') out[0] = s * value
    else if (a === 'Y') out[1] = s * value
    else if (a === 'Z') out[2] = s * value
  }
  put(axis.east, east)
  put(axis.up, up)
  put(axis.north, north)
  return out
}

/**
 * Oriented bounding box for 3D Tiles (center + half-axes), in local ENU.
 * Flat tile on XZ (or XY depending axis) — we use corners of bounds at zMin/zMax.
 */
export function boundingVolumeBox(localCorners) {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (const [x, y, z] of localCorners) {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    minZ = Math.min(minZ, z)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
    maxZ = Math.max(maxZ, z)
  }
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const cz = (minZ + maxZ) * 0.5
  const hx = (maxX - minX) * 0.5
  const hy = (maxY - minY) * 0.5
  const hz = (maxZ - minZ) * 0.5
  // box: center(3) + halfX(3) + halfY(3) + halfZ(3)
  return [cx, cy, cz, hx, 0, 0, 0, hy, 0, 0, 0, hz]
}
