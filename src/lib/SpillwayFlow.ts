import * as THREE from 'three/webgpu'
import {
  Fn,
  abs,
  attribute,
  cameraViewMatrix,
  cos,
  cross,
  dFdx,
  dFdy,
  diffuseColor,
  dot,
  exp,
  faceDirection,
  float,
  fract,
  length,
  max,
  min,
  mix,
  mrt,
  mx_noise_float,
  normalize,
  positionGeometry,
  positionLocal,
  positionView,
  pow,
  property,
  saturate,
  sign,
  smoothstep,
  sqrt,
  step,
  transformDirection,
  varying,
  vec2,
  vec3,
  vec4
} from 'three/tsl'
import { WATER_SURFACE_MARK } from './ReservoirWater'
import {
  SPILLWAY_GRAVITY,
  SPILLWAY_IDLE,
  SPILLWAY_IDLE_SPEED,
  SPILLWAY_JET_ANGLE,
  SPILLWAY_JET_SLOWEST,
  SPILLWAY_SPEED_LIP,
  jetFlightSeconds,
  jetPosition,
  spillwaySpeed,
  type SpillwayLayout,
  type SpillwaySection,
  type SpillwayState
} from './SpillwayLayout'

/**
 * The fast white water of the spillway, in three meshes that lie just above
 * the thin sheet the river material draws along the same strip:
 *
 * - the sheet running down the concrete chute, from the portal to the lip;
 * - the jet the lip throws through the air, a closed ribbon whose vertices
 *   are placed along the ballistic path in the vertex shader;
 * - the foam on the river where the jet lands, trailing away downstream.
 *
 * Nothing is updated on the CPU: all three animate from the uniforms of the
 * `SpillwayState`. All are ordinary lit materials, so sun, shadow, sky and
 * night act on them as on anything else.
 *
 * The foam pattern is laid out in "travel time": the seconds the water takes
 * to reach a point from the portal. A feature keeps its travel time less the
 * time now, so it runs at the real speed of the water, faster and longer down
 * the chute, and on along the jet without a seam at the lip.
 */

export interface SpillwayFlowHandle {
  /** Everything drawn; add to the scene root. */
  object: THREE.Object3D
  dispose(): void
}

// --- The sheet in the chute --------------------------------------------------

/** Quads from wall to wall of the chute sheet. */
const SHEET_COLUMNS = 10
/** Depth of the water in the middle of the portal section, in metres: gate shut, and fully open. */
const DEPTH_IDLE = 0.12
const DEPTH_FULL = 1.2
/** The sheet thins as the chute widens: its depth goes with (portal width / width) to this power. */
const DEPTH_THINNING = 0.6
/** Share of the depth lost at the walls; the middle runs deeper. */
const DEPTH_CROWN = 0.25
/** The sheet is never nearer than this to the strip under it, in metres. */
const DEPTH_LEAST = 0.06

/** Metres over which the surge of an opening gate rises from the idle sheet to the full depth. */
const FRONT_LENGTH = 5
/** Height of the roller riding on the surge, as a share of the step in depth. */
const FRONT_ROLL = 0.6
/** Metres the line of the surge wanders up and down the chute across its width. */
const FRONT_RAGGED = 1.6
/** Metres of solid foam trailing behind the surge. */
const FRONT_FOAM_TRAIL = 22
/** Discharge above idle (0..1) at which an opening gate sends a visible surge. */
const FRONT_LEAST_SURGE = 0.12

/**
 * Speed in m/s at which a second of travel time is laid out as pattern: the
 * features below have their stated length where the water runs this fast, and
 * are shorter above it and longer below.
 */
const PATTERN_SPEED = 15
/**
 * The scales of the foam pattern: `width` across and `length` along the flow
 * in metres, `rate` the share of the water's speed it travels at, `weight` its
 * share of the pattern. A `fine` one fades out far from the camera.
 */
const FLOW_LAYERS: readonly { width: number; length: number; rate: number; weight: number; fine?: boolean }[] = [
  // Long streaks.
  { width: 0.8, length: 18, rate: 1, weight: 0.7 },
  // Torn patches, lagging a little.
  { width: 1.6, length: 11, rate: 0.9, weight: 0.36 },
  // Grain, running ahead.
  { width: 0.4, length: 2.2, rate: 1.07, weight: 0.3, fine: true }
]

/** Share of the surface that self-aeration has whitened at the portal and at the lip, gate fully open. */
const AIR_PORTAL = 0.1
const AIR_LIP = 0.95
/** Below 1 the water whitens sooner down the chute, above 1 later. */
const AIR_CURVE = 0.7
/** Share of that aeration the idle sheet has. */
const AIR_IDLE = 0.6
/** Level of the pattern above which there is foam: where the water is clear, and where it is all air. */
const FOAM_LEVEL_CLEAR = 0.5
const FOAM_LEVEL_WHITE = -0.42
/** Half-width of the edge of a foam patch, in the pattern's own units. */
const FOAM_SOFT = 0.34

/** Clear water: in the troughs of the pattern, and where turbulence sends more light back. */
const CLEAR_COLOR = [0.045, 0.17, 0.165] as const
const CLEAR_LIGHT = [0.1, 0.3, 0.28] as const
/** Foam at its brightest (not 1: the exposure is high and pure white burns out), and in the dips of the pattern. */
const FOAM_COLOR = [0.76, 0.78, 0.77] as const
const FOAM_DIM = [0.5, 0.57, 0.57] as const
/**
 * How much clear water hides of the river material's own sheet under it: the
 * idle sheet, and the gate fully open. Foam hides all of it.
 */
const CLEAR_OPACITY_IDLE = 0.75
const CLEAR_OPACITY_FULL = 0.9
const CLEAR_ROUGHNESS = 0.14
const FOAM_ROUGHNESS = 0.8

/** Height in metres of the relief the pattern gives the surface for the light: idle sheet, and gate fully open. */
const RELIEF_IDLE = 0.03
const RELIEF_FULL = 0.12
/** Extra relief in the foam behind the surge, in metres. */
const FRONT_RELIEF = 0.15
/** Metres from the camera between which the relief and the grain fade out, being smaller than a pixel beyond. */
const DETAIL_NEAR = 180
const DETAIL_FAR = 700

/** Metres along the chute between two standing shock waves off the same wall. */
const SHOCK_SPACING = 26
/** Metres a shock wave runs down the chute for each metre it crosses. */
const SHOCK_SLOPE = 4
/** Narrowness of a shock's crest: higher is a thinner line. */
const SHOCK_SHARPNESS = 6
/** Height of a shock's crest in metres, for the light. */
const SHOCK_HEIGHT = 0.18
/** How much a crest raises the foam pattern. */
const SHOCK_FOAM = 0.35
/** Share of the spacing the moving pattern shakes a crest by. */
const SHOCK_WOBBLE = 0.06
/** Metres the chute must have widened since the portal for the shocks to be at full strength. */
const SHOCK_WIDENING = 3
/** Strength of the shocks under the idle sheet. */
const SHOCK_IDLE = 0.35

// --- The jet off the lip -----------------------------------------------------

/** Quads along the flight and across the jet, on each of its two surfaces. */
const JET_ROWS = 56
const JET_COLUMNS = 14
/** Jet strength under which the ribbon is folded away to a point and draws nothing. */
const JET_LEAST = 0.004
/** Jet strength by which it has faded in fully. */
const JET_FADE_IN = 0.1
/** The ribbon runs on this far past the landing, as a share of the flight, to end under the foam. */
const JET_OVERSHOOT = 1.05
/** Speed in m/s at which each edge of the jet moves outward as it flies. */
const JET_SPREAD = 1.1
/** Thickness of a jet that is only starting, as a share of a full one's. */
const JET_THIN = 0.4
/** Growth of the jet's thickness for every second in the air, as it takes in air and breaks up. */
const JET_THICKEN = 0.9
/** Share of the flight over which the flat sheet leaving the lip rounds into a lens. */
const JET_ROUNDING = 0.2
/** Bluntness of the lens's edges: 2 is an ellipse, higher is flatter with steeper sides. */
const JET_EDGE_POWER = 4
/** Metres the surfaces of the jet heave by at the end of the flight. */
const JET_WOBBLE = 0.45
/** Size of that heaving across and along the jet, in metres. */
const JET_WOBBLE_SIZE = [3, 7] as const
/** Share of the flight by which what was still clear water at the lip has turned white. */
const JET_WHITEN = 0.22
/** Share of the flight from which the edges begin to tear into strands. */
const JET_TEAR_FROM = 0.4
/** Share of the jet's half-width the torn fringe takes up at the end. */
const JET_FRINGE = 0.45
/** How far the strands reach in from the fringe, as a share of the half-width. */
const JET_RAGGED = 0.9
/** Size of the strands across and along the jet, in metres. */
const JET_STRAND_SIZE = [0.7, 9] as const
/** Share of the flight from which holes open in the jet. */
const JET_HOLES_FROM = 0.6
/** Size of the holes across and along the jet, in metres. */
const JET_HOLE_SIZE = [1.5, 6] as const
/**
 * Level of the hole pattern under which the jet is open, where the holes
 * first appear and at its end: higher is more hole (-0.9 next to none, 0 half).
 */
const JET_HOLE_LEVEL_FIRST = -0.9
const JET_HOLE_LEVEL = -0.04
/** Softness of the rim of a hole, in the pattern's own units. */
const JET_HOLE_SOFT = 0.25
/** Share of the ribbon's length from which it fades out into the foam. */
const JET_END_FADE = 0.93
const JET_OPACITY = 0.97
const JET_ROUGHNESS = 0.85
/** Height in metres of the relief of the jet's strands, for the light. */
const JET_RELIEF = 0.18
/** Light that comes through the jet to its underside, as a share of what falls on it. */
const JET_UNDERGLOW = 0.16

// --- The foam where it lands -------------------------------------------------

/** Quads from bank to bank of the foam on the river. */
const PLUNGE_COLUMNS = 14
/** Metres the foam lies above the river strip, and the distance below the lip over which it rises to that. */
const PLUNGE_LIFT = 0.25
const PLUNGE_LIFT_LIP = 0.04
const PLUNGE_LIFT_RAMP = 4
/** Metres below the lip at which the idle sheet falls into the river. */
const IDLE_FALL = 2
/** Amount of foam there with no jet, against 1 under a jet. */
const IDLE_FOAM = 0.55
/** Half-length along the river of the boiling patch, in metres: under the idle sheet, and under a full jet. */
const IMPACT_RADIUS_IDLE = 2.5
const IMPACT_RADIUS = 9
/** Metres the patch reaches beyond each edge of what falls into it: the idle sheet, and a jet. */
const IMPACT_MARGIN_IDLE = 0.5
const IMPACT_MARGIN = 3
/** Size in metres of the bubbling inside the patch, and how fast it changes. */
const BOIL_SIZE = 2.6
const BOIL_RATE = 0.9
/** Metres the surface of the patch stands above the river under a full jet. */
const BOIL_HEIGHT = 0.6
/** Size in metres of the billows surging out of the patch, their speed in m/s, and how many lobes go round it. */
const BILLOW_SIZE = 4
const BILLOW_SPEED = 2.2
const BILLOW_LOBES = 2.5
/**
 * Metres from the landing point inside which the billows stop narrowing toward
 * it. Laid out by direction alone they would all meet there in a star of rays.
 */
const BILLOW_CORE = 4
/** Metres between the rings spreading from the patch, and the seconds between two leaving it. */
const RING_SPACING = 7
const RING_PERIOD = 1.7
/** How far the rings and billows reach, in radii of the patch, and how opaque they are. */
const HALO_REACH = 2.4
const HALO_OPACITY = 0.7
/** Metres downstream of the landing over which the foam streaks thin out to nothing. */
const TRAIL_LENGTH = 80
/** Share of that length the trail of the idle sheet has. */
const TRAIL_IDLE = 0.75
/** Speed in m/s at which the river carries the streaks away. */
const TRAIL_SPEED = 8
/** Size of the streaks, and of the flecks between them, across and along the river in metres. */
const TRAIL_STREAK_SIZE = [1.3, 11] as const
const TRAIL_FLECK_SIZE = [0.5, 3.5] as const
/** Level of the streak pattern above which there is foam: just below the landing, and at the end of the trail. */
const TRAIL_LEVEL_NEAR = -0.3
const TRAIL_LEVEL_FAR = 0.5
const TRAIL_SOFT = 0.3
/** Metres the trail widens on each side for every metre it runs downstream. */
const TRAIL_SPREAD = 0.12
/** Share of the river's width at each bank, and metres at the end of the strip, over which the foam fades out. */
const PLUNGE_BANK_FADE = 0.06
const PLUNGE_END_FADE = 8
/** Height in metres of the relief of the boiling patch, for the light. */
const PLUNGE_RELIEF = 0.3
const PLUNGE_OPACITY = 0.95
const PLUNGE_ROUGHNESS = 0.85

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShaderNode = any

const TWO_PI = Math.PI * 2

/** What the three parts share: the place, the state and the pattern. */
interface FlowContext {
  layout: SpillwayLayout
  state: SpillwayState
  /** World position of the group everything is built around: the middle of the lip. */
  origin: THREE.Vector3
  renderOrder: number
  /** Width in metres that the chute's 0..1 across is laid out over for the pattern, which follows the streamlines. */
  fanWidth: number
  /** Seconds the water takes from the portal to each section of the chute, gate fully open. */
  travel: number[]
  /** The same to the lip. */
  travelLip: number
  /** Depth of the sheet at the lip, as a share of the depth at the portal. */
  thinLip: number
  /** Discharge above the idle sheet, 0..1. */
  strength: ShaderNode
}

/**
 * The foam pattern at a point of the flow: about -0.6..0.6, high where foam
 * forms first. `fan` is metres across the flow from its middle, `travel` the
 * seconds from the portal with the gate fully open, `share` the share of that
 * speed this water runs at, and `detail` 1 near the camera to 0 far from it.
 */
function flowField(
  state: SpillwayState,
  fan: ShaderNode,
  travel: ShaderNode,
  share: number,
  detail: ShaderNode
): ShaderNode {
  let field: ShaderNode = float(0)
  FLOW_LAYERS.forEach((layer, index) => {
    const along = travel.sub(state.time.mul(share * layer.rate)).mul(PATTERN_SPEED / layer.length)
    // Shifted, so that no two layers, and neither of the two speeds, show the same shapes.
    const across = fan.div(layer.width).add(index * 17.3 + share * 41.7)
    const value: ShaderNode = mx_noise_float(vec2(across, along))
    field = field.add(layer.fine ? value.mul(detail).mul(layer.weight) : value.mul(layer.weight))
  })
  return field
}

/** Depth of the chute sheet in metres. `across` is -1 at the left wall to 1 at the right, `flow` 0 idle to 1 full. */
function sheetDepth(thin: ShaderNode, across: ShaderNode, flow: ShaderNode): ShaderNode {
  const crown = float(1).sub(across.mul(across).mul(DEPTH_CROWN))
  return mix(float(DEPTH_IDLE), float(DEPTH_FULL), flow).mul(thin).mul(crown)
}

/**
 * Tilts a view-space normal by the slope of a height in metres, taken from one
 * pixel to the next. `facing` is -1 on a back face whose normal was turned round.
 */
function bump(normal: ShaderNode, height: ShaderNode, facing?: ShaderNode): ShaderNode {
  const sigmaX: ShaderNode = dFdx(positionView)
  const sigmaY: ShaderNode = dFdy(positionView)
  const r1: ShaderNode = cross(sigmaY, normal)
  const r2: ShaderNode = cross(normal, sigmaX)
  const area: ShaderNode = dot(sigmaX, r1)
  const det = facing ? area.mul(facing) : area
  const gradient = sign(det).mul(dFdx(height).mul(r1).add(dFdy(height).mul(r2)))
  // Seen edge-on the area is nothing, and so is the gradient: the normal is left as it was.
  return normalize(max(abs(det), 1e-7).mul(normal).sub(gradient))
}

/** 1 near the camera, 0 where the fine scales of the pattern are smaller than a pixel. */
const nearDetail = (): ShaderNode => smoothstep(DETAIL_NEAR, DETAIL_FAR, length(positionView)).oneMinus()

/**
 * Triangles of a grid of `rows` by `columns` quads whose vertices are stored
 * row by row from index `first`, wound so that the grid faces `facing`.
 */
function gridIndex(position: Float32Array, rows: number, columns: number, facing: THREE.Vector3, first = 0): number[] {
  const at = (row: number, column: number) => first + row * (columns + 1) + column
  const point = (index: number) => new THREE.Vector3().fromArray(position, index * 3)
  // The middle quad: the ends of a grid may be folded to nothing.
  const row = Math.min(rows - 1, Math.floor(rows / 2))
  const column = Math.min(columns - 1, Math.floor(columns / 2))
  const a = point(at(row, column))
  const b = point(at(row, column + 1))
  const c = point(at(row + 1, column))
  const flip = b.sub(a).cross(c.sub(a)).dot(facing) < 0

  const index: number[] = []
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k < columns; k++) {
      const p = at(r, k)
      const q = at(r, k + 1)
      const s = at(r + 1, k)
      const t = at(r + 1, k + 1)
      if (flip) index.push(p, s, q, q, s, t)
      else index.push(p, q, s, q, t, s)
    }
  }
  return index
}

/** A strip of quads over a run of sections, row by row from the left bank to the right, relative to `origin`. */
function sectionStrip(
  sections: SpillwaySection[],
  columns: number,
  origin: THREE.Vector3,
  lift: (section: SpillwaySection) => number
): Float32Array {
  const position = new Float32Array(sections.length * (columns + 1) * 3)
  const point = new THREE.Vector3()
  let offset = 0
  for (const section of sections) {
    const raised = lift(section)
    for (let k = 0; k <= columns; k++) {
      point.lerpVectors(section.left, section.right, k / columns).sub(origin)
      position[offset++] = point.x
      position[offset++] = point.y + raised
      position[offset++] = point.z
    }
  }
  return position
}

/** Marks a material's surface as water, so that rain, lying snow and lamp light are not painted on it. */
function markWater(material: THREE.NodeMaterial, alpha: ShaderNode): void {
  material.mrtNode = mrt({ diffuseColor: vec4(vec3(WATER_SURFACE_MARK), alpha) })
}

function finishMesh(mesh: THREE.Mesh, name: string, renderOrder: number): void {
  mesh.name = name
  mesh.renderOrder = renderOrder
  mesh.castShadow = false
  mesh.receiveShadow = true
  mesh.frustumCulled = true
  // Not something to pick, or for the camera to collide with.
  mesh.raycast = () => {}
}

// --- The sheet in the chute --------------------------------------------------

function createSheet(context: FlowContext): THREE.Mesh {
  const { layout, state, origin, strength } = context
  const chute = layout.chute
  const rows = chute.length - 1
  const lipAlong = Math.max(layout.lip.along, 1)
  const portalWidth = Math.max(chute[0].width, 0.1)

  const position = sectionStrip(chute, SHEET_COLUMNS, origin, () => 0)
  const count = chute.length * (SHEET_COLUMNS + 1)
  // x: 0 at the left wall to 1 at the right; y: metres from the portal; z: seconds from the portal; w: width in metres.
  const sheet = new Float32Array(count * 4)
  // x: depth as a share of the portal's; y: strength of the standing shocks, 0..1.
  const shape = new Float32Array(count * 2)
  chute.forEach((section, row) => {
    const thin = Math.min(Math.pow(portalWidth / Math.max(section.width, 0.1), DEPTH_THINNING), 1.5)
    const shock = THREE.MathUtils.clamp((section.width - portalWidth) / SHOCK_WIDENING, 0, 1)
    for (let k = 0; k <= SHEET_COLUMNS; k++) {
      const i = row * (SHEET_COLUMNS + 1) + k
      sheet.set([k / SHEET_COLUMNS, section.along, context.travel[row], section.width], i * 4)
      shape.set([thin, shock], i * 2)
    }
  })

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3))
  geometry.setAttribute('sheet', new THREE.BufferAttribute(sheet, 4))
  geometry.setAttribute('sheetShape', new THREE.BufferAttribute(shape, 2))
  geometry.setIndex(gridIndex(position, rows, SHEET_COLUMNS, new THREE.Vector3(0, 1, 0)))
  geometry.computeVertexNormals()
  geometry.computeBoundingSphere()
  // The shader lifts the sheet by its depth and the roller of a surge.
  geometry.boundingSphere!.radius += DEPTH_FULL * 1.5 * (1 + FRONT_ROLL) + 0.5

  const sheetNode: ShaderNode = attribute('sheet', 'vec4')
  const shapeNode: ShaderNode = attribute('sheetShape', 'vec2')
  const unit: ShaderNode = sheetNode.x
  const along: ShaderNode = sheetNode.y
  const travel: ShaderNode = sheetNode.z
  const width: ShaderNode = sheetNode.w
  const fan: ShaderNode = unit.sub(0.5).mul(context.fanWidth)

  /** 1 once the discharge is enough for an opening gate to send a surge. */
  const surging = (): ShaderNode => smoothstep(0, FRONT_LEAST_SURGE, strength)
  /** Metres down the chute the surge has reached here: its line is not straight. */
  const frontLine = (): ShaderNode =>
    state.front.add(mx_noise_float(vec2(fan.div(3), state.time.mul(0.7))).mul(FRONT_RAGGED))
  /** The flow here: 0 the idle sheet, 1 the gate fully open. Below the surge `line` it is still idle. */
  const flowHere = (line: ShaderNode): ShaderNode =>
    strength.mul(smoothstep(line.sub(FRONT_LENGTH), line, along).oneMinus())

  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'SpillwaySheet'
  material.metalness = 0
  // Drawn after the river material's sheet, which shows through where the
  // water is clear and thin. It still writes depth: nothing that is drawn
  // later belongs under it.
  material.transparent = true
  material.depthWrite = true

  material.positionNode = Fn(() => {
    const line = frontLine().toVar()
    const depth = sheetDepth(shapeNode.x, unit.mul(2).sub(1), flowHere(line))
    // The surge arrives as a roller standing above the water behind it.
    const behind = along.sub(line.sub(FRONT_LENGTH * 0.6)).div(FRONT_LENGTH * 0.45)
    const rise = strength.mul(shapeNode.x).mul(DEPTH_FULL - DEPTH_IDLE)
    const roller = exp(behind.mul(behind).negate()).mul(rise).mul(FRONT_ROLL).mul(surging())
    return positionLocal.add(vec3(0, max(depth.add(roller), DEPTH_LEAST), 0))
  })()

  // Set by the colour, read by the opacity, the roughness and the normal after it.
  const cover: ShaderNode = property('float', 'spillwaySheetCover')
  const alpha: ShaderNode = property('float', 'spillwaySheetAlpha')
  const relief: ShaderNode = property('float', 'spillwaySheetRelief')

  material.colorNode = Fn(() => {
    const detail = nearDetail().toVar()
    const line = frontLine().toVar()
    const flow = flowHere(line).toVar()
    // The idle sheet and the full discharge each run at their own speed;
    // between the two, one pattern gives way to the other.
    const pattern = mix(
      flowField(state, fan, travel, SPILLWAY_IDLE_SPEED, detail),
      flowField(state, fan, travel, 1, detail),
      flow
    ).toVar()

    // Standing shock waves: diagonals off both walls, fixed in space, where the chute has widened.
    const half = width.mul(0.5)
    const offset = unit.sub(0.5).mul(width)
    const crest = (fromWall: ShaderNode): ShaderNode => {
      const phase = fract(along.sub(fromWall.mul(SHOCK_SLOPE)).div(SHOCK_SPACING).add(pattern.mul(SHOCK_WOBBLE)))
      return pow(cos(phase.mul(TWO_PI)).mul(0.5).add(0.5), SHOCK_SHARPNESS)
    }
    const shock = crest(half.add(offset))
      .add(crest(half.sub(offset)))
      .mul(shapeNode.y)
      .mul(mix(float(SHOCK_IDLE), float(1), flow))
      .toVar()

    // Self-aeration: clear at the portal, white by the lip, and less of it in the idle sheet.
    const down = pow(saturate(along.div(lipAlong)), AIR_CURVE)
    const air = mix(float(AIR_PORTAL), float(AIR_LIP), down).mul(mix(float(AIR_IDLE), float(1), flow))
    const level = mix(float(FOAM_LEVEL_CLEAR), float(FOAM_LEVEL_WHITE), air)
    const rough = pattern.add(shock.mul(SHOCK_FOAM)).toVar()
    const white = smoothstep(level.sub(FOAM_SOFT), level.add(FOAM_SOFT), rough)

    // The surge itself is foam from its toe back up the chute.
    const surge = smoothstep(line.sub(0.5), line.add(1.5), along)
      .oneMinus()
      .mul(smoothstep(line.sub(FRONT_FOAM_TRAIL), line.sub(FRONT_LENGTH), along))
      .mul(surging())
      .toVar()
    const foam = saturate(max(white, surge.mul(pattern.mul(0.5).add(0.8)))).toVar()

    cover.assign(foam)
    alpha.assign(mix(mix(float(CLEAR_OPACITY_IDLE), float(CLEAR_OPACITY_FULL), flow), float(1), foam))
    relief.assign(
      pattern
        .mul(mix(float(RELIEF_IDLE), float(RELIEF_FULL), flow).add(surge.mul(FRONT_RELIEF)))
        .add(shock.mul(SHOCK_HEIGHT))
        .mul(detail)
    )

    const clear = mix(vec3(...CLEAR_COLOR), vec3(...CLEAR_LIGHT), saturate(pattern.add(0.5)))
    const froth = mix(vec3(...FOAM_DIM), vec3(...FOAM_COLOR), smoothstep(-0.3, 0.4, rough))
    return mix(clear, froth, foam)
  })()
  material.opacityNode = alpha
  material.emissiveNode = diffuseColor.rgb.mul(state.glow)
  material.roughnessNode = mix(float(CLEAR_ROUGHNESS), float(FOAM_ROUGHNESS), cover)
  material.normalNode = Fn(() => {
    // The group is not turned, so the normals of the geometry are world normals.
    const smooth = transformDirection(cameraViewMatrix, attribute('normal', 'vec3'))
    return bump(smooth, relief)
  })()
  markWater(material, diffuseColor.a)

  const mesh = new THREE.Mesh(geometry, material)
  finishMesh(mesh, 'SpillwaySheet', context.renderOrder)
  return mesh
}

// --- The jet off the lip -----------------------------------------------------

function createJet(context: FlowContext): THREE.Mesh {
  const { layout, state, origin, strength } = context
  const lip = layout.lip
  const left = lip.left.clone().sub(origin)
  const right = lip.right.clone().sub(origin)
  const direction = new THREE.Vector3(layout.direction.x, 0, layout.direction.z).normalize()
  const across = new THREE.Vector3(layout.across.x, 0, layout.across.z).normalize()
  // `across x direction` is up when across runs to the right looking downstream; make sure of it.
  const upSign = new THREE.Vector3().crossVectors(across, direction).y < 0 ? -1 : 1
  const cosAngle = Math.cos(SPILLWAY_JET_ANGLE)
  const sinAngle = Math.sin(SPILLWAY_JET_ANGLE)
  const depthLipFull = DEPTH_FULL * context.thinLip

  // The ribbon as a full jet throws it, for the culling sphere and the winding;
  // the shader places the vertices where the jet is now.
  const flightFull = jetFlightSeconds(layout, 1)
  const perSide = (JET_ROWS + 1) * (JET_COLUMNS + 1)
  const position = new Float32Array(perSide * 2 * 3)
  // x: 0 at the left edge to 1 at the right; y: 0 at the lip to 1 at the end;
  // z: 1 on the upper surface, -1 on the lower.
  const jet = new Float32Array(perSide * 2 * 3)
  const rest = new THREE.Vector3()
  const lift = new THREE.Vector3()
  let vertex = 0
  for (const side of [1, -1]) {
    for (let row = 0; row <= JET_ROWS; row++) {
      const part = row / JET_ROWS
      const seconds = part * flightFull * JET_OVERSHOOT
      const forward = SPILLWAY_SPEED_LIP * cosAngle * seconds
      const up = SPILLWAY_SPEED_LIP * sinAngle * seconds - 0.5 * SPILLWAY_GRAVITY * seconds * seconds
      // Perpendicular to the path, upward.
      lift
        .copy(direction)
        .multiplyScalar(SPILLWAY_SPEED_LIP * cosAngle)
        .setY(SPILLWAY_SPEED_LIP * sinAngle - SPILLWAY_GRAVITY * seconds)
        .normalize()
      lift.crossVectors(across, lift).normalize().multiplyScalar(upSign)
      const half = depthLipFull * 0.5 * (1 + JET_THICKEN * seconds)
      for (let k = 0; k <= JET_COLUMNS; k++) {
        // Closer together toward the edges, where the lens turns over.
        const unit = 0.5 - 0.5 * Math.cos((Math.PI * k) / JET_COLUMNS)
        const edge = unit * 2 - 1
        const lens = Math.sqrt(Math.max(1 - Math.pow(Math.abs(edge), JET_EDGE_POWER), 0))
        rest
          .lerpVectors(left, right, unit)
          .addScaledVector(direction, forward)
          .addScaledVector(across, edge * JET_SPREAD * seconds)
        rest.y += up
        rest.addScaledVector(lift, depthLipFull * 0.5 + side * half * lens)
        rest.toArray(position, vertex * 3)
        jet.set([unit, part, side], vertex * 3)
        vertex++
      }
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3))
  geometry.setAttribute('jet', new THREE.BufferAttribute(jet, 3))
  geometry.setIndex([
    ...gridIndex(position, JET_ROWS, JET_COLUMNS, new THREE.Vector3(0, 1, 0), 0),
    ...gridIndex(position, JET_ROWS, JET_COLUMNS, new THREE.Vector3(0, -1, 0), perSide)
  ])

  // The vertices move in the shader: the sphere holds the arc at every strength.
  const reach: THREE.Vector3[] = [left, right]
  for (let level = 0; level <= 1.001; level += 0.25) {
    const flight = jetFlightSeconds(layout, level) * JET_OVERSHOOT
    for (let i = 0; i <= 12; i++) reach.push(jetPosition(layout, level, (flight * i) / 12).sub(origin))
  }
  const sphere = new THREE.Sphere().setFromPoints(reach)
  const airtime = flightFull * JET_OVERSHOOT
  sphere.radius +=
    lip.width * 0.5 + JET_SPREAD * airtime + DEPTH_FULL * 1.5 * (1 + JET_THICKEN * airtime) + JET_WOBBLE + 1
  geometry.boundingSphere = sphere

  const jetNode: ShaderNode = attribute('jet', 'vec3')
  const unit: ShaderNode = jetNode.x
  const part: ShaderNode = jetNode.y
  const side: ShaderNode = jetNode.z
  /** -1 at the left edge to 1 at the right. */
  const edge: ShaderNode = unit.mul(2).sub(1)
  /** Seconds since this water left the lip. */
  const seconds: ShaderNode = part.mul(state.flight).mul(JET_OVERSHOOT)
  const launch: ShaderNode = mix(float(SPILLWAY_JET_SLOWEST), float(1), state.jet).mul(SPILLWAY_SPEED_LIP)
  const directionNode = vec3(direction.x, 0, direction.z)
  const acrossNode = vec3(across.x, 0, across.z)
  /** 0 where the flat sheet leaves the lip, 1 once it has rounded into a lens. */
  const rounded: ShaderNode = smoothstep(0, JET_ROUNDING, part)

  /** Unit vector across the path and upward. */
  const pathUp = (): ShaderNode => {
    const velocity = directionNode
      .mul(launch.mul(cosAngle))
      .add(vec3(0, 1, 0).mul(launch.mul(sinAngle).sub(seconds.mul(SPILLWAY_GRAVITY))))
    return normalize(cross(acrossNode, normalize(velocity))).mul(upSign)
  }

  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'SpillwayJet'
  material.metalness = 0
  material.transparent = true
  material.depthWrite = false
  // Both surfaces, and through a hole the inside of the far one.
  material.side = THREE.DoubleSide

  material.positionNode = Fn(() => {
    const height = launch.mul(sinAngle).mul(seconds).sub(seconds.mul(seconds).mul(SPILLWAY_GRAVITY * 0.5))
    const path = mix(vec3(left.x, left.y, left.z), vec3(right.x, right.y, right.z), unit)
      .add(directionNode.mul(launch.mul(cosAngle).mul(seconds)))
      .add(vec3(0, 1, 0).mul(height))
      .add(acrossNode.mul(edge.mul(seconds).mul(JET_SPREAD)))

    // At the lip the section is that of the chute sheet: its top above, the
    // concrete below. In the air it closes into a lens round the path, and
    // swells as it takes in air.
    const halfLip = mix(float(DEPTH_IDLE), float(DEPTH_FULL), strength).mul(context.thinLip * 0.5)
    const swollen = mix(float(JET_THIN), float(1), state.jet).mul(seconds.mul(JET_THICKEN).add(1))
    const half = halfLip.mul(mix(float(1), swollen, rounded))
    const lens = sqrt(max(float(1).sub(pow(abs(edge), JET_EDGE_POWER)), 0))
    const upper = mix(sheetDepth(float(context.thinLip), edge, strength), halfLip.add(half.mul(lens)), rounded)
    const lower = mix(float(0), halfLip.sub(half.mul(lens)), rounded)
    // The two surfaces heave on their own, more the longer the jet has flown.
    const heave = mx_noise_float(
      vec3(
        edge.mul((lip.width * 0.5) / JET_WOBBLE_SIZE[0]),
        // At a fixed speed: with the launch speed it would race while the jet gathers strength.
        seconds.sub(state.time).mul(SPILLWAY_SPEED_LIP / JET_WOBBLE_SIZE[1]),
        side.mul(2.3)
      )
    )
      .mul(JET_WOBBLE)
      .mul(smoothstep(0.08, 1, part))
      .mul(state.jet)
    const raise = mix(vec3(0, 1, 0), pathUp(), rounded)
    const placed = path.add(normalize(raise).mul(mix(lower, upper, step(0, side)).add(heave)))
    // No jet: every vertex at one point, and nothing is drawn.
    return placed.mul(step(JET_LEAST, state.jet))
  })()

  /** World normal of the lens: up or down in its middle, turning outward at its edges. */
  const lensNormal: ShaderNode = varying(
    Fn(() => {
      const turn = pow(abs(edge), 3).mul(rounded)
      return normalize(
        pathUp()
          .mul(side)
          .mul(float(1).sub(turn.mul(0.85)))
          .add(acrossNode.mul(sign(edge)).mul(turn))
      )
    })()
  )

  // Set by the colour, read by the opacity and the normal after it.
  const alpha: ShaderNode = property('float', 'spillwayJetAlpha')
  const relief: ShaderNode = property('float', 'spillwayJetRelief')

  material.colorNode = Fn(() => {
    const detail = nearDetail().toVar()
    // The same pattern as in the chute, carried on from the lip.
    const fan = unit.sub(0.5).mul(context.fanWidth)
    const travel = seconds.add(context.travelLip)
    const pattern = flowField(state, fan, travel, 1, detail).toVar()
    const run = travel.sub(state.time).mul(PATTERN_SPEED)

    // Holes open in the last part of the flight.
    const holes = mx_noise_float(vec2(fan.div(JET_HOLE_SIZE[0]).add(31.4), run.div(JET_HOLE_SIZE[1])))
      .add(pattern.mul(0.5))
      .toVar()
    const opening = saturate(part.sub(JET_HOLES_FROM).div(1 - JET_HOLES_FROM))
    const holeLevel = mix(float(JET_HOLE_LEVEL_FIRST), float(JET_HOLE_LEVEL), opening)
    const open = smoothstep(holeLevel, holeLevel.add(JET_HOLE_SOFT), holes).oneMinus()
    const solid = open.mul(smoothstep(0, 0.1, opening)).oneMinus()

    // The edges tear into strands that reach further in the longer it flies.
    const strands = mx_noise_float(vec2(fan.div(JET_STRAND_SIZE[0]).add(57.9), run.div(JET_STRAND_SIZE[1])))
    const torn = smoothstep(1 - JET_FRINGE, 1, abs(edge).add(strands.mul(JET_RAGGED))).mul(
      smoothstep(JET_TEAR_FROM, 1, part)
    )

    alpha.assign(
      solid
        .mul(torn.oneMinus())
        .mul(smoothstep(JET_END_FADE, 1, part).oneMinus())
        .mul(smoothstep(0, JET_FADE_IN, state.jet))
        .mul(JET_OPACITY)
    )
    relief.assign(
      pattern
        .mul(mix(float(RELIEF_FULL), float(JET_RELIEF), part))
        .add(holes.mul(part).mul(JET_RELIEF * 0.5))
        .mul(detail)
    )

    // What leaves the lip looks as it did at the end of the chute; the air whitens the rest of it.
    const air = mix(float(AIR_IDLE), float(1), strength).mul(AIR_LIP)
    const level = mix(float(FOAM_LEVEL_CLEAR), float(FOAM_LEVEL_WHITE), air)
    const white = max(
      smoothstep(level.sub(FOAM_SOFT), level.add(FOAM_SOFT), pattern),
      smoothstep(0, JET_WHITEN, part)
    )
    const clear = mix(vec3(...CLEAR_COLOR), vec3(...CLEAR_LIGHT), saturate(pattern.add(0.5)))
    const shade = mix(smoothstep(-0.3, 0.4, pattern), float(1), part.mul(0.4))
    const froth = mix(vec3(...FOAM_DIM), vec3(...FOAM_COLOR), shade)
    return mix(clear, froth, white)
  })()
  material.opacityNode = alpha
  material.roughnessNode = float(JET_ROUGHNESS)
  material.normalNode = Fn(() => {
    const facing = transformDirection(cameraViewMatrix, lensNormal).mul(faceDirection)
    return bump(facing, relief, faceDirection)
  })()
  // Spray lets light through: the underside of the jet is not as dark as the shade of a solid.
  material.emissiveNode = vec3(...FOAM_COLOR)
    .mul(state.light)
    .mul(saturate(side.negate()))
    .mul(JET_UNDERGLOW)
    .add(diffuseColor.rgb.mul(state.glow))
  markWater(material, diffuseColor.a)

  const mesh = new THREE.Mesh(geometry, material)
  finishMesh(mesh, 'SpillwayJet', context.renderOrder + 1)
  return mesh
}

// --- The foam where it lands -------------------------------------------------

function createPlunge(context: FlowContext): THREE.Mesh {
  const { layout, state, origin } = context
  const tail = layout.tail
  const rows = tail.length - 1
  const lipAlong = layout.lip.along
  const tailLength = Math.max(tail[tail.length - 1].along - lipAlong, 1)
  const direction = new THREE.Vector3(layout.direction.x, 0, layout.direction.z).normalize()
  const across = new THREE.Vector3(layout.across.x, 0, layout.across.z).normalize()

  // At the lip the foam starts on the water; below it, it lies clear of the rough bed.
  const position = sectionStrip(tail, PLUNGE_COLUMNS, origin, (section) =>
    THREE.MathUtils.lerp(
      PLUNGE_LIFT_LIP,
      PLUNGE_LIFT,
      THREE.MathUtils.smoothstep(section.along - lipAlong, 0, PLUNGE_LIFT_RAMP)
    )
  )
  // x: 0 at the left bank to 1 at the right; y: metres below the lip; z: width in metres.
  const river = new Float32Array(tail.length * (PLUNGE_COLUMNS + 1) * 3)
  tail.forEach((section, row) => {
    for (let k = 0; k <= PLUNGE_COLUMNS; k++) {
      river.set([k / PLUNGE_COLUMNS, section.along - lipAlong, section.width], (row * (PLUNGE_COLUMNS + 1) + k) * 3)
    }
  })

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3))
  geometry.setAttribute('river', new THREE.BufferAttribute(river, 3))
  geometry.setIndex(gridIndex(position, rows, PLUNGE_COLUMNS, new THREE.Vector3(0, 1, 0)))
  geometry.computeBoundingSphere()
  geometry.boundingSphere!.radius += BOIL_HEIGHT + 0.5

  const riverNode: ShaderNode = attribute('river', 'vec3')
  const unit: ShaderNode = riverNode.x
  const below: ShaderNode = riverNode.y
  /** Metres from the middle of the river, to the right looking downstream. */
  const offset: ShaderNode = unit.sub(0.5).mul(riverNode.z)
  // Where the vertex was put, not where the boiling lifts it to; relative to the middle of the lip.
  const place: ShaderNode = positionGeometry.xz
  /** Metres ahead of the lip and to the right of its middle, level, in the lip's own directions. */
  const ahead: ShaderNode = place.dot(vec2(direction.x, direction.z))
  const aside: ShaderNode = place.dot(vec2(across.x, across.z))

  /** 0 with no jet (the idle sheet falls over the lip), 1 with one. */
  const thrown: ShaderNode = smoothstep(0, JET_FADE_IN, state.jet)
  /** Metres from the lip to where the water meets the river: the same ballistic path as the jet's. */
  const landing: ShaderNode = mix(
    float(IDLE_FALL),
    mix(float(SPILLWAY_JET_SLOWEST), float(1), state.jet)
      .mul(SPILLWAY_SPEED_LIP * Math.cos(SPILLWAY_JET_ANGLE))
      .mul(state.flight),
    thrown
  )
  /** Half-length along the river, and half-width across it, of the boiling patch. */
  const radius: ShaderNode = mix(float(IMPACT_RADIUS_IDLE), float(IMPACT_RADIUS), state.jet)
  const halfWidth: ShaderNode = state.flight
    .mul(JET_SPREAD)
    .mul(thrown)
    .add(layout.lip.width * 0.5)
    .add(mix(float(IMPACT_MARGIN_IDLE), float(IMPACT_MARGIN), thrown))
  /** From the landing point to here, in metres. */
  const fromLanding: ShaderNode = vec2(aside, ahead.sub(landing))
  /** The same in radii of the patch: 1 on its rim. */
  const inPatch = (): ShaderNode => length(fromLanding.div(vec2(halfWidth, radius)))
  /** The bubbling of the patch, about -0.6..0.6, changing where it stands. */
  const boiling = (): ShaderNode =>
    mx_noise_float(vec3(aside.div(BOIL_SIZE), ahead.div(BOIL_SIZE), state.time.mul(BOIL_RATE)))

  const material = new THREE.MeshStandardNodeMaterial()
  material.name = 'SpillwayPlunge'
  material.metalness = 0
  material.transparent = true
  material.depthWrite = false
  // The river bed under the strip is rough, and close under it in places.
  material.polygonOffset = true
  material.polygonOffsetFactor = -2
  material.polygonOffsetUnits = -2

  // The patch stands above the river and heaves.
  material.positionNode = Fn(() => {
    const mound: ShaderNode = smoothstep(0.3, 1.3, inPatch()).oneMinus()
    const heave = boiling().mul(0.6).add(0.7)
    return positionLocal.add(vec3(0, mound.mul(heave).mul(state.jet).mul(BOIL_HEIGHT), 0))
  })()

  // Set by the colour, read by the opacity and the normal after it.
  const alpha: ShaderNode = property('float', 'spillwayPlungeAlpha')
  const relief: ShaderNode = property('float', 'spillwayPlungeRelief')

  material.colorNode = Fn(() => {
    const detail = nearDetail().toVar()
    const reach = inPatch().toVar()
    const metres = length(fromLanding).toVar()
    // The direction from the landing point; shorter than a unit vector within
    // `BILLOW_CORE` of it and nothing at the point itself, where there is none.
    const outward = fromLanding.div(sqrt(metres.mul(metres).add(BILLOW_CORE * BILLOW_CORE)))
    const boil = boiling().toVar()
    // Billows travelling outward from the landing: laid out by distance and by
    // direction (as a point on a circle, so there is no seam round the back).
    // Near the landing point that turns into a pattern laid out in plain metres.
    const surge = mx_noise_float(
      vec3(metres.sub(state.time.mul(BILLOW_SPEED)).div(BILLOW_SIZE), outward.mul(BILLOW_LOBES))
    ).toVar()
    const ring = cos(
      fract(metres.div(RING_SPACING).sub(state.time.div(RING_PERIOD)).add(surge.mul(0.35))).mul(TWO_PI)
    )
      .mul(0.5)
      .add(0.5)
      .toVar()

    // The patch itself, white to its ragged rim, and the rings and billows spreading round it.
    const core = smoothstep(0.5, 1.2, reach.add(boil.mul(0.3)).add(surge.mul(0.25)))
      .oneMinus()
      .toVar()
    const halo = smoothstep(1, HALO_REACH, reach.add(surge.mul(0.4)))
      .oneMinus()
      .mul(mix(float(0.3), float(1), ring.mul(saturate(surge.add(0.6)))))
      .mul(HALO_OPACITY)
      .toVar()

    // Streaks carried off downstream, fewer and thinner the further they go.
    const past = below.sub(landing)
    const far = saturate(past.div(mix(float(TRAIL_IDLE), float(1), thrown).mul(TRAIL_LENGTH)))
    const carried = below.sub(state.time.mul(TRAIL_SPEED))
    const hurried = below.sub(state.time.mul(TRAIL_SPEED * 1.15))
    const streaks = mx_noise_float(vec2(offset.div(TRAIL_STREAK_SIZE[0]), carried.div(TRAIL_STREAK_SIZE[1])))
      .add(
        mx_noise_float(vec2(offset.div(TRAIL_FLECK_SIZE[0]).add(7.7), hurried.div(TRAIL_FLECK_SIZE[1])))
          .mul(detail)
          .mul(0.5)
      )
      .toVar()
    const streakLevel = mix(float(TRAIL_LEVEL_NEAR), float(TRAIL_LEVEL_FAR), far)
    const plume = halfWidth.add(max(past, 0).mul(TRAIL_SPREAD))
    const trail = smoothstep(streakLevel, streakLevel.add(TRAIL_SOFT), streaks)
      .mul(smoothstep(radius.negate(), radius.mul(0.5), past))
      .mul(far.oneMinus())
      .mul(smoothstep(plume.mul(0.6), plume.mul(1.1), abs(offset)).oneMinus())
      .toVar()

    const foam = float(1).sub(core.oneMinus().mul(halo.oneMinus()).mul(trail.oneMinus()))
    // Nothing at the very lip, at the banks, or at the end of the strip.
    const kept = smoothstep(0, 1.5, below)
      .mul(smoothstep(tailLength - PLUNGE_END_FADE, tailLength, below).oneMinus())
      .mul(smoothstep(0, PLUNGE_BANK_FADE, min(unit, unit.oneMinus())))
    alpha.assign(foam.mul(kept).mul(mix(float(IDLE_FOAM), float(1), thrown)).mul(PLUNGE_OPACITY))
    relief.assign(
      boil
        .mul(0.6)
        .add(surge.mul(0.4))
        .mul(core)
        .mul(PLUNGE_RELIEF)
        .add(ring.mul(halo).mul(PLUNGE_RELIEF * 0.4))
        .add(streaks.mul(trail).mul(PLUNGE_RELIEF * 0.2))
        .mul(detail)
    )

    const shade = saturate(
      float(0.55)
        .add(boil.mul(core).mul(0.7))
        .add(ring.sub(0.5).mul(halo).mul(0.5))
        .add(streaks.mul(trail).mul(0.5))
    )
    return mix(vec3(...FOAM_DIM), vec3(...FOAM_COLOR), shade)
  })()
  material.opacityNode = alpha
  material.emissiveNode = diffuseColor.rgb.mul(state.glow)
  material.roughnessNode = float(PLUNGE_ROUGHNESS)
  // Foam lies level whatever the strip under it does.
  material.normalNode = Fn(() => bump(transformDirection(cameraViewMatrix, vec3(0, 1, 0)), relief))()
  markWater(material, diffuseColor.a)

  const mesh = new THREE.Mesh(geometry, material)
  finishMesh(mesh, 'SpillwayPlunge', context.renderOrder)
  return mesh
}

/**
 * Builds the water of the spillway: the sheet in the chute, the jet off the
 * lip and the foam where it lands. It is drawn from `state` alone; there is
 * nothing to update.
 */
export function createSpillwayFlow(
  layout: SpillwayLayout,
  state: SpillwayState,
  options: { renderOrder: number }
): SpillwayFlowHandle {
  const chute = layout.chute
  const origin = layout.lip.center.clone()
  const portalWidth = Math.max(chute[0].width, 0.1)

  // The integral of distance over speed down the chute: the pattern is laid
  // out in it, and so runs at the speed of the water everywhere.
  const travel: number[] = [0]
  let widthSum = chute[0].width
  for (let i = 1; i < chute.length; i++) {
    const speed = (spillwaySpeed(layout, chute[i - 1].along) + spillwaySpeed(layout, chute[i].along)) / 2
    travel.push(travel[i - 1] + (chute[i].along - chute[i - 1].along) / speed)
    widthSum += chute[i].width
  }

  const context: FlowContext = {
    layout,
    state,
    origin,
    renderOrder: options.renderOrder,
    fanWidth: widthSum / chute.length,
    travel,
    travelLip: travel[travel.length - 1],
    thinLip: Math.min(Math.pow(portalWidth / Math.max(layout.lip.width, 0.1), DEPTH_THINNING), 1.5),
    strength: saturate(state.discharge.sub(SPILLWAY_IDLE).div(1 - SPILLWAY_IDLE))
  }

  // Placed at the lip, so that the positions in the meshes are small numbers.
  const object = new THREE.Group()
  object.name = 'SpillwayFlow'
  object.position.copy(origin)
  const meshes = [createSheet(context), createPlunge(context), createJet(context)]
  object.add(...meshes)

  return {
    object,
    dispose() {
      object.removeFromParent()
      for (const mesh of meshes) {
        mesh.geometry.dispose()
        ;(mesh.material as THREE.Material).dispose()
      }
    }
  }
}
