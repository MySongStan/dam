/**
 * What the interface knows of the scene: one reactive `state` to read and a
 * set of `actions` to call. The scene (`WebGpuScene.vue`) builds the real one;
 * `createMockSceneUi()` builds a stand-in for the preview page, so the
 * interface can be worked on without the 3D scene running.
 *
 * The interface never writes to `state`: every change goes through an action,
 * and the scene writes the result back.
 */

export interface UiOption<T extends string | number = string> {
  id: T
  label: string
}

/** A class of a colour legend (water depth). */
export interface UiLegendClass {
  label: string
  color: string
}

/** A characteristic level of the reservoir with how far the water stands from it. */
export interface UiGaugeLevel {
  id: string
  name: string
  /** Elevation, metres. */
  elevation: number
  color: string
  /** Water level minus this level, metres; 0 or more once the water has reached it. */
  delta: number
}

export type UiViewId = 'overview' | 'dam' | 'spillway' | 'tower' | 'downstream'

/** Which model stands in for the dam: the original GLB or the voxel FE view. */
export type DamFeMode = 'original' | 'voxel'
/** What the voxel FE view shows: plain concrete voxels or the von Mises stress map. */
export type DamFeView = 'plain' | 'stress'

export interface SceneUiState {
  /** False while the scene loads and during the opening flight: the interface stays hidden. */
  ready: boolean

  // --- Scene settings ---
  time: {
    /** Clock time at the site, hours 0..24. */
    hour: number
    /** Day of the year, 1 = 1 January. */
    day: number
    daysInYear: number
    year: number
    /**
     * It is dark at the site. `setNight(true)` puts the clock to 21:00;
     * `setNight(false)` goes back to the hour it was last left in daylight.
     */
    night: boolean
  }
  weather: {
    kind: string
    kinds: UiOption[]
  }
  season: {
    id: string
    options: UiOption[]
    /** The season is taken from the date. Choosing one by hand turns this off. */
    followsDate: boolean
    /** The seasons turn by themselves, one after another. */
    autoCycle: boolean
    /** Seconds one turn of the four seasons takes, 8..120. */
    cycleSeconds: number
  }
  night: {
    /** Lamps along the roads and on the dam after dark. */
    lights: boolean
    /** 0..3, 1 is the default. */
    lightIntensity: number
    /** Whether the scene has glowing road lines at all. */
    roadHighlightAvailable: boolean
    roadHighlight: boolean
    moonFollowsDate: boolean
    /** 0 new moon, 0.25 first quarter, 0.5 full, 0.75 last quarter, 1 new again. */
    moonPhase: number
  }
  clouds: {
    available: boolean
    visible: boolean
    /** 0..1 */
    coverage: number
  }

  // --- Business modules ---
  /** Reservoir level: the pool raised above the river as it is modelled. */
  water: {
    available: boolean
    /** Metres above the modelled river surface at the dam. */
    rise: number
    maxRise: number
    /** A rise is playing. */
    rising: boolean
    /** Metres per second while playing, 0.2..20. */
    speed: number
    /** Water elevation, metres; null until known. */
    elevation: number | null
    /** The flooded ground is coloured by depth. */
    depthShown: boolean
    depthClasses: UiLegendClass[]
    /** The staff gauge at the dam is drawn. */
    gaugeShown: boolean
    levels: UiGaugeLevel[]
  }
  spillway: {
    /** The gate is open or opening. */
    open: boolean
    /** Opening asked for, percent 0..100. */
    openingPct: number
    /** Where the gate actually stands, percent (it takes a while to move). */
    gatePct: number
    /** m³/s */
    discharge: number
    /** Head above the weir crest, metres. */
    head: number
    /** m/s */
    velocity: number
    /** Flow regime, as text to show. */
    regime: string
  }
  routing: {
    available: boolean
    presetId: string
    presets: Array<{ id: string; name: string; peak: number }>
    mode: string
    modes: UiOption[]
    start: 'floodLimit' | 'current'
    /** Hours of flood per second of real time. */
    speed: number
    speeds: number[]
    running: boolean
    chartColors: { inflow: string; outflow: string; level: string }
    status: {
      /** A routing has been started (running, paused or finished). */
      active: boolean
      finished: boolean
      hour: number
      duration: number
      /** m */
      level: number
      /** m³/s */
      inflow: number
      outflow: number
      /** Gate opening 0..1 */
      opening: number
      peakInflow: number
      peakOutflow: number
      maxLevel: number
      maxLevelHour: number
      /** Highest level the scene's water can be drawn at. */
      shownLimit: number
      /** Check flood level; Infinity when unknown. */
      checkLevel: number
    }
  }
  downstream: {
    /** The flood below the dam is drawn. */
    shown: boolean
    /** Discharge taken from the spillway as it runs, or set by hand. */
    source: 'linked' | 'manual'
    /** m³/s, 0..5000 */
    manualQ: number
    /** Base flow of the river added to the spillway's discharge, m³/s. */
    baseFlow: number
    /** The flooded ground is coloured by depth. */
    depth: boolean
    depthClasses: UiLegendClass[]
    status: {
      /** The sections are being worked out (first show takes a moment). */
      building: boolean
      ready: boolean
      discharge: number
      /** km² */
      floodedArea: number
      /** m */
      floodedDepth: number
      /** Greatest rise of the river, m, and where along the reach, m. */
      maxRise: number
      maxRiseAt: number
      /** Length of the reach, m. */
      length: number
    }
  }
  /** Intake tower, shown storey by storey. */
  tower: {
    layerCount: number
    shown: number
    playing: boolean
  }
  /** Voxel finite-element view of the dam (synthetic demo data). */
  damFe: {
    /** What the switch asks to show. */
    mode: DamFeMode
    /** The voxel FE layer is actually drawn (the original dam is hidden). */
    shown: boolean
    loading: boolean
    /** 0..1 while loading. */
    progress: number
    /** Load failure text, or null. */
    error: string | null
    /** Number of voxel elements once loaded. */
    cellCount: number
    /** Plain voxels or the von Mises stress cloud. */
    view: DamFeView
    /** Deformation display on/off; switching it off resets the voxels. */
    deform: boolean
    /** Deformation exaggeration, 0..300. */
    deformScale: number
    /** Largest element displacement in the data, metres (≈0.030). */
    maxDisplacementM: number
    /** von Mises stress range of the data, MPa. */
    stressMinMPa: number
    stressMaxMPa: number
    /** Colour classes of the stress ramp (blue → green → yellow → red). */
    stressLegend: UiLegendClass[]
  }

  views: Array<UiOption<UiViewId>>
}

export interface SceneUiActions {
  setHour(hour: number): void
  setDay(day: number): void
  setNight(night: boolean): void
  setWeather(kind: string): void
  setSeason(id: string): void
  setSeasonFollowsDate(value: boolean): void
  setSeasonAutoCycle(value: boolean): void
  setSeasonCycleSeconds(seconds: number): void
  setNightLights(value: boolean): void
  setNightLightIntensity(value: number): void
  setRoadHighlight(value: boolean): void
  setMoonFollowsDate(value: boolean): void
  /** Setting a phase by hand turns "follows the date" off. */
  setMoonPhase(phase: number): void
  setCloudsVisible(value: boolean): void
  setCloudCoverage(value: number): void

  playWaterRise(): void
  pauseWaterRise(): void
  resetWaterRise(): void
  /** Puts the water at `metres` above the modelled river (stops a playing rise). */
  setWaterRise(metres: number): void
  setWaterRiseSpeed(metresPerSecond: number): void
  setWaterDepthShown(value: boolean): void
  setGaugeShown(value: boolean): void

  setSpillwayOpen(open: boolean): void
  /** 0..1 */
  setSpillwayOpening(share: number): void

  setRoutingPreset(id: string): void
  setRoutingMode(mode: string): void
  setRoutingStart(start: 'floodLimit' | 'current'): void
  setRoutingSpeed(speed: number): void
  startRouting(): void
  pauseRouting(): void
  resetRouting(): void
  /**
   * Hands the scene the canvas the routing hydrograph is drawn on (the scene
   * draws it, sized to the canvas's CSS box), or null when it goes away.
   */
  attachRoutingChart(canvas: HTMLCanvasElement | null): void

  setDownstreamShown(value: boolean): void
  setDownstreamSource(source: 'linked' | 'manual'): void
  setDownstreamManualQ(discharge: number): void
  setDownstreamDepth(value: boolean): void
  /** As `attachRoutingChart`, for the profile of the river's rise along the reach. */
  attachDownstreamChart(canvas: HTMLCanvasElement | null): void

  /** Plays the tower up storey by storey. */
  playTower(): void
  showTowerLayers(count: number): void

  /** Switches the dam between the original GLB and the voxel FE view (loads data on first use). */
  setDamFeMode(mode: DamFeMode): void
  /** Tries the voxel FE load again after a failure. */
  retryDamFe(): void
  setDamFeView(view: DamFeView): void
  setDamFeDeform(value: boolean): void
  /** 0..300 */
  setDamFeDeformScale(scale: number): void

  flyToView(id: UiViewId): void
}

export interface SceneUi {
  state: SceneUiState
  actions: SceneUiActions
}
