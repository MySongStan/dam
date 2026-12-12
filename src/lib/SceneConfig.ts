import type * as THREE from 'three/webgpu'

export type Vec3Tuple = [number, number, number]

export interface SceneCameraViewConfig {
  position: Vec3Tuple
  target: Vec3Tuple
}

export interface SceneConfig {
  version: 1
  kind: 'scene-config'
  exportedAt: string
  camera?: {
    intro?: SceneCameraViewConfig
    preset?: SceneCameraViewConfig
    /** Seconds for the post-load fly-to-preset animation. */
    flightDuration?: number
    /** Keep the camera above the terrain, the dam and the buildings. */
    collision?: boolean
    /** Metres the camera is kept above the ground. */
    collisionClearance?: number
  }
  weather?: {
    /** 'clear' | 'rain' | 'snow' | 'fog' | 'wind' */
    kind?: 'clear' | 'rain' | 'snow' | 'fog' | 'wind'
  }
  night?: {
    /** Street lamps, dam lamps and floodlight after dark. */
    lights?: boolean
    /** Multiplier on all lamp light. */
    lightIntensity?: number
  }
  atmosphere?: {
    timeOfDay?: number
    dayOfYear?: number
    sunGlare?: number
    backlight?: number
  }
  /** Vegetation season driven by ez-tree seasonCycle. */
  trees?: {
    season?: 'spring' | 'summer' | 'autumn' | 'winter'
    /** 0…1 how strongly the season palette replaces leaf texture. */
    seasonAmount?: number
    /** Follow atmosphere dayOfYear when true. */
    linkSeasonToDay?: boolean
  }
  lighting?: {
    sunIntensity?: number
    directSun?: boolean
    castShadow?: boolean
    environmentIntensity?: number
    exposure?: number
  }
  lensFlare?: {
    enabled?: boolean
    strength?: number
    threshold?: number
  }
  colorGrade?: {
    enabled?: boolean
    saturation?: number
    vibrance?: number
    contrast?: number
    gamma?: number
    /** Degrees. */
    hue?: number
    temperature?: number
    tint?: number
  }
  volumeCloud?: {
    visible?: boolean
    coverage?: number
    density?: number
    detail?: number
    brightness?: number
  }
  water?: {
    color?: string
    flowSpeed?: number
    showFlow?: boolean
    speedByWidth?: boolean
    colorByWidth?: boolean
    showUv?: boolean
    rippleStrength?: number
    rippleScale?: number
    clarity?: number
    /** Metres the reservoir stands above the river surface at the dam. */
    levelRise?: number
    /** Speed of the rising-water animation, metres per second. */
    levelRiseSpeed?: number
    /** Paint the raised pool by depth class. */
    showDepth?: boolean
  }
  /** Gated intake of the spillway tunnel. */
  spillway?: {
    /** Gate opening, 0 shut → 1 fully open. */
    opening?: number
    /** Elevation of the intake sill, metres. */
    sillElevation?: number
    /** Clear width of the intake, metres. */
    width?: number
    /** Height of the opening with the gate fully raised, metres. */
    gateHeight?: number
    /** Discharge coefficient of the weir regime. */
    weirCoefficient?: number
  }
  /** Staff gauge in front of the dam, with the reservoir's characteristic levels. */
  waterGauge?: {
    visible?: boolean
    /** Characteristic levels; absolute elevations in metres. */
    levels?: Array<{ id: string; name: string; elevation: number; color?: string }>
  }
  dxTerrain?: {
    strength?: number
    warmth?: number
    saturationBoost?: number
    vibranceBoost?: number
    chalkCrush?: number
    contrast?: number
    hueShift?: number
  }
}

export function isSceneConfig(value: unknown): value is SceneConfig {
  if (!value || typeof value !== 'object') return false
  const cfg = value as SceneConfig
  return cfg.version === 1 && cfg.kind === 'scene-config'
}

export function vec3ToTuple(v: THREE.Vector3): Vec3Tuple {
  return [v.x, v.y, v.z]
}

export function applyTupleToVector3(target: THREE.Vector3, tuple: Vec3Tuple): void {
  target.set(tuple[0], tuple[1], tuple[2])
}

export function downloadSceneConfig(
  cfg: SceneConfig,
  filename = 'sceneConfig.json'
): void {
  const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

const DEFAULT_SCENE_CONFIG_URLS = ['/sceneConfig/sceneConfig.json', '/sceneConfig.json']

/** Fetch the default sceneConfig.json (first URL that responds OK). */
export async function loadSceneConfigFile(
  urls: string[] = DEFAULT_SCENE_CONFIG_URLS
): Promise<{ config: SceneConfig | null; url: string | null }> {
  for (const url of urls) {
    try {
      const response = await fetch(url, { cache: 'no-cache' })
      if (!response.ok) continue
      const parsed: unknown = await response.json()
      if (!isSceneConfig(parsed)) {
        console.warn(`[sceneConfig] ${url} is not a scene-config`)
        continue
      }
      return { config: parsed, url }
    } catch (error) {
      console.warn(`[sceneConfig] failed to load ${url}`, error)
    }
  }
  return { config: null, url: null }
}
