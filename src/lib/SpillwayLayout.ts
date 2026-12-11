import * as THREE from 'three/webgpu'
import { uniform } from 'three/tsl'

type ShaderNode = any // eslint-disable-line @typescript-eslint/no-explicit-any

/** One cross-section of the spillway water, in world space. */
export interface SpillwaySection {
  /** Bank on the left looking downstream. */
  left: THREE.Vector3
  right: THREE.Vector3
  center: THREE.Vector3
  /** Metres down the channel from the portal. */
  along: number
  /** Metres from bank to bank. */
  width: number
}

/**
 * Where the spillway water runs: down the concrete chute from the tunnel
 * portal to the lip at its end, through the air from the lip, and on down the
 * river bed below.
 */
export interface SpillwayLayout {
  /** Portal → lip, a section every `SECTION_SPACING` metres; the last one is the lip. */
  chute: SpillwaySection[]
  /** Lip → end of the water strip (the river below); the first one is the lip. */
  tail: SpillwaySection[]
  lip: SpillwaySection
  /** Horizontal unit vector downstream at the lip. */
  direction: THREE.Vector3
  /** Horizontal unit vector from the left bank to the right at the lip. */
  across: THREE.Vector3
}

/**
 * What the discharge is doing now, as uniforms every part of it reads. The
 * owner (`SpillwayDischarge`) writes them once a frame.
 */
export interface SpillwayState {
  /** Seconds, always running. */
  time: ShaderNode
  /**
   * Water coming out of the portal: `SPILLWAY_IDLE` with the gate shut (a thin
   * fast sheet), 1 with it fully open.
   */
  discharge: ShaderNode
  /**
   * Metres down the channel that the surge of an opening gate has reached.
   * Above it the channel carries `discharge`, below it the idle sheet. Far
   * beyond the end of the strip once the flow is established.
   */
  front: ShaderNode
  /** The jet off the lip: 0 none (the sheet just falls over it), 1 full. */
  jet: ShaderNode
  /** Seconds the jet is in the air at its present strength (`jetFlightSeconds`). */
  flight: ShaderNode
  /**
   * Radiance of a white matt surface out in the open now (sun and sky by day,
   * a little moonlight at night). For spray and mist, which the scene's lights
   * do not reach.
   */
  light: ShaderNode
  /**
   * Radiance the moon and the night sky add to a white matt surface; black by
   * day. The scene adds that light to the ground in a pass of its own, which
   * skips everything marked as water, so the white water adds it itself.
   */
  glow: ShaderNode
}

export function createSpillwayState(): SpillwayState {
  return {
    time: uniform(0),
    discharge: uniform(SPILLWAY_IDLE),
    front: uniform(1e6),
    jet: uniform(0),
    flight: uniform(1),
    light: uniform(new THREE.Color(1, 1, 1)),
    glow: uniform(new THREE.Color(0, 0, 0))
  }
}

/** Metres between the sections of a layout. */
const SECTION_SPACING = 2.5
/** Discharge with the gate shut. */
export const SPILLWAY_IDLE = 0.14
/** Speed of the water at the portal and at the lip, in m/s, with the gate fully open. */
export const SPILLWAY_SPEED_PORTAL = 9
export const SPILLWAY_SPEED_LIP = 22
/** Share of those speeds the idle sheet runs at. */
export const SPILLWAY_IDLE_SPEED = 0.6
/** Angle above the horizontal at which the lip throws the jet, in radians. */
export const SPILLWAY_JET_ANGLE = (22 * Math.PI) / 180
/** Share of the full launch speed a jet that is only starting has. */
export const SPILLWAY_JET_SLOWEST = 0.45
export const SPILLWAY_GRAVITY = 9.81
/** Fraction of the strip's length at which the lip is taken to be when the structure cannot be probed. */
const LIP_FALLBACK = 0.63

/** Speed of the water `along` metres down the chute at full discharge, in m/s. */
export function spillwaySpeed(layout: SpillwayLayout, along: number): number {
  const t = THREE.MathUtils.clamp(along / Math.max(layout.lip.along, 1), 0, 1)
  // Falling water gains speed with the square root of the drop.
  return THREE.MathUtils.lerp(SPILLWAY_SPEED_PORTAL, SPILLWAY_SPEED_LIP, Math.sqrt(t))
}

/** Speed at which a jet of strength `jet` (0..1) leaves the lip, in m/s. */
export function jetLaunchSpeed(jet: number): number {
  return SPILLWAY_SPEED_LIP * THREE.MathUtils.lerp(SPILLWAY_JET_SLOWEST, 1, THREE.MathUtils.clamp(jet, 0, 1))
}

/**
 * Middle of the jet `seconds` after it left the lip. It starts at the water
 * surface in the middle of the lip.
 */
export function jetPosition(
  layout: SpillwayLayout,
  jet: number,
  seconds: number,
  out = new THREE.Vector3()
): THREE.Vector3 {
  const speed = jetLaunchSpeed(jet)
  const forward = speed * Math.cos(SPILLWAY_JET_ANGLE) * seconds
  const up = speed * Math.sin(SPILLWAY_JET_ANGLE) * seconds - 0.5 * SPILLWAY_GRAVITY * seconds * seconds
  return out.copy(layout.lip.center).addScaledVector(layout.direction, forward).setY(layout.lip.center.y + up)
}

/** Height of the river surface `distance` metres downstream of the lip. */
export function tailHeight(layout: SpillwayLayout, distance: number): number {
  const tail = layout.tail
  const along = layout.lip.along + Math.max(distance, 0)
  for (let i = 1; i < tail.length; i++) {
    if (tail[i].along >= along) {
      const span = Math.max(tail[i].along - tail[i - 1].along, 1e-6)
      const t = (along - tail[i - 1].along) / span
      return THREE.MathUtils.lerp(tail[i - 1].center.y, tail[i].center.y, t)
    }
  }
  return tail[tail.length - 1].center.y
}

/** Seconds a jet of strength `jet` is in the air before it meets the river. */
export function jetFlightSeconds(layout: SpillwayLayout, jet: number): number {
  const point = new THREE.Vector3()
  const forwardSpeed = jetLaunchSpeed(jet) * Math.cos(SPILLWAY_JET_ANGLE)
  const step = 0.02
  for (let seconds = step; seconds < 8; seconds += step) {
    jetPosition(layout, jet, seconds, point)
    if (point.y <= tailHeight(layout, forwardSpeed * seconds)) return seconds
  }
  return 8
}

/** Where a jet of strength `jet` meets the river. */
export function jetLanding(layout: SpillwayLayout, jet: number, out = new THREE.Vector3()): THREE.Vector3 {
  return jetPosition(layout, jet, jetFlightSeconds(layout, jet), out)
}

/** The least depth of water over the concrete of the chute, in metres. */
const CHUTE_MIN_DEPTH = 0.3
/** How far up and down the channel a lift tapers away, in metres. */
const SEAT_TAPER = 10
/** How far in from the bank the outer soundings are taken, as a share of the width: clear of the walls. */
const SEAT_INSET = 0.15

/**
 * Lifts the rows of the water strip that lie too close to the concrete under
 * them, or below it, until there are `CHUTE_MIN_DEPTH` metres of water over
 * the floor; the lift tapers away along the channel, so the surface stays
 * smooth. Rows with enough water already, and those past the concrete, stay
 * where they are. Returns the greatest lift in metres.
 */
export function seatSpillwayStrip(strip: THREE.Mesh, structure: THREE.Object3D): number {
  const position = strip.geometry.getAttribute('position')
  const stream = strip.geometry.getAttribute('stream')
  if (!position || !stream) return 0
  strip.updateWorldMatrix(true, false)
  structure.updateWorldMatrix(true, true)

  const byAlong = new Map<number, { index: number; across: number; point: THREE.Vector3 }[]>()
  for (let i = 0; i < position.count; i++) {
    const along = Math.round(stream.getY(i) * 100) / 100
    const point = new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(strip.matrixWorld)
    let row = byAlong.get(along)
    if (!row) byAlong.set(along, (row = []))
    row.push({ index: i, across: stream.getX(i), point })
  }
  const rows = [...byAlong.entries()].sort((a, b) => a[0] - b[0])

  const ray = new THREE.Raycaster()
  const down = new THREE.Vector3(0, -1, 0)
  const origin = new THREE.Vector3()
  const short = rows.map(([, row]) => {
    row.sort((a, b) => a.across - b.across)
    const low = row[0].point
    const high = row[row.length - 1].point
    let need = 0
    for (const { point } of row) {
      // Soundings at the banks would land on the walls.
      const share = low.distanceTo(point) / Math.max(low.distanceTo(high), 1e-6)
      origin.copy(low).lerp(high, THREE.MathUtils.clamp(share, SEAT_INSET, 1 - SEAT_INSET))
      const surface = origin.y
      origin.y += 3
      ray.set(origin, down)
      ray.far = 12
      for (const hit of ray.intersectObject(structure, true)) {
        const depth = surface - hit.point.y
        // Whatever stands well above the water is not the floor.
        if (depth < -1.5) continue
        need = Math.max(need, CHUTE_MIN_DEPTH - depth)
        break
      }
    }
    return need
  })

  const toLocal = strip.matrixWorld.clone().invert()
  let greatest = 0
  rows.forEach(([along, row], i) => {
    let lift = 0
    for (let j = 0; j < rows.length; j++) {
      if (short[j] <= 0) continue
      const taper = 1 - Math.abs(rows[j][0] - along) / SEAT_TAPER
      if (taper > 0) lift = Math.max(lift, short[j] * (j === i ? 1 : taper))
    }
    if (lift <= 0) return
    greatest = Math.max(greatest, lift)
    for (const { index, point } of row) {
      point.y += lift
      point.applyMatrix4(toLocal)
      position.setXYZ(index, point.x, point.y, point.z)
    }
  })
  if (greatest > 0) {
    position.needsUpdate = true
    strip.geometry.computeBoundingBox()
    strip.geometry.computeBoundingSphere()
  }
  return greatest
}

/**
 * Reads the layout from the rebuilt water strip of the spillway (rows of
 * vertices from bank to bank, with a `stream` attribute of metres across and
 * along) and from the concrete it runs in: the lip is where the concrete ends
 * under the water. Null when the strip is not one.
 */
export function buildSpillwayLayout(strip: THREE.Mesh, structure: THREE.Object3D | null): SpillwayLayout | null {
  const position = strip.geometry.getAttribute('position')
  const stream = strip.geometry.getAttribute('stream')
  if (!position || !stream) return null
  strip.updateWorldMatrix(true, false)

  // Rows share their distance along the channel.
  const rows = new Map<number, { across: number; point: THREE.Vector3 }[]>()
  for (let i = 0; i < position.count; i++) {
    const along = Math.round(stream.getY(i) * 100) / 100
    const point = new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(strip.matrixWorld)
    let row = rows.get(along)
    if (!row) rows.set(along, (row = []))
    row.push({ across: stream.getX(i), point })
  }
  const authored = [...rows.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([along, row]) => {
      row.sort((a, b) => a.across - b.across)
      return { along, low: row[0].point, high: row[row.length - 1].point }
    })
  if (authored.length < 4) return null

  // Which end of a row is the left bank looking downstream.
  const first = authored[0]
  const last = authored[authored.length - 1]
  const downstream = last.low.clone().add(last.high).sub(first.low).sub(first.high)
  const lowToHigh = first.high.clone().sub(first.low)
  // `up x downstream` points to the left bank.
  const lowIsLeft = new THREE.Vector3(0, 1, 0).cross(downstream).dot(lowToHigh) < 0

  const sectionAt = (along: number): SpillwaySection => {
    let i = 1
    while (i < authored.length - 1 && authored[i].along < along) i++
    const a = authored[i - 1]
    const b = authored[i]
    const t = THREE.MathUtils.clamp((along - a.along) / Math.max(b.along - a.along, 1e-6), 0, 1)
    const low = a.low.clone().lerp(b.low, t)
    const high = a.high.clone().lerp(b.high, t)
    const left = lowIsLeft ? low : high
    const right = lowIsLeft ? high : low
    return {
      left,
      right,
      center: left.clone().add(right).multiplyScalar(0.5),
      along,
      width: left.distanceTo(right)
    }
  }

  const length = last.along
  let lipAlong = length * LIP_FALLBACK
  if (structure) {
    structure.updateWorldMatrix(true, true)
    const ray = new THREE.Raycaster()
    const down = new THREE.Vector3(0, -1, 0)
    const origin = new THREE.Vector3()
    let end = -1
    for (let along = 0; along <= length; along += 1) {
      origin.copy(sectionAt(along).center)
      origin.y += 3
      ray.set(origin, down)
      ray.far = 12
      if (ray.intersectObject(structure, true).length > 0) end = along
      // The concrete has ended once the water has run on well past the last of it.
      else if (end >= 0 && along - end > 12) break
    }
    if (end > length * 0.2 && end < length * 0.95) lipAlong = end
  }

  const sections = (from: number, to: number): SpillwaySection[] => {
    const count = Math.max(1, Math.round((to - from) / SECTION_SPACING))
    const list: SpillwaySection[] = []
    for (let i = 0; i <= count; i++) list.push(sectionAt(from + ((to - from) * i) / count))
    return list
  }
  const chute = sections(0, lipAlong)
  const tail = sections(lipAlong, length)
  const lip = chute[chute.length - 1]
  const before = sectionAt(Math.max(lipAlong - 6, 0)).center
  const direction = lip.center.clone().sub(before).setY(0).normalize()
  const across = lip.right.clone().sub(lip.left).setY(0).normalize()
  return { chute, tail, lip, direction, across }
}
