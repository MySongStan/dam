import {
  Fn,
  dot,
  floor,
  fract,
  length,
  mix,
  normalWorldGeometry,
  normalize,
  pow,
  saturate,
  sin,
  smoothstep,
  step,
  uniform,
  vec3
} from 'three/tsl'

/**
 * What the sky shows once the sun is gone: a deep blue that is a little
 * lighter toward the horizon, and stars. The atmosphere model draws the day
 * sky and is black at night; this is added to it as part of the background.
 */
export function createNightSky() {
  /** 0 by day, 1 in full night. */
  const amount = uniform(0)

  const node = Fn(() => {
    // The background is drawn on a sphere around the camera: its normal is
    // the direction looked along.
    const direction = normalize(normalWorldGeometry)
    const up = saturate(direction.y)
    const glow = mix(vec3(0.011, 0.018, 0.036), vec3(0.003, 0.005, 0.013), pow(up, 0.45))

    // Stars: space is cut into small cubes and a few of them hold a star at
    // their middle. The sky cuts through the cubes at a fixed distance, so a
    // star stays where it is as the camera turns.
    const p = direction.mul(230)
    const cell = floor(p)
    const chance = fract(sin(dot(cell, vec3(127.1, 311.7, 74.7))).mul(43758.5453))
    const brightness = fract(chance.mul(57.31))
    const spot = smoothstep(0.24, 0.02, length(fract(p).sub(0.5)))
    const star = step(0.9915, chance)
      .mul(spot)
      .mul(mix(0.02, 0.16, pow(brightness, 3)))
      // Fewer and fainter toward the horizon, none below it.
      .mul(smoothstep(0.02, 0.3, direction.y))
    const starColor = mix(vec3(0.8, 0.88, 1), vec3(1, 0.93, 0.82), fract(chance.mul(131.7)))

    return glow.add(starColor.mul(star)).mul(amount)
  })()

  return { node, amount }
}
