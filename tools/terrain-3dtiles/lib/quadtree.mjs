import { boundsHeight, boundsWidth } from './geo.mjs'

/**
 * Build a full quadtree descriptor list (depth-first).
 * Child order: SW, SE, NW, NE (x then y).
 */
export function buildQuadtree(rootBounds, maxDepth) {
  const nodes = []

  function walk(bounds, depth, x, y) {
    const id = `${depth}/${x}/${y}`
    const node = {
      id,
      depth,
      x,
      y,
      bounds: { ...bounds },
      children: []
    }
    nodes.push(node)

    if (depth < maxDepth) {
      const mx = (bounds.west + bounds.east) * 0.5
      const my = (bounds.south + bounds.north) * 0.5
      const quads = [
        { x: x * 2, y: y * 2, b: { west: bounds.west, east: mx, south: bounds.south, north: my } },
        { x: x * 2 + 1, y: y * 2, b: { west: mx, east: bounds.east, south: bounds.south, north: my } },
        { x: x * 2, y: y * 2 + 1, b: { west: bounds.west, east: mx, south: my, north: bounds.north } },
        {
          x: x * 2 + 1,
          y: y * 2 + 1,
          b: { west: mx, east: bounds.east, south: my, north: bounds.north }
        }
      ]
      for (const q of quads) {
        const child = walk(q.b, depth + 1, q.x, q.y)
        node.children.push(child.id)
      }
    }
    return node
  }

  walk(rootBounds, 0, 0, 0)
  return nodes
}

export function geometricErrorForDepth(rootError, errorFactor, depth) {
  return rootError * Math.pow(errorFactor, depth)
}

export function summarizeTree(nodes) {
  const byDepth = new Map()
  for (const n of nodes) {
    byDepth.set(n.depth, (byDepth.get(n.depth) || 0) + 1)
  }
  const root = nodes[0]
  return {
    nodeCount: nodes.length,
    maxDepth: Math.max(...nodes.map((n) => n.depth)),
    rootSizeMeters: {
      width: boundsWidth(root.bounds),
      height: boundsHeight(root.bounds)
    },
    perDepth: Object.fromEntries(byDepth)
  }
}
