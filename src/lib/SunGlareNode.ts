import {
  Fn,
  If,
  cameraPosition,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  length,
  max,
  pow,
  smoothstep,
  sqrt,
  uniform,
  varying,
  vec2,
  vec4
} from 'three/tsl'
import type { NodeBuilder } from 'three/webgpu'
import { SunNode, getAtmosphereContext, getSolarLuminance } from '@takram/three-atmosphere/webgpu'

// Pixels per e-fold of the falloff at the rim of the disk. The disk is about
// 100,000x brighter than white, so a one-pixel coverage ramp still clips to a
// hard, jagged edge. An exponential falloff stays smooth after tone mapping.
const EDGE_PIXELS = 0.35
// Where the disk falls below this it is too faint to see, so occlusion is
// not worked out there.
const DISK_CUTOFF = 1e-7
// A cloud looks solid once it passes about 1% of the light behind it, but the
// disk only disappears below 1e-7. Raising the transmittance to this power
// makes the disk vanish where the cloud looks solid: 0.01^4 = 1e-8.
const OCCLUSION_POWER = 4

// Glare is expressed as a fraction of the disk luminance. The core is the tight
// white bloom around the disk, the halo the wide soft glow.
const CORE_STRENGTH = 1.5e-4
const CORE_ANGLE = (0.4 * Math.PI) / 180
const HALO_STRENGTH = 5e-6
const HALO_ANGLE = (3 * Math.PI) / 180

// Smallest alpha handed to SkyNode. It blends `rgb * alpha` over the stars, so
// the glare outside the disk needs a non-zero alpha to survive.
const MIN_ALPHA = 1e-3

type ShaderNode = any

/**
 * What can stand between the camera and the sun (the cloud layer).
 *
 * The sun is drawn as part of the sky, and whatever is drawn over it only
 * hides it as far as its opacity goes. At 100,000x white even a 99% opaque
 * cloud leaves the disk fully visible, so the disk is dimmed here instead.
 */
export interface SunOcclusion {
  /**
   * Shader node for the fraction of light that gets through along a ray
   * (world-space origin and unit direction nodes).
   */
  viewTransmittance: (origin: unknown, direction: unknown) => unknown
}

/**
 * Drop-in replacement for the takram sun disk: same disk, but with an edge
 * that survives tone mapping without aliasing, and a glare around it.
 */
export class SunGlareNode extends SunNode {
  static override get type(): string {
    return 'SunGlareNode'
  }

  /** Glare strength; 0 leaves only the bare disk. */
  glare = uniform(1)

  private readonly occlusion: SunOcclusion | null

  constructor(occlusion?: SunOcclusion) {
    super()
    this.occlusion = occlusion ?? null
  }

  override setup(builder: NodeBuilder): unknown {
    // The takram node types do not line up with three's TSL typings.
    const rayDirectionECEF = this.rayDirectionECEF as ShaderNode
    if (rayDirectionECEF == null) {
      return
    }
    const {
      sunDirectionECEF,
      cameraPositionUnit,
      altitudeCorrectionUnit,
      parametersNode,
      matrixECEFToWorld
    } = getAtmosphereContext(builder) as ShaderNode
    const angularRadius = this.angularRadius as ShaderNode
    const { occlusion } = this

    const transmittanceToward = (directionECEF: ShaderNode): ShaderNode =>
      occlusion!.viewTransmittance(
        cameraPosition,
        matrixECEFToWorld.mul(vec4(directionECEF, 0)).xyz
      ) as ShaderNode

    // The glare dims with the light that gets through at the centre of the
    // disk. That is the same for every pixel, so it is worked out per vertex
    // of the sky dome.
    const glareVisibility: ShaderNode = occlusion
      ? varying(transmittanceToward(sunDirectionECEF))
      : float(1)

    return Fn(() => {
      // Chord length between the two unit vectors; equals the angle near the sun.
      const angle = length(rayDirectionECEF.sub(sunDirectionECEF)).toVar()
      // Gradient length rather than fwidth: fwidth is 1.4x larger along the
      // diagonals, which turns the disk into a rounded square.
      const pixelAngle = max(length(vec2(dFdx(angle), dFdy(angle))), 1e-6)
      const disk = exp(
        max(angle.sub(angularRadius), 0).div(pixelAngle.mul(EDGE_PIXELS)).negate()
      ).toVar()

      if (occlusion) {
        If(disk.greaterThan(DISK_CUTOFF), () => {
          disk.mulAssign(pow(transmittanceToward(rayDirectionECEF), OCCLUSION_POWER))
        })
      }

      // Glare comes from the sun itself being in view, so it goes away once the
      // sun is behind the horizon.
      const camera = cameraPositionUnit.add(altitudeCorrectionUnit).toVar()
      const radius = length(camera).toVar()
      const cosSun = dot(camera, sunDirectionECEF).div(radius)
      const cosHorizon = sqrt(
        max(float(1).sub(parametersNode.bottomRadius.div(radius).pow2()), 0)
      ).negate()
      const sunInView = smoothstep(-0.01, 0.01, cosSun.sub(cosHorizon))

      const core = float(CORE_STRENGTH).div(pow(angle.div(CORE_ANGLE).pow2().add(1), 1.5))
      const halo = float(HALO_STRENGTH).div(angle.div(HALO_ANGLE).pow2().add(1))
      const strength = disk.add(
        core.add(halo).mul(this.glare).mul(sunInView).mul(glareVisibility)
      )

      const alpha = max(disk, MIN_ALPHA)
      return vec4(getSolarLuminance().mul(this.intensity).mul(strength).div(alpha), alpha)
    })()
  }
}
