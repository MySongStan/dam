import path from 'node:path'
import { boundingVolumeBox, toLocal } from './geo.mjs'
import { geometricErrorForDepth } from './quadtree.mjs'
import { writeJson } from './paths.mjs'

export function buildTilesetJson({ config, nodes, tileMeta, tilesetDir }) {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const rootError = config.tiles.rootGeometricError
  const factor = config.tiles.errorFactor

  // Skirt verts sit skirtDepth below the surface; BV must contain them.
  const skirt = config.tiles?.skirtDepth ?? 0

  function makeNode(id) {
    const n = byId.get(id)
    const meta = tileMeta.get(id)
    const z0 = (meta?.minH ?? config.origin.z) - skirt
    const z1 = meta?.maxH ?? config.origin.z + 100
    const corners = [
      toLocal(n.bounds.west, n.bounds.south, z0, config.origin, config.axis),
      toLocal(n.bounds.east, n.bounds.south, z0, config.origin, config.axis),
      toLocal(n.bounds.west, n.bounds.north, z0, config.origin, config.axis),
      toLocal(n.bounds.east, n.bounds.north, z0, config.origin, config.axis),
      toLocal(n.bounds.west, n.bounds.south, z1, config.origin, config.axis),
      toLocal(n.bounds.east, n.bounds.south, z1, config.origin, config.axis),
      toLocal(n.bounds.west, n.bounds.north, z1, config.origin, config.axis),
      toLocal(n.bounds.east, n.bounds.north, z1, config.origin, config.axis)
    ]

    const uri = path.posix.join(String(n.depth), String(n.x), `${n.y}.glb`)
    const node = {
      boundingVolume: { box: boundingVolumeBox(corners) },
      geometricError: geometricErrorForDepth(rootError, factor, n.depth),
      refine: config.tiles.refine || 'REPLACE',
      content: { uri }
    }

    if (n.children?.length) {
      node.children = n.children.map((cid) => makeNode(cid))
    }
    return node
  }

  const tileset = {
    asset: {
      version: '1.1',
      generator: 'mishi-terrain-3dtiles',
      extras: {
        crs: config.crs,
        origin: config.origin,
        bounds: config.bounds,
        axis: config.axis
      }
    },
    geometricError: rootError,
    root: makeNode('0/0/0')
  }

  const outFile = path.join(tilesetDir, 'tileset.json')
  writeJson(outFile, tileset)
  return outFile
}
