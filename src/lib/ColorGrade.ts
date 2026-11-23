import { Fn, float, hue, mix, saturation, uniform, vec3, vec4, vibrance } from 'three/tsl'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShaderNode = any

/**
 * Color grade for the finished frame. Every control is an identity at its
 * default, so the picture matches the ungraded frame until a slider moves.
 *
 * The grade runs in linear working space, before tone mapping.
 */
export function createColorGrade() {
  const enabled = uniform(1)
  const saturationAmount = uniform(1)
  const vibranceAmount = uniform(0)
  const contrast = uniform(1)
  const gamma = uniform(1)
  const hueShift = uniform(0)
  const temperature = uniform(0)
  const tint = uniform(0)

  const apply = (color: ShaderNode) =>
    Fn(() => {
      const input = vec4(color).toVar()
      const rgb = input.rgb.toVar()

      // White balance. The multipliers are 1 at the default slider positions.
      rgb.mulAssign(
        vec3(
          float(1).add(temperature.mul(0.15)).sub(tint.mul(0.1)),
          float(1).add(tint.mul(0.12)),
          float(1).sub(temperature.mul(0.15)).sub(tint.mul(0.1))
        )
      )
      rgb.assign(rgb.max(0))

      // Contrast around linear middle gray, then gamma.
      const pivot = float(0.18)
      rgb.assign(pivot.add(rgb.sub(pivot).mul(contrast)).max(0))
      rgb.assign(rgb.pow(float(1).div(gamma.max(0.05))))

      rgb.assign(hue(rgb, hueShift))
      rgb.assign(saturation(rgb, saturationAmount.max(0)))
      rgb.assign(vibrance(rgb, vibranceAmount))

      return vec4(mix(input.rgb, rgb, enabled), input.a)
    })()

  return {
    params: {
      enabled,
      saturation: saturationAmount,
      vibrance: vibranceAmount,
      contrast,
      gamma,
      hue: hueShift,
      temperature,
      tint
    },
    apply
  }
}

export type ColorGrade = ReturnType<typeof createColorGrade>
