/*
 * @Author: MySongStan 641281086@msn.cn
 * @Date: 2026-12-01 12:05:40
 * @LastEditors: MySongStan 641281086@msn.cn
 * @LastEditTime: 2026-12-01 13:48:55
 * @FilePath: \demo\src\lib\DxTerrainColorGrade.ts
 * @Description: 这是默认设置,请设置`customMade`, 打开koroFileHeader查看配置 进行设置: https://github.com/OBKoro1/koro1FileHeader/wiki/%E9%85%8D%E7%BD%AE
 */
import * as THREE from 'three/webgpu'
import type { TreeShadeMask } from './TreeShadeMask'
import { seasonWeights } from './TreeSeason'
import {
  Fn,
  float,
  hue,
  materialColor,
  max,
  min,
  mix,
  mx_noise_float,
  normalWorld,
  positionWorld,
  saturation,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
  vibrance
} from 'three/tsl'

/**
 * Albedo grade for the photo-textured terrain tiles (`M_MS_DX_*` near tiles
 * and `M_DMS_DX_*` background tiles).
 *
 * The source maps are aerial photos: they already contain baked sun, shadows
 * and haze, and come in cold and chalky — bright, low-chroma greys that read
 * as dead white under a physical sun. This node:
 *  1. warms the diffuse and lifts chroma a little,
 *  2. pulls chalky highlights toward a dry-earth mid-tone,
 *  3. adds large-scale world-space variation so the photo tiles stop reading
 *     as one flat sheet,
 *  4. tints gentle slopes toward vegetation and steep faces toward rock,
 *  5. caps the result inside a physically plausible albedo range (Unreal's
 *     guideline: natural surfaces ~0.04–0.5 linear), so nothing glows white.
 *
 * One shared instance drives every terrain material, so the GUI sliders and
 * sceneConfig values move near and background tiles together.
 */
const emptyShade = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType)
emptyShade.needsUpdate = true

function buildDxTerrainColorGrade() {
  const strength = uniform(1)
  /** 0 = neutral, 1 = strong warm bias. */
  const warmth = uniform(0)
  const saturationBoost = uniform(1.08)
  const vibranceBoost = uniform(0)
  /** How hard chalky (bright + grey) pixels are crushed toward earth. */
  const chalkCrush = uniform(0.3)
  const contrast = uniform(1.05)
  /** Small hue nudge toward yellow-green earth (radians). */
  const hueShift = uniform(0)
  /** Slope-driven vegetation / rock tint, 0 = off. */
  const slopeTint = uniform(0.2)
  /** Large-scale brightness / hue breakup, 0 = off. */
  const macroVariation = uniform(0.5)
  /** Upper bound for terrain albedo luminance (linear). */
  const albedoCeiling = uniform(0.5)
  /**
   * Removes the magenta/pink cast of the aerial photo (soil and roofs read
   * pink under the physical sun) by pulling it toward warm brown, while
   * vegetation greens are left alone. 0 = off.
   */
  const deMagenta = uniform(0.85)

  /**
   * Near-tile match. The high-res near photo (`M_MS_DX_*`) was shot brighter
   * and hazier than the background photo (`M_DMS_DX_*`): raised black level,
   * low contrast and chroma. These levels are applied to the near tiles only,
   * before the shared grade, so the two meet without a pale seam.
   */
  const nearBlack = uniform(0.065)
  const nearGain = uniform(0.72)
  const nearSaturation = uniform(1.05)

  const matchNear = (color: ReturnType<typeof vec3>) =>
    saturation(color.sub(nearBlack).max(0).mul(nearGain), nearSaturation)

  // Shade from the tree crowns (see TreeShadeMask): one sample straight down
  // for the ground under a crown, one toward the sun for the shadow it throws.
  const shadeMap = texture(emptyShade)
  const shadeOrigin = uniform(new THREE.Vector2())
  const shadeInverseSize = uniform(new THREE.Vector2())
  /** Metres toward the sun, to the middle of a tree's shadow. */
  const shadeShift = uniform(new THREE.Vector2())
  /** How far the plant cover in the photo follows the season; 0 keeps the photo. */
  const seasonTint = uniform(1)
  /** How much of the ground colour the shade removes; 0 turns it off. */
  const treeShadeStrength = uniform(0)
  /** Weight of the thrown shadow: 1 in full sun, 0 after sunset. */
  const treeShadeSun = uniform(1)
  const treeShade = Fn(() => {
    const uv = vec2(positionWorld.x, positionWorld.z).sub(shadeOrigin).mul(shadeInverseSize)
    const under = shadeMap.sample(uv).r
    const thrown = shadeMap.sample(uv.add(shadeShift.mul(shadeInverseSize))).r.mul(treeShadeSun)
    return float(1).sub(max(under.mul(0.75), thrown).mul(treeShadeStrength))
  })()

  const buildNode = (near: boolean) => Fn(() => {
    const input = (near ? matchNear(materialColor.rgb as never) : materialColor).toVar()
    const rgb = input.toVar()

    // De-magenta: where green sits below both red and blue the photo has a
    // pink cast. Lift green and ease blue there → warm earth, greens untouched.
    const magenta = min(rgb.r, rgb.b).sub(rgb.g).max(0)
    rgb.assign(
      rgb.add(vec3(float(0), magenta.mul(0.75), magenta.mul(-0.55)).mul(deMagenta)).max(0)
    )

    const luma = rgb.dot(vec3(0.2126, 0.7152, 0.0722))
    const chroma = max(rgb.r, max(rgb.g, rgb.b)).sub(min(rgb.r, min(rgb.g, rgb.b)))
    // Bright and almost grey → the "dead white" band (concrete pads, gravel,
    // over-exposed dry soil in the aerial photo).
    const chalk = smoothstep(0.05, 0.16, chroma)
      .oneMinus()
      .mul(smoothstep(0.22, 0.6, luma))
      .toVar()

    // Warm white-balance: lift red, ease blue.
    const warmMul = vec3(
      float(1).add(warmth.mul(0.16)),
      float(1).add(warmth.mul(0.04)),
      float(1).sub(warmth.mul(0.22))
    )
    rgb.assign(rgb.mul(warmMul).max(0))

    // Mild contrast around the photo's own mid-grey.
    const pivot = float(0.16)
    rgb.assign(pivot.add(rgb.sub(pivot).mul(contrast)).max(0))

    rgb.assign(hue(rgb, hueShift))
    rgb.assign(saturation(rgb, saturationBoost.max(0)))
    rgb.assign(vibrance(rgb, vibranceBoost))

    // Take the glare off over-exposed grey patches. Only darkens: replacing
    // them with a fixed earth colour turned every low-chroma pixel of the
    // photo (most of it) into the same pale sand.
    const k = chalk.mul(chalkCrush)
    rgb.assign(mix(rgb, rgb.mul(0.7), k))

    // Slope: normalWorld.y = 1 on flat ground, ~0.5 on 60° faces.
    const flat = smoothstep(0.72, 0.95, normalWorld.y)
    const steep = smoothstep(0.55, 0.82, normalWorld.y).oneMinus()
    const rgbLuma = rgb.dot(vec3(0.2126, 0.7152, 0.0722))
    // Gentle slopes: a touch greener and deeper (grass / scrub under trees).
    const vegetated = mix(rgb, vec3(rgbLuma).mul(vec3(0.82, 1.0, 0.62)).mul(0.92), 0.35)
    // Steep faces: desaturated, cooler grey-brown rock.
    const rock = mix(rgb, vec3(rgbLuma).mul(vec3(1.0, 0.96, 0.9)).mul(1.06), 0.45)
    rgb.assign(mix(rgb, vegetated, flat.mul(slopeTint).mul(float(1).sub(chalk))))
    rgb.assign(mix(rgb, rock, steep.mul(slopeTint)))

    // Macro breakup: two octaves of world-space noise (~1.2 km and ~300 m).
    const p = positionWorld.xz
    const n0 = mx_noise_float(p.mul(1 / 1200))
    const n1 = mx_noise_float(p.mul(1 / 300).add(17.3))
    const n = n0.mul(0.65).add(n1.mul(0.35))
    const macroGain = float(1).add(n.mul(0.16).mul(macroVariation))
    // Darker patches lean slightly olive, brighter patches slightly ochre.
    const macroTint = vec3(
      float(1).add(n.mul(0.04).mul(macroVariation)),
      float(1),
      float(1).sub(n.mul(0.05).mul(macroVariation))
    )
    rgb.assign(rgb.mul(macroGain).mul(macroTint).max(0))

    // Seasons: what is green in the photo is plant cover and follows the year.
    // Spring is fresher, autumn turns to straw and ochre, winter is dry and
    // pale. Bare soil, rock and concrete keep their colour.
    const seasonLuma = rgb.dot(vec3(0.2126, 0.7152, 0.0722))
    const plant = smoothstep(
      0.02,
      0.22,
      rgb.g.sub(max(rgb.r, rgb.b)).div(seasonLuma.add(0.02))
    )
    const springCover = rgb.mul(vec3(0.93, 1.1, 0.86))
    const autumnCover = mix(rgb, vec3(seasonLuma).mul(vec3(1.3, 1.04, 0.52)), 0.32)
    const winterCover = mix(rgb, vec3(seasonLuma).mul(vec3(1.1, 1.0, 0.8)).mul(0.92), 0.6)
    const cover = rgb
      .mul(seasonWeights.y)
      .add(springCover.mul(seasonWeights.x))
      .add(autumnCover.mul(seasonWeights.z))
      .add(winterCover.mul(seasonWeights.w))
    rgb.assign(mix(rgb, cover, plant.mul(seasonTint)))

    // Soft-cap luminance inside the natural albedo range.
    const outLuma = rgb.dot(vec3(0.2126, 0.7152, 0.0722)).max(1e-4)
    const knee = albedoCeiling.mul(0.7)
    const over = outLuma.sub(knee).max(0)
    const range = albedoCeiling.sub(knee).max(1e-4)
    const capped = knee.add(range.mul(over.div(over.add(range))))
    const scale = min(float(1), capped.div(outLuma))
    rgb.assign(rgb.mul(scale))

    return mix(input, rgb, strength).mul(treeShade)
  })()

  /** Background tiles. */
  const colorNode = buildNode(false)
  /** Near tiles: level-matched to the background photo first. */
  const nearColorNode = buildNode(true)

  return {
    params: {
      strength,
      warmth,
      saturationBoost,
      vibranceBoost,
      chalkCrush,
      contrast,
      hueShift,
      slopeTint,
      macroVariation,
      seasonTint,
      albedoCeiling,
      deMagenta,
      nearBlack,
      nearGain,
      nearSaturation
    },
    colorNode,
    nearColorNode,
    /** The crown map to shade the ground with, or null for none. */
    setTreeShade: (mask: TreeShadeMask | null) => {
      shadeMap.value = mask?.texture ?? emptyShade
      if (!mask) {
        ;(shadeInverseSize.value as THREE.Vector2).set(0, 0)
        return
      }
      ;(shadeOrigin.value as THREE.Vector2).copy(mask.origin)
      ;(shadeInverseSize.value as THREE.Vector2).set(1 / mask.size.x, 1 / mask.size.y)
    },
    treeShade: { strength: treeShadeStrength, sun: treeShadeSun, shift: shadeShift }
  }
}

export type DxTerrainColorGrade = ReturnType<typeof buildDxTerrainColorGrade>

let shared: DxTerrainColorGrade | null = null

/** Shared terrain grade (near tiles, background tiles and the GUI). */
export function createDxTerrainColorGrade(): DxTerrainColorGrade {
  shared ??= buildDxTerrainColorGrade()
  return shared
}
