import * as THREE from 'three/webgpu'
import { Fn, cameraPosition, exp, float, fog, max, mix, positionWorld, pow, select, uniform, vec3 } from 'three/tsl'

/**
 * Exponential height fog with directional in-scattering, after Unreal's
 * ExponentialHeightFog. Density falls off with altitude, so valleys hold haze
 * while ridges and the sky stay clear; the colour warms toward the sun and
 * cools away from it, which gives distant ridges the layered depth of a real
 * mountain afternoon.
 *
 * Colours are scene luminance before the exposure of 5 is applied.
 */
export function createHeightFog() {
  const density = uniform(8e-5)
  const heightFalloff = uniform(1 / 2000)
  const baseHeight = uniform(1800)
  const startDistance = uniform(400)
  const maxOpacity = uniform(0.85)
  const awayColor = uniform(new THREE.Color(0.085, 0.125, 0.2))
  const sunColor = uniform(new THREE.Color(0.22, 0.17, 0.115))
  const sunExponent = uniform(6)
  /** World-space direction toward the sun. */
  const sunDirection = uniform(new THREE.Vector3(0, 1, 0))
  /** 0 at night → 1 in daylight, scales the fog colour with the sky. */
  const daylight = uniform(1)
  /**
   * 1 = fog drawn, 0 = no fog. Switching the fog through this value instead of
   * taking the node off the scene keeps every material's shader unchanged, so
   * nothing has to be recompiled when the fog comes on.
   */
  const enabled = uniform(1)

  const factor = Fn(() => {
    const toFrag = positionWorld.sub(cameraPosition)
    const dist = toFrag.length().max(1e-3)
    const rayHeight = toFrag.y
    const k = heightFalloff.mul(rayHeight)
    // ∫ exp(-f·h) along the ray, normalised; → 1 when the ray is level.
    const lineIntegral = select(k.abs().greaterThan(1e-4), float(1).sub(exp(k.negate())).div(k), float(1))
    const camDensity = density.mul(exp(heightFalloff.negate().mul(cameraPosition.y.sub(baseHeight))))
    const amount = camDensity.mul(max(dist.sub(startDistance), 0)).mul(lineIntegral)
    return float(1).sub(exp(amount.negate())).min(maxOpacity).mul(enabled)
  })()

  const color = Fn(() => {
    const viewDir = positionWorld.sub(cameraPosition).normalize()
    const sunAmount = pow(max(viewDir.dot(sunDirection), 0), sunExponent)
    return mix(vec3(awayColor as never), vec3(sunColor as never), sunAmount).mul(daylight)
  })()

  const node = fog(color, factor)

  return {
    node,
    params: {
      density,
      heightFalloff,
      baseHeight,
      startDistance,
      maxOpacity,
      awayColor,
      sunColor,
      sunExponent,
      sunDirection,
      daylight,
      enabled
    }
  }
}

export type HeightFog = ReturnType<typeof createHeightFog>
