import { Billboard } from '@dgreenheck/ez-tree'
import * as THREE from 'three/webgpu'

/**
 * Shared forest field knobs for TreeMeshletLayer and TreeScatterLayer.
 * Canopy LOD, species mix and spacing stay the same; only how trunks are
 * drawn differs (meshlet clusters vs instanced / GPU-cull buckets).
 */

export interface TreeFieldSpecies {
  preset: string
  weight: number
  leafLift: THREE.Color
  evergreen?: boolean
  /** Only used by random surface scatter (authored points use placement scale). */
  heightFactor?: number
}

export interface TreeLeafLodDetail {
  sectionStride?: number
  segmentFactor?: number
  leafStride?: number
  leafScale?: number
  billboard?: string
}

export interface TreeCanopyLodLevel {
  distance: number
  detail: TreeLeafLodDetail
}

/** Deterministic species / size stream when placing from authored points. */
export const TREE_FIELD_SEED = 20261203

export const TREE_FIELD_SPECIES: TreeFieldSpecies[] = [
  {
    preset: 'Pine Large',
    weight: 0.64,
    evergreen: true,
    heightFactor: 1,
    leafLift: new THREE.Color(1.0, 1.1, 0.95)
  },
  {
    preset: 'Pine Medium',
    weight: 0.26,
    evergreen: true,
    heightFactor: 1,
    leafLift: new THREE.Color(1.02, 1.08, 0.96)
  },
  {
    // Last entry takes the remainder, so this stays a sparse accent.
    preset: 'Oak Medium',
    weight: 0.1,
    heightFactor: 1,
    leafLift: new THREE.Color(1.0, 1.06, 0.95)
  }
]

export const TREE_PLACEMENT_MIN_SPACING = 8.5

/** Metres: below → near leaf cards; above → far billboard impostor. */
export const LEAF_NEAR_DISTANCE = 800
export const LEAF_NEAR_HYSTERESIS = 80
/** Far → distant impostor (fewer, larger cards). */
export const LEAF_DISTANT_DISTANCE = 1600
export const LEAF_DISTANT_HYSTERESIS = 120
/** Distant canopies are dropped past this; the photo terrain carries the forest. */
export const LEAF_FAR_END = 6000
/** Far impostors shrink over this last stretch (meshlet path); GPU path hard-culls. */
export const FAR_FADE_WIDTH = 600

/** Per-tree size jitter on authored placements (inclusive span around 1). */
export const TREE_SIZE_JITTER_MIN = 0.8
export const TREE_SIZE_JITTER_SPAN = 0.4

export const LEAF_NEAR_DETAIL: TreeLeafLodDetail = {
  sectionStride: 3,
  segmentFactor: 0.55,
  leafStride: 3,
  leafScale: 1.7
}

export const LEAF_FAR_DETAIL: TreeLeafLodDetail = {
  sectionStride: 16,
  segmentFactor: 0.18,
  leafStride: 28,
  leafScale: 3.6,
  billboard: Billboard.Double
}

export const LEAF_DISTANT_DETAIL: TreeLeafLodDetail = {
  sectionStride: 16,
  segmentFactor: 0.18,
  leafStride: 112,
  leafScale: 5.2,
  billboard: Billboard.Double
}

/**
 * Scatter / GPU-cull bucket table: near cards (+ bark) → far impostor → distant.
 * Distances match the meshlet leaf switch points.
 */
export const TREE_CANOPY_LOD_LEVELS: TreeCanopyLodLevel[] = [
  { distance: 0, detail: LEAF_NEAR_DETAIL },
  { distance: LEAF_NEAR_DISTANCE, detail: LEAF_FAR_DETAIL },
  { distance: LEAF_DISTANT_DISTANCE, detail: LEAF_DISTANT_DETAIL }
]

export function buildTreeSpeciesPlan(count: number, random: () => number): number[] {
  const plan: number[] = []
  let assigned = 0
  for (let i = 0; i < TREE_FIELD_SPECIES.length; i++) {
    const speciesCount =
      i === TREE_FIELD_SPECIES.length - 1
        ? count - assigned
        : Math.max(0, Math.round(count * TREE_FIELD_SPECIES[i].weight))
    assigned += speciesCount
    for (let j = 0; j < speciesCount; j++) plan.push(i)
  }
  for (let i = plan.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[plan[i], plan[j]] = [plan[j], plan[i]]
  }
  return plan
}

export function treeSizeJitter(random: () => number): number {
  return TREE_SIZE_JITTER_MIN + random() * TREE_SIZE_JITTER_SPAN
}
