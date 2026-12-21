import * as THREE from 'three/webgpu'
import { createSpillwayFlow, type SpillwayFlowHandle } from './SpillwayFlow'
import {
  SPILLWAY_IDLE,
  SPILLWAY_IDLE_SPEED,
  buildSpillwayLayout,
  createSpillwayState,
  jetFlightSeconds,
  seatSpillwayStrip,
  spillwaySpeed,
  type SpillwayLayout,
  type SpillwayState
} from './SpillwayLayout'
import { createSpillwaySpray, type SpillwaySprayHandle } from './SpillwaySpray'

/**
 * The spillway discharging: the gate opens, a surge runs down the chute, the
 * lip throws it into the air, and spray and mist rise where it lands. With the
 * gate shut a thin sheet of water still runs down the chute.
 */
export interface SpillwayDischargeHandle {
  /** Everything drawn; add to the scene root (it is in world coordinates). */
  readonly object: THREE.Object3D
  readonly layout: SpillwayLayout
  /** Whether the gate is open or opening. Setting it opens the gate fully or shuts it. */
  open: boolean
  /** Opening the gate is moving to: 0 shut → 1 fully open. */
  opening: number
  /** How far the gate is open now: 0 shut → 1 fully open. */
  readonly gate: number
  /**
   * Water the channel carries as a share of the most it is drawn with (0..1),
   * from a hydraulic model that knows the head on the gate. Null draws it from
   * the gate opening alone.
   */
  flowShare: number | null
  /** Puts the gate at `opening` (or fully open / shut) at once, with the flow already settled. */
  settle: (opening: boolean | number) => void
  /**
   * Radiance of a white matt surface in the open now, for the spray and mist,
   * which the scene's lights do not reach.
   */
  setLight: (color: THREE.Color) => void
  /** Radiance the moon and the night sky add to a white matt surface; black by day. */
  setGlow: (color: THREE.Color) => void
  /** Once a frame. `heightPx` is the height of the picture in pixels. */
  update: (dt: number, camera: THREE.PerspectiveCamera, heightPx: number) => void
  dispose: () => void
}

/** Seconds the gate takes to open fully, and to shut. */
const GATE_OPEN_SECONDS = 5
const GATE_SHUT_SECONDS = 9
/** Discharge (0..1) at which the lip starts to throw a jet, and at which the jet is full. */
const JET_START_DISCHARGE = 0.3
const JET_FULL_DISCHARGE = 0.85
/** Seconds the jet takes to follow the water arriving at the lip. */
const JET_EASE_SECONDS = 1.3
/** `front` once the flow is established everywhere. */
const FRONT_ESTABLISHED = 1e6
/** Metres past the end of the strip the surge runs before it counts as established. */
const FRONT_RUN_OUT = 30

/**
 * Has the concrete the water runs on drawn at its true depth. The scene draws
 * the parts of the dam with a polygon offset, which pulls them toward the
 * camera by two pixels' worth of their depth slope so that they win over the
 * terrain they lie on. That grows with the distance: from a few hundred metres
 * it is more than the water over the floor of the chute is deep, the floor
 * came out in front of the water, and the depth the water reads to tell how
 * much of it there is said none. The chute stands clear of the terrain and
 * needs no offset. Its material is also that of the intake on the reservoir
 * side (`SM_MSSK_LSB_01_001`), where the pool lies as thinly over the floor.
 */
function drawAtTrueDepth(structure: THREE.Object3D): void {
  structure.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh) return
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!material?.polygonOffset) continue
      material.polygonOffset = false
      material.needsUpdate = true
    }
  })
}

export function createSpillwayDischarge(
  strip: THREE.Mesh,
  structure: THREE.Object3D | null,
  options: { renderOrder: number; reversedDepth?: boolean; stencilBuffer?: boolean }
): SpillwayDischargeHandle | null {
  if (structure) {
    drawAtTrueDepth(structure)
    // The strip dips into the concrete of the chute in places: seat it before the layout is read off it.
    seatSpillwayStrip(strip, structure)
  }
  const layout = buildSpillwayLayout(strip, structure)
  if (!layout) return null

  const state: SpillwayState = createSpillwayState()
  const flow: SpillwayFlowHandle = createSpillwayFlow(layout, state, { renderOrder: options.renderOrder })
  const spray: SpillwaySprayHandle = createSpillwaySpray(layout, state, {
    renderOrder: options.renderOrder + 2,
    reversedDepth: options.reversedDepth,
    stencilBuffer: options.stencilBuffer
  })
  const object = new THREE.Group()
  object.name = 'SpillwayDischarge'
  object.add(flow.object, spray.object)

  const stripEnd = layout.tail[layout.tail.length - 1].along
  let opening = 0
  let gate = 0
  let flowShare: number | null = null
  let front = FRONT_ESTABLISHED
  let jet = 0
  let flightFor = -1

  const dischargeNow = () => {
    const share = flowShare === null ? THREE.MathUtils.smoothstep(gate, 0, 1) : flowShare
    return THREE.MathUtils.lerp(SPILLWAY_IDLE, 1, THREE.MathUtils.clamp(share, 0, 1))
  }
  const setOpening = (value: number) => {
    const next = THREE.MathUtils.clamp(Number.isFinite(value) ? value : 0, 0, 1)
    // A gate that was fully shut sends a new surge down the chute; one that
    // is opened further while water is running does not.
    if (next > 0 && opening <= 0 && gate <= 0) front = 0
    opening = next
  }
  const jetWanted = (discharge: number) =>
    front > layout.lip.along
      ? THREE.MathUtils.smoothstep(discharge, JET_START_DISCHARGE, JET_FULL_DISCHARGE)
      : 0
  const write = () => {
    const discharge = dischargeNow()
    state.discharge.value = discharge
    state.front.value = front
    state.jet.value = jet
    // The flight changes with the jet's strength; working it out again every
    // frame of an opening is wasted on steps too small to see.
    if (Math.abs(jet - flightFor) > 0.004) {
      flightFor = jet
      state.flight.value = jetFlightSeconds(layout, jet)
    }
  }
  write()

  return {
    object,
    layout,
    get open() {
      return opening > 0
    },
    set open(value: boolean) {
      setOpening(value ? 1 : 0)
    },
    get opening() {
      return opening
    },
    set opening(value: number) {
      setOpening(value)
    },
    get gate() {
      return gate
    },
    get flowShare() {
      return flowShare
    },
    set flowShare(value: number | null) {
      flowShare = value === null || !Number.isFinite(value) ? null : value
    },
    settle(value) {
      opening = THREE.MathUtils.clamp(typeof value === 'number' ? value : value ? 1 : 0, 0, 1)
      gate = opening
      front = FRONT_ESTABLISHED
      jet = jetWanted(dischargeNow())
      write()
    },
    setLight(color) {
      ;(state.light.value as THREE.Color).copy(color)
    },
    setGlow(color) {
      ;(state.glow.value as THREE.Color).copy(color)
    },
    update(dt, camera, heightPx) {
      state.time.value = Number(state.time.value) + dt
      // The gate travels at its own speed toward the opening asked for.
      if (gate < opening) gate = Math.min(gate + dt / GATE_OPEN_SECONDS, opening)
      else if (gate > opening) gate = Math.max(gate - dt / GATE_SHUT_SECONDS, opening)
      const discharge = dischargeNow()
      if (front < FRONT_ESTABLISHED) {
        // The surge travels with the water behind it.
        const share = THREE.MathUtils.lerp(SPILLWAY_IDLE_SPEED, 1, discharge)
        front += spillwaySpeed(layout, front) * share * dt
        if (front > stripEnd + FRONT_RUN_OUT) front = FRONT_ESTABLISHED
      }
      const wanted = jetWanted(discharge)
      jet += (wanted - jet) * (1 - Math.exp(-dt / JET_EASE_SECONDS))
      if (Math.abs(wanted - jet) < 1e-3) jet = wanted
      write()
      spray.update(dt, camera, heightPx)
    },
    dispose() {
      flow.dispose()
      spray.dispose()
      object.removeFromParent()
    }
  }
}
