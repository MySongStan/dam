/*
 * @Author: MySongStan 641281086@msn.cn
 * @Date: 2026-12-01 12:05:40
 * @LastEditors: MySongStan 641281086@msn.cn
 * @LastEditTime: 2026-12-01 13:48:55
 * @FilePath: \demo\src\lib\DxTerrainColorGrade.ts
 * @Description: 这是默认设置,请设置`customMade`, 打开koroFileHeader查看配置 进行设置: https://github.com/OBKoro1/koro1FileHeader/wiki/%E9%85%8D%E7%BD%AE
 */
import {
  Fn,
  float,
  hue,
  materialColor,
  max,
  min,
  mix,
  saturation,
  smoothstep,
  uniform,
  vec3,
  vibrance
} from 'three/tsl'

/**
 * Albedo grade for the DX terrain tiles (`M_MS_DX_*`).
 *
 * Those maps come in cold and chalky: bright, low-chroma greys that read as
 * dead white next to the warmer ortho on the neighbouring tile. This node
 * warms the diffuse, lifts chroma, and gently pulls chalky highlights toward
 * an earth mid-tone so the seam softens.
 */
export function createDxTerrainColorGrade() {
  const strength = uniform(1)
  /** 0 = neutral, 1 = strong warm bias. */
  const warmth = uniform(0.6)
  const saturationBoost = uniform(1.33)
  const vibranceBoost = uniform(-0.3)
  /** How hard chalky (bright + grey) pixels are crushed toward earth. */
  const chalkCrush = uniform(0.55)
  const contrast = uniform(1.12)
  /** Small hue nudge toward yellow-green earth (radians). */
  const hueShift = uniform(0.2)

  const colorNode = Fn(() => {
    const input = materialColor.toVar()
    const rgb = input.toVar()

    const luma = rgb.dot(vec3(0.2126, 0.7152, 0.0722))
    const chroma = max(rgb.r, max(rgb.g, rgb.b)).sub(min(rgb.r, min(rgb.g, rgb.b)))
    // Bright and almost grey → the "dead white" band.
    const chalk = smoothstep(0.08, 0.22, chroma)
      .oneMinus()
      .mul(smoothstep(0.32, 0.78, luma))

    // Warm white-balance: lift red, ease blue.
    const warmMul = vec3(
      float(1).add(warmth.mul(0.22)),
      float(1).add(warmth.mul(0.04)),
      float(1).sub(warmth.mul(0.28))
    )
    rgb.assign(rgb.mul(warmMul).max(0))

    // Mild contrast around a warm mid-grey.
    const pivot = float(0.2)
    rgb.assign(pivot.add(rgb.sub(pivot).mul(contrast)).max(0))

    rgb.assign(hue(rgb, hueShift))
    rgb.assign(saturation(rgb, saturationBoost.max(0)))
    rgb.assign(vibrance(rgb, vibranceBoost))

    // Pull chalk toward a warm earth tint and take the glare down a touch.
    const earth = vec3(0.52, 0.4, 0.26)
    const crushed = rgb.mul(mix(vec3(1), earth.mul(1.35), chalk.mul(chalkCrush)))
    const dulled = crushed.mul(float(1).sub(chalk.mul(chalkCrush).mul(0.28)))
    rgb.assign(dulled.max(0))

    return mix(input, rgb, strength)
  })()

  return {
    params: {
      strength,
      warmth,
      saturationBoost,
      vibranceBoost,
      chalkCrush,
      contrast,
      hueShift
    },
    colorNode
  }
}

export type DxTerrainColorGrade = ReturnType<typeof createDxTerrainColorGrade>
