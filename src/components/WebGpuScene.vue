<script setup lang="ts">
// First, before the atmosphere library loads: see the file.
import '../lib/IdleCallbackDeadline'
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, watchEffect } from 'vue'
import SceneHud from '../ui/SceneHud.vue'
import type { DamFeView, SceneUi, SceneUiState, UiViewId } from '../ui/SceneUi'
import {
  DEFAULT_TIME_OF_DAY,
  SITE_ALTITUDE,
  SITE_LATITUDE,
  SITE_LONGITUDE,
  dayOfYear,
  daysInYear,
  siteDate
} from '../lib/SiteTime'
import * as THREE from 'three/webgpu'
import { ACESFilmicToneMapping } from 'three/webgpu'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { GUI } from 'three/addons/libs/lil-gui.module.min.js'
import { MeshletDrawingPipeline } from 'three/addons/pipelines/MeshletDrawingPipeline.js'
import { allowMeshletsWithLogarithmicDepth } from '../lib/meshletLogDepthCompat'
import { getMoonDirectionECEF, getSunDirectionECEF } from '@takram/three-atmosphere'
import { AtmosphereContext, AtmosphereLight, AtmosphereLightNode, aerialPerspective, skyBackground, skyEnvironment } from '@takram/three-atmosphere/webgpu'
import { Ellipsoid, Geodetic, radians } from '@takram/three-geospatial'
import { lensFlare, type LensFlareNode } from '@takram/three-geospatial/webgpu'
import BloomNode, { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { add, cameraPosition, color, context, Fn, materialColor, mrt, output, pass, renderOutput, vec4, diffuseColor } from 'three/tsl'
import { fxaa } from 'three/addons/tsl/display/FXAANode.js'
import * as TSL from 'three/tsl'
import {
  FLOOD_DEPTH_CLASSES,
  createReservoirWater,
  type ReservoirPoolInfo,
  type ReservoirWaterHandle
} from '../lib/ReservoirWater'
import { bakeFloodField, floodSpillLevelAt, floodStorageTable, floodSurfaceAt } from '../lib/ReservoirFlood'
import { createTerrainCollision, type TerrainCollisionHandle } from '../lib/TerrainCollision'
import {
  createNightLights,
  spreadPointsOver,
  type NightLamp,
  type NightLightsHandle
} from '../lib/NightLights'
import { createNightSky, moonPhaseOnDay, moonShine } from '../lib/NightSky'
import { collectPavements } from '../lib/RoadHighlight'
import { WEATHER_KINDS, createWeather, type WeatherHandle, type WeatherKind } from '../lib/Weather'
import { weatherState } from '../lib/WeatherState'
import { createSpillwayDischarge, type SpillwayDischargeHandle } from '../lib/SpillwayDischarge'
import {
  DISPATCH_LABELS,
  FLOOD_PRESETS,
  createFloodRouting,
  createStorageCurve,
  type DispatchMode,
  type FloodRoutingHandle,
  type StorageCurve
} from '../lib/FloodRouting'
import { ROUTING_CHART_COLORS, drawRoutingChart } from '../lib/FloodRoutingChart'
import {
  DEFAULT_DOWNSTREAM_FLOOD,
  DOWNSTREAM_DEPTH_CLASSES,
  centerlineFromStrip,
  createDownstreamFlood,
  type DownstreamFloodHandle
} from '../lib/DownstreamFlood'
import { drawDownstreamChart } from '../lib/DownstreamFloodChart'
import {
  DEFAULT_SPILLWAY_HYDRAULICS,
  SPILLWAY_REGIME_LABELS,
  spillwayFlow,
  type SpillwayHydraulicsParams
} from '../lib/SpillwayHydraulics'
import {
  createWaterLevelGauge,
  defaultGaugeLevels,
  type GaugeLevel,
  type WaterLevelGaugeHandle
} from '../lib/WaterLevelGauge'
import { SunGlareNode } from '../lib/SunGlareNode'
import { createBacklightVeil, type BacklightVeilHandle } from '../lib/BacklightVeil'
import { createCloudMirror, type CloudMirrorHandle } from '../lib/CloudMirror'
import { createCloudScreenPass, type CloudScreenPassHandle } from '../lib/CloudScreenPass'
import { createAdaptiveResolution, type AdaptiveResolutionHandle } from '../lib/AdaptiveResolution'
import { bakeTreeShadeMask, type TreeShadeMask } from '../lib/TreeShadeMask'
import { VOLUME_CLOUD_LAYER, createVolumeCloudLayer, loadVolumeCloudTextures, type VolumeCloudLayerHandle } from '../lib/VolumeCloudLayer'
import { loadFoliagePoints, type FoliagePlacement } from '../lib/FoliagePoints'
import { createTreeScatter, type TreeScatterHandle } from '../lib/TreeScatterLayer'
import { createTreeMeshlet, type TreeMeshletHandle } from '../lib/TreeMeshletLayer'
import { attachRoadHighlight, type RoadHighlightHandle } from '../lib/RoadHighlight'
import { attachTowerLayerReveal, type TowerLayerHandle } from '../lib/TowerLayerReveal'
import { attachRoadSnowTracks, isDaBaRoadMesh, isRoadAsphaltMaterial } from '../lib/RoadSurface'
import {
  Season,
  SEASON_LABELS,
  SEASONS,
  seasonCycle,
  setLeafBacklight,
  setLeafGroundBounce,
  setLeafSkyFill,
  setLeafSkySheen,
  setTreeSeason,
  syncTreeSeasonFromDayOfYear,
  updateTreeSeason,
  type SeasonId
} from '../lib/TreeSeason'
import { createColorGrade, type ColorGrade } from '../lib/ColorGrade'
import { createHeightFog, type HeightFog } from '../lib/HeightFog'
import {
  buildMaterialPatchPackage,
  collectModelMaterials,
  createMaterialIntervention,
  downloadMaterialPatchPackage,
  isMaterialPatchPackage,
  loadMaterialConfigFile,
  mergeMaterialRules,
  readEditableMaterial,
  rulesFromMaterialPatchPackage,
  snapshotModelMaterials,
  writeEditableMaterial,
  type MaterialInterventionHandle,
  type MaterialInterventionRule
} from '../lib/ModelMaterialIntervention'
import { createDxTerrainColorGrade, type DxTerrainColorGrade } from '../lib/DxTerrainColorGrade'
import {
  DAM_FE_DATASETS,
  DAM_FE_DEFORM_SCALE_DEFAULT,
  DAM_FE_DEFORM_SCALE_MAX,
  DAM_FE_DEFORM_SCALE_MIN,
  DAM_FE_EXPECTED_STRESS_RANGE_MPA,
  DAM_FE_SOLID_2M_EXPECTED_STRESS_RANGE_MPA,
  DAM_FE_SOLID_2M_LOCAL_SIZE,
  createDamFeLayer,
  damFeStressLegend,
  loadDamFeDataset,
  loadDamFeStressTimeSeries,
  type DamFeCutAxis,
  type DamFeDataset,
  type DamFeLayerHandle,
  type DamFeStressTimeSeries,
  type DamFeTimeSeriesMeta
} from '../lib/DamFeLayer'
import {
  applyTupleToVector3,
  downloadSceneConfig,
  isSceneConfig,
  loadSceneConfigFile,
  vec3ToTuple,
  type SceneConfig
} from '../lib/SceneConfig'
import modelUrls from 'virtual:model-manifest'
import { createTextureNode, preloadDamTextures, setDamKtx2Loader } from '../lib/DamTextureNode'
import {
  HIRES_SWAP_DISTANCE,
  collectModelTextures,
  pairModelParts,
  swapToFullModel,
  mapPool,
  proxyUrlForModel,
  sortModelUrlsByPriority,
  upgradeMaterialMaps
} from '../lib/ProgressiveModelLoad'
import { createPacedTextureUploader, type PacedTextureUploader } from '../lib/PacedTextureUpload'
import { createOrthoDrapeLayer, type OrthoDrapeLayer } from '../lib/ortho'

const TREE_POINTS_URL = '/data/tree-points.json'

/** Compare TreeScatter GPU-cull vs MeshletDrawingPipeline bark hybrid. */
type TreeRenderMode = 'gpuCull' | 'meshlet'
const TREE_RENDER_MODE_LABELS: Record<TreeRenderMode, string> = {
  gpuCull: 'GPU剔除',
  meshlet: 'Meshlet树干'
}

const DEFAULT_TREE_OPTIONS = {
  // 树木绘制比例：整体缩放 2（树体为基准点位的 2 倍）。
  scale: 2,
  windStrength: 0,
  windFrequency: 0.5,
  castShadow: true,
  visible: true,
  // Near-white multiply so baked tint stays bright.
  leafColor: '#ffffff',
  // Dark grey-brown bark. The stock bark map is pale cream; untinted, every
  // trunk and branch read as a bright line and the forest sparkled with noise.
  barkColor: '#5f5047',
  renderMode: 'meshlet' as TreeRenderMode
}

const containerRef = ref<HTMLDivElement | null>(null)
const errorMessage = ref('')
/** True only while WebGPU itself is still booting. */
const loading = ref(true)
/** Soft overlay on top of the live sky while models / flight finish. */
const sceneLoading = ref(true)
/** True while the pierce-in camera flight is running (hides HUD). */
const introFlying = ref(false)
/** Debug chrome: parameter GUI, stats, status and the pick readout. Off unless `?debug=1`; H toggles it. */
const showDebugUi = ref(debugShownByUrl())
const loadingProgress = ref(0)
const loadingStage = ref('正在唤醒场景…')
const progressText = ref('正在准备加载模型…')
const failedModels = ref<string[]>([])
/** Last mesh picked in the scene; empty when nothing is selected. */
const pickedModelName = ref('')
const pickedMeshName = ref('')
const pickedMaterialName = ref('')
const pickEnabled = ref(true)
const towerLayerCount = ref(0)
const towerShown = ref(0)
const towerPlaying = ref(false)
/** Reservoir level above the river surface at the dam, for the panel (metres). */
const waterRiseShown = ref(0)
const waterRiseMax = ref(0)
const waterRising = ref(false)
/** Whether the raised pool is painted by depth class. */
const waterDepthShown = ref(true)
/** Whether the staff gauge with the characteristic levels is shown. Off by default; the panel switch and sceneConfig can turn it on. */
const gaugeShown = ref(false)
/** Current water elevation (metres), for the panel; null until the dam is known. */
const waterElevationShown = ref<number | null>(null)
/** Characteristic levels with how far the water is from each, for the panel. */
const gaugeRows = ref<Array<{ id: string; name: string; elevation: number; color: string; delta: number }>>([])
/** Whether the scene is switched to its night view. */
const nightMode = ref(false)
/** Whether the spillway gate is open (or opening). */
const spillwayOpen = ref(false)
/** Gate opening asked for, percent. */
const spillwayOpeningPct = ref(0)
/** Flood routing. */
const routingPresetId = ref('design')
const routingMode = ref<DispatchMode>('auto')
/** Where the routing starts: the flood-limit level, or wherever the pool stands. */
const routingStart = ref<'floodLimit' | 'current'>('floodLimit')
/** Hours of flood time per second. */
const routingSpeed = ref(2)
const routingRunning = ref(false)
const routingCanvas = ref<HTMLCanvasElement | null>(null)
const ROUTING_SPEEDS = [0.5, 1, 2, 4, 8]
/** Whether the flood below the dam is drawn. */
const downstreamShown = ref(false)
/** Where the downstream discharge comes from: the spillway as it runs, or a figure set by hand. */
const downstreamSource = ref<'linked' | 'manual'>('linked')
const downstreamManualQ = ref(1500)
const downstreamDepth = ref(false)
const downstreamCanvas = ref<HTMLCanvasElement | null>(null)
const downstreamStatus = ref({
  building: false,
  ready: false,
  discharge: 0,
  floodedArea: 0,
  floodedDepth: 0,
  maxRise: 0,
  maxRiseAt: 0,
  length: 0
})
const emptyRoutingStatus = () => ({
  active: false,
  finished: false,
  hour: 0,
  duration: 0,
  level: 0,
  inflow: 0,
  outflow: 0,
  opening: 0,
  peakInflow: 0,
  peakOutflow: 0,
  maxLevel: 0,
  maxLevelHour: 0,
  /** Highest level the scene's water can show. */
  shownLimit: 0,
  checkLevel: Infinity
})
const routingStatus = ref(emptyRoutingStatus())
/** What the spillway is doing now, for the panel. */
const spillwayStatus = ref({ gatePct: 0, discharge: 0, head: 0, velocity: 0, regime: SPILLWAY_REGIME_LABELS.closed })
const weatherKind = ref<WeatherKind>('clear')

const statsFps = ref('0')
const statsFrameMs = ref('0.0')
const statsTriangles = ref('0')
const statsDrawCalls = ref('0')
const statsGeometries = ref('0')
const statsTextures = ref('0')
const statsVram = ref('0.00 MB')
/** e.g. "6120 / 8138（间距 4.5m）" — drawn / source points */
const statsTrees = ref('0')

const ATMOSPHERE_LONGITUDE = SITE_LONGITUDE
const ATMOSPHERE_LATITUDE = SITE_LATITUDE
const ATMOSPHERE_ALTITUDE = SITE_ALTITUDE
/** The day the page opens, from the machine's own calendar. */
const ATMOSPHERE_OPEN_DATE = new Date()
const ATMOSPHERE_YEAR = ATMOSPHERE_OPEN_DATE.getFullYear()
const ATMOSPHERE_OPEN_DAY = dayOfYear(ATMOSPHERE_OPEN_DATE)
// The atmosphere works in physical units where sunlit ground is only about
// 0.05-0.1, so daylight needs an exposure well above 1 to look like daylight.
const SCENE_EXPOSURE = 5
// Fog colour and emissive materials are fixed colours rather than lit surfaces.
// They were tuned at exposure 0.6; this keeps their on-screen look.
const UNLIT_COLOR_SCALE = 0.8 / SCENE_EXPOSURE
// Direct sunlight fades out between the horizon and one degree below it.
const SUN_CUTOFF_SIN_ELEVATION = -Math.sin(THREE.MathUtils.degToRad(1))
// The scene pass keeps a stencil buffer for the FE section cut. Anything that
// copies the scene's depth buffer (water, spillway mist) must use a matching
// depth+stencil format, so the flag lives here and is passed along.
const SCENE_PASS_STENCIL = true
// The water is drawn after the solid scene, whose depth it reads, and before
// the clouds (render order 10), which can be between it and the camera.
const WATER_RENDER_ORDER = 5
// The backlight veil goes on top of everything.
const BACKLIGHT_RENDER_ORDER = 1001

/** High overview while the sky comes up and models stream in. */
const INTRO_VIEW = {
  position: new THREE.Vector3(38000, 26000, 38000),
  target: new THREE.Vector3(0, 2200, 0)
}
/** Final framed shot of the reservoir after load. */
const PRESET_VIEW = {
  position: new THREE.Vector3(20910, 16324, 21619),
  target: new THREE.Vector3(105, 2800, 814)
}
/** Overridden by sceneConfig.json when present. Default keeps a long cloud dive. */
let presetFlightDuration = 4.8
let loadedSceneConfig: SceneConfig | null = null
let loadedSceneConfigUrl: string | null = null
/** Last captured framing shown in the tools panel. */
const capturedViewInfo = {
  position: '未获取',
  target: '未获取'
}

type CameraFlight = {
  fromPos: THREE.Vector3
  toPos: THREE.Vector3
  fromTarget: THREE.Vector3
  toTarget: THREE.Vector3
  duration: number
  elapsed: number
  /** Smooth lerp, or a hang-above-then-plunge path through the cloud deck. */
  mode: 'smooth' | 'pierce'
  resolve: () => void
}

let renderer: THREE.WebGPURenderer | null = null
let scene: THREE.Scene | null = null
let camera: THREE.PerspectiveCamera | null = null
let controls: OrbitControls | null = null
let modelGroup: THREE.Group | null = null
/** 正射金字塔贴地（铺在 WXYX 网格上）。 */
let orthoDrape: OrthoDrapeLayer | null = null
let ground: THREE.Mesh | null = null
let atmosphereContext: AtmosphereContext | null = null
let atmosphereLight: AtmosphereLight | null = null
let atmosphereBackground: ReturnType<typeof skyBackground> | null = null
let sunGlare: SunGlareNode | null = null
let atmosphereEnvironment: ReturnType<typeof skyEnvironment> | null = null
let atmosphereTimeOfDay = DEFAULT_TIME_OF_DAY
let atmosphereDayOfYear = ATMOSPHERE_OPEN_DAY
let atmosphereDate = siteDate(ATMOSPHERE_YEAR, atmosphereDayOfYear, atmosphereTimeOfDay)
/** When true, changing atmosphere dayOfYear also drives tree season. */
let linkSeasonToDay = true
let sunIntensity = 0.9
const worldUpECEF = new THREE.Vector3()
let animationId = 0
/** Post-load material rules for every imported model except the water strip. */
let materialIntervention: MaterialInterventionHandle | null = null
/** Shared albedo grade for every `M_MS_DX_*` material. */
let dxTerrainGrade: DxTerrainColorGrade | null = null
/** Rules loaded from materialConfig.json before code rules are merged in. */
let materialConfigFileRules: MaterialInterventionRule[] = []
let materialConfigFileUrl: string | null = null
let pickRaycaster: THREE.Raycaster | null = null
let pickPointer = new THREE.Vector2()
let pickPointerDown: { x: number; y: number } | null = null
let pickPointerDownHandler: ((event: PointerEvent) => void) | null = null
let pickPointerUpHandler: ((event: PointerEvent) => void) | null = null
let pickPointerCancelHandler: ((event: PointerEvent) => void) | null = null
let resizeHandler: (() => void) | null = null
let abortController: AbortController | null = null
let disposed = false
let dracoLoader: DRACOLoader | null = null
let ktx2Loader: KTX2Loader | null = null
let statsLastTime = 0
let statsAccumMs = 0
let statsFrames = 0
let statsLastPublish = 0
let waterNormalMap0: THREE.Texture | null = null
let waterNormalMap1: THREE.Texture | null = null
let reservoirWater: ReservoirWaterHandle | null = null
let treeScatter: TreeScatterHandle | TreeMeshletHandle | null = null
/** Where the tree crowns are, for shading the ground under them. */
let treeShadeMask: TreeShadeMask | null = null
/** Share of the ground colour removed under a full canopy. */
const TREE_SHADE_STRENGTH = 0.6
/** The thrown shadow is sampled at most this far toward the sun, in metres. */
const TREE_SHADE_MAX_REACH = 30
let roadHighlight: RoadHighlightHandle | null = null
/** Lamps and floodlight after dark. */
let nightLights: NightLightsHandle | null = null
let nightSky: ReturnType<typeof createNightSky> | null = null
let weather: WeatherHandle | null = null
let spillway: SpillwayDischargeHandle | null = null
const spillwayHydraulics: SpillwayHydraulicsParams = { ...DEFAULT_SPILLWAY_HYDRAULICS }
let floodRouting: FloodRoutingHandle | null = null
/** Level-volume curve of the pool; built from the flood field when first needed. */
let storageCurve: StorageCurve | null = null
/** Seconds since the routing panel was last refreshed. */
let routingStatusAge = Infinity
/** Seconds since the spillway panel was last refreshed. */
let spillwayStatusAge = Infinity
/** Discharge through the spillway this frame, m³/s. */
let spillwayDischargeNow = 0
/** The flood below the dam; built the first time it is shown. */
let downstreamFlood: DownstreamFloodHandle | null = null
let downstreamBuild: Promise<DownstreamFloodHandle | null> | null = null
let waterGauge: WaterLevelGaugeHandle | null = null
/** Characteristic levels from the scene config; null uses placeholder levels. */
let gaugeLevelsConfig: GaugeLevel[] | null = null
/** The water strip that runs down the spillway chute, and the concrete it runs in. */
const SPILLWAY_WATER_NAME = 'SM_MSSK_Water_023'
const SPILLWAY_STRUCTURE_NAME = 'SM_MSSK_LSB_01_002'
/** How many times the rivers' speed the ordinary water in the spillway runs at. */
const SPILLWAY_WATER_RUSH = 2.6
/** Radiance of white spray in full daylight, and by night. */
const SPILLWAY_DAY_LIGHT = new THREE.Color(0.27, 0.27, 0.26)
const SPILLWAY_NIGHT_LIGHT = new THREE.Color(0.012, 0.017, 0.03)
/** What moonlight and the night sky add to white water, as the night pass adds it to pale ground. */
const SPILLWAY_NIGHT_GLOW = new THREE.Color(0.024, 0.034, 0.06)
/** Share of the daylight that is left on spray under a closed-in sky. */
const SPILLWAY_OVERCAST_LIGHT = 0.6
const spillwayLight = new THREE.Color()
/**
 * What the weather changes, as it was before the weather changed it; an entry
 * is filled in the first time the weather touches that thing.
 */
let weatherBase: {
  coverage?: number
  cloudBrightness?: number
  cloudDensity?: number
  cloudWind?: THREE.Vector3
  environment?: number
  ripple?: number
} = {}
let weatherTouched = false
/** Share of direct sunlight the weather lets through. */
let weatherSun = 1
/** 0 by day, 1 once the dusk has gone from the sky: what the night switch goes by. */
let darkness = 0
/** Sway of the leaves in a gale, in metres at the tip of a sprig. */
const TREE_GALE_SWAY = 0.32
/** Moonlight: a dim sky fill and a dim direction, so the land keeps its shape at night. */
let nightFill: THREE.HemisphereLight | null = null
let moonLight: THREE.DirectionalLight | null = null
const NIGHT_FILL_INTENSITY = 0.1
/**
 * Sine of the sun's elevation at which the light of the night starts to come
 * in, and at which all of it is there. It starts with the sun still a little
 * above the horizon, where the daylight is already going fast, and is whole
 * well before the last of the dusk has gone from the sky.
 */
const NIGHT_LIGHT_START_SIN_ELEVATION = 0.1
const NIGHT_LIGHT_FULL_SIN_ELEVATION = -0.03
/** Moonlight and sky glow on a white surface that faces the moon, before it is eased. */
const NIGHT_AMBIENT = new THREE.Color(0.17, 0.25, 0.44)
const nightAmbient = new THREE.Color()
/** Light the clouds are given at night, so they are shapes and not holes in the sky. */
const CLOUD_NIGHT_LIGHT = new THREE.Color(0.011, 0.015, 0.024)
/** Radiance of the moon's light as the water mirrors it. */
const MOON_GLITTER = new THREE.Color(0.05, 0.065, 0.1)
const MOON_LIGHT_INTENSITY = 0.05
/** Sine of the moon's height above the horizon from which it gives its full light. */
const MOON_FULL_LIGHT_SIN_ELEVATION = 0.12
/**
 * The moon's phase: 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter.
 * It follows the date unless a phase has been set by hand.
 */
let moonPhaseFollowsDate = true
let moonPhaseByHand = 0.5
/** Share of the night's light on the land, and on the clouds, that is left with no moon. */
const MOONLESS_AMBIENT = 0.75
const MOONLESS_CLOUD_LIGHT = 0.7
const nightLighting = { enabled: true, intensity: 1 }
/** Hour the night view shows, and the hour to go back to when it is left. */
const NIGHT_VIEW_HOUR = 21
let hourBeforeNight = DEFAULT_TIME_OF_DAY
let roadModel: THREE.Object3D | null = null
let damModel: THREE.Object3D | null = null
/** Voxel FE layer and its loader; created on first switch to 体素有限元. */
let damFeLayer: DamFeLayerHandle | null = null
let damFeAbort: AbortController | null = null
let damFeLoadToken = 0
/** Time-series file (46 MB) is fetched lazily and cached here until the scene unmounts. */
let damFeTimeSeries: DamFeStressTimeSeries | null = null
let damFeTimeSeriesAbort: AbortController | null = null
let damFeTimeSeriesToken = 0
/** Metadata of the loaded 2 m dataset's time series (mirrors uiState.damFe arrays). */
let damFeTimeSeriesMeta: DamFeTimeSeriesMeta | null = null
/** Accumulated playback time, ms, at the current speed. */
let damFeTimeSeriesElapsedMs = 0
/** Original reservoir-water state saved while the time series drives the pool level. */
let damFeTimeSeriesSavedWater: { rise: number; goal: number | null } | null = null
/** Names of the four mesh nodes inside SM_MS_DaBa.glb that make up the dam. */
const DAM_ORIGINAL_MESH_NAMES = new Set(['SM_DaBa', 'SM_DaBa_Bu', 'SM_DaBa_M', 'SM_DaBa_YWZi'])
let towerModel: THREE.Object3D | null = null
let towerReveal: TowerLayerHandle | null = null
let meshletPipeline: MeshletDrawingPipeline | null = null
let standardPipeline: THREE.StandardDrawingPipeline | null = null
let cachedTreePlacements: FoliagePlacement[] | null = null
let treeModeSwitching = false
let treePathLabel = TREE_RENDER_MODE_LABELS.gpuCull
/** Low-res preview mesh + deferred hi-res donor (maps only; mesh stays). */
type ProgressiveSlot = {
  url: string
  object: THREE.Object3D
  needsUpgrade: boolean
  hiRes: THREE.Group | null
  upgrading: boolean
}
let progressiveSlots: ProgressiveSlot[] = []
/** Feeds the high-definition maps to the GPU a few megabytes per frame, before anything shows them. */
let hdTextureUploader: PacedTextureUploader | null = null
/** Placement + live knobs for the instanced tree field (GUI + rebuild). */
const treeOptions = { ...DEFAULT_TREE_OPTIONS }
let volumeCloud: VolumeCloudLayerHandle | null = null
let backlightVeil: BacklightVeilHandle | null = null
let cloudMirror: CloudMirrorHandle | null = null
/** Chooses the pixel ratio from frame times; null when the ratio is fixed. */
let adaptiveResolution: AdaptiveResolutionHandle | null = null
/** Clouds drawn at reduced resolution and blended in after the scene pass; null = drawn in the scene pass. */
let cloudScreen: CloudScreenPassHandle | null = null
/** The scene after aerial perspective, with the clouds from `cloudScreen` if it is in use. */
let hazedNode: unknown = null
/** World-space height of the water that mirrors the clouds. */
let waterHeight = 0
let frameLastTime = 0
let cameraFlight: CameraFlight | null = null
let debugGui: GUI | null = null
let renderPipeline: THREE.RenderPipeline | null = null
let scenePass: ReturnType<typeof pass> | null = null
let roadBloom: BloomNode | null = null
/** Physically based haze between the camera and every surface, from the sky model. */
let aerialNode: ReturnType<typeof aerialPerspective> | null = null
/** Soft filmic bloom of the whole frame (clouds, water glints, sunlit concrete). */
let sceneBloom: BloomNode | null = null
/** Valley haze with sun-side in-scattering; replaces the flat THREE.Fog. */
let heightFog: HeightFog | null = null
const sunDirectionWorld = new THREE.Vector3()
const leafBacklightColor = new THREE.Color()
const leafFillColor = new THREE.Color()
const leafBounceColor = new THREE.Color()
/** Full-daylight sky sheen on the (Lambert) canopy; see setLeafSkySheen. */
const LEAF_SHEEN = new THREE.Color(0.0062, 0.0066, 0.0066)
const leafSheenColor = new THREE.Color()
const worldFromECEF = new THREE.Matrix4()
let colorGrade: ColorGrade | null = null
let lensFlareNode: LensFlareNode | null = null
/** When false the flare stays out of the pipeline so it costs nothing. */
let lensFlareEnabled = true
/** Scales every flare feature from the defaults tuned for the sun. */
let lensFlareStrength = 1

/** Defaults from @takram/three-geospatial, tuned for physical HDR sun luminance. */
const LENS_FLARE_FEATURE = 1e-5
const LENS_FLARE_BLOOM = 0.05
const LENS_FLARE_THRESHOLD = 5
const SCENE_BLOOM_STRENGTH = 0.12
const SCENE_BLOOM_THRESHOLD = 0.22
/** Road overlay: a calm warm-white guide line instead of a pulsing lava glow. */
const ROAD_CORE_COLOR = '#ffe2a8'
const ROAD_RIM_COLOR = '#ffb45c'
const ROAD_INTENSITY = 0.25
const ROAD_SPEED = 0.3

function applyLensFlareStrength(strength: number) {
  if (!lensFlareNode) return
  const feature = LENS_FLARE_FEATURE * strength
  lensFlareNode.bloomIntensity.value = LENS_FLARE_BLOOM * strength
  lensFlareNode.ghostNode.intensity.value = feature
  lensFlareNode.haloNode.intensity.value = feature
  lensFlareNode.glareNode.intensity.value = feature
}

/**
 * Anti-aliasing. MSAA is off by default: the forest is nearly all triangle
 * edges, so 4x MSAA shaded leaf pixels several times over (it more than doubled
 * the frame) while doing nothing for the alpha-tested leaf cut-outs. FXAA in
 * post smooths both. `?aa=msaa` (dev only) restores MSAA for comparison.
 */
let useMsaa = false

function rebuildPipelineOutput() {
  if (!renderPipeline || !scenePass || !colorGrade) return
  const hazed = hazedNode ?? aerialNode ?? scenePass
  const base = lensFlareEnabled && lensFlareNode ? lensFlareNode : hazed
  // Lens flare and the scene pass are both color nodes. The TSL `add` overloads
  // do not list that union, so the arguments are widened here.
  let color: unknown = base
  if (sceneBloom) color = add(color as never, sceneBloom as never)
  if (roadBloom) color = add(color as never, roadBloom as never)
  const graded = colorGrade.apply(color as never)
  if (useMsaa) {
    renderPipeline.outputColorTransform = true
    renderPipeline.outputNode = graded
  } else {
    // FXAA works on display-referred colour, so tone mapping and the output
    // colour space are applied here instead of by the pipeline.
    renderPipeline.outputColorTransform = false
    renderPipeline.outputNode = fxaa(renderOutput(graded))
  }
  renderPipeline.needsUpdate = true
}

function isWebGPUSupported(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as Navigator & { gpu?: unknown }).gpu
}

function onResize() {
  if (!containerRef.value || !renderer || !camera) return
  const { clientWidth, clientHeight } = containerRef.value
  if (clientWidth === 0 || clientHeight === 0) return
  camera.aspect = clientWidth / clientHeight
  camera.updateProjectionMatrix()
  renderer.setSize(clientWidth, clientHeight, false)
}

function disposeMaterial(material: THREE.Material, disposedTextures: WeakSet<THREE.Texture>) {
  const mat = material as THREE.Material & Record<string, unknown>

  const tryDisposeTexture = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    const tex = value as THREE.Texture
    if ('isTexture' in tex && !disposedTextures.has(tex)) {
      disposedTextures.add(tex)
      tex.dispose()
    }
  }

  for (const key of Object.keys(mat)) {
    const value = mat[key]
    if (Array.isArray(value)) {
      for (const item of value) tryDisposeTexture(item)
    } else {
      tryDisposeTexture(value)
    }
  }

  const uniforms = (mat as { uniforms?: Record<string, { value?: unknown }> }).uniforms
  if (uniforms) {
    for (const uniform of Object.values(uniforms)) {
      const value = uniform?.value
      if (Array.isArray(value)) {
        for (const item of value) tryDisposeTexture(item)
      } else {
        tryDisposeTexture(value)
      }
    }
  }

  material.dispose()
}

function disposeObjectResources(root: THREE.Object3D) {
  const disposedTextures = new WeakSet<THREE.Texture>()
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (mesh.geometry) mesh.geometry.dispose()
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined
    if (Array.isArray(material)) {
      material.forEach((m) => {
        if (m) disposeMaterial(m, disposedTextures)
      })
    } else if (material) {
      disposeMaterial(material, disposedTextures)
    }
  })
}

function formatMemory(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function updateStats(now: number) {
  if (!renderer) return
  if (statsLastTime === 0) {
    statsLastTime = now
    statsLastPublish = now
    return
  }
  const delta = Math.max(now - statsLastTime, 0.001)
  statsLastTime = now
  statsAccumMs += delta
  statsFrames++

  if (now - statsLastPublish < 250) return

  syncUiState()
  const avgMs = statsAccumMs / Math.max(statsFrames, 1)
  const fps = 1000 / avgMs
  statsFps.value = fps.toFixed(0)
  statsFrameMs.value = avgMs.toFixed(1)

  // three r187: render.calls is lifetime cumulative; per-frame draws are drawCalls.
  const info = renderer.info as unknown as {
    render?: { triangles?: number; calls?: number; drawCalls?: number; frameCalls?: number }
    memory?: {
      geometries?: number
      textures?: number
      texturesSize?: number
      attributesSize?: number
    }
  }
  statsTriangles.value = String(info.render?.triangles ?? 0)
  statsDrawCalls.value = String(info.render?.drawCalls ?? info.render?.frameCalls ?? 0)
  statsGeometries.value = String(info.memory?.geometries ?? 0)
  statsTextures.value = String(info.memory?.textures ?? 0)
  const vramBytes = (info.memory?.texturesSize ?? 0) + (info.memory?.attributesSize ?? 0)
  statsVram.value = formatMemory(vramBytes)

  statsAccumMs = 0
  statsFrames = 0
  statsLastPublish = now
}

function applyPolygonOffset(
  material: THREE.Material | THREE.Material[],
  factor: number,
  units: number
) {
  const list = Array.isArray(material) ? material : [material]
  for (const item of list) {
    item.polygonOffset = true
    item.polygonOffsetFactor = factor
    item.polygonOffsetUnits = units
  }
}

/** Curb sheet SM_MS_LuYa covers the valley; leave its materials alone. */
const ROAD_CURB_NAME = /LuYa|路牙|路沿|路缘/i

const ROAD_SAMPLED_MAP_KEYS = [
  'map',
  'alphaMap',
  'aoMap',
  'anisotropyMap',
  'bumpMap',
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'displacementMap',
  'emissiveMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'lightMap',
  'metalnessMap',
  'normalMap',
  'roughnessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'specularColorMap',
  'specularIntensityMap',
  'specularMap',
  'thicknessMap',
  'transmissionMap'
] as const

function readRendererMaxAnisotropy(): number | null {
  const current = renderer
  if (!current || typeof current.getMaxAnisotropy !== 'function') return null
  try {
    const value = current.getMaxAnisotropy()
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return null
    return value
  } catch {
    return null
  }
}

function isRoadCurbObject(object: THREE.Object3D, root: THREE.Object3D): boolean {
  let current: THREE.Object3D | null = object
  while (current && current !== root) {
    if (ROAD_CURB_NAME.test(current.name)) return true
    current = current.parent
  }
  return false
}

/**
 * Anisotropic filtering on SM_DaoLu sampled maps.
 * WebGPURenderer exposes this as renderer.getMaxAnisotropy() (r187 returns 16).
 */
function applyRoadTextureAnisotropy(root: THREE.Object3D) {
  const anisotropy = readRendererMaxAnisotropy()
  if (anisotropy == null) {
    console.warn('道路贴图各向异性未设置：渲染器不可用或未提供上限')
    return
  }

  const seen = new Set<THREE.Texture>()
  const slots = new Map<string, number>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    if (isRoadCurbObject(mesh, root)) return
    const source = mesh.material
    const materials = Array.isArray(source) ? source : source ? [source] : []
    for (const material of materials) {
      if (!material || ROAD_CURB_NAME.test(material.name ?? '')) continue
      const record = material as unknown as Record<string, THREE.Texture | null | undefined>
      for (const key of ROAD_SAMPLED_MAP_KEYS) {
        const texture = record[key]
        if (!texture || texture.isTexture !== true || seen.has(texture)) continue
        seen.add(texture)
        texture.anisotropy = anisotropy
        texture.needsUpdate = true
        slots.set(key, (slots.get(key) ?? 0) + 1)
      }
    }
  })

  const slotText =
    [...slots.entries()].map(([key, count]) => `${key}×${count}`).join(', ') || '无贴图'
  console.info(`道路贴图各向异性：${anisotropy}（${slotText}）`)
}

/**
 * Dam crest markings. The GLB names this RoadMarkingDaBa; RoadMarkingDaba is
 * the same material if a later export changes only that capital.
 */
const DAM_ROAD_MARKING_NAMES = new Set(['RoadMarkingDaBa', 'RoadMarkingDaba'])

function applyDamRoadMarkingAnisotropy(root: THREE.Object3D) {
  const anisotropy = readRendererMaxAnisotropy()
  if (anisotropy == null) {
    console.warn('大坝标线贴图各向异性未设置：渲染器不可用或未提供上限')
    return
  }

  const seenTextures = new Set<THREE.Texture>()
  const seenMaterials = new Set<THREE.Material>()
  const readback: string[] = []
  const matchedNames = new Set<string>()

  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    const source = mesh.material
    const materials = Array.isArray(source) ? source : source ? [source] : []
    for (const material of materials) {
      if (!material || seenMaterials.has(material)) continue
      const name = material.name ?? ''
      if (!DAM_ROAD_MARKING_NAMES.has(name)) continue
      seenMaterials.add(material)
      matchedNames.add(name)
      const record = material as unknown as Record<string, THREE.Texture | null | undefined>
      for (const key of ROAD_SAMPLED_MAP_KEYS) {
        const texture = record[key]
        if (!texture || texture.isTexture !== true) continue
        if (!seenTextures.has(texture)) {
          seenTextures.add(texture)
          texture.anisotropy = anisotropy
          texture.needsUpdate = true
        }
        readback.push(`${key}=${texture.anisotropy}`)
      }
    }
  })

  if (matchedNames.size === 0) {
    console.warn('未找到材质 RoadMarkingDaBa，未设置各向异性')
    return
  }

  const slotText = readback.join(', ') || '无贴图'
  console.info(
    `大坝标线贴图各向异性：${[...matchedNames].join(', ')} = ${anisotropy}（${slotText}）`
  )
}

function setModelShadowFlags(root: THREE.Object3D, url: string) {
  const isBackgroundTerrain = /SM_MS_WXYX/i.test(url)
  const isRoad = /SM_DaoLu/i.test(url)
  const isSiteOverlay = /SM_MS_DaBa|SM_MS_BT|SM_MS_FC/i.test(url)
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if ((mesh as any).isMesh) {
      // The 25 km background terrain would cast an enormous, blocky shadow
      // over the whole valley. Keep it receiving, but not casting.
      mesh.castShadow = !isBackgroundTerrain
      mesh.receiveShadow = true
      // Roads and dam parts sit on the terrain: pull them toward the camera so
      // they do not fight it for one depth sample. The background tile is left
      // alone: pushing it back lets corners of the detailed tiles poke through
      // slopes it used to cover.
      if (isRoad || isSiteOverlay) applyPolygonOffset(mesh.material, -2, -2)
    }
  })
}

function codeMaterialRules(): MaterialInterventionRule[] {
  dxTerrainGrade ??= createDxTerrainColorGrade()
  return [
    {
      id: 'exposure-emissive-scale',
      // Fog / emissive colours were authored at exposure 0.6; keep their look
      // after SCENE_EXPOSURE went up.
      patch: (ctx) => {
        const mat = ctx.material as THREE.MeshStandardMaterial
        if (!mat.emissive) return
        mat.emissiveIntensity *= UNLIT_COLOR_SCALE
      }
    },
    {
      id: 'dx-terrain-grade',
      match: { material: /^M_MS_DX_/ },
      asNodeMaterial: 'standard',
      nodes: () => ({
        colorNode: dxTerrainGrade!.nearColorNode
      })
    },
    {
      id:"dam-texture-make-down",
      match:{material:'Standard_20'},
      nodes:()=>({
        colorNode:Fn(()=>{
          const {colorNode}=createTextureNode('./textures/dam/Snipaste_2024-05-27_14-05-30.PNG',new THREE.Vector2(0.01,0.01))
          return  colorNode.mul(materialColor)
        })(),        
        normalNode:createTextureNode('./textures/dam/Snipaste_2024-06-27_17-07-21.PNG',new THREE.Vector2(0.01,0.01),{ colorSpace:'linear' }).colorNode,
      })
    },
    {
      id:"dam-texture-make-down-color",
      match:{
        when:(ctx)=>["Material #111",'Standard_19'].includes( ctx.materialName)||false       
      },
      nodes:()=>({
        colorNode: Fn(()=>{
          const {colorNode}=createTextureNode('./textures/dam/SM_MSSK_HP_24_2_2_Tex.PNG',new THREE.Vector2(0.01,0.01))
          return  colorNode.mul(color(0xABA9A9))
        })(),    
        emissiveNode:color(0x000000)    
      })
    },
    {
      id:"jst-texture-make-down-color",
      match:{
        when:(ctx)=>["Material #110",].includes( ctx.materialName)||false       
      },
      nodes:()=>({
        colorNode: Fn(()=>{
          const {colorNode}=createTextureNode('./textures/dam/SM_MSSK_HP_10.jpg',new THREE.Vector2(10,10))
          return  colorNode.mul(color(0xABA9A9))
        })(),    
        emissiveNode:color(0x000000)    
      })
    },
  ]
}

function setupMaterialIntervention() {
  if (materialIntervention) return materialIntervention
  // File rules first; code rules with the same id replace them and run last.
  materialIntervention = createMaterialIntervention(
    mergeMaterialRules(materialConfigFileRules, codeMaterialRules())
  )
  return materialIntervention
}

async function loadDefaultMaterialConfig() {
  const loaded = await loadMaterialConfigFile()
  materialConfigFileRules = loaded.rules
  materialConfigFileUrl = loaded.url
  // Rebuild if something already constructed the registry without the file.
  if (materialIntervention) {
    materialIntervention.clear().add(
      ...mergeMaterialRules(materialConfigFileRules, codeMaterialRules())
    )
  }
  if (loaded.url) {
    console.info(
      `[materialConfig] loaded ${loaded.rules.length} rule(s) from ${loaded.url}`
    )
  }
}

function modelNameFromUrl(url: string): string {
  try {
    const path = new URL(url, window.location.href).pathname
    const file = path.split('/').pop() || url
    return decodeURIComponent(file.replace(/\.(glb|gltf)$/i, ''))
  } catch {
    return url
  }
}

function tagImportedModel(root: THREE.Object3D, url: string) {
  const modelName = modelNameFromUrl(url)
  root.name = root.name || modelName
  root.userData.modelUrl = url
  root.userData.modelName = modelName
}

function interveneImportedModel(root: THREE.Object3D, url: string) {
  setupMaterialIntervention().apply(root, url)
  snapshotModelMaterials(root, url, modelNameFromUrl(url))
}

function findTaggedModelRoot(object: THREE.Object3D): THREE.Object3D | null {
  let current: THREE.Object3D | null = object
  while (current) {
    if (current.userData?.modelUrl || current.userData?.modelName) return current
    if (modelGroup && current.parent === modelGroup) return current
    current = current.parent
  }
  return null
}

function materialNameFromHit(mesh: THREE.Mesh, faceMaterialIndex?: number): string {
  const material = mesh.material
  if (Array.isArray(material)) {
    const index = faceMaterialIndex ?? 0
    return material[index]?.name || material[0]?.name || '(unnamed)'
  }
  return material?.name || '(unnamed)'
}

/** World-space box of the dam, once its model is in: the water raises the reservoir against it. */
let damBox: THREE.Box3 | null = null
/** Reservoir level the scene wants, and how fast the rising animation climbs. */
const waterLevel = { rise: 0, speed: 3 }
/** Level the rising animation is heading for, or null while it is idle. */
let waterRiseGoal: number | null = null

function setWaterDepthShown(value: boolean) {
  waterDepthShown.value = value
  if (reservoirWater) reservoirWater.showDepth = value
}

function applyWaterRise() {
  if (reservoirWater) {
    reservoirWater.showDepth = waterDepthShown.value
    reservoirWater.levelRise = waterLevel.rise
    waterRiseMax.value = reservoirWater.maxLevelRise
    // Before the dam is known the water cannot rise; keep what was asked for.
    if (reservoirWater.maxLevelRise > 0) waterLevel.rise = reservoirWater.levelRise
  }
  waterRiseShown.value = waterLevel.rise
  waterRising.value = waterRiseGoal !== null
  syncWaterGauge()
}

const GAUGE_FONT_URL = `${import.meta.env.BASE_URL}fonts/NotoSansSC-Gauge.woff`
const GAUGE_LEVEL_COLORS: Record<string, string> = {
  dead: '#8d9aa6',
  floodLimit: '#4fc3f7',
  normal: '#66bb6a',
  design: '#ffa726',
  check: '#ef5350',
  crest: '#e0e0e0'
}

function gaugeLevels(): GaugeLevel[] {
  if (!reservoirPool || !damBox) return []
  const defaults = defaultGaugeLevels(reservoirPool.base, reservoirPool.base + reservoirPool.maxRise, damBox.max.y)
  if (!gaugeLevelsConfig) return defaults
  return gaugeLevelsConfig.map((level) => ({
    ...level,
    color: level.color || GAUGE_LEVEL_COLORS[level.id] || '#e0e0e0'
  }))
}

/**
 * Where the staff gauge stands: in the water in front of the dam's upstream
 * face, at the spot nearest the middle of the dam that the reservoir covers
 * even at its lowest level, then a little further out into the water.
 * Returns the foot of the post and the horizontal direction toward the dam.
 */
function findGaugeSite(): { foot: THREE.Vector3; towardDam: THREE.Vector3 } | null {
  if (!reservoirPool || !damBox) return null
  const centre = damBox.getCenter(new THREE.Vector3())
  const wet = (x: number, z: number) => floodSpillLevelAt(x, z) <= reservoirPool!.base + 1
  const reach = 400
  const step = 4
  let best: THREE.Vector3 | null = null
  let bestDistance = Infinity
  for (let x = damBox.min.x - reach; x <= damBox.max.x + reach; x += step) {
    for (let z = damBox.min.z - reach; z <= damBox.max.z + reach; z += step) {
      if (!wet(x, z)) continue
      const distance = Math.hypot(x - centre.x, z - centre.z)
      if (distance < bestDistance) {
        bestDistance = distance
        best = new THREE.Vector3(x, 0, z)
      }
    }
  }
  if (!best) return null
  const towardDam = new THREE.Vector3(centre.x - best.x, 0, centre.z - best.z).normalize()
  // Out of the toe of the face, into open water.
  const foot = best.clone()
  for (let i = 0; i < 6; i++) {
    const next = foot.clone().addScaledVector(towardDam, -step)
    if (!wet(next.x, next.z)) break
    foot.copy(next)
  }
  foot.y = reservoirPool.base
  return { foot, towardDam }
}

/** Builds the staff gauge once the flood field says where the water reaches. */
function buildWaterGauge() {
  if (!scene || !reservoirPool || !damBox) return
  const site = findGaugeSite()
  waterGauge?.dispose()
  waterGauge = null
  if (!site) {
    console.warn('未找到坝前水域，水位标尺不显示。')
    return
  }
  const floor = terrainCollision?.floorAt(site.foot.x, site.foot.z) ?? -Infinity
  waterGauge = createWaterLevelGauge({
    anchor: site.foot,
    downstream: site.towardDam,
    upstreamOffset: 0,
    bottom: Math.floor(Math.min(Number.isFinite(floor) ? floor : reservoirPool.base, reservoirPool.base)) - 2,
    crest: damBox.max.y,
    levels: gaugeLevels(),
    fontUrl: GAUGE_FONT_URL,
    renderOrder: WATER_RENDER_ORDER + 20
  })
  waterGauge.visible = gaugeShown.value
  scene.add(waterGauge.object)
  syncWaterGauge()
}

function syncWaterGauge() {
  if (!reservoirPool) {
    waterElevationShown.value = null
    gaugeRows.value = []
    return
  }
  const elevation = reservoirPool.base + waterLevel.rise
  waterGauge?.setWaterLevel(elevation)
  waterElevationShown.value = elevation
  const levels = waterGauge?.levels ?? gaugeLevels()
  gaugeRows.value = levels.map((level) => ({ ...level, delta: elevation - level.elevation }))
}

function setGaugeShown(value: boolean) {
  gaugeShown.value = value
  if (waterGauge) waterGauge.visible = value
}

function setGaugeLevels(levels: GaugeLevel[] | null) {
  gaugeLevelsConfig = levels
  waterGauge?.setLevels(gaugeLevels())
  syncWaterGauge()
}

/** What the flood field needs, once the dam and the water have found each other. */
let reservoirPool: ReservoirPoolInfo | null = null

/** Keeps the camera out of the ground; null until the ground has been read. */
let terrainCollision: TerrainCollisionHandle | null = null
const cameraCollision = { enabled: true, clearance: 3 }
/** Near plane the current view asks for; lowered while the camera is close to the ground. */
let clipNear = 10

function applyCameraCollision() {
  if (!terrainCollision) return
  terrainCollision.enabled = cameraCollision.enabled
  terrainCollision.clearance = cameraCollision.clearance
}

/**
 * Reads the ground into height fields for the camera to ride on. Needs every
 * ground model in place and the reservoir at its own level (a raised pool is
 * added separately), so it runs once the models are loaded, before the flood
 * field lets the level rise.
 */
async function prepareTerrainCollision() {
  if (!renderer || !scene || !modelGroup) return
  const box = new THREE.Box3().setFromObject(modelGroup)
  if (box.isEmpty()) return
  const whole = new THREE.Box2(
    new THREE.Vector2(box.min.x, box.min.z),
    new THREE.Vector2(box.max.x, box.max.z)
  )
  // Fine around the dam and its buildings, medium over the reservoir, coarse
  // over the rest of the terrain.
  const regions: Array<{ bounds: THREE.Box2; cell: number }> = []
  if (damBox) {
    const around = new THREE.Box2(
      new THREE.Vector2(damBox.min.x, damBox.min.z),
      new THREE.Vector2(damBox.max.x, damBox.max.z)
    )
    regions.push({ bounds: around.expandByScalar(1500).intersect(whole), cell: 3 })
  }
  if (reservoirPool) regions.push({ bounds: reservoirPool.bounds.clone().intersect(whole), cell: 6 })
  regions.push({ bounds: whole, cell: 16 })
  const handle = await createTerrainCollision({
    renderer,
    scene,
    ground: modelGroup,
    exclude: [],
    regions
  })
  if (disposed) return
  if (!handle) {
    console.warn('地形高程读取失败，相机碰撞不可用。')
    return
  }
  handle.extraSurface = floodSurfaceAt
  terrainCollision = handle
  applyCameraCollision()
}

/** Holds the camera above the ground and fits the near plane to how close it is. */
function keepCameraAboveGround() {
  if (!camera || !controls || !terrainCollision) return
  // Scripted flights know where they are going.
  if (!cameraFlight && !introFlying.value && terrainCollision.clamp(camera.position)) {
    camera.lookAt(controls.target)
  }
  // The view's own near plane suits its distance to the target; skimming the
  // ground it would cut the ground away in front of the camera.
  const above = terrainCollision.heightAbove(camera.position)
  const near = Math.max(Math.min(clipNear, above * 0.4), 0.3)
  if (Math.abs(near - camera.near) > camera.near * 0.05) {
    camera.near = near
    camera.updateProjectionMatrix()
  }
}

function bindDamToWater() {
  if (!damBox || !reservoirWater) return
  reservoirPool = reservoirWater.setDam(damBox)
  waterGauge?.dispose()
  waterGauge = null
  applyWaterRise()
}

/**
 * Works out where a raised reservoir reaches. Needs every ground model in
 * place, so it runs once the models are loaded.
 */
async function prepareReservoirFlood() {
  const pool = reservoirPool
  const water = reservoirWater
  if (!pool || !water || !renderer || !scene || !modelGroup || pool.maxRise <= 0) return
  const exclude: THREE.Object3D[] = [pool.root]
  if (treeScatter) {
    exclude.push(treeScatter.group)
    if ('barkGroup' in treeScatter) exclude.push(treeScatter.barkGroup)
  }
  const ready = await bakeFloodField({
    renderer,
    scene,
    ground: modelGroup,
    exclude,
    bounds: pool.bounds,
    base: pool.base,
    maxRise: pool.maxRise,
    seeds: pool.seeds
  })
  if (disposed || reservoirWater !== water) return
  if (!ready) {
    console.warn('库区淹没范围计算失败，水位上涨不可用。')
    return
  }
  water.floodReady = true
  buildWaterGauge()
  applyWaterRise()
}

/** Fill the reservoir from where it stands to the full pool. */
function playWaterRise() {
  if (!reservoirWater || reservoirWater.maxLevelRise <= 0) return
  pauseRouting()
  if (waterLevel.rise >= reservoirWater.maxLevelRise - 0.01) waterLevel.rise = 0
  waterRiseGoal = reservoirWater.maxLevelRise
  applyWaterRise()
}

function pauseWaterRise() {
  waterRiseGoal = null
  applyWaterRise()
}

function resetWaterRise() {
  pauseRouting()
  waterRiseGoal = null
  waterLevel.rise = 0
  applyWaterRise()
}

function updateWaterRise(deltaSeconds: number) {
  if (waterRiseGoal === null) return
  waterLevel.rise = Math.min(waterLevel.rise + waterLevel.speed * deltaSeconds, waterRiseGoal)
  if (waterLevel.rise >= waterRiseGoal) waterRiseGoal = null
  applyWaterRise()
}

function syncTowerUi() {
  towerLayerCount.value = towerReveal?.count ?? 0
  towerShown.value = towerReveal?.shown ?? 0
  towerPlaying.value = towerReveal?.playing ?? false
}

function playIntakeTower() {
  if (!towerReveal) return false
  towerReveal.play()
  syncTowerUi()
  return true
}

function showIntakeTower(count: number) {
  if (!towerReveal) return false
  towerReveal.show(count)
  syncTowerUi()
  return true
}

function installIntakeTowerApi() {
  window.intakeTower = {
    get count() {
      return towerReveal?.count ?? 0
    },
    get shown() {
      return towerReveal?.shown ?? 0
    },
    get playing() {
      return towerReveal?.playing ?? false
    },
    play: playIntakeTower,
    show: showIntakeTower
  }
}

function clearPickedInfo() {
  pickedModelName.value = ''
  pickedMeshName.value = ''
  pickedMaterialName.value = ''
}

function pickFromPointerEvent(event: PointerEvent) {
  if (!pickEnabled.value || !camera || !modelGroup || !renderer) return
  const rect = renderer.domElement.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  pickPointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
  pickPointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
  pickRaycaster ??= new THREE.Raycaster()
  pickRaycaster.setFromCamera(pickPointer, camera)
  const hits = pickRaycaster.intersectObject(modelGroup, true)
  if (hits.length === 0) {
    clearPickedInfo()
    return
  }
  const hit = hits[0]
  const mesh = hit.object as THREE.Mesh
  const root = findTaggedModelRoot(mesh)
  pickedModelName.value =
    (root?.userData?.modelName as string | undefined) || root?.name || mesh.name || '(unnamed)'
  pickedMeshName.value = mesh.name || '(unnamed)'
  pickedMaterialName.value = materialNameFromHit(mesh, hit.face?.materialIndex)
}

function setupModelPicking() {
  if (!renderer || pickPointerDownHandler) return
  const element = renderer.domElement
  pickPointerDownHandler = (event: PointerEvent) => {
    if (event.button !== 0) return
    pickPointerDown = { x: event.clientX, y: event.clientY }
  }
  pickPointerUpHandler = (event: PointerEvent) => {
    if (event.button !== 0 || !pickPointerDown) return
    const dx = event.clientX - pickPointerDown.x
    const dy = event.clientY - pickPointerDown.y
    pickPointerDown = null
    // Ignore drags so OrbitControls can orbit without changing the pick.
    if (dx * dx + dy * dy > 16) return
    pickFromPointerEvent(event)
  }
  pickPointerCancelHandler = () => {
    pickPointerDown = null
  }
  element.addEventListener('pointerdown', pickPointerDownHandler)
  element.addEventListener('pointerup', pickPointerUpHandler)
  element.addEventListener('pointercancel', pickPointerCancelHandler)
}

function teardownModelPicking() {
  if (!renderer) return
  const element = renderer.domElement
  if (pickPointerDownHandler) element.removeEventListener('pointerdown', pickPointerDownHandler)
  if (pickPointerUpHandler) element.removeEventListener('pointerup', pickPointerUpHandler)
  if (pickPointerCancelHandler) {
    element.removeEventListener('pointercancel', pickPointerCancelHandler)
  }
  pickPointerDownHandler = null
  pickPointerUpHandler = null
  pickPointerCancelHandler = null
  pickPointerDown = null
  clearPickedInfo()
}

function exportMaterialPatchPackage() {
  if (!modelGroup) return
  const pkg = buildMaterialPatchPackage(modelGroup)
  if (pkg.patches.length === 0) {
    progressText.value = '没有可导出的材质修改（相对加载时基线无变化）。'
    return
  }
  downloadMaterialPatchPackage(pkg, `material-patch-${Date.now()}.json`)
  progressText.value = `已导出材质补丁包：${pkg.patches.length} 条。`
}

function formatViewTuple(tuple: [number, number, number]): string {
  return tuple.map((n) => n.toFixed(2)).join(', ')
}

/** Store the live camera as the post-load preset and refresh the GUI readout. */
function captureCurrentViewAsPreset(): boolean {
  if (!camera || !controls) return false
  PRESET_VIEW.position.copy(camera.position)
  PRESET_VIEW.target.copy(controls.target)
  const position = vec3ToTuple(PRESET_VIEW.position)
  const target = vec3ToTuple(PRESET_VIEW.target)
  capturedViewInfo.position = formatViewTuple(position)
  capturedViewInfo.target = formatViewTuple(target)
  progressText.value = `已获取视角 position=[${capturedViewInfo.position}] target=[${capturedViewInfo.target}]`
  console.info('[scene-view]', { position, target, flightDuration: presetFlightDuration })
  return true
}

function syncCapturedViewInfoFromPreset() {
  capturedViewInfo.position = formatViewTuple(vec3ToTuple(PRESET_VIEW.position))
  capturedViewInfo.target = formatViewTuple(vec3ToTuple(PRESET_VIEW.target))
}

function buildCurrentSceneConfig(): SceneConfig {
  const water = reservoirWater
  const dx = dxTerrainGrade
  return {
    version: 1,
    kind: 'scene-config',
    exportedAt: new Date().toISOString(),
    camera: {
      intro: {
        position: vec3ToTuple(INTRO_VIEW.position),
        target: vec3ToTuple(INTRO_VIEW.target)
      },
      preset: {
        position: vec3ToTuple(PRESET_VIEW.position),
        target: vec3ToTuple(PRESET_VIEW.target)
      },
      flightDuration: presetFlightDuration,
      collision: cameraCollision.enabled,
      collisionClearance: cameraCollision.clearance
    },
    weather: { kind: weatherKind.value },
    night: {
      lights: nightLighting.enabled,
      lightIntensity: nightLighting.intensity
    },
    atmosphere: {
      timeOfDay: atmosphereTimeOfDay,
      dayOfYear: atmosphereDayOfYear,
      sunGlare: Number(sunGlare?.glare.value ?? 1),
      backlight: Number(backlightVeil?.strength.value ?? 1)
    },
    trees: {
      season: (
        SEASONS.includes(seasonCycle.season) ? seasonCycle.season : Season.Summer
      ) as 'spring' | 'summer' | 'autumn' | 'winter',
      seasonAmount: Number(seasonCycle.amount),
      linkSeasonToDay: linkSeasonToDay
    },
    lighting: {
      sunIntensity,
      directSun: Boolean(atmosphereLight?.direct.value ?? true),
      castShadow: atmosphereLight?.castShadow ?? true,
      environmentIntensity: scene?.environmentIntensity ?? 1.3,
      exposure: renderer?.toneMappingExposure ?? SCENE_EXPOSURE
    },
    lensFlare: {
      enabled: lensFlareEnabled,
      strength: lensFlareStrength,
      threshold: Number(lensFlareNode?.thresholdNode.thresholdLevel.value ?? LENS_FLARE_THRESHOLD)
    },
    colorGrade: colorGrade
      ? {
          enabled: Number(colorGrade.params.enabled.value) > 0.5,
          saturation: Number(colorGrade.params.saturation.value),
          vibrance: Number(colorGrade.params.vibrance.value),
          contrast: Number(colorGrade.params.contrast.value),
          gamma: Number(colorGrade.params.gamma.value),
          hue: THREE.MathUtils.radToDeg(Number(colorGrade.params.hue.value)),
          temperature: Number(colorGrade.params.temperature.value),
          tint: Number(colorGrade.params.tint.value)
        }
      : undefined,
    volumeCloud: volumeCloud
      ? {
          visible: volumeCloud.mesh.visible,
          coverage: Number(volumeCloud.params.coverage.value),
          density: Number(volumeCloud.params.density.value),
          detail: Number(volumeCloud.params.detail.value),
          brightness: Number(volumeCloud.params.brightness.value)
        }
      : undefined,
    water: water
      ? {
          color: `#${(water.params.color.value as THREE.Color).getHexString()}`,
          flowSpeed: water.flowSpeed,
          showFlow: water.showFlow,
          speedByWidth: water.speedByWidth,
          colorByWidth: water.colorByWidth,
          showUv: water.showUv,
          rippleStrength: Number(water.params.rippleStrength.value),
          rippleScale: Number(water.params.rippleScale.value),
          clarity: Number(water.params.clarity.value),
          levelRise: Number(waterLevel.rise.toFixed(2)),
          levelRiseSpeed: waterLevel.speed,
          showDepth: waterDepthShown.value
        }
      : undefined,
    spillway: {
      opening: spillwayOpeningPct.value / 100,
      ...spillwayHydraulics
    },
    waterGauge: {
      visible: gaugeShown.value,
      levels: (waterGauge?.levels ?? gaugeLevels()).map((level) => ({
        id: level.id,
        name: level.name,
        elevation: level.elevation,
        color: level.color
      }))
    },
    dxTerrain: dx
      ? {
          strength: Number(dx.params.strength.value),
          warmth: Number(dx.params.warmth.value),
          saturationBoost: Number(dx.params.saturationBoost.value),
          vibranceBoost: Number(dx.params.vibranceBoost.value),
          chalkCrush: Number(dx.params.chalkCrush.value),
          contrast: Number(dx.params.contrast.value),
          hueShift: Number(dx.params.hueShift.value)
        }
      : undefined
  }
}

function applyCameraConfigFromScene(cfg: SceneConfig) {
  if (cfg.camera?.intro) {
    applyTupleToVector3(INTRO_VIEW.position, cfg.camera.intro.position)
    applyTupleToVector3(INTRO_VIEW.target, cfg.camera.intro.target)
  }
  if (cfg.camera?.preset) {
    applyTupleToVector3(PRESET_VIEW.position, cfg.camera.preset.position)
    applyTupleToVector3(PRESET_VIEW.target, cfg.camera.preset.target)
  }
  if (typeof cfg.camera?.flightDuration === 'number' && cfg.camera.flightDuration > 0) {
    presetFlightDuration = cfg.camera.flightDuration
  }
  if (typeof cfg.camera?.collision === 'boolean') cameraCollision.enabled = cfg.camera.collision
  if (typeof cfg.camera?.collisionClearance === 'number' && cfg.camera.collisionClearance > 0) {
    cameraCollision.clearance = cfg.camera.collisionClearance
  }
  applyCameraCollision()
  syncCapturedViewInfoFromPreset()
}

function applySceneConfig(cfg: SceneConfig) {
  applyCameraConfigFromScene(cfg)

  if (cfg.weather?.kind && WEATHER_KINDS.some((item) => item.id === cfg.weather?.kind)) {
    setWeather(cfg.weather.kind, true)
  }
  if (cfg.night) {
    if (typeof cfg.night.lights === 'boolean') nightLighting.enabled = cfg.night.lights
    if (typeof cfg.night.lightIntensity === 'number' && cfg.night.lightIntensity >= 0) {
      nightLighting.intensity = cfg.night.lightIntensity
    }
    applyNightLighting()
  }

  if (cfg.atmosphere) {
    if (typeof cfg.atmosphere.dayOfYear === 'number') setAtmosphereDay(cfg.atmosphere.dayOfYear)
    if (typeof cfg.atmosphere.timeOfDay === 'number') setAtmosphereTime(cfg.atmosphere.timeOfDay)
    if (typeof cfg.atmosphere.sunGlare === 'number' && sunGlare) {
      sunGlare.glare.value = cfg.atmosphere.sunGlare
    }
    if (typeof cfg.atmosphere.backlight === 'number') {
      if (backlightVeil) backlightVeil.strength.value = cfg.atmosphere.backlight
      if (volumeCloud) volumeCloud.params.silverLining.value = cfg.atmosphere.backlight
    }
  }

  applyTreeSeasonConfig(cfg)
  if (!cfg.trees && linkSeasonToDay) syncTreeSeasonFromDayOfYear(atmosphereDayOfYear, 0)

  if (cfg.lighting) {
    if (typeof cfg.lighting.sunIntensity === 'number') {
      sunIntensity = cfg.lighting.sunIntensity
      applySunIntensity()
    }
    if (typeof cfg.lighting.directSun === 'boolean' && atmosphereLight) {
      atmosphereLight.direct.value = cfg.lighting.directSun
    }
    if (typeof cfg.lighting.castShadow === 'boolean') {
      if (atmosphereLight) atmosphereLight.castShadow = cfg.lighting.castShadow
      if (renderer) renderer.shadowMap.enabled = cfg.lighting.castShadow
    }
    if (typeof cfg.lighting.environmentIntensity === 'number' && scene) {
      scene.environmentIntensity = cfg.lighting.environmentIntensity
    }
    if (typeof cfg.lighting.exposure === 'number' && renderer) {
      renderer.toneMappingExposure = cfg.lighting.exposure
    }
  }

  if (cfg.lensFlare) {
    if (typeof cfg.lensFlare.enabled === 'boolean') {
      lensFlareEnabled = cfg.lensFlare.enabled
      rebuildPipelineOutput()
    }
    if (typeof cfg.lensFlare.strength === 'number') {
      lensFlareStrength = cfg.lensFlare.strength
      applyLensFlareStrength(lensFlareStrength)
    }
    if (typeof cfg.lensFlare.threshold === 'number' && lensFlareNode) {
      lensFlareNode.thresholdNode.thresholdLevel.value = cfg.lensFlare.threshold
    }
  }

  if (cfg.colorGrade && colorGrade) {
    const g = cfg.colorGrade
    if (typeof g.enabled === 'boolean') colorGrade.params.enabled.value = g.enabled ? 1 : 0
    if (typeof g.saturation === 'number') colorGrade.params.saturation.value = g.saturation
    if (typeof g.vibrance === 'number') colorGrade.params.vibrance.value = g.vibrance
    if (typeof g.contrast === 'number') colorGrade.params.contrast.value = g.contrast
    if (typeof g.gamma === 'number') colorGrade.params.gamma.value = g.gamma
    if (typeof g.hue === 'number') colorGrade.params.hue.value = THREE.MathUtils.degToRad(g.hue)
    if (typeof g.temperature === 'number') colorGrade.params.temperature.value = g.temperature
    if (typeof g.tint === 'number') colorGrade.params.tint.value = g.tint
  }

  if (cfg.volumeCloud && volumeCloud) {
    const c = cfg.volumeCloud
    if (typeof c.visible === 'boolean') volumeCloud.mesh.visible = c.visible
    if (typeof c.coverage === 'number') volumeCloud.params.coverage.value = c.coverage
    if (typeof c.density === 'number') volumeCloud.params.density.value = c.density
    if (typeof c.detail === 'number') volumeCloud.params.detail.value = c.detail
    if (typeof c.brightness === 'number') volumeCloud.params.brightness.value = c.brightness
  }

  if (cfg.water && reservoirWater) {
    const w = cfg.water
    if (typeof w.color === 'string') {
      ;(reservoirWater.params.color.value as THREE.Color).set(w.color)
    }
    if (typeof w.flowSpeed === 'number') reservoirWater.flowSpeed = w.flowSpeed
    if (typeof w.showFlow === 'boolean') reservoirWater.showFlow = w.showFlow
    if (typeof w.speedByWidth === 'boolean') reservoirWater.speedByWidth = w.speedByWidth
    if (typeof w.colorByWidth === 'boolean') reservoirWater.colorByWidth = w.colorByWidth
    if (typeof w.showUv === 'boolean') reservoirWater.showUv = w.showUv
    if (typeof w.rippleStrength === 'number') {
      reservoirWater.params.rippleStrength.value = w.rippleStrength
    }
    if (typeof w.rippleScale === 'number') {
      reservoirWater.params.rippleScale.value = w.rippleScale
    }
    if (typeof w.clarity === 'number') reservoirWater.params.clarity.value = w.clarity
    if (typeof w.levelRiseSpeed === 'number' && w.levelRiseSpeed > 0) waterLevel.speed = w.levelRiseSpeed
    if (typeof w.showDepth === 'boolean') setWaterDepthShown(w.showDepth)
    if (typeof w.levelRise === 'number' && waterRiseGoal === null) {
      waterLevel.rise = Math.max(w.levelRise, 0)
      applyWaterRise()
    }
  }

  if (cfg.spillway) {
    const sp = cfg.spillway
    const positive = (value: unknown): value is number => typeof value === 'number' && value > 0
    if (typeof sp.sillElevation === 'number' && Number.isFinite(sp.sillElevation)) {
      spillwayHydraulics.sillElevation = sp.sillElevation
    }
    if (positive(sp.width)) spillwayHydraulics.width = sp.width
    if (positive(sp.gateHeight)) spillwayHydraulics.gateHeight = sp.gateHeight
    if (positive(sp.weirCoefficient)) spillwayHydraulics.weirCoefficient = sp.weirCoefficient
    if (typeof sp.opening === 'number' && (sp.opening > 0 || spillway)) setSpillwayOpening(sp.opening, true, false)
  }

  if (cfg.waterGauge) {
    const g = cfg.waterGauge
    if (typeof g.visible === 'boolean') setGaugeShown(g.visible)
    if (Array.isArray(g.levels)) {
      const levels = g.levels
        .filter((level) => level && typeof level.name === 'string' && Number.isFinite(level.elevation))
        .map((level, i) => ({
          id: typeof level.id === 'string' ? level.id : `level${i}`,
          name: level.name,
          elevation: level.elevation,
          color: typeof level.color === 'string' ? level.color : ''
        }))
      setGaugeLevels(levels.length ? levels : null)
    }
  }

  if (cfg.dxTerrain) {
    dxTerrainGrade ??= createDxTerrainColorGrade()
    const dx = dxTerrainGrade
    const d = cfg.dxTerrain
    if (typeof d.strength === 'number') dx.params.strength.value = d.strength
    if (typeof d.warmth === 'number') dx.params.warmth.value = d.warmth
    if (typeof d.saturationBoost === 'number') dx.params.saturationBoost.value = d.saturationBoost
    if (typeof d.vibranceBoost === 'number') dx.params.vibranceBoost.value = d.vibranceBoost
    if (typeof d.chalkCrush === 'number') dx.params.chalkCrush.value = d.chalkCrush
    if (typeof d.contrast === 'number') dx.params.contrast.value = d.contrast
    if (typeof d.hueShift === 'number') dx.params.hueShift.value = d.hueShift
  }
}

async function loadDefaultSceneConfig() {
  const loaded = await loadSceneConfigFile()
  loadedSceneConfig = loaded.config
  loadedSceneConfigUrl = loaded.url
  if (loaded.config) {
    applyCameraConfigFromScene(loaded.config)
    console.info(`[sceneConfig] loaded from ${loaded.url}`)
  }
}

function exportSceneConfigFile() {
  // Bake the live framing into preset so init lands on what you are looking at.
  captureCurrentViewAsPreset()
  const cfg = buildCurrentSceneConfig()
  downloadSceneConfig(cfg, `sceneConfig-${Date.now()}.json`)
  progressText.value = '已导出场景配置（含当前视角，初始化结束将飞到此视角）。'
}

async function importSceneConfigFile() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'application/json,.json'
  const file = await new Promise<File | null>((resolve) => {
    input.onchange = () => resolve(input.files?.[0] ?? null)
    input.click()
  })
  if (!file) return
  try {
    const parsed: unknown = JSON.parse(await file.text())
    if (!isSceneConfig(parsed)) {
      progressText.value = '场景配置格式不正确（需要 kind: scene-config）。'
      return
    }
    loadedSceneConfig = parsed
    loadedSceneConfigUrl = file.name
    applySceneConfig(parsed)
    if (camera && controls) applyCameraView(PRESET_VIEW)
    applyFogForView()
    progressText.value = `已导入场景配置「${file.name}」。`
  } catch (error) {
    console.error(error)
    progressText.value = `导入场景配置失败：${error instanceof Error ? error.message : String(error)}`
  }
}

async function importMaterialPatchPackage() {
  if (!modelGroup) return
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'application/json,.json'
  const file = await new Promise<File | null>((resolve) => {
    input.onchange = () => resolve(input.files?.[0] ?? null)
    input.click()
  })
  if (!file) return
  try {
    const text = await file.text()
    const parsed: unknown = JSON.parse(text)
    if (!isMaterialPatchPackage(parsed)) {
      progressText.value = '补丁包格式不正确（需要 kind: material-patch-package）。'
      return
    }
    const rules = rulesFromMaterialPatchPackage(parsed)
    const runner = createMaterialIntervention(rules)
    let applied = 0
    for (const child of modelGroup.children) {
      const url = (child.userData.modelUrl as string | undefined) || child.name || ''
      const result = runner.apply(child, url)
      applied += result.hits.length
    }
    setupMaterialIntervention().add(...rules)
    progressText.value = `已导入补丁包「${file.name}」：${parsed.patches.length} 条规则，命中 ${applied} 处。`
  } catch (error) {
    console.error(error)
    progressText.value = `导入补丁包失败：${error instanceof Error ? error.message : String(error)}`
  }
}

function updateCameraClip() {
  if (!camera || !controls) return
  const distance = Math.max(camera.position.distanceTo(controls.target), 1)
  camera.near = Math.max(distance / 1000, 0.1)
  clipNear = camera.near
  camera.far = Math.max(distance * 20, 100000)
  camera.updateProjectionMatrix()
  controls.maxDistance = camera.far * 0.8
}

function applyCameraView(
  view: { position: THREE.Vector3; target: THREE.Vector3 },
  options?: { fitClip?: boolean }
) {
  if (!camera || !controls) return
  camera.position.copy(view.position)
  controls.target.copy(view.target)
  if (options?.fitClip !== false) updateCameraClip()
  controls.update()
}

const FOG_COLOR = 0xb8d4f0
/** Thin distant haze — late start, long ramp. */
const FOG_NEAR = 800
const FOG_FAR = 14000
/** Fog stays off until the pierce-in lands on the preset view. */
let fogAllowed = false
/** Dev only (`?fogSwitch=node`): the old switch, for comparing the stall it causes. */
let fogByNodeSwap = false

function clearSceneFog() {
  if (!scene) return
  scene.fog = null
  if (heightFog && !fogByNodeSwap) {
    // The height fog stays on the scene and is only switched off by value:
    // taking the node away and putting it back makes every material rebuild
    // its shader, which froze the page for seconds when the intro landed.
    heightFog.params.enabled.value = 0
    return
  }
  ;(scene as unknown as { fogNode: unknown }).fogNode = null
}

function applyFogForView() {
  if (!scene) return
  // Height fog: exponential in altitude, warm toward the sun, cool away from it.
  // It replaces the flat-coloured distance fog, which washed out the frame.
  if (heightFog) {
    scene.fog = null
    const onScene = fogAllowed || !fogByNodeSwap
    ;(scene as unknown as { fogNode: unknown }).fogNode = onScene ? heightFog.node : null
    heightFog.params.enabled.value = fogAllowed ? 1 : 0
    return
  }
  if (!fogAllowed) {
    clearSceneFog()
    return
  }
  if (scene.fog instanceof THREE.Fog) {
    scene.fog.near = FOG_NEAR
    scene.fog.far = FOG_FAR
    scene.fog.color.setHex(FOG_COLOR).multiplyScalar(UNLIT_COLOR_SCALE)
  } else {
    scene.fog = new THREE.Fog(FOG_COLOR, FOG_NEAR, FOG_FAR)
    scene.fog.color.multiplyScalar(UNLIT_COLOR_SCALE)
  }
}

function smoothstep01(t: number): number {
  const x = Math.min(1, Math.max(0, t))
  return x * x * (3 - 2 * x)
}

/**
 * Height spends the first beat above the deck, then plunges through the cloud
 * band, and softens into the landing for the last stretch.
 */
function pierceHeightEase(t: number): number {
  if (t <= 0.22) return smoothstep01(t / 0.22) * 0.06
  if (t <= 0.72) {
    const u = (t - 0.22) / 0.5
    return 0.06 + Math.pow(u, 1.15) * 0.74
  }
  return 0.8 + smoothstep01((t - 0.72) / 0.28) * 0.2
}

function estimateCloudTopY(): number {
  if (volumeCloud?.mesh) {
    return volumeCloud.mesh.position.y + volumeCloud.mesh.scale.y * 0.5
  }
  return 7000
}

function animateCameraToView(
  view: { position: THREE.Vector3; target: THREE.Vector3 },
  durationSeconds = 2.4,
  mode: 'smooth' | 'pierce' = 'smooth'
): Promise<void> {
  if (!camera || !controls) return Promise.resolve()
  if (cameraFlight) {
    cameraFlight.resolve()
    cameraFlight = null
  }
  return new Promise((resolve) => {
    cameraFlight = {
      fromPos: camera!.position.clone(),
      toPos: view.position.clone(),
      fromTarget: controls!.target.clone(),
      toTarget: view.target.clone(),
      duration: Math.max(durationSeconds, 0.05),
      elapsed: 0,
      mode,
      resolve
    }
    controls!.enabled = false
  })
}

function updateCameraFlight(deltaSeconds: number) {
  if (!cameraFlight || !camera || !controls) return
  cameraFlight.elapsed += deltaSeconds
  const t = Math.min(1, cameraFlight.elapsed / cameraFlight.duration)

  if (cameraFlight.mode === 'pierce') {
    const horiz = smoothstep01(t)
    const heightT = pierceHeightEase(t)
    camera.position.x =
      cameraFlight.fromPos.x + (cameraFlight.toPos.x - cameraFlight.fromPos.x) * horiz
    camera.position.z =
      cameraFlight.fromPos.z + (cameraFlight.toPos.z - cameraFlight.fromPos.z) * horiz
    camera.position.y =
      cameraFlight.fromPos.y + (cameraFlight.toPos.y - cameraFlight.fromPos.y) * heightT
    controls.target.lerpVectors(cameraFlight.fromTarget, cameraFlight.toTarget, horiz)
  } else {
    const eased = smoothstep01(t)
    camera.position.lerpVectors(cameraFlight.fromPos, cameraFlight.toPos, eased)
    controls.target.lerpVectors(cameraFlight.fromTarget, cameraFlight.toTarget, eased)
  }

  if (t >= 1) {
    const done = cameraFlight.resolve
    cameraFlight = null
    applyCameraView(
      { position: camera.position.clone(), target: controls.target.clone() },
      { fitClip: true }
    )
    applyFogForView()
    controls.enabled = true
    done()
  }
}

/**
 * After models are ready: climb above the cloud deck if needed, then dive
 * through it into the configured preset framing.
 */
async function flyThroughCloudsToPreset(): Promise<void> {
  if (!camera || !controls) return
  const cloudTop = estimateCloudTopY()
  const start = INTRO_VIEW.position.clone()
  const preset = PRESET_VIEW.position.clone()
  const target = PRESET_VIEW.target.clone()

  // Keep the dive line roughly above the final shot so the pierce reads clearly.
  const dir = new THREE.Vector3().subVectors(start, target)
  if (dir.lengthSq() < 1) dir.set(1, 0.8, 1)
  dir.normalize()
  const above = Math.max(cloudTop + 12000, preset.y + 18000, start.y)
  const diveStart = target.clone().addScaledVector(dir, Math.max(start.distanceTo(target), 28000))
  diveStart.y = above

  applyCameraView({ position: diveStart, target }, { fitClip: true })
  fogAllowed = false
  clearSceneFog()

  const duration = Math.max(presetFlightDuration, 4.2)
  loadingStage.value = '穿过云层…'
  introFlying.value = true
  try {
    await Promise.race([
      animateCameraToView(PRESET_VIEW, duration, 'pierce'),
      new Promise<void>((resolve) => setTimeout(resolve, (duration + 1.5) * 1000))
    ])
  } finally {
    // Always land on the configured preset, even if the flight ticker stalled.
    applyCameraView(PRESET_VIEW, { fitClip: true })
    if (controls) controls.enabled = true
    cameraFlight = null
    introFlying.value = false
    fogAllowed = true
    applyFogForView()
  }
}

type OpacityEntry = {
  material: THREE.Material
  opacity: number
  transparent: boolean
  depthWrite: boolean
}

function collectOpacityEntries(root: THREE.Object3D): OpacityEntry[] {
  const entries: OpacityEntry[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
    if (mesh.userData.noFade) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const material of materials) {
      if (!material) continue
      entries.push({
        material,
        opacity: material.opacity,
        transparent: material.transparent,
        depthWrite: material.depthWrite
      })
    }
  })
  return entries
}

/** Soft-fade newly added models so they appear gradually instead of popping in. */
function fadeInObject(root: THREE.Object3D, durationSeconds = 0.65): Promise<void> {
  const entries = collectOpacityEntries(root)
  if (entries.length === 0) return Promise.resolve()
  for (const entry of entries) {
    entry.material.transparent = true
    entry.material.opacity = 0
    entry.material.needsUpdate = true
  }

  return new Promise((resolve) => {
    const start = performance.now()
    const tick = (now: number) => {
      if (disposed) {
        resolve()
        return
      }
      const t = Math.min(1, (now - start) / (durationSeconds * 1000))
      const eased = t * t * (3 - 2 * t)
      for (const entry of entries) entry.material.opacity = entry.opacity * eased
      if (t < 1) {
        requestAnimationFrame(tick)
        return
      }
      for (const entry of entries) {
        entry.material.opacity = entry.opacity
        entry.material.transparent = entry.transparent
        entry.material.needsUpdate = true
      }
      resolve()
    }
    requestAnimationFrame(tick)
  })
}

/** When the camera is close enough and hi-res is ready, swap maps on the live meshes. */
function promoteHiResIfNeeded() {
  if (!camera || !controls || progressiveSlots.length === 0) return
  // Wait out the pierce flight — switch on the close framing, not mid-dive.
  if (introFlying.value) return
  const distance = camera.position.distanceTo(controls.target)
  if (distance > HIRES_SWAP_DISTANCE) return

  for (const slot of progressiveSlots) {
    if (!slot.needsUpgrade || slot.upgrading || !slot.hiRes) continue
    const donor = slot.hiRes
    slot.hiRes = null
    slot.upgrading = true
    slot.needsUpgrade = false
    // The maps go to the GPU first, spread over many frames; swapping them in
    // is then only a change of bindings.
    const uploaded = hdTextureUploader?.upload(collectModelTextures(donor)) ?? Promise.resolve()
    void uploaded.then(() => {
      try {
        if (disposed) {
          disposeObjectResources(donor)
          return
        }
        const replaced = upgradeMaterialMaps(slot.object, donor)
        if (replaced === 0) {
          console.warn(`高清贴图未匹配到材质: ${slot.url}`)
        }
      } catch (err) {
        console.error(`高清贴图切换失败: ${slot.url}`, err)
        disposeObjectResources(donor)
      } finally {
        slot.upgrading = false
      }
    })
  }

  if (
    !disposed &&
    progressiveSlots.length > 0 &&
    progressiveSlots.every((item) => !item.needsUpgrade && !item.upgrading)
  ) {
    progressText.value = '高清贴图已替换完成（网格未重建）。'
  }
}

function fitCameraToGroup(group: THREE.Group) {
  if (!camera || !controls) return
  const box = new THREE.Box3().setFromObject(group)
  if (box.isEmpty()) return

  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const maxDim = Math.max(size.x, size.y, size.z, 1)
  const fitHeightDistance = maxDim / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)))
  const fitWidthDistance = fitHeightDistance / Math.max(camera.aspect, 0.1)
  const distance = 1.2 * Math.max(fitHeightDistance, fitWidthDistance)

  // 选一个斜上方视角，便于观察整体地形
  const dir = new THREE.Vector3(1, 0.65, 1).normalize()
  camera.position.copy(center).addScaledVector(dir, distance)
  controls.target.copy(center)
  updateCameraClip()
  controls.update()
  applyFogForView()
}

function updateAtmosphereSun() {
  if (!atmosphereContext) return
  getSunDirectionECEF(
    atmosphereDate,
    atmosphereContext.sunDirectionECEF.value as THREE.Vector3
  )
  // Nothing here draws the moon or its light, but its direction must be a real
  // one: the sky environment redraws its cube map and PMREM whenever the angle
  // to the last direction it saw is above a threshold, and against a zero
  // vector that angle is always 90 degrees, so it redrew them every frame.
  getMoonDirectionECEF(
    atmosphereDate,
    atmosphereContext.moonDirectionECEF.value as THREE.Vector3
  )
  applySunIntensity()
}

// AtmosphereLight keeps lighting the terrain at close to daytime strength
// after the sun has set, so the direct light is switched off below the horizon.
function clearTreeShade() {
  dxTerrainGrade?.setTreeShade(null)
  treeShadeMask?.texture.dispose()
  treeShadeMask = null
}

/** Rebuilds the ground shade from the current trees. */
function refreshTreeShade() {
  clearTreeShade()
  if (!treeScatter || !('footprints' in treeScatter)) return
  dxTerrainGrade ??= createDxTerrainColorGrade()
  treeShadeMask = bakeTreeShadeMask(treeScatter.footprints())
  dxTerrainGrade.setTreeShade(treeShadeMask)
  applySunIntensity()
}

function applyNightLighting() {
  if (!nightLights) return
  nightLights.enabled = nightLighting.enabled
  nightLights.intensity = nightLighting.intensity
}

function meshesOf(root: THREE.Object3D | null): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = []
  root?.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh && mesh.geometry && mesh.name !== 'RoadHighlight') meshes.push(mesh)
  })
  return meshes
}

/**
 * Places the lamps: street lamps along the roads, lamps on the dam crest and
 * the intake tower, and floodlight over the dam face. Needs the road and dam
 * models in place.
 */
function buildNightLamps() {
  if (!nightLights) return
  const lamps: NightLamp[] = []
  const sodium = new THREE.Color(1, 0.62, 0.28)
  const white = new THREE.Color(0.9, 0.95, 1)
  const warmWhite = new THREE.Color(1, 0.86, 0.62)

  // Street lamps: one about every 34 m of road, 8 m above the deck.
  if (roadModel) {
    for (const point of spreadPointsOver(collectPavements(roadModel), 34)) {
      lamps.push({
        position: point.setY(point.y + 8),
        color: sodium,
        intensity: 0.11,
        radius: 27,
        visible: true
      })
    }
  }
  if (damModel && damBox) {
    const dam = meshesOf(damModel)
    // Crest: a row of white lamps along the top.
    const crest = damBox.max.y - 3
    for (const point of spreadPointsOver(dam, 24, (y) => y >= crest)) {
      lamps.push({
        position: point.setY(point.y + 6),
        color: white,
        intensity: 0.12,
        radius: 26,
        visible: true
      })
    }
    // Face: wide, soft floodlight, so the dam stands out of the dark as a whole.
    for (const point of spreadPointsOver(dam, 70)) {
      lamps.push({
        position: point,
        color: warmWhite,
        intensity: 0.03,
        radius: 120,
        visible: false
      })
    }
  }
  if (towerModel) {
    const box = new THREE.Box3().setFromObject(towerModel)
    if (!box.isEmpty()) {
      const top = box.max.y - 4
      for (const point of spreadPointsOver(meshesOf(towerModel), 18, (y) => y >= top)) {
        lamps.push({
          position: point.setY(point.y + 3),
          color: white,
          intensity: 0.12,
          radius: 28,
          visible: true
        })
      }
    }
  }
  nightLights.setLamps(lamps)
  applyNightLighting()
  applySunIntensity()
  console.info(`夜景灯光：${lamps.length} 处光源`)
}

function setWeather(kind: WeatherKind, immediate = false) {
  weatherKind.value = kind
  if (!weather) return
  weather.kind = kind
  if (immediate) weather.settle()
}

/** Puts back everything the weather changed. */
function restoreWeatherBase() {
  if (volumeCloud) {
    if (weatherBase.coverage !== undefined) volumeCloud.params.coverage.value = weatherBase.coverage
    if (weatherBase.cloudBrightness !== undefined) {
      volumeCloud.params.brightness.value = weatherBase.cloudBrightness
    }
    if (weatherBase.cloudDensity !== undefined) {
      volumeCloud.params.density.value = weatherBase.cloudDensity
    }
    if (weatherBase.cloudWind) volumeCloud.wind.copy(weatherBase.cloudWind)
  }
  if (scene && weatherBase.environment !== undefined) {
    scene.environmentIntensity = weatherBase.environment
  }
  if (reservoirWater && weatherBase.ripple !== undefined) {
    reservoirWater.params.rippleStrength.value = weatherBase.ripple
  }
  treeScatter?.setWindStrength(treeOptions.windStrength)
  treeScatter?.setWindFrequency(treeOptions.windFrequency)
  weatherBase = {}
  weatherTouched = false
  weatherSun = 1
  applySunIntensity()
}

/**
 * Carries the weather's amounts over to what the scene owns: the clouds, the
 * sun and sky light, the trees and the water.
 */
function applyWeatherToScene() {
  if (!weather) return
  if (!weather.active) {
    if (weatherTouched) restoreWeatherBase()
    return
  }
  weatherTouched = true
  const amounts = weather.amounts
  if (volumeCloud) {
    weatherBase.coverage ??= Number(volumeCloud.params.coverage.value)
    weatherBase.cloudBrightness ??= Number(volumeCloud.params.brightness.value)
    weatherBase.cloudWind ??= volumeCloud.wind.clone()
    volumeCloud.params.coverage.value = THREE.MathUtils.lerp(
      weatherBase.coverage,
      Math.max(weatherBase.coverage, 1),
      amounts.overcast
    )
    volumeCloud.params.brightness.value = weatherBase.cloudBrightness * amounts.cloudLight
    weatherBase.cloudDensity ??= Number(volumeCloud.params.density.value)
    volumeCloud.params.density.value = weatherBase.cloudDensity * amounts.cloudDensity
    volumeCloud.wind.copy(weatherBase.cloudWind).multiplyScalar(1 + amounts.wind * 9)
  }
  if (scene) {
    weatherBase.environment ??= scene.environmentIntensity
    scene.environmentIntensity = weatherBase.environment * amounts.sky
  }
  if (reservoirWater) {
    weatherBase.ripple ??= Number(reservoirWater.params.rippleStrength.value)
    reservoirWater.params.rippleStrength.value = weatherBase.ripple * amounts.ripple
  }
  treeScatter?.setWindStrength(Math.max(treeOptions.windStrength, amounts.wind * TREE_GALE_SWAY))
  treeScatter?.setWindFrequency(Math.max(treeOptions.windFrequency, 0.6 + amounts.wind * 1.4))
  weatherSun = amounts.sun
  applySunIntensity()
}

/**
 * Builds the spillway discharge once the water and the concrete of the
 * spillway are both in the scene. `anyway` builds it without the concrete,
 * for when that never loaded.
 */
function ensureSpillway(anyway = false) {
  if (spillway || !scene || !reservoirWater) return
  const strip = reservoirWater.meshes.find((mesh) => mesh.name === SPILLWAY_WATER_NAME)
  if (!strip) return
  const structure = scene.getObjectByName(SPILLWAY_STRUCTURE_NAME) ?? null
  if (!structure && !anyway) return
  spillway = createSpillwayDischarge(strip, structure, {
    renderOrder: WATER_RENDER_ORDER + 3,
    reversedDepth: renderer?.reversedDepthBuffer === true,
    stencilBuffer: SCENE_PASS_STENCIL
  })
  if (spillway) scene.add(spillway.object)
}

/** A place to watch the discharge from: downstream of the lip, off to one side, looking back up the chute. */
function spillwayView(): { position: THREE.Vector3; target: THREE.Vector3 } | null {
  if (!spillway) return null
  const { lip, direction, across } = spillway.layout
  return {
    position: lip.center
      .clone()
      .addScaledVector(direction, 105)
      .addScaledVector(across, -60)
      .add(new THREE.Vector3(0, 42, 0)),
    target: lip.center.clone().addScaledVector(direction, 12).add(new THREE.Vector3(0, 4, 0))
  }
}

/** Whether the lip of the spillway is in the picture and near enough to see what happens there. */
function spillwayInView(): boolean {
  if (!spillway || !camera) return false
  const lip = spillway.layout.lip.center
  if (camera.position.distanceTo(lip) > 700) return false
  const ndc = lip.clone().project(camera)
  return Math.abs(ndc.x) < 0.8 && Math.abs(ndc.y) < 0.8 && ndc.z > -1 && ndc.z < 1
}

function setSpillwayOpen(value: boolean, immediate = false) {
  setSpillwayOpening(value ? 1 : 0, immediate)
}

/** Moves the gate to `share` of its full opening (0..1). */
function setSpillwayOpening(share: number, immediate = false, flyTo = true) {
  ensureSpillway(true)
  if (!spillway) return
  const value = THREE.MathUtils.clamp(Number.isFinite(share) ? share : 0, 0, 1)
  const wasShut = spillway.opening <= 0 && spillway.gate <= 0
  spillwayOpen.value = value > 0
  spillwayOpeningPct.value = Math.round(value * 100)
  if (immediate) spillway.settle(value)
  else spillway.opening = value
  spillwayStatusAge = Infinity
  // Opening the gate somewhere the camera cannot see would look like nothing happened.
  if (flyTo && value > 0 && wasShut && !immediate && !spillwayInView()) {
    const view = spillwayView()
    if (view) void animateCameraToView(view, 2.6)
  }
}

function gaugeLevelOf(id: string): number | null {
  return (waterGauge?.levels ?? gaugeLevels()).find((level) => level.id === id)?.elevation ?? null
}

function ensureStorageCurve(): StorageCurve | null {
  if (storageCurve) return storageCurve
  if (!reservoirPool || !damBox) return null
  // Up to the dam crest: the pool sheet is drawn only to a little under it, but the routing may go higher.
  const table = floodStorageTable(Math.max(damBox.max.y - reservoirPool.base, reservoirPool.maxRise))
  if (!table || table.levels.length < 2) return null
  storageCurve = createStorageCurve(table)
  return storageCurve
}

/** Starts the routing of the chosen flood, or carries on with a paused one. */
function startRouting() {
  if (floodRouting && !floodRouting.state.finished) {
    routingRunning.value = true
    return
  }
  const curve = ensureStorageCurve()
  const preset = FLOOD_PRESETS.find((item) => item.id === routingPresetId.value)
  if (!curve || !preset || !reservoirPool) return
  const floodLimit = gaugeLevelOf('floodLimit') ?? reservoirPool.base + reservoirPool.maxRise * 0.8
  const startLevel = routingStart.value === 'floodLimit' ? floodLimit : reservoirPool.base + waterLevel.rise
  waterRiseGoal = null
  floodRouting = createFloodRouting({
    preset,
    curve,
    hydraulics: spillwayHydraulics,
    startLevel,
    floodLimit
  })
  showRoutingLevel(startLevel)
  routingRunning.value = true
  routingStatusAge = Infinity
  // The gate's work is the point of the exercise; have the spillway built.
  ensureSpillway(true)
}

function pauseRouting() {
  routingRunning.value = false
}

function resetRouting() {
  routingRunning.value = false
  floodRouting = null
  routingStatus.value = emptyRoutingStatus()
  drawRouting()
}

/** Puts the scene's water at `level`, as far as the pool sheet goes. */
function showRoutingLevel(level: number) {
  if (!reservoirPool) return
  waterLevel.rise = Math.max(level - reservoirPool.base, 0)
  applyWaterRise()
}

function drawRouting() {
  const canvas = routingCanvas.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!floodRouting || !reservoirPool || !damBox) {
    ctx?.clearRect(0, 0, canvas.width, canvas.height)
    return
  }
  const state = floodRouting.state
  const marks = [
    { id: 'floodLimit', label: '汛限' },
    { id: 'design', label: '设计' },
    { id: 'check', label: '校核' },
    { id: 'crest', label: '坝顶' }
  ].flatMap(({ id, label }) => {
    const level = (waterGauge?.levels ?? gaugeLevels()).find((item) => item.id === id)
    return level ? [{ level: level.elevation, color: level.color, label }] : []
  })
  const first = state.samples[0]?.level ?? state.level
  drawRoutingChart(canvas, {
    preset: floodRouting.preset,
    samples: state.samples,
    hour: state.hour,
    levelMin: Math.floor(Math.min(first, state.level) - 3),
    levelMax: Math.ceil(Math.max(damBox.max.y, state.maxLevel) + 1),
    marks
  })
}

function updateRouting(dt: number) {
  if (!floodRouting) return
  if (routingRunning.value) {
    const mode = routingMode.value
    // A real gate moves in minutes, at once on the scale of a flood played
    // hours to the second, so the gate is put where the routing has it.
    floodRouting.step(dt * routingSpeed.value, mode, spillway?.opening ?? 0)
    const state = floodRouting.state
    if (spillway && (Math.abs(spillway.gate - state.opening) > 0.002 || spillway.opening !== spillway.gate)) {
      setSpillwayOpening(state.opening, true, false)
    }
    showRoutingLevel(state.level)
    if (state.finished) routingRunning.value = false
  }
  routingStatusAge += dt
  if (routingStatusAge < 0.1) return
  routingStatusAge = 0
  const state = floodRouting.state
  routingStatus.value = {
    active: true,
    finished: state.finished,
    hour: state.hour,
    duration: floodRouting.preset.duration,
    level: state.level,
    inflow: state.inflow,
    outflow: state.outflow,
    opening: state.opening,
    peakInflow: state.peakInflow,
    peakOutflow: state.peakOutflow,
    maxLevel: state.maxLevel,
    maxLevelHour: state.maxLevelHour,
    shownLimit: reservoirPool ? reservoirPool.base + reservoirPool.maxRise : Infinity,
    checkLevel: gaugeLevelOf('check') ?? Infinity
  }
  drawRouting()
}

/** The river strip below the dam: the longest one that starts near the dam, below the pool. */
function findDownstreamStrip(): THREE.Mesh | null {
  if (!reservoirWater || !reservoirPool || !damBox) return null
  const centre = damBox.getCenter(new THREE.Vector3())
  const start = new THREE.Vector3()
  let best: THREE.Mesh | null = null
  let bestRows = 0
  for (const mesh of reservoirWater.meshes) {
    const position = mesh.geometry.getAttribute('position')
    const rows = Math.floor(position.count / 5)
    if (rows < 20 || rows <= bestRows) continue
    mesh.updateWorldMatrix(true, false)
    start.fromBufferAttribute(position, 2).applyMatrix4(mesh.matrixWorld)
    if (start.y > reservoirPool.base - 5) continue
    if (Math.hypot(start.x - centre.x, start.z - centre.z) > 2500) continue
    best = mesh
    bestRows = rows
  }
  return best
}

async function ensureDownstreamFlood(): Promise<DownstreamFloodHandle | null> {
  if (downstreamFlood) return downstreamFlood
  if (downstreamBuild) return downstreamBuild
  const strip = findDownstreamStrip()
  if (!strip || !renderer || !scene || !modelGroup || !reservoirPool) return null
  const exclude: THREE.Object3D[] = [reservoirPool.root]
  if (treeScatter) {
    exclude.push(treeScatter.group)
    if ('barkGroup' in treeScatter) exclude.push(treeScatter.barkGroup)
  }
  const water = reservoirWater
  downstreamStatus.value.building = true
  downstreamBuild = createDownstreamFlood({
    renderer,
    scene,
    ground: modelGroup,
    exclude,
    sections: centerlineFromStrip(strip),
    renderOrder: WATER_RENDER_ORDER + 10
  })
  const handle = await downstreamBuild
  downstreamBuild = null
  downstreamStatus.value.building = false
  if (disposed || reservoirWater !== water || !scene) {
    handle?.dispose()
    return null
  }
  if (!handle) {
    console.warn('下游淹没计算失败：没有找到坝下河道或地形读取失败。')
    return null
  }
  scene.add(handle.object)
  handle.showDepth = downstreamDepth.value
  downstreamFlood = handle
  console.info(`下游河道 ${strip.name}：${handle.sections.length} 个断面，长 ${(handle.stats.length / 1000).toFixed(1)} km`)
  return handle
}

async function setDownstreamShown(value: boolean) {
  downstreamShown.value = value
  if (!value) {
    if (downstreamFlood) downstreamFlood.visible = false
    return
  }
  const handle = await ensureDownstreamFlood()
  if (!handle) {
    downstreamShown.value = false
    return
  }
  handle.visible = downstreamShown.value
  handle.discharge = downstreamTargetFlow()
  handle.update(1)
  refreshDownstreamStatus()
}

function setDownstreamDepth(value: boolean) {
  downstreamDepth.value = value
  if (downstreamFlood) downstreamFlood.showDepth = value
}

/** Discharge in the river below the dam: what the spillway lets through on top of the base flow, or the figure set by hand. */
function downstreamTargetFlow(): number {
  if (downstreamSource.value === 'manual') return downstreamManualQ.value
  return DEFAULT_DOWNSTREAM_FLOOD.baseFlow + (spillway ? spillwayDischargeNow : 0)
}

function refreshDownstreamStatus() {
  if (!downstreamFlood) return
  const stats = downstreamFlood.stats
  downstreamStatus.value = {
    building: false,
    ready: true,
    discharge: stats.discharge,
    floodedArea: stats.floodedArea,
    floodedDepth: stats.floodedDepth,
    maxRise: stats.maxRise,
    maxRiseAt: stats.maxRiseAt,
    length: stats.length
  }
  // The chart's canvas appears with the first figures, so it is drawn once it is there.
  void nextTick(drawDownstream)
}

function drawDownstream() {
  const canvas = downstreamCanvas.value
  if (!canvas) return
  if (!downstreamFlood) {
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
    return
  }
  drawDownstreamChart(canvas, {
    chainages: downstreamFlood.sections.map((s) => s.chainage),
    rises: downstreamFlood.rises
  })
}

function updateDownstreamFlood(dt: number) {
  if (!downstreamFlood || !downstreamShown.value) return
  downstreamFlood.discharge = downstreamTargetFlow()
  if (downstreamFlood.update(dt)) refreshDownstreamStatus()
}

/** Looks down the first few kilometres of the river below the dam. */
async function flyToDownstream() {
  const handle = downstreamFlood ?? (await ensureDownstreamFlood())
  if (!handle) return
  const sections = handle.sections
  const at = (chainage: number) =>
    sections.reduce((best, s) => (Math.abs(s.chainage - chainage) < Math.abs(best.chainage - chainage) ? s : best))
  const from = at(300)
  const to = at(2600)
  const target = new THREE.Vector3((from.x + to.x) / 2, (from.surface + to.surface) / 2, (from.z + to.z) / 2)
  const along = new THREE.Vector3(to.x - from.x, 0, to.z - from.z).normalize()
  const position = target
    .clone()
    .addScaledVector(along, -1300)
    .add(new THREE.Vector3(-along.z, 0, along.x).multiplyScalar(700))
  position.y += 900
  void animateCameraToView({ position, target }, 2.4)
}

/** Reservoir level now, metres; null until the dam and the water are known. */
function reservoirLevelNow(): number | null {
  return reservoirPool ? reservoirPool.base + waterLevel.rise : null
}

/**
 * Works out the discharge from the level and the gate as it stands, and has
 * the water in the chute drawn to match. The most the chute is drawn with is
 * the discharge with the gate fully open and the pool at its highest.
 */
function updateSpillwayHydraulics(dt: number) {
  if (!spillway) return
  const level = reservoirLevelNow()
  if (level === null || !reservoirPool) {
    spillway.flowShare = null
    spillwayDischargeNow = 0
    return
  }
  const flow = spillwayFlow(spillwayHydraulics, level, spillway.gate)
  spillwayDischargeNow = flow.discharge
  const fullest = spillwayFlow(spillwayHydraulics, reservoirPool.base + Math.max(reservoirPool.maxRise, 1), 1).discharge
  // Drawn on a softer curve than the discharge itself, so a modest flow still reads as one.
  spillway.flowShare = fullest > 0 ? Math.pow(flow.discharge / fullest, 0.6) : 0
  spillwayStatusAge += dt
  if (spillwayStatusAge < 0.1) return
  spillwayStatusAge = 0
  spillwayStatus.value = {
    gatePct: Math.round(spillway.gate * 100),
    discharge: flow.discharge,
    head: flow.head,
    velocity: flow.velocity,
    regime: SPILLWAY_REGIME_LABELS[flow.regime]
  }
}

function setNightMode(value: boolean) {
  if (value === nightMode.value) return
  nightMode.value = value
  if (value) {
    hourBeforeNight = atmosphereTimeOfDay
    setAtmosphereTime(NIGHT_VIEW_HOUR)
  } else {
    setAtmosphereTime(hourBeforeNight)
  }
}

function currentMoonPhase(): number {
  return moonPhaseFollowsDate ? moonPhaseOnDay(atmosphereDayOfYear) : moonPhaseByHand
}

/** Sets the moon's phase by hand (0 new, 0.5 full, 1 new again); null hands it back to the date. */
function setMoonPhase(phase: number | null) {
  moonPhaseFollowsDate = phase === null
  if (phase !== null) moonPhaseByHand = THREE.MathUtils.clamp(phase, 0, 1)
  applySunIntensity()
}

function applySunIntensity() {
  if (!atmosphereContext || !atmosphereLight) return
  const sinElevation = worldUpECEF
    .set(0, 1, 0)
    .transformDirection(atmosphereContext.matrixWorldToECEF.value as THREE.Matrix4)
    .dot(atmosphereContext.sunDirectionECEF.value as THREE.Vector3)
  // The light of the night (the glow of its sky, the moon, the fill on the
  // ground) takes over from the daylight as that goes, so dusk is never darker
  // than the night after it. The stars wait until it is properly dark; the
  // lamps are lit a little before the sun is down.
  const night =
    1 -
    THREE.MathUtils.smoothstep(sinElevation, NIGHT_LIGHT_FULL_SIN_ELEVATION, NIGHT_LIGHT_START_SIN_ELEVATION)
  const starsOut = 1 - THREE.MathUtils.smoothstep(sinElevation, -0.14, -0.01)
  darkness = starsOut
  if (nightSky) {
    nightSky.amount.value = night
    nightSky.stars.value = night > 1e-4 ? Math.min(starsOut / night, 1) : 0
  }
  if (nightFill) nightFill.intensity = night * NIGHT_FILL_INTENSITY
  // The moon stands opposite the sun whatever its phase, so there is one in
  // every night: it rises as the sun sets, is highest at midnight and sets at
  // dawn. The time of day moves both; its phase and its light follow the date.
  const moonDirection = weatherState.moonDirection.value as THREE.Vector3
  worldFromECEF.copy(atmosphereContext.matrixWorldToECEF.value as THREE.Matrix4).invert()
  moonDirection
    .copy(atmosphereContext.sunDirectionECEF.value as THREE.Vector3)
    .transformDirection(worldFromECEF)
    .negate()
  const moonPhase = currentMoonPhase()
  const shine = moonShine(moonPhase)
  if (nightSky) {
    nightSky.setPhase(moonPhase)
    ;(nightSky.pole.value as THREE.Vector3).set(0, 0, 1).transformDirection(worldFromECEF)
  }
  // What the moon gives: nothing until it is up, and less the less of it is lit.
  const moonUp =
    shine * THREE.MathUtils.smoothstep(moonDirection.y, 0, MOON_FULL_LIGHT_SIN_ELEVATION)
  if (moonLight) {
    // No moonlight to speak of gets through rain cloud.
    const clear = 1 - 0.75 * Number(weatherState.skyMist.value)
    moonLight.intensity = night * MOON_LIGHT_INTENSITY * clear * moonUp
    moonLight.position.copy(moonDirection).multiplyScalar(9000)
  }
  weatherState.night.value = night
  nightLights?.setAmbient(
    nightAmbient
      .copy(NIGHT_AMBIENT)
      .multiplyScalar(
        night *
          (1 - 0.55 * Number(weatherState.skyMist.value)) *
          THREE.MathUtils.lerp(MOONLESS_AMBIENT, 1, shine)
      )
  )
  // Clouds have only the sun for light: at night they get a little of the moon's.
  if (volumeCloud) {
    ;(volumeCloud.params.nightLight.value as THREE.Color)
      .copy(CLOUD_NIGHT_LIGHT)
      .multiplyScalar(night * THREE.MathUtils.lerp(MOONLESS_CLOUD_LIGHT, 1, shine))
  }
  ;(weatherState.moonLight.value as THREE.Color).copy(MOON_GLITTER).multiplyScalar(night * moonUp)
  const lampsOn = 1 - THREE.MathUtils.smoothstep(sinElevation, -0.03, 0.06)
  nightLights?.setOn(lampsOn)
  // The road highlight comes on with the lamps and is off by day.
  roadHighlight?.setNight(lampsOn)
  atmosphereLight.intensity =
    sunIntensity * weatherSun * THREE.MathUtils.smoothstep(sinElevation, SUN_CUTOFF_SIN_ELEVATION, 0)
  if (heightFog) {
    worldFromECEF.copy(atmosphereContext.matrixWorldToECEF.value as THREE.Matrix4).invert()
    sunDirectionWorld
      .copy(atmosphereContext.sunDirectionECEF.value as THREE.Vector3)
      .transformDirection(worldFromECEF)
    heightFog.params.sunDirection.value.copy(sunDirectionWorld)
    if (dxTerrainGrade) {
      // The middle of a tree's shadow lies half the tree's height, projected
      // along the sun's rays, away from the trunk.
      const horizontal = Math.hypot(sunDirectionWorld.x, sunDirectionWorld.z)
      const reach = Math.min(
        ((treeShadeMask?.meanHeight ?? 0) * 0.5 * horizontal) / Math.max(sunDirectionWorld.y, 0.05),
        TREE_SHADE_MAX_REACH
      )
      ;(dxTerrainGrade.treeShade.shift.value as THREE.Vector2)
        .set(sunDirectionWorld.x, sunDirectionWorld.z)
        .multiplyScalar(horizontal > 1e-4 ? reach / horizontal : 0)
      dxTerrainGrade.treeShade.sun.value = THREE.MathUtils.smoothstep(sinElevation, 0, 0.12)
    }
    // Fog colour follows the daylight: full by ~10° elevation, gone after dusk.
    heightFog.params.daylight.value = THREE.MathUtils.smoothstep(sinElevation, -0.05, 0.18)
    // Canopy: warm translucency toward the sun and a little sky fill in shadow.
    // Under cloud there is no sun to shine through the leaves or glint off them.
    const day = (heightFog.params.daylight.value as number) * weatherSun
    setLeafBacklight(sunDirectionWorld, leafBacklightColor.setRGB(0.16, 0.13, 0.08).multiplyScalar(day))
    setLeafSkyFill(
      leafFillColor.setRGB(0.095, 0.112, 0.135).multiplyScalar(heightFog.params.daylight.value as number)
    )
    // The ground only throws light back while the sun is on it.
    setLeafGroundBounce(leafBounceColor.setRGB(0.036, 0.032, 0.022).multiplyScalar(day))
    setLeafSkySheen(leafSheenColor.copy(LEAF_SHEEN).multiplyScalar(day))
  }
}

function applyAtmosphereDate() {
  const year = ATMOSPHERE_YEAR
  const day = THREE.MathUtils.clamp(Math.round(atmosphereDayOfYear), 1, daysInYear(year))
  atmosphereDayOfYear = day
  // The site keeps China Standard Time (UTC+8). Build the instant in UTC so the
  // sun does not move with the viewer's own time zone.
  atmosphereDate = siteDate(year, day, atmosphereTimeOfDay)
  updateAtmosphereSun()
}

function setAtmosphereTime(hours: number) {
  atmosphereTimeOfDay = THREE.MathUtils.clamp(hours, 0, 24)
  applyAtmosphereDate()
}

function setAtmosphereDay(day: number) {
  atmosphereDayOfYear = day
  applyAtmosphereDate()
  if (linkSeasonToDay) syncTreeSeasonFromDayOfYear(atmosphereDayOfYear, 1.2)
}

function applyTreeSeasonConfig(cfg: SceneConfig) {
  if (!cfg.trees) return
  if (typeof cfg.trees.linkSeasonToDay === 'boolean') {
    linkSeasonToDay = cfg.trees.linkSeasonToDay
  }
  if (typeof cfg.trees.seasonAmount === 'number') {
    seasonCycle.amount = THREE.MathUtils.clamp(cfg.trees.seasonAmount, 0, 1)
  }
  if (cfg.trees.season && SEASONS.includes(cfg.trees.season)) {
    setTreeSeason(cfg.trees.season, 0)
  } else if (linkSeasonToDay) {
    syncTreeSeasonFromDayOfYear(atmosphereDayOfYear, 0)
  }
}

function setupAtmosphere() {
  if (!scene || !renderer || !camera) return

  heightFog = createHeightFog()
  // On the scene from the first frame, switched off by value until the intro
  // lands, so materials compile once with the fog already in their shader.
  heightFog.params.enabled.value = 0
  if (!fogByNodeSwap) (scene as unknown as { fogNode: unknown }).fogNode = heightFog.node
  atmosphereContext = new AtmosphereContext()
  atmosphereContext.camera = camera

  // Put the world origin at the reservoir site so the ECEF-based atmosphere
  // has a sensible altitude and horizon. World x = north, y = up, z = east.
  const positionECEF = new Geodetic(
    radians(ATMOSPHERE_LONGITUDE),
    radians(ATMOSPHERE_LATITUDE),
    ATMOSPHERE_ALTITUDE
  ).toECEF()
  Ellipsoid.WGS84.getNorthUpEastFrame(
    positionECEF as THREE.Vector3,
    atmosphereContext.matrixWorldToECEF.value as THREE.Matrix4
  )

  renderer.contextNode = context({
    ...((renderer.contextNode.value as Record<string, unknown> | undefined) ?? {}),
    getAtmosphere: () => atmosphereContext!
  })

  updateAtmosphereSun()

  atmosphereBackground = skyBackground()
  atmosphereBackground.showMoon = false
  atmosphereBackground.showStars = false
  sunGlare = new SunGlareNode()
  atmosphereBackground.sunNode = sunGlare
  nightSky = createNightSky()
  ;(scene as any).backgroundNode = add(atmosphereBackground as never, nightSky.node as never)
  nightFill = new THREE.HemisphereLight(0x7f97d8, 0x1b2233, 0)
  scene.add(nightFill)
  moonLight = new THREE.DirectionalLight(0xa9c0ff, 0)
  // From high in the south-east; no shadows, it only models the slopes.
  moonLight.position.set(4500, 8000, 4000)
  scene.add(moonLight)

  atmosphereEnvironment = skyEnvironment()
  ;(scene as any).environmentNode = atmosphereEnvironment

  // AtmosphereLight provides direct sunlight (and matching transmittance/color)
  // from the same atmosphere model. Indirect is disabled because the sky PMREM
  // above already supplies ambient sky light.
  ;(
    AtmosphereLight as unknown as {
      registerNode: (node: unknown) => void
    }
  ).registerNode(AtmosphereLightNode)
  atmosphereLight = new AtmosphereLight()
  atmosphereLight.direct.value = true
  atmosphereLight.indirect.value = false
  applySunIntensity()
  atmosphereLight.castShadow = true
  scene.add(atmosphereLight)
  scene.add(atmosphereLight.target)
  renderer.shadowMap.enabled = true
  configureAtmosphereLightShadow()
  updateAtmosphereLightShadow()

  scene.environmentIntensity = 1.3
}

const SHADOW_MAP_SIZE = 4096
/**
 * Widest the sun's shadow map gets while it follows the view, as a half-width
 * in metres. Farther out, one map of every caster is as sharp and never moves.
 */
const SHADOW_FOLLOW_MAX_SPAN = 1024
/** Room kept around the measured casters: the trees standing on them, and a few texels. */
const SHADOW_CASTER_MARGIN = 60
/**
 * Depth of the shadow map past its middle, in metres: beyond the far corner of
 * the 25 km terrain. Ground past the far plane is not left unshadowed, it is
 * drawn fully shadowed (the reversed depth test fails there), so no ground the
 * map covers sideways may lie behind it.
 */
const SHADOW_RECEIVER_REACH = 40000
const shadowSun = new THREE.Vector3()
const shadowRight = new THREE.Vector3()
const shadowUp = new THREE.Vector3()
const shadowCentre = new THREE.Vector3()
const shadowCorner = new THREE.Vector3()
const shadowWorldFromECEF = new THREE.Matrix4()
const shadowMeshBox = new THREE.Box3()
const shadowCasterBox = new THREE.Box3()
let shadowCasterSource: THREE.Group | null = null
let shadowCasterCount = -1

function configureAtmosphereLightShadow() {
  if (!atmosphereLight) return
  const shadow = atmosphereLight.shadow
  shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE)
  shadow.normalBias = 2
  shadow.bias = -0.00005
  shadow.radius = 2
  shadow.camera.near = 0.5
  if (controls) atmosphereLight.target.position.copy(controls.target)
}

/** World box of the loaded models that cast shadows; measured again when a model is added. */
function measureShadowCasters(): THREE.Box3 | null {
  if (!modelGroup) return null
  if (shadowCasterSource !== modelGroup || shadowCasterCount !== modelGroup.children.length) {
    shadowCasterSource = modelGroup
    shadowCasterCount = modelGroup.children.length
    shadowCasterBox.makeEmpty()
    modelGroup.updateMatrixWorld()
    modelGroup.traverse((obj) => {
      const mesh = obj as THREE.Mesh
      if (!(mesh as any).isMesh || !mesh.castShadow) return
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
      shadowCasterBox.union(
        shadowMeshBox.copy(mesh.geometry.boundingBox!).applyMatrix4(mesh.matrixWorld)
      )
    })
  }
  return shadowCasterBox.isEmpty() ? null : shadowCasterBox
}

function updateAtmosphereLightShadow() {
  if (!atmosphereLight || !atmosphereContext || !camera || !controls) return

  // The shadow camera's own axes: it looks down the sun's rays with world +Y up.
  shadowSun
    .copy(atmosphereContext.sunDirectionECEF.value as THREE.Vector3)
    .transformDirection(
      shadowWorldFromECEF.copy(atmosphereContext.matrixWorldToECEF.value as THREE.Matrix4).invert()
    )
  shadowRight.set(0, 1, 0).cross(shadowSun)
  if (shadowRight.lengthSq() < 1e-8) shadowRight.set(1, 0, 0)
  shadowRight.normalize()
  shadowUp.crossVectors(shadowSun, shadowRight)

  // The casters' extent across the rays (x, y) and along them (z, toward the sun).
  const casters = measureShadowCasters()
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  if (casters) {
    for (let i = 0; i < 8; i += 1) {
      shadowCorner.set(
        i & 1 ? casters.max.x : casters.min.x,
        i & 2 ? casters.max.y : casters.min.y,
        i & 4 ? casters.max.z : casters.min.z
      )
      const x = shadowCorner.dot(shadowRight)
      const y = shadowCorner.dot(shadowUp)
      const z = shadowCorner.dot(shadowSun)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
      minZ = Math.min(minZ, z)
      maxZ = Math.max(maxZ, z)
    }
  }

  const followSpan = Math.min(
    16384,
    Math.pow(
      2,
      Math.ceil(
        Math.log2(
          THREE.MathUtils.clamp(camera.position.distanceTo(controls.target) * 1.2, 500, 12000)
        )
      )
    )
  )
  let halfWidth = followSpan
  let halfHeight = followSpan
  if (casters && followSpan > SHADOW_FOLLOW_MAX_SPAN) {
    // From here out the map holds every caster and stays where it is: nothing
    // outside it can be in shadow, and the camera no longer moves or rescales it.
    halfWidth = (maxX - minX) / 2 + SHADOW_CASTER_MARGIN
    halfHeight = (maxY - minY) / 2 + SHADOW_CASTER_MARGIN
    shadowCentre
      .set(0, 0, 0)
      .addScaledVector(shadowRight, (minX + maxX) / 2)
      .addScaledVector(shadowUp, (minY + maxY) / 2)
      .addScaledVector(shadowSun, (minZ + maxZ) / 2)
  } else {
    // Close in the map follows the orbit target, in whole texels along its own
    // axes, so the shadow edges do not crawl as the target moves.
    const texel = (followSpan * 2) / SHADOW_MAP_SIZE
    const x = controls.target.dot(shadowRight)
    const y = controls.target.dot(shadowUp)
    shadowCentre
      .copy(controls.target)
      .addScaledVector(shadowRight, Math.round(x / texel) * texel - x)
      .addScaledVector(shadowUp, Math.round(y / texel) * texel - y)
  }
  const span = Math.max(halfWidth, halfHeight)

  // The light stands up-sun of every caster: one in front of the near plane
  // would be clipped away and its shadow would vanish.
  const distance = Math.max(
    span * 2,
    casters ? maxZ - shadowCentre.dot(shadowSun) + SHADOW_CASTER_MARGIN : 0
  )
  atmosphereLight.distance = distance
  atmosphereLight.target.position.copy(shadowCentre)
  atmosphereLight.target.updateMatrixWorld()

  const shadow = atmosphereLight.shadow
  shadow.camera.left = -halfWidth
  shadow.camera.right = halfWidth
  shadow.camera.top = halfHeight
  shadow.camera.bottom = -halfHeight
  shadow.camera.near = 0.5
  shadow.camera.far = distance + SHADOW_RECEIVER_REACH
  // The depth bias is a share of the depth range: keep it the same in metres
  // (0.1 m for a 512 m map) however deep the range is.
  shadow.bias = -(span * 0.0002) / (shadow.camera.far - shadow.camera.near)
  shadow.normalBias = Math.max(span * 0.0005, 1)
  shadow.camera.updateProjectionMatrix()
}

function setupGroundForModels() {
  if (!scene || !modelGroup) return
  const box = new THREE.Box3().setFromObject(modelGroup)
  if (box.isEmpty()) return

  const center = box.getCenter(new THREE.Vector3())
  // 将模型组平移到原点附近（水平居中，底部与 y=0 对齐），便于地面布置
  modelGroup.position.x += -center.x
  modelGroup.position.z += -center.z
  modelGroup.position.y += -box.min.y
  modelGroup.updateMatrixWorld(true)

  const centeredBox = new THREE.Box3().setFromObject(modelGroup)
  const size = centeredBox.getSize(new THREE.Vector3())
  const maxDim = Math.max(size.x, size.y, size.z, 1)
  const horizontal = Math.max(size.x, size.z, 1)

  if (ground) {
    scene.remove(ground)
    disposeObjectResources(ground)
    ground = null
  }

  const groundSize = horizontal * 20 + maxDim * 10
  const groundGeo = new THREE.PlaneGeometry(groundSize, groundSize)
  const groundMat = new THREE.MeshStandardMaterial({ color: 0xa39f8e })
  ground = new THREE.Mesh(groundGeo, groundMat)
  ground.rotation.x = -Math.PI / 2
  ground.position.y = centeredBox.min.y - Math.max(maxDim * 0.001, 0.01)
  ground.receiveShadow = true
  scene.add(ground)
}

/**
 * Build the cloud slab early from a provisional scene scale so the sky is
 * already filled while models are still streaming in.
 */
async function setupVolumeCloudLayer(options?: {
  center?: THREE.Vector3
  terrainHeight?: number
  horizontal?: number
}) {
  if (!scene || !camera || !atmosphereContext || volumeCloud) return

  const center = options?.center?.clone() ?? new THREE.Vector3(0, 2500, 0)
  const terrainHeight = Math.max(options?.terrainHeight ?? 2000, 1)
  const horizontal = Math.max(options?.horizontal ?? 25000, 1)

  let textures
  try {
    textures = await loadVolumeCloudTextures()
  } catch (error) {
    console.warn('体积云纹理加载失败，已跳过体积云。', error)
    return
  }
  if (disposed || !atmosphereContext) {
    textures.shape.dispose()
    textures.detail.dispose()
    textures.weather.dispose()
    return
  }

  // Cloud banks above the ridge line but below the high overview camera, wide
  // enough that from the valley they reach down to the horizon.
  const cloudWidth = Math.max(horizontal * 5, 90000)
  const cloudThickness = Math.max(terrainHeight * 1.2, 1800)
  const cloudBottom = center.y + terrainHeight * 1.2
  const cloudY = cloudBottom + cloudThickness / 2

  volumeCloud = createVolumeCloudLayer({
    atmosphere: atmosphereContext,
    textures,
    size: new THREE.Vector3(cloudWidth, cloudThickness, cloudWidth),
    position: new THREE.Vector3(center.x, cloudY, center.z)
  })

  scene.add(volumeCloud.mesh)
  if (cloudScreen) cloudScreen.setClouds(volumeCloud)
  else camera.layers.enable(VOLUME_CLOUD_LAYER)

  // The sun is part of the sky, behind the clouds, and is bright enough to
  // show through any cloud that is not completely opaque. Now that the clouds
  // exist, swap in a sun that they block.
  if (atmosphereBackground && sunGlare) {
    const occludedSun = new SunGlareNode(volumeCloud)
    occludedSun.glare.value = sunGlare.glare.value
    sunGlare = occludedSun
    atmosphereBackground.sunNode = occludedSun
    atmosphereBackground.needsUpdate = true
  }
}

function bindCloudMirrorToWater() {
  if (!cloudMirror || !volumeCloud || !reservoirWater) return
  const waterBox = new THREE.Box3()
  for (const mesh of reservoirWater.meshes) waterBox.expandByObject(mesh)
  // The river drops a couple of hundred meters along its length; clouds
  // kilometers up look the same mirrored at any height in that range.
  waterHeight = (waterBox.min.y + waterBox.max.y) / 2
  cloudMirror.setClouds(volumeCloud)
}

function setupBacklightVeil() {
  if (!scene || !atmosphereContext || backlightVeil) return
  backlightVeil = createBacklightVeil({
    atmosphere: atmosphereContext,
    sunVisibility: volumeCloud?.sunVisibility(cameraPosition),
    renderOrder: BACKLIGHT_RENDER_ORDER
  })
  scene.add(backlightVeil.object)
}

function disposeTreeScatter() {
  if (!treeScatter) return
  scene?.remove(treeScatter.group)
  clearTreeShade()
  treeScatter.dispose()
  treeScatter = null
  statsTrees.value = '0'
}

function ensureMeshletPipeline() {
  if (!renderer || meshletPipeline) return meshletPipeline
  allowMeshletsWithLogarithmicDepth()
  // HZB occlusion assumes perspective depth; disable when log-depth is on.
  meshletPipeline = new MeshletDrawingPipeline({
    lodThreshold: 1.25,
    // The meshlet HZB test assumes a standard depth buffer (see meshletLogDepthCompat).
    occlusionCulling:
      renderer.logarithmicDepthBuffer !== true && renderer.reversedDepthBuffer !== true,
    depthPrepass: true,
    // Skip trunks whose whole tree is under ~6 px in radius (past about 2.5 km):
    // they are sub-pixel there and only sparkle.
    minScreenRadius: 6,
    coarseScreenRadius: 8
  })
  // Only tree bark is meshlet-eligible — terrain/leaves must stay on the
  // standard path or first frames lazily cluster the whole scene.
  const pipeline = meshletPipeline as MeshletDrawingPipeline & {
    _isSupportedMaterial: (material: THREE.Material) => boolean
  }
  const baseSupported = pipeline._isSupportedMaterial.bind(pipeline)
  pipeline._isSupportedMaterial = (material) => {
    if (!material || material.name !== 'meshlet-bark') return false
    return baseSupported(material)
  }
  return meshletPipeline
}

function applyDrawingPipelineForTreeMode(mode: TreeRenderMode) {
  if (!renderer) return
  if (mode === 'meshlet') {
    const pipeline = ensureMeshletPipeline()
    if (pipeline) renderer.drawingPipeline = pipeline
  } else if (standardPipeline) {
    renderer.drawingPipeline = standardPipeline
  }
}

function updateTreeStatsLabel() {
  if (!treeScatter) {
    statsTrees.value = '0'
    treePathLabel = TREE_RENDER_MODE_LABELS[treeOptions.renderMode]
    return
  }
  const mode = treeOptions.renderMode
  treePathLabel = TREE_RENDER_MODE_LABELS[mode]
  const tag =
    mode === 'meshlet'
      ? 'meshlet树干'
      : treeScatter.gpuCull
        ? 'GPU剔除'
        : 'CPU LOD'
  statsTrees.value = `${treeScatter.count.toLocaleString()} 棵（源点 ${treeScatter.sourceCount.toLocaleString()}，间距 ${treeScatter.minSpacing}m，${tag}）`
}

async function setupTreeScatter() {
  if (!scene || disposed) return
  if (treeScatter) disposeTreeScatter()

  if (!cachedTreePlacements) {
    try {
      cachedTreePlacements = await loadFoliagePoints(
        TREE_POINTS_URL,
        abortController?.signal
      )
    } catch (err) {
      if (disposed || (err instanceof DOMException && err.name === 'AbortError')) return
      console.error('植被点位加载失败', err)
      return
    }
  }
  if (disposed || !scene || !cachedTreePlacements) return

  const mode = treeOptions.renderMode
  applyDrawingPipelineForTreeMode(mode)

  try {
    if (mode === 'meshlet') {
      treeScatter = createTreeMeshlet({
        placements: cachedTreePlacements,
        scale: treeOptions.scale,
        castShadow: false,
        visible: treeOptions.visible,
        leafColor: treeOptions.leafColor,
        barkColor: treeOptions.barkColor,
        windStrength: treeOptions.windStrength,
        windFrequency: treeOptions.windFrequency
      })
      treeScatter.setLeafColor(treeOptions.leafColor)
      treeScatter.setBarkColor(treeOptions.barkColor)
      scene.add(treeScatter.group)
      // Hide Object3D only — do not flip runtime.visible into treeOptions.
      treeScatter.group.visible = false
      Object.assign(treeOptions, {
        ...treeScatter.params,
        renderMode: mode,
        visible: treeOptions.visible
      })
      const pipeline = ensureMeshletPipeline()
      if (pipeline && camera) {
        loadingStage.value = '编译 meshlet…'
        progressText.value = '每种树干几何只 cluster 一次，完成后显示…'
        await pipeline.prepareAsync(treeScatter.barkGroup, camera)
      }
      if (disposed) return
      treeScatter.group.visible = treeOptions.visible
      if (camera) treeScatter.update(camera, performance.now() / 1000)
      refreshTreeShade()
    } else {
      treeScatter = createTreeScatter({
        placements: cachedTreePlacements,
        scale: treeOptions.scale,
        // Same default as meshlet: GPU indirect draws cannot shadow correctly.
        castShadow: false,
        visible: treeOptions.visible,
        windStrength: treeOptions.windStrength,
        windFrequency: treeOptions.windFrequency,
        renderer: renderer ?? undefined,
        gpuCull: true
      })
      treeScatter.setLeafColor(treeOptions.leafColor)
      treeScatter.setBarkColor(treeOptions.barkColor)
      scene.add(treeScatter.group)
      Object.assign(treeOptions, {
        ...treeScatter.params,
        renderMode: mode,
        visible: treeOptions.visible
      })
    }
    updateTreeStatsLabel()
  } catch (err) {
    console.error('植被布置失败', err)
    treeScatter = null
    statsTrees.value = '0'
  }
}

async function switchTreeRenderMode(mode: TreeRenderMode) {
  if (!scene || !renderer || disposed) return
  if (treeOptions.renderMode === mode && treeScatter) return
  if (treeModeSwitching) return
  treeModeSwitching = true
  treeOptions.renderMode = mode
  const previousText = progressText.value
  progressText.value =
    mode === 'meshlet' ? '切换到 Meshlet 树干…' : '切换到 GPU 剔除…'
  try {
    await setupTreeScatter()
  } finally {
    progressText.value = previousText
    treeModeSwitching = false
  }
}

// Debug / automation hooks for comparing the two vegetation paths.
;(window as unknown as {
  __switchTreeRenderMode?: typeof switchTreeRenderMode
  __treeMeshletDebug?: () => Record<string, unknown>
}).__switchTreeRenderMode = switchTreeRenderMode
;(window as unknown as { __treeMeshletDebug?: () => Record<string, unknown> }).__treeMeshletDebug =
  () => {
    const pipeline = meshletPipeline as (MeshletDrawingPipeline & {
      _ready?: boolean
      _meshletsEnabled?: boolean
      _meshletsSupported?: boolean
      _depth?: number
      info?: { clusters: number; triangles: number }
    }) | null
    return {
      mode: treeOptions.renderMode,
      logDepth: renderer?.logarithmicDepthBuffer ?? null,
      isMeshletPipeline: Boolean(
        renderer?.drawingPipeline &&
          (renderer.drawingPipeline as { isMeshletDrawingPipeline?: boolean })
            .isMeshletDrawingPipeline
      ),
      hasRenderObjectFunction: renderer?.getRenderObjectFunction() != null,
      ready: pipeline?._ready ?? null,
      meshletsSupported: pipeline?._meshletsSupported ?? null,
      meshletsEnabled: pipeline?._meshletsEnabled ?? null,
      depth: pipeline?._depth ?? null,
      info: pipeline?.info ?? null,
      treeCount: treeScatter?.count ?? 0
    }
  }

// ---------------------------------------------------------------------------
// The interface (src/ui): what it reads and what it may ask of the scene.
// ---------------------------------------------------------------------------

const SEASON_UI_LABELS: Record<string, string> = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' }
/** Seconds a turn of the seasons takes when they turn by themselves. */
let seasonCyclePeriod = 20
/** Whether the glowing road lines are wanted at night. */
let roadHighlightOn = true

const uiState: SceneUiState = reactive<SceneUiState>({
  ready: false,
  time: {
    hour: atmosphereTimeOfDay,
    day: atmosphereDayOfYear,
    daysInYear: daysInYear(ATMOSPHERE_YEAR),
    year: ATMOSPHERE_YEAR,
    night: false
  },
  weather: { kind: 'clear', kinds: WEATHER_KINDS.map((item) => ({ ...item })) },
  season: {
    id: seasonCycle.season,
    options: SEASONS.map((id) => ({ id, label: SEASON_UI_LABELS[id] ?? SEASON_LABELS[id] ?? id })),
    followsDate: linkSeasonToDay,
    autoCycle: false,
    cycleSeconds: seasonCyclePeriod
  },
  night: {
    lights: nightLighting.enabled,
    lightIntensity: nightLighting.intensity,
    roadHighlightAvailable: false,
    roadHighlight: roadHighlightOn,
    moonFollowsDate: true,
    moonPhase: 0.5
  },
  clouds: { available: false, visible: true, coverage: 0.5 },
  water: {
    available: false,
    rise: 0,
    maxRise: 0,
    rising: false,
    speed: waterLevel.speed,
    elevation: null,
    depthShown: true,
    depthClasses: FLOOD_DEPTH_CLASSES.map(({ label, color }) => ({ label, color })),
    gaugeShown: gaugeShown.value,
    levels: []
  },
  spillway: { open: false, openingPct: 0, gatePct: 0, discharge: 0, head: 0, velocity: 0, regime: '' },
  routing: {
    available: false,
    presetId: 'design',
    presets: FLOOD_PRESETS.map(({ id, name, peak }) => ({ id, name, peak })),
    mode: 'auto',
    modes: (Object.keys(DISPATCH_LABELS) as DispatchMode[]).map((id) => ({ id, label: DISPATCH_LABELS[id] })),
    start: 'floodLimit',
    speed: 2,
    speeds: [...ROUTING_SPEEDS],
    running: false,
    chartColors: { ...ROUTING_CHART_COLORS },
    status: emptyRoutingStatus()
  },
  downstream: {
    shown: false,
    source: 'linked',
    manualQ: 1500,
    baseFlow: DEFAULT_DOWNSTREAM_FLOOD.baseFlow,
    depth: false,
    depthClasses: DOWNSTREAM_DEPTH_CLASSES.map(({ label, color }) => ({ label, color })),
    status: { building: false, ready: false, discharge: 0, floodedArea: 0, floodedDepth: 0, maxRise: 0, maxRiseAt: 0, length: 0 }
  },
  tower: { layerCount: 0, shown: 0, playing: false },
  damFe: {
    mode: 'original',
    dataset: 'shell1m',
    loadedDataset: null,
    shown: false,
    loading: false,
    progress: 0,
    stage: '',
    error: null,
    cellCount: 0,
    nodeCount: 0,
    voxelSizeM: DAM_FE_DATASETS.shell1m.voxelSizeM,
    localSize: [658, 541, 120],
    view: 'stress',
    deform: true,
    deformScale: DAM_FE_DEFORM_SCALE_DEFAULT,
    maxDisplacementM: 0,
    stressMinMPa: DAM_FE_EXPECTED_STRESS_RANGE_MPA[0],
    stressMaxMPa: DAM_FE_EXPECTED_STRESS_RANGE_MPA[1],
    stressLegend: damFeStressLegend(DAM_FE_EXPECTED_STRESS_RANGE_MPA[0], DAM_FE_EXPECTED_STRESS_RANGE_MPA[1]),
    cut: false,
    cutAxis: 'x',
    cutPositionM: Math.round(DAM_FE_SOLID_2M_LOCAL_SIZE[0] / 2),
    cutFlipped: false,
    timeSeries: false,
    timeSeriesPlaying: false,
    timeSeriesStep: 0,
    timeSeriesSteps: 0,
    timeSeriesTimes: [],
    timeSeriesWaterLevelsM: [],
    timeSeriesSpeed: 1,
    timeSeriesLoop: true,
    timeSeriesIntervalMs: 500,
    timeSeriesLoading: false,
    timeSeriesProgress: 0,
    timeSeriesError: null
  },
  views: [
    { id: 'overview', label: '全景' },
    { id: 'dam', label: '大坝' },
    { id: 'spillway', label: '泄洪洞' },
    { id: 'tower', label: '进水塔' },
    { id: 'downstream', label: '下游河道' }
  ]
}) as SceneUiState

// What the scene already keeps in refs goes over as it changes.
watchEffect(() => {
  uiState.ready = !loading.value && !errorMessage.value && !sceneLoading.value && !introFlying.value
  uiState.weather.kind = weatherKind.value
})
watchEffect(() => {
  const water = uiState.water
  water.available = waterRiseMax.value > 0
  water.rise = waterRiseShown.value
  water.maxRise = waterRiseMax.value
  water.rising = waterRising.value
  water.elevation = waterElevationShown.value
  water.depthShown = waterDepthShown.value
  water.gaugeShown = gaugeShown.value
  water.levels = gaugeRows.value
})
watchEffect(() => {
  Object.assign(uiState.spillway, spillwayStatus.value)
  uiState.spillway.open = spillwayOpen.value
  uiState.spillway.openingPct = spillwayOpeningPct.value
})
watchEffect(() => {
  const routing = uiState.routing
  routing.available = waterRiseMax.value > 0
  routing.presetId = routingPresetId.value
  routing.mode = routingMode.value
  routing.start = routingStart.value
  routing.speed = routingSpeed.value
  routing.running = routingRunning.value
  Object.assign(routing.status, routingStatus.value)
})
watchEffect(() => {
  const downstream = uiState.downstream
  downstream.shown = downstreamShown.value
  downstream.source = downstreamSource.value
  downstream.manualQ = downstreamManualQ.value
  downstream.depth = downstreamDepth.value
  Object.assign(downstream.status, downstreamStatus.value)
})
watchEffect(() => {
  uiState.tower.layerCount = towerLayerCount.value
  uiState.tower.shown = towerShown.value
  uiState.tower.playing = towerPlaying.value
})

/**
 * Carries over what the scene keeps in plain variables, where the debug panel
 * and the seasons' own clock change it too: called a few times a second and
 * after every action.
 */
function syncUiState() {
  const { time, season, night, clouds, water } = uiState
  time.hour = atmosphereTimeOfDay
  time.day = atmosphereDayOfYear
  // Night is whenever it is dark, however the clock got there; the night switch
  // then goes back to the hour it was last left in daylight.
  nightMode.value = darkness > 0.5
  time.night = nightMode.value
  season.id = seasonCycle.season
  season.followsDate = linkSeasonToDay
  season.autoCycle = seasonCycle.cycleSeconds > 0
  if (seasonCycle.cycleSeconds > 0) seasonCyclePeriod = seasonCycle.cycleSeconds
  season.cycleSeconds = seasonCyclePeriod
  night.lights = nightLighting.enabled
  night.lightIntensity = nightLighting.intensity
  night.roadHighlightAvailable = roadHighlight !== null
  night.roadHighlight = roadHighlightOn
  night.moonFollowsDate = moonPhaseFollowsDate
  night.moonPhase = currentMoonPhase()
  clouds.available = volumeCloud !== null
  if (volumeCloud) {
    clouds.visible = volumeCloud.mesh.visible
    // Under rain, snow or fog the sky is closed over; the figure shown is the clear-weather one.
    clouds.coverage = weatherBase.coverage ?? Number(volumeCloud.params.coverage.value)
  }
  water.speed = waterLevel.speed
}

function setRoadHighlightOn(value: boolean) {
  roadHighlightOn = value
  roadHighlight?.setEnabled(value)
}

/** Horizontal direction from the intake tower to where its view stands. */
const TOWER_VIEW_BEARING = new THREE.Vector3(Math.cos(THREE.MathUtils.degToRad(248)), 0, Math.sin(THREE.MathUtils.degToRad(248)))

/** Standing places for the interface's view buttons. */
function uiView(id: UiViewId): { position: THREE.Vector3; target: THREE.Vector3 } | null {
  if (id === 'overview') return { position: PRESET_VIEW.position.clone(), target: PRESET_VIEW.target.clone() }
  if (id === 'spillway') {
    ensureSpillway(true)
    return spillwayView()
  }
  // Down the valley, as the spillway runs; before it is built, away from the reservoir.
  const downstream = new THREE.Vector3(1, 0, 0)
  if (spillway) downstream.copy(spillway.layout.direction).setY(0).normalize()
  else {
    const site = findGaugeSite()
    if (site) downstream.copy(site.towardDam)
  }
  const across = new THREE.Vector3(-downstream.z, 0, downstream.x)
  if (id === 'dam') {
    if (!damBox) return null
    const centre = damBox.getCenter(new THREE.Vector3())
    const size = damBox.getSize(new THREE.Vector3())
    const span = Math.max(size.x, size.z)
    return {
      position: centre
        .clone()
        .addScaledVector(downstream, span * 1.08)
        .addScaledVector(across, span * 0.4)
        .add(new THREE.Vector3(0, size.y * 0.5 + span * 0.38, 0)),
      target: centre.clone().add(new THREE.Vector3(0, size.y * 0.1, 0))
    }
  }
  if (id === 'tower') {
    if (!towerReveal) return null
    const box = towerReveal.bounds()
    if (box.isEmpty()) return null
    const centre = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    // From over the left bank, where the tower, its bridge and the water in front of it all show.
    const reach = Math.max(size.y * 2.3, 120)
    return {
      position: centre
        .clone()
        .add(TOWER_VIEW_BEARING.clone().multiplyScalar(reach))
        .add(new THREE.Vector3(0, reach * 0.48, 0)),
      target: centre.clone().add(new THREE.Vector3(0, size.y * 0.05, 0))
    }
  }
  return null
}

function flyToUiView(id: UiViewId) {
  if (id === 'downstream') {
    void flyToDownstream()
    return
  }
  const view = uiView(id)
  if (!view || !camera) return
  // A long way gets a little longer, so the ground does not rush past.
  const distance = camera.position.distanceTo(view.position)
  void animateCameraToView(view, THREE.MathUtils.clamp(1.6 + distance / 9000, 1.8, 3.6))
}

// ---------------------------------------------------------------------------
// Voxel finite-element dam view: show / hide against the original dam model.
// ---------------------------------------------------------------------------

/** Show or hide only the four dam meshes of SM_MS_DaBa.glb (never the terrain or other models). */
function setOriginalDamVisible(visible: boolean) {
  if (!damModel) return
  let matched = 0
  damModel.traverse((object) => {
    if (object.name && DAM_ORIGINAL_MESH_NAMES.has(object.name)) {
      object.visible = visible
      matched += 1
    }
  })
  // Fallback if a future export renames the nodes: the GLB holds only the dam.
  if (matched === 0) damModel.visible = visible
}

/** Swap the dam representation in one step: hide the original while the voxels show, restore on the way back. */
function showDamFeLayer(show: boolean) {
  const fe = uiState.damFe
  if (!damFeLayer || damFeLayer.dataset !== fe.dataset) {
    if (damFeLayer) damFeLayer.group.visible = false
    fe.shown = false
    if (damModel) setOriginalDamVisible(true)
    syncDamFeTimeSeriesVisibility()
    return
  }
  if (show) {
    damFeLayer.setView(fe.view)
    applyDamFeCut()
    damFeLayer.setDeform(fe.deform, fe.deformScale)
    setOriginalDamVisible(false)
    damFeLayer.group.visible = true
  } else {
    damFeLayer.group.visible = false
    setOriginalDamVisible(true)
  }
  fe.shown = damFeLayer.group.visible
  syncDamFeTimeSeriesVisibility()
}

/** Release the current FE geometry and restore the original dam. */
function disposeDamFeLayer() {
  const fe = uiState.damFe
  cancelDamFeTimeSeriesLoad()
  fe.timeSeriesPlaying = false
  damFeTimeSeriesElapsedMs = 0
  releaseDamFeTimeSeriesWater()
  if (damFeLayer) {
    scene?.remove(damFeLayer.group)
    damFeLayer.dispose()
    damFeLayer = null
  }
  fe.loadedDataset = null
  fe.shown = false
  if (damModel) setOriginalDamVisible(true)
}

/** Reset the panel figures to the selected dataset's pre-load defaults. */
function resetDamFeStats(dataset: DamFeDataset) {
  const fe = uiState.damFe
  fe.cellCount = 0
  fe.nodeCount = 0
  fe.voxelSizeM = DAM_FE_DATASETS[dataset].voxelSizeM
  fe.localSize = [0, 0, 0]
  fe.maxDisplacementM = 0
  const range =
    dataset === 'solid2m' ? DAM_FE_SOLID_2M_EXPECTED_STRESS_RANGE_MPA : DAM_FE_EXPECTED_STRESS_RANGE_MPA
  fe.stressMinMPa = range[0]
  fe.stressMaxMPa = range[1]
  fe.stressLegend = damFeStressLegend(range[0], range[1])
}

// ---------------------------------------------------------------------------
// 2 m FE stress time series: lazy load, playback and reservoir water linkage
// ---------------------------------------------------------------------------

function damFeTimeSeriesReady(): boolean {
  return (
    damFeTimeSeries !== null &&
    damFeLayer !== null &&
    damFeLayer.dataset === 'solid2m' &&
    damFeLayer.cellCount === damFeTimeSeries.cellCount
  )
}

/** The time series only takes over while the 2 m FE layer is actually drawn. */
function damFeTimeSeriesEffective(): boolean {
  const fe = uiState.damFe
  return (
    fe.timeSeries &&
    fe.mode === 'voxel' &&
    fe.shown &&
    fe.loadedDataset === 'solid2m' &&
    damFeTimeSeriesReady()
  )
}

/** Save the scene's own reservoir level once, before the time series takes it over. */
function captureDamFeTimeSeriesWater() {
  if (damFeTimeSeriesSavedWater) return
  damFeTimeSeriesSavedWater = { rise: waterLevel.rise, goal: waterRiseGoal }
}

/** Drive the reservoir pool to the time step's water_level_m through the existing water controls. */
function applyDamFeTimeSeriesWater(step: number) {
  const meta = damFeTimeSeries?.meta ?? damFeTimeSeriesMeta
  const level = meta?.waterLevelM[step]
  if (typeof level !== 'number' || !Number.isFinite(level)) return
  if (!reservoirPool || !reservoirWater) return
  captureDamFeTimeSeriesWater()
  // The time series owns the pool while on: stop any scene-side rising animation.
  waterRiseGoal = null
  const target = level - reservoirPool.base
  const maxRise = reservoirWater.maxLevelRise
  const limit = maxRise > 0 ? maxRise : Math.max(target, 0)
  waterLevel.rise = THREE.MathUtils.clamp(target, 0, limit)
  applyWaterRise()
}

/** Restore the reservoir level saved before the time series took over. */
function releaseDamFeTimeSeriesWater() {
  const saved = damFeTimeSeriesSavedWater
  if (!saved) return
  damFeTimeSeriesSavedWater = null
  waterLevel.rise = saved.rise
  waterRiseGoal = saved.goal
  applyWaterRise()
}

/**
 * Push the current step (or the static field when off/hidden) into the layer's
 * stress attribute / cut-cap field and the reservoir pool height.
 */
function syncDamFeTimeSeriesVisuals() {
  const fe = uiState.damFe
  if (!fe.timeSeries || !damFeTimeSeriesEffective() || !damFeLayer || !damFeTimeSeries) {
    damFeLayer?.setStressQuantized(null)
    releaseDamFeTimeSeriesWater()
    return
  }
  const steps = damFeTimeSeries.steps
  const step = THREE.MathUtils.clamp(Math.round(fe.timeSeriesStep), 0, Math.max(steps - 1, 0))
  if (step !== fe.timeSeriesStep) fe.timeSeriesStep = step
  damFeLayer.setStressQuantized(damFeTimeSeries.stepData(step))
  applyDamFeTimeSeriesWater(step)
}

/** Called when the FE layer is shown/hidden (voxel ↔ original): pause + hand back the water while hidden. */
function syncDamFeTimeSeriesVisibility() {
  const fe = uiState.damFe
  if (!fe.timeSeries) return
  if (fe.mode !== 'voxel' || !fe.shown) {
    if (fe.timeSeriesPlaying) fe.timeSeriesPlaying = false
    damFeTimeSeriesElapsedMs = 0
    releaseDamFeTimeSeriesWater()
    return
  }
  syncDamFeTimeSeriesVisuals()
}

function resetDamFeTimeSeriesState() {
  const fe = uiState.damFe
  fe.timeSeries = false
  fe.timeSeriesPlaying = false
  fe.timeSeriesStep = 0
  fe.timeSeriesSteps = 0
  fe.timeSeriesTimes = []
  fe.timeSeriesWaterLevelsM = []
  fe.timeSeriesIntervalMs = 500
  fe.timeSeriesLoading = false
  fe.timeSeriesProgress = 0
  fe.timeSeriesError = null
  damFeTimeSeriesElapsedMs = 0
  damFeTimeSeriesMeta = null
}

function cancelDamFeTimeSeriesLoad() {
  damFeTimeSeriesToken += 1
  if (damFeTimeSeriesAbort) {
    damFeTimeSeriesAbort.abort()
    damFeTimeSeriesAbort = null
  }
  const fe = uiState.damFe
  fe.timeSeriesLoading = false
  fe.timeSeriesProgress = 0
}

function fillDamFeTimeSeriesMetaState(meta: DamFeTimeSeriesMeta | null) {
  const fe = uiState.damFe
  if (!meta) {
    fe.timeSeriesSteps = 0
    fe.timeSeriesTimes = []
    fe.timeSeriesWaterLevelsM = []
    fe.timeSeriesIntervalMs = 500
    fe.timeSeriesStep = 0
    return
  }
  fe.timeSeriesSteps = meta.steps
  fe.timeSeriesTimes = [...meta.times]
  fe.timeSeriesWaterLevelsM = [...meta.waterLevelM]
  fe.timeSeriesIntervalMs = meta.intervalMs
  fe.timeSeriesStep = THREE.MathUtils.clamp(fe.timeSeriesStep, 0, Math.max(meta.steps - 1, 0))
}

/** Fetch the 46 MB time-series file on first enable; cached in memory for later toggles. */
async function ensureDamFeTimeSeries(): Promise<void> {
  const fe = uiState.damFe
  if (fe.dataset !== 'solid2m' || fe.loadedDataset !== 'solid2m' || !damFeLayer || damFeLayer.dataset !== 'solid2m') {
    return
  }
  const meta = damFeTimeSeriesMeta
  if (!meta) {
    fe.timeSeriesError = '缺少时间序列元数据（dam_web_meta.json 的 time_series 段）'
    fe.timeSeriesLoading = false
    fe.timeSeriesProgress = 0
    return
  }
  if (damFeTimeSeriesReady()) {
    fe.timeSeriesLoading = false
    fe.timeSeriesProgress = 1
    fe.timeSeriesError = null
    syncDamFeTimeSeriesVisuals()
    return
  }
  if (fe.timeSeriesLoading) return
  const token = ++damFeTimeSeriesToken
  const controller = new AbortController()
  damFeTimeSeriesAbort = controller
  fe.timeSeriesLoading = true
  fe.timeSeriesProgress = 0
  fe.timeSeriesError = null
  try {
    const ts = await loadDamFeStressTimeSeries(meta, damFeLayer.cellCount, {
      baseUrl: import.meta.env.BASE_URL ?? '/',
      signal: controller.signal,
      onProgress: (fraction, stage) => {
        if (disposed || token !== damFeTimeSeriesToken) return
        fe.timeSeriesProgress = fraction
        progressText.value = `时间序列（2m 实体）：${stage}`
      }
    })
    if (disposed || token !== damFeTimeSeriesToken || controller.signal.aborted) return
    damFeTimeSeriesAbort = null
    if (fe.dataset !== 'solid2m' || !damFeLayer || damFeLayer.dataset !== 'solid2m') return
    if (ts.cellCount !== damFeLayer.cellCount) {
      throw new Error(`时间序列单元数不一致（${ts.cellCount} / ${damFeLayer.cellCount}）`)
    }
    damFeTimeSeries = ts
    fe.timeSeriesLoading = false
    fe.timeSeriesProgress = 1
    fe.timeSeriesError = null
    console.info(
      `[dam-fe] 时间序列已加载：${ts.steps} 步 × ${ts.cellCount} 单元（${(ts.data.byteLength / 1048576).toFixed(1)} MB），` +
        `水位 ${Math.min(...ts.meta.waterLevelM).toFixed(1)}–${Math.max(...ts.meta.waterLevelM).toFixed(1)} m`
    )
    syncDamFeTimeSeriesVisuals()
  } catch (err) {
    if (token !== damFeTimeSeriesToken || disposed) return
    damFeTimeSeriesAbort = null
    fe.timeSeriesLoading = false
    fe.timeSeriesProgress = 0
    if (err instanceof DOMException && err.name === 'AbortError') return
    const message = err instanceof Error ? err.message : String(err)
    console.error('[dam-fe] 时间序列数据加载失败', err)
    fe.timeSeriesError = message
    syncDamFeTimeSeriesVisuals()
  }
}

function setDamFeTimeSeries(value: boolean) {
  const fe = uiState.damFe
  if (value) {
    if (
      fe.dataset !== 'solid2m' ||
      fe.loadedDataset !== 'solid2m' ||
      !damFeLayer ||
      damFeLayer.dataset !== 'solid2m'
    ) {
      return
    }
    if (fe.timeSeries) return
    fe.timeSeries = true
    fe.timeSeriesPlaying = false
    fe.timeSeriesStep = 0
    fe.timeSeriesError = null
    damFeTimeSeriesElapsedMs = 0
    if (damFeTimeSeriesReady()) {
      fe.timeSeriesLoading = false
      fe.timeSeriesProgress = 1
      syncDamFeTimeSeriesVisuals()
    } else {
      void ensureDamFeTimeSeries()
    }
  } else {
    if (!fe.timeSeries) return
    fe.timeSeries = false
    fe.timeSeriesPlaying = false
    fe.timeSeriesStep = 0
    fe.timeSeriesError = null
    damFeTimeSeriesElapsedMs = 0
    cancelDamFeTimeSeriesLoad()
    syncDamFeTimeSeriesVisuals()
  }
}

function playDamFeTimeSeries() {
  const fe = uiState.damFe
  if (!fe.timeSeries || fe.dataset !== 'solid2m') return
  if (!damFeTimeSeriesReady()) {
    if (!fe.timeSeriesLoading && !fe.timeSeriesError) void ensureDamFeTimeSeries()
    return
  }
  if (!damFeTimeSeriesEffective()) return
  if (!fe.timeSeriesLoop && fe.timeSeriesStep >= fe.timeSeriesSteps - 1) {
    fe.timeSeriesStep = 0
    syncDamFeTimeSeriesVisuals()
  }
  damFeTimeSeriesElapsedMs = 0
  fe.timeSeriesPlaying = true
}

function pauseDamFeTimeSeries() {
  uiState.damFe.timeSeriesPlaying = false
  damFeTimeSeriesElapsedMs = 0
}

function setDamFeTimeSeriesStep(step: number) {
  const fe = uiState.damFe
  if (!fe.timeSeries || fe.dataset !== 'solid2m') return
  const max = Math.max(0, fe.timeSeriesSteps - 1)
  const next = THREE.MathUtils.clamp(Math.round(Number.isFinite(step) ? step : 0), 0, max)
  fe.timeSeriesStep = next
  // Scrubbing pauses playback so the chosen step stays put.
  fe.timeSeriesPlaying = false
  damFeTimeSeriesElapsedMs = 0
  syncDamFeTimeSeriesVisuals()
}

function setDamFeTimeSeriesSpeed(speed: number) {
  if (speed !== 0.5 && speed !== 1 && speed !== 2) return
  uiState.damFe.timeSeriesSpeed = speed
  damFeTimeSeriesElapsedMs = 0
}

function setDamFeTimeSeriesLoop(value: boolean) {
  uiState.damFe.timeSeriesLoop = value
}

function retryDamFeTimeSeries() {
  const fe = uiState.damFe
  if (fe.dataset !== 'solid2m' || fe.loadedDataset !== 'solid2m') return
  fe.timeSeriesError = null
  if (!fe.timeSeries) {
    fe.timeSeries = true
    fe.timeSeriesStep = 0
  }
  void ensureDamFeTimeSeries()
}

/** Called from the render loop: advance the step on the 500 ms / speed cadence. */
function updateDamFeTimeSeries(deltaSeconds: number) {
  const fe = uiState.damFe
  if (!fe.timeSeries || !fe.timeSeriesPlaying) {
    damFeTimeSeriesElapsedMs = 0
    return
  }
  if (!damFeTimeSeriesEffective() || !damFeTimeSeries) return
  const interval = Math.max(50, fe.timeSeriesIntervalMs / Math.max(0.1, fe.timeSeriesSpeed))
  damFeTimeSeriesElapsedMs += deltaSeconds * 1000
  const steps = damFeTimeSeries.steps
  let changed = false
  let guard = 0
  while (damFeTimeSeriesElapsedMs >= interval && guard++ < steps * 2) {
    damFeTimeSeriesElapsedMs -= interval
    let next = fe.timeSeriesStep + 1
    if (next >= steps) {
      if (fe.timeSeriesLoop) next = 0
      else {
        fe.timeSeriesPlaying = false
        damFeTimeSeriesElapsedMs = 0
        next = steps - 1
        if (next !== fe.timeSeriesStep) {
          fe.timeSeriesStep = next
          changed = true
        }
        break
      }
    }
    if (next !== fe.timeSeriesStep) {
      fe.timeSeriesStep = next
      changed = true
    }
  }
  if (changed) syncDamFeTimeSeriesVisuals()
}

function cancelDamFeLoad() {
  damFeLoadToken += 1
  if (damFeAbort) {
    damFeAbort.abort()
    damFeAbort = null
  }
  uiState.damFe.loading = false
  uiState.damFe.progress = 0
  uiState.damFe.stage = ''
}

async function ensureDamFeLoading(): Promise<void> {
  const fe = uiState.damFe
  const dataset = fe.dataset
  if (damFeLayer && damFeLayer.dataset === dataset) return
  if (fe.loading) return
  const token = ++damFeLoadToken
  const controller = new AbortController()
  damFeAbort = controller
  fe.loading = true
  fe.progress = 0
  fe.stage = '准备读取…'
  fe.error = null
  try {
    const data = await loadDamFeDataset(dataset, {
      signal: controller.signal,
      onProgress: (fraction, stage) => {
        if (disposed || token !== damFeLoadToken) return
        fe.progress = fraction
        fe.stage = stage
        progressText.value = `体素有限元（${DAM_FE_DATASETS[dataset].label}）：${stage}`
      }
    })
    if (disposed || token !== damFeLoadToken || controller.signal.aborted) return
    if (!scene) throw new Error('三维场景尚未就绪')
    // A different dataset may have been requested while decoding; drop stale results.
    if (uiState.damFe.dataset !== data.dataset) {
      if (token === damFeLoadToken) {
        fe.loading = false
        fe.progress = 0
        fe.stage = ''
        damFeAbort = null
      }
      return
    }
    if (damFeLayer) {
      scene.remove(damFeLayer.group)
      damFeLayer.dispose()
      damFeLayer = null
    }
    const layer = createDamFeLayer(data)
    layer.group.visible = false
    scene.add(layer.group)
    damFeLayer = layer
    damFeAbort = null
    fe.loadedDataset = data.dataset
    fe.cellCount = data.cellCount
    fe.nodeCount = data.nodeCount
    fe.voxelSizeM = data.voxelSizeM
    fe.localSize = [data.surface.size[0], data.surface.size[1], data.surface.size[2]]
    fe.maxDisplacementM = data.maxDisplacementM
    fe.stressMinMPa = data.stressMinMPa
    fe.stressMaxMPa = data.stressMaxMPa
    fe.stressLegend = damFeStressLegend(data.stressMinMPa, data.stressMaxMPa)
    if (data.dataset === 'solid2m') {
      if (damFeTimeSeries && damFeTimeSeries.cellCount !== data.cellCount) damFeTimeSeries = null
      damFeTimeSeriesMeta = data.timeSeriesMeta
      fillDamFeTimeSeriesMetaState(damFeTimeSeriesMeta)
    } else {
      damFeTimeSeriesMeta = null
      fillDamFeTimeSeriesMetaState(null)
    }
    fe.loading = false
    fe.progress = 1
    fe.stage = ''
    fe.error = null
    console.info(
      `[dam-fe] 体素有限元（${DAM_FE_DATASETS[data.dataset].label}）已加载：` +
        `${data.cellCount} 单元，${data.nodeCount} 节点，` +
        `外露面 ${data.surface.faceCount} 个（${data.surface.faceCount * 2} 三角形 / ${data.surface.vertexCount} 顶点），` +
        (data.wireEdges ? `全部边线 ${data.wireEdges.edgeCount} 条，` : '') +
        (data.solidField ? `内部单元数据 ${data.solidField.cellCount} 个，` : '') +
        `应力 ${data.stressMinMPa.toFixed(3)}–${data.stressMaxMPa.toFixed(2)} MPa，` +
        `最大单元位移 ${(data.maxDisplacementM * 100).toFixed(2)} cm`
    )
    if (uiState.damFe.mode === 'voxel') showDamFeLayer(true)
  } catch (err) {
    if (token !== damFeLoadToken || disposed) return
    damFeAbort = null
    fe.loading = false
    fe.progress = 0
    fe.stage = ''
    if (err instanceof DOMException && err.name === 'AbortError') return
    const message = err instanceof Error ? err.message : String(err)
    console.error('[dam-fe] 体素有限元数据加载失败', err)
    fe.mode = 'original'
    fe.error = message
    showDamFeLayer(false)
  }
}

function setDamFeMode(mode: 'original' | 'voxel') {
  const fe = uiState.damFe
  if (mode === 'original') {
    if (fe.loading) cancelDamFeLoad()
    fe.mode = 'original'
    fe.error = null
    fe.stage = ''
    showDamFeLayer(false)
    return
  }
  if (mode !== 'voxel') return
  if (fe.mode === 'voxel' && (fe.shown || fe.loading)) return
  fe.mode = 'voxel'
  fe.error = null
  if (damFeLayer && damFeLayer.dataset === fe.dataset) showDamFeLayer(true)
  else {
    if (damFeLayer) disposeDamFeLayer()
    void ensureDamFeLoading()
  }
}

function setDamFeDataset(dataset: DamFeDataset) {
  const fe = uiState.damFe
  if (dataset !== 'shell1m' && dataset !== 'solid2m') return
  if (fe.dataset === dataset) return
  fe.dataset = dataset
  fe.error = null
  // Ignore any in-flight load for the old dataset and release its geometry.
  if (fe.loading) cancelDamFeLoad()
  // Time series belongs to the 2 m solid: stop any download/playback and restore the water.
  cancelDamFeTimeSeriesLoad()
  releaseDamFeTimeSeriesWater()
  resetDamFeTimeSeriesState()
  if (damFeLayer) disposeDamFeLayer()
  resetDamFeStats(dataset)
  if (fe.mode === 'voxel') {
    // Keep the original dam visible until the new dataset is ready.
    showDamFeLayer(false)
    void ensureDamFeLoading()
  }
}

function setDamFeView(view: DamFeView) {
  const fe = uiState.damFe
  fe.view = view === 'plain' ? 'plain' : view === 'wireframe' ? 'wireframe' : 'stress'
  damFeLayer?.setView(fe.view)
}

function setDamFeDeform(enabled: boolean) {
  const fe = uiState.damFe
  fe.deform = enabled
  damFeLayer?.setDeform(fe.deform, fe.deformScale)
}

function setDamFeDeformScale(scale: number) {
  const fe = uiState.damFe
  fe.deformScale = THREE.MathUtils.clamp(Math.round(scale), DAM_FE_DEFORM_SCALE_MIN, DAM_FE_DEFORM_SCALE_MAX)
  damFeLayer?.setDeform(fe.deform, fe.deformScale)
}

/** Local extent (metres) along a cut axis; falls back to the 2 m solid bbox before load. */
function damFeCutExtent(axis: DamFeCutAxis): number {
  const size = uiState.damFe.localSize
  const index = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
  const loaded = size[index]
  return loaded > 0 ? loaded : DAM_FE_SOLID_2M_LOCAL_SIZE[index]
}

/** Push the current cut settings to the loaded layer (ignored by the 1 m shell). */
function applyDamFeCut() {
  const fe = uiState.damFe
  damFeLayer?.setCut({
    enabled: fe.cut,
    axis: fe.cutAxis,
    positionM: fe.cutPositionM,
    flipped: fe.cutFlipped
  })
}

function setDamFeCut(value: boolean) {
  uiState.damFe.cut = value
  applyDamFeCut()
}

function setDamFeCutAxis(axis: DamFeCutAxis) {
  if (axis !== 'x' && axis !== 'y' && axis !== 'z') return
  const fe = uiState.damFe
  fe.cutAxis = axis
  const max = damFeCutExtent(axis)
  if (fe.cutPositionM > max) fe.cutPositionM = Math.round(max / 2)
  fe.cutPositionM = THREE.MathUtils.clamp(fe.cutPositionM, 0, max)
  applyDamFeCut()
}

function setDamFeCutPosition(positionM: number) {
  const fe = uiState.damFe
  const max = damFeCutExtent(fe.cutAxis)
  fe.cutPositionM = THREE.MathUtils.clamp(Number.isFinite(positionM) ? positionM : 0, 0, max)
  applyDamFeCut()
}

function flipDamFeCut() {
  uiState.damFe.cutFlipped = !uiState.damFe.cutFlipped
  applyDamFeCut()
}

const sceneUi: SceneUi = {
  state: uiState,
  actions: {
    setHour(hour) {
      setAtmosphereTime(hour)
      syncUiState()
    },
    setDay(day) {
      setAtmosphereDay(day)
      syncUiState()
    },
    setNight(night) {
      setNightMode(night)
      syncUiState()
    },
    setWeather(kind) {
      if (WEATHER_KINDS.some((item) => item.id === kind)) setWeather(kind as WeatherKind)
    },
    setSeason(id) {
      if (!SEASONS.includes(id as SeasonId)) return
      linkSeasonToDay = false
      seasonCycle.setCycleSeconds(0)
      setTreeSeason(id, 2)
      syncUiState()
    },
    setSeasonFollowsDate(value) {
      linkSeasonToDay = value
      if (value) {
        seasonCycle.setCycleSeconds(0)
        syncTreeSeasonFromDayOfYear(atmosphereDayOfYear, 1.5)
      }
      syncUiState()
    },
    setSeasonAutoCycle(value) {
      if (value) linkSeasonToDay = false
      seasonCycle.setCycleSeconds(value ? Math.max(seasonCyclePeriod, 8) : 0)
      syncUiState()
    },
    setSeasonCycleSeconds(seconds) {
      seasonCyclePeriod = THREE.MathUtils.clamp(seconds, 8, 120)
      if (seasonCycle.cycleSeconds > 0) seasonCycle.setCycleSeconds(seasonCyclePeriod)
      syncUiState()
    },
    setNightLights(value) {
      nightLighting.enabled = value
      applyNightLighting()
      syncUiState()
    },
    setNightLightIntensity(value) {
      nightLighting.intensity = THREE.MathUtils.clamp(value, 0, 3)
      applyNightLighting()
      syncUiState()
    },
    setRoadHighlight(value) {
      setRoadHighlightOn(value)
      syncUiState()
    },
    setMoonFollowsDate(value) {
      setMoonPhase(value ? null : currentMoonPhase())
      syncUiState()
    },
    setMoonPhase(phase) {
      setMoonPhase(phase)
      syncUiState()
    },
    setCloudsVisible(value) {
      if (volumeCloud) volumeCloud.mesh.visible = value
      syncUiState()
    },
    setCloudCoverage(value) {
      const coverage = THREE.MathUtils.clamp(value, 0, 1)
      // While the weather holds the sky, it works from this figure.
      if (weatherBase.coverage !== undefined) weatherBase.coverage = coverage
      else if (volumeCloud) volumeCloud.params.coverage.value = coverage
      syncUiState()
    },
    playWaterRise,
    pauseWaterRise,
    resetWaterRise,
    setWaterRise(metres) {
      if (!reservoirWater || reservoirWater.maxLevelRise <= 0) return
      pauseRouting()
      waterRiseGoal = null
      waterLevel.rise = THREE.MathUtils.clamp(metres, 0, reservoirWater.maxLevelRise)
      applyWaterRise()
    },
    setWaterRiseSpeed(metresPerSecond) {
      waterLevel.speed = THREE.MathUtils.clamp(metresPerSecond, 0.2, 20)
      syncUiState()
    },
    setWaterDepthShown,
    setGaugeShown,
    setSpillwayOpen(open) {
      setSpillwayOpen(open)
    },
    setSpillwayOpening(share) {
      setSpillwayOpening(share)
    },
    setRoutingPreset(id) {
      if (FLOOD_PRESETS.some((item) => item.id === id)) routingPresetId.value = id
    },
    setRoutingMode(mode) {
      if (mode in DISPATCH_LABELS) routingMode.value = mode as DispatchMode
    },
    setRoutingStart(start) {
      routingStart.value = start
    },
    setRoutingSpeed(speed) {
      if (Number.isFinite(speed) && speed > 0) routingSpeed.value = speed
    },
    startRouting,
    pauseRouting,
    resetRouting,
    attachRoutingChart(canvas) {
      routingCanvas.value = canvas
      if (canvas) void nextTick(drawRouting)
    },
    setDownstreamShown(value) {
      void setDownstreamShown(value)
    },
    setDownstreamSource(source) {
      downstreamSource.value = source
    },
    setDownstreamManualQ(discharge) {
      downstreamManualQ.value = THREE.MathUtils.clamp(discharge, 0, 5000)
    },
    setDownstreamDepth,
    attachDownstreamChart(canvas) {
      downstreamCanvas.value = canvas
      if (canvas) void nextTick(drawDownstream)
    },
    playTower() {
      playIntakeTower()
    },
    showTowerLayers(count) {
      showIntakeTower(count)
    },
    setDamFeMode,
    setDamFeDataset,
    retryDamFe() {
      const fe = uiState.damFe
      fe.error = null
      if (fe.mode === 'original') setDamFeMode('voxel')
      else if (!fe.loading && !damFeLayer) void ensureDamFeLoading()
    },
    setDamFeView,
    setDamFeDeform,
    setDamFeDeformScale,
    setDamFeCut,
    setDamFeCutAxis,
    setDamFeCutPosition,
    flipDamFeCut,
    setDamFeTimeSeries,
    playDamFeTimeSeries,
    pauseDamFeTimeSeries,
    setDamFeTimeSeriesStep,
    setDamFeTimeSeriesSpeed,
    setDamFeTimeSeriesLoop,
    retryDamFeTimeSeries,
    flyToView: flyToUiView
  }
}

function debugShownByUrl(): boolean {
  const value = new URLSearchParams(window.location.search).get('debug')?.toLowerCase()
  if (value === undefined) return false
  return !(value === '0' || value === 'false' || value === 'off' || value === 'hide')
}

function setDebugUiVisible(visible: boolean) {
  showDebugUi.value = visible
  debugGui?.show(visible)
  const url = new URL(window.location.href)
  if (visible) url.searchParams.set('debug', '1')
  else url.searchParams.delete('debug')
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}

function toggleDebugUi() {
  setDebugUiVisible(!showDebugUi.value)
}

function onDebugUiKey(event: KeyboardEvent) {
  if (event.key !== 'h' && event.key !== 'H') return
  const target = event.target
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  ) {
    return
  }
  event.preventDefault()
  toggleDebugUi()
}

function setupDebugPanel() {
  if (debugGui || !containerRef.value || !scene || !renderer || !atmosphereContext) return

  const water = reservoirWater

  const params = {
    // 大气
    timeOfDay: atmosphereTimeOfDay,
    dayOfYear: atmosphereDayOfYear,
    sunGlare: Number(sunGlare?.glare.value ?? 1),
    backlight: Number(backlightVeil?.strength.value ?? 1),
    // 光照
    sunIntensity,
    directSun: Boolean(atmosphereLight?.direct.value ?? true),
    castShadow: atmosphereLight?.castShadow ?? true,
    environmentIntensity: scene.environmentIntensity,
    exposure: renderer.toneMappingExposure,
    // 体积云
    volumeVisible: volumeCloud?.mesh.visible ?? true,
    volumeCoverage: Number(volumeCloud?.params.coverage.value ?? 0.5),
    volumeDensity: Number(volumeCloud?.params.density.value ?? 0.04),
    volumeDetail: Number(volumeCloud?.params.detail.value ?? 0.6),
    volumeBrightness: Number(volumeCloud?.params.brightness.value ?? 1),
    // 水面
    waterColor: `#${((water?.params.color.value as THREE.Color | undefined) ?? new THREE.Color()).getHexString()}`,
    flowSpeed: water?.flowSpeed ?? 5,
    showFlow: water?.showFlow ?? false,
    speedByWidth: water?.speedByWidth ?? false,
    colorByWidth: water?.colorByWidth ?? false,
    showUv: water?.showUv ?? false,
    rippleStrength: Number(water?.params.rippleStrength.value ?? 0),
    rippleScale: Number(water?.params.rippleScale.value ?? 1),
    waterClarity: Number(water?.params.clarity.value ?? 1),
    // 调色。默认值是恒等变换，打开面板时画面不变。
    gradeEnabled: Number(colorGrade?.params.enabled.value ?? 1) > 0.5,
    gradeSaturation: Number(colorGrade?.params.saturation.value ?? 1),
    gradeVibrance: Number(colorGrade?.params.vibrance.value ?? 0),
    gradeContrast: Number(colorGrade?.params.contrast.value ?? 1),
    gradeGamma: Number(colorGrade?.params.gamma.value ?? 1),
    gradeHue: THREE.MathUtils.radToDeg(Number(colorGrade?.params.hue.value ?? 0)),
    gradeTemperature: Number(colorGrade?.params.temperature.value ?? 0),
    gradeTint: Number(colorGrade?.params.tint.value ?? 0),
    // 炫光
    lensFlareOn: lensFlareEnabled,
    lensFlareStrength,
    lensFlareThreshold: Number(lensFlareNode?.thresholdNode.thresholdLevel.value ?? LENS_FLARE_THRESHOLD)
  }

  const gui = new GUI({ title: '场景参数', autoPlace: false })
  gui.domElement.style.position = 'absolute'
  // Under the top bar on the right, over the scene-settings drawer when that is open.
  gui.domElement.style.right = '16px'
  gui.domElement.style.top = '88px'
  gui.domElement.style.zIndex = '20'
  gui.domElement.style.maxHeight = 'calc(100vh - 168px)'
  gui.domElement.style.overflowY = 'auto'
  gui.domElement.style.setProperty('--width', '260px')
  containerRef.value.appendChild(gui.domElement)

  const atmosphereFolder = gui.addFolder('大气')
  atmosphereFolder
    .add(params, 'timeOfDay', 0, 24, 0.1)
    .name('时间（小时）')
    .onChange((value) => setAtmosphereTime(value))
  atmosphereFolder
    .add(params, 'dayOfYear', 1, daysInYear(ATMOSPHERE_YEAR), 1)
    .name('日期（第几天）')
    .onChange((value) => setAtmosphereDay(value))
  // Both controls show the moon as it is, so the phase moves with the date
  // while it follows it, and moving the phase by hand unticks the box.
  const moonParams = {
    get followDate() {
      return moonPhaseFollowsDate
    },
    set followDate(value: boolean) {
      setMoonPhase(value ? null : currentMoonPhase())
    },
    get phase() {
      return currentMoonPhase()
    },
    set phase(value: number) {
      setMoonPhase(value)
    }
  }
  atmosphereFolder.add(moonParams, 'followDate').name('月相跟随日期').listen()
  atmosphereFolder
    .add(moonParams, 'phase', 0, 1, 0.01)
    .name('月相（0.5 满月）')
    .decimals(2)
    .listen()
  atmosphereFolder
    .add(nightMode, 'value')
    .name('夜景模式（21 点）')
    .listen()
    .onChange((value: boolean) => {
      // The control has already flipped the flag; flip it back so the switch runs.
      nightMode.value = !value
      setNightMode(value)
    })
  atmosphereFolder
    .add(
      weatherKind,
      'value',
      Object.fromEntries(WEATHER_KINDS.map((item) => [item.label, item.id]))
    )
    .name('天气')
    .listen()
    .onChange((value: WeatherKind) => setWeather(value))
  atmosphereFolder
    .add(nightLighting, 'enabled')
    .name('夜间灯光')
    .onChange(() => applyNightLighting())
  atmosphereFolder
    .add(nightLighting, 'intensity', 0, 3, 0.05)
    .name('灯光亮度')
    .onChange(() => applyNightLighting())
  atmosphereFolder
    .add(params, 'sunGlare', 0, 3, 0.05)
    .name('太阳光晕')
    .onChange((value) => {
      if (sunGlare) sunGlare.glare.value = value
    })
  atmosphereFolder
    .add(params, 'backlight', 0, 3, 0.05)
    .name('逆光')
    .onChange((value) => {
      if (backlightVeil) backlightVeil.strength.value = value
      if (volumeCloud) volumeCloud.params.silverLining.value = value
    })

  const seasonUiLabels: Record<string, string> = {
    spring: '春',
    summer: '夏',
    autumn: '秋',
    winter: '冬'
  }
  const seasonFolder = gui.addFolder('季节 / 树叶')
  const seasonParams = {
    seasonLabel: seasonUiLabels[seasonCycle.season] ?? SEASON_LABELS[seasonCycle.season] ?? seasonCycle.season,
    amount: Number(seasonCycle.amount),
    linkToDay: linkSeasonToDay,
    autoCycle: seasonCycle.cycleSeconds > 0,
    cycleSeconds: Math.max(seasonCycle.cycleSeconds, 20)
  }
  seasonFolder
    .add(seasonParams, 'seasonLabel', SEASONS.map((id) => seasonUiLabels[id] ?? SEASON_LABELS[id] ?? id))
    .name('季节')
    .onChange((label: string) => {
      const id =
        (Object.entries(seasonUiLabels).find(([, text]) => text === label)?.[0] as SeasonId | undefined) ??
        (SEASONS.includes(label) ? (label as SeasonId) : Season.Summer)
      linkSeasonToDay = false
      seasonParams.linkToDay = false
      setTreeSeason(id, 2)
      seasonParams.seasonLabel = seasonUiLabels[id] ?? id
    })
  seasonFolder
    .add(seasonParams, 'amount', 0, 1, 0.01)
    .name('换色强度')
    .onChange((value: number) => {
      seasonCycle.amount = value
    })
  seasonFolder
    .add(seasonParams, 'linkToDay')
    .name('跟随日期')
    .onChange((value: boolean) => {
      linkSeasonToDay = value
      if (value) {
        syncTreeSeasonFromDayOfYear(atmosphereDayOfYear, 1.5)
        seasonParams.seasonLabel =
          seasonUiLabels[seasonCycle.season] ?? SEASON_LABELS[seasonCycle.season] ?? seasonCycle.season
      }
    })
  seasonFolder
    .add(seasonParams, 'autoCycle')
    .name('自动轮换')
    .onChange((value: boolean) => {
      seasonCycle.setCycleSeconds(value ? Math.max(seasonParams.cycleSeconds, 8) : 0)
    })
  seasonFolder
    .add(seasonParams, 'cycleSeconds', 8, 120, 1)
    .name('轮换秒数')
    .onChange((value: number) => {
      if (seasonParams.autoCycle) seasonCycle.setCycleSeconds(value)
    })

  if (lensFlareNode) {
    const flareFolder = gui.addFolder('炫光')
    flareFolder
      .add(params, 'lensFlareOn')
      .name('启用')
      .onChange((value) => {
        lensFlareEnabled = value
        rebuildPipelineOutput()
      })
    flareFolder
      .add(params, 'lensFlareStrength', 0, 3, 0.05)
      .name('强度')
      .onChange((value) => {
        lensFlareStrength = value
        applyLensFlareStrength(value)
      })
    flareFolder
      .add(params, 'lensFlareThreshold', 0.5, 50, 0.5)
      .name('亮度门槛')
      .onChange((value) => {
        if (lensFlareNode) lensFlareNode.thresholdNode.thresholdLevel.value = value
      })
  }

  const lightFolder = gui.addFolder('光照')
  lightFolder
    .add(params, 'sunIntensity', 0, 5, 0.05)
    .name('太阳强度')
    .onChange((value) => {
      sunIntensity = value
      applySunIntensity()
    })
  lightFolder
    .add(params, 'directSun')
    .name('直射阳光')
    .onChange((value) => {
      if (atmosphereLight) atmosphereLight.direct.value = value
    })
  lightFolder
    .add(params, 'castShadow')
    .name('阴影')
    .onChange((value) => {
      if (atmosphereLight) atmosphereLight.castShadow = value
      if (renderer) renderer.shadowMap.enabled = value
    })
  lightFolder
    .add(params, 'environmentIntensity', 0, 3, 0.01)
    .name('环境光强度')
    .onChange((value) => {
      if (scene) scene.environmentIntensity = value
    })
  lightFolder
    .add(params, 'exposure', 0.1, 12, 0.05)
    .name('曝光')
    .onChange((value) => {
      if (renderer) renderer.toneMappingExposure = value
    })

  if (colorGrade) {
    const grade = colorGrade
    const gradeFolder = gui.addFolder('调色')
    gradeFolder
      .add(params, 'gradeEnabled')
      .name('启用')
      .onChange((value) => {
        grade.params.enabled.value = value ? 1 : 0
      })
    gradeFolder
      .add(params, 'gradeSaturation', 0, 2, 0.01)
      .name('饱和度')
      .onChange((value) => {
        grade.params.saturation.value = value
      })
    gradeFolder
      .add(params, 'gradeVibrance', -1, 1, 0.01)
      .name('自然饱和')
      .onChange((value) => {
        grade.params.vibrance.value = value
      })
    gradeFolder
      .add(params, 'gradeContrast', 0.5, 1.8, 0.01)
      .name('对比度')
      .onChange((value) => {
        grade.params.contrast.value = value
      })
    gradeFolder
      .add(params, 'gradeGamma', 0.5, 2, 0.01)
      .name('伽马')
      .onChange((value) => {
        grade.params.gamma.value = value
      })
    gradeFolder
      .add(params, 'gradeHue', -180, 180, 1)
      .name('色相（度）')
      .onChange((value) => {
        grade.params.hue.value = THREE.MathUtils.degToRad(value)
      })
    gradeFolder
      .add(params, 'gradeTemperature', -1, 1, 0.01)
      .name('色温')
      .onChange((value) => {
        grade.params.temperature.value = value
      })
    gradeFolder
      .add(params, 'gradeTint', -1, 1, 0.01)
      .name('色调')
      .onChange((value) => {
        grade.params.tint.value = value
      })
  }

  if (volumeCloud) {
    const cloudFolder = gui.addFolder('体积云')
    cloudFolder
      .add(params, 'volumeVisible')
      .name('显示')
      .onChange((value) => {
        if (volumeCloud) volumeCloud.mesh.visible = value
      })
    cloudFolder
      .add(params, 'volumeCoverage', 0, 1, 0.01)
      .name('云量')
      .onChange((value) => {
        if (volumeCloud) volumeCloud.params.coverage.value = value
      })
    cloudFolder
      .add(params, 'volumeDensity', 0.005, 0.1, 0.005)
      .name('浓度')
      .onChange((value) => {
        if (volumeCloud) volumeCloud.params.density.value = value
      })
    cloudFolder
      .add(params, 'volumeDetail', 0, 1, 0.01)
      .name('细节')
      .onChange((value) => {
        if (volumeCloud) volumeCloud.params.detail.value = value
      })
    cloudFolder
      .add(params, 'volumeBrightness', 0, 3, 0.05)
      .name('亮度')
      .onChange((value) => {
        if (volumeCloud) volumeCloud.params.brightness.value = value
      })
  }

  if (water) {
    const waterFolder = gui.addFolder('水面')
    waterFolder
      .addColor(params, 'waterColor')
      .name('水色')
      .onChange((value) => {
        ;(water.params.color.value as THREE.Color).set(value)
      })
    waterFolder
      .add(params, 'flowSpeed', 0, 5, 0.1)
      .name('流速（米/秒）')
      .onChange((value) => {
        water.flowSpeed = value
      })
    waterFolder
      .add(params, 'showFlow')
      .name('显示流向')
      .onChange((value) => {
        water.showFlow = value
      })
    waterFolder
      .add(params, 'speedByWidth')
      .name('河宽控制流速')
      .onChange((value: boolean) => {
        water.speedByWidth = value
      })
    waterFolder
      .add(params, 'colorByWidth')
      .name('河宽控制颜色')
      .onChange((value: boolean) => {
        water.colorByWidth = value
      })
    waterFolder
      .add(params, 'showUv')
      .name('显示UV')
      .onChange((value) => {
        water.showUv = value
      })
    waterFolder
      .add(params, 'rippleStrength', 0, 2, 0.05)
      .name('波纹强度')
      .onChange((value) => {
        water.params.rippleStrength.value = value
      })
    waterFolder
      .add(params, 'rippleScale', 0.25, 4, 0.05)
      .name('波纹大小')
      .onChange((value) => {
        water.params.rippleScale.value = value
      })
    waterFolder
      .add(params, 'waterClarity', 0.2, 10, 0.1)
      .name('清澈度（米）')
      .onChange((value) => {
        water.params.clarity.value = value
      })
    waterFolder
      .add(waterLevel, 'rise', 0, Math.max(water.maxLevelRise, 1), 0.1)
      .name('水位上涨（米）')
      .listen()
      .onChange(() => {
        waterRiseGoal = null
        applyWaterRise()
      })
    waterFolder.add(waterLevel, 'speed', 0.2, 20, 0.1).name('上涨速度（米/秒）')
    waterFolder
      .add(waterDepthShown, 'value')
      .name('淹没区按水深分级')
      .listen()
      .onChange((value: boolean) => setWaterDepthShown(value))
    waterFolder.add({ play: playWaterRise }, 'play').name('播放水位上涨')
    waterFolder.add({ pause: pauseWaterRise }, 'pause').name('暂停上涨')
    waterFolder.add({ reset: resetWaterRise }, 'reset').name('水位复位')
    waterFolder
      .add(gaugeShown, 'value')
      .name('水位标尺')
      .listen()
      .onChange((value: boolean) => setGaugeShown(value))
  }

  if (roadHighlight) {
    const highlight = roadHighlight
    const roadParams = {
      get enabled() {
        return roadHighlightOn
      },
      set enabled(value: boolean) {
        setRoadHighlightOn(value)
      },
      coreColor: ROAD_CORE_COLOR,
      rimColor: ROAD_RIM_COLOR,
      intensity: ROAD_INTENSITY,
      speed: ROAD_SPEED,
      bloomStrength: Number(roadBloom?.strength.value ?? 0.32),
      bloomRadius: Number(roadBloom?.radius.value ?? 0.42)
    }
    const roadFolder = gui.addFolder('道路')
    roadFolder.add(roadParams, 'enabled').name('夜间高亮').listen()
    roadFolder.addColor(roadParams, 'coreColor').name('中线色').onChange((value: string) => {
      highlight.setCoreColor(value)
    })
    roadFolder.addColor(roadParams, 'rimColor').name('边缘色').onChange((value: string) => {
      highlight.setRimColor(value)
    })
    roadFolder
      .add(roadParams, 'intensity', 0, 2, 0.01)
      .name('强度')
      .onChange((value: number) => {
        highlight.setIntensity(value)
      })
    roadFolder
      .add(roadParams, 'speed', 0.05, 3, 0.01)
      .name('闪烁速度')
      .onChange((value: number) => {
        highlight.setSpeed(value)
      })
    roadFolder
      .add(roadParams, 'bloomStrength', 0, 2, 0.01)
      .name('光晕强度')
      .onChange((value: number) => {
        if (roadBloom) roadBloom.strength.value = value
      })
    roadFolder
      .add(roadParams, 'bloomRadius', 0, 1, 0.01)
      .name('光晕范围')
      .onChange((value: number) => {
        if (roadBloom) roadBloom.radius.value = value
      })
  }

  if (treeScatter) {
    const treeFolder = gui.addFolder('植被')
    const placed = {
      get drawn() {
        return treeScatter?.count ?? 0
      },
      get source() {
        return treeScatter?.sourceCount ?? 0
      },
      get spacing() {
        return treeScatter?.minSpacing ?? 0
      },
      get path() {
        return treePathLabel
      }
    }
    treeFolder.add(placed, 'drawn').name('实际绘制').listen().disable()
    treeFolder.add(placed, 'source').name('源点总数').listen().disable()
    treeFolder.add(placed, 'spacing').name('目标间距(m)').listen().disable()
    treeFolder.add(placed, 'path').name('绘制路径').listen().disable()
    const modeUi = {
      label: TREE_RENDER_MODE_LABELS[treeOptions.renderMode]
    }
    treeFolder
      .add(modeUi, 'label', Object.values(TREE_RENDER_MODE_LABELS))
      .name('渲染方案')
      .onChange((label: string) => {
        const mode = (
          Object.entries(TREE_RENDER_MODE_LABELS).find(([, text]) => text === label)?.[0] ??
          'gpuCull'
        ) as TreeRenderMode
        void switchTreeRenderMode(mode).then(() => {
          modeUi.label = TREE_RENDER_MODE_LABELS[treeOptions.renderMode]
        })
      })
    treeFolder
      .add(treeOptions, 'visible')
      .name('显示')
      .onChange((value: boolean) => {
        treeScatter?.setVisible(value)
      })
    treeFolder
      .addColor(treeOptions, 'leafColor')
      .name('叶色')
      .onChange((value: string) => {
        treeScatter?.setLeafColor(value)
      })
    treeFolder
      .addColor(treeOptions, 'barkColor')
      .name('树干色')
      .onChange((value: string) => {
        treeScatter?.setBarkColor(value)
      })
    treeFolder
      .add(treeOptions, 'scale', 0.2, 3, 0.01)
      .name('整体缩放')
      .onChange((value: number) => {
        treeScatter?.setScale(value)
      })
    treeFolder
      .add(treeOptions, 'windStrength', 0, 2, 0.01)
      .name('风力')
      .onChange((value: number) => {
        treeScatter?.setWindStrength(value)
      })
    treeFolder
      .add(treeOptions, 'windFrequency', 0, 2, 0.01)
      .name('风频')
      .onChange((value: number) => {
        treeScatter?.setWindFrequency(value)
      })
    treeFolder
      .add(treeOptions, 'castShadow')
      .name('投射阴影')
      .onChange((value: boolean) => {
        treeScatter?.setCastShadow(value)
      })
  }

  const toolsFolder = gui.addFolder('拾取 / 配置')
  toolsFolder
    .add(pickEnabled, 'value')
    .name('启用拾取')
    .onChange((value: boolean) => {
      pickEnabled.value = value
      if (!value) clearPickedInfo()
    })
  toolsFolder
    .add(cameraCollision, 'enabled')
    .name('相机地形碰撞')
    .onChange(() => applyCameraCollision())
  toolsFolder
    .add(cameraCollision, 'clearance', 1, 50, 0.5)
    .name('相机离地高度（米）')
    .onChange(() => applyCameraCollision())
  toolsFolder
    .add({ captureView: () => captureCurrentViewAsPreset() }, 'captureView')
    .name('获取当前视角')
  toolsFolder.add(capturedViewInfo, 'position').name('视角位置').listen().disable()
  toolsFolder.add(capturedViewInfo, 'target').name('视角目标').listen().disable()
  toolsFolder
    .add({ exportScene: () => exportSceneConfigFile() }, 'exportScene')
    .name('导出场景配置')
  toolsFolder
    .add({ importScene: () => void importSceneConfigFile() }, 'importScene')
    .name('导入场景配置')
  toolsFolder
    .add({ exportPatch: () => exportMaterialPatchPackage() }, 'exportPatch')
    .name('导出材质补丁包')
  toolsFolder
    .add({ importPatch: () => void importMaterialPatchPackage() }, 'importPatch')
    .name('导入材质补丁包')
  syncCapturedViewInfoFromPreset()

  if (dxTerrainGrade) {
    const dx = dxTerrainGrade
    const dxParams = {
      strength: Number(dx.params.strength.value),
      warmth: Number(dx.params.warmth.value),
      saturationBoost: Number(dx.params.saturationBoost.value),
      vibranceBoost: Number(dx.params.vibranceBoost.value),
      chalkCrush: Number(dx.params.chalkCrush.value),
      contrast: Number(dx.params.contrast.value),
      hueShift: Number(dx.params.hueShift.value)
    }
    const dxFolder = gui.addFolder('DX地形调色')
    dxFolder
      .add(dxParams, 'strength', 0, 1, 0.01)
      .name('强度')
      .onChange((value: number) => {
        dx.params.strength.value = value
      })
    dxFolder
      .add(dxParams, 'warmth', 0, 1, 0.01)
      .name('暖色')
      .onChange((value: number) => {
        dx.params.warmth.value = value
      })
    dxFolder
      .add(dxParams, 'saturationBoost', 0.5, 2.5, 0.01)
      .name('饱和度')
      .onChange((value: number) => {
        dx.params.saturationBoost.value = value
      })
    dxFolder
      .add(dxParams, 'vibranceBoost', -0.5, 1, 0.01)
      .name('自然饱和')
      .onChange((value: number) => {
        dx.params.vibranceBoost.value = value
      })
    dxFolder
      .add(dxParams, 'chalkCrush', 0, 1, 0.01)
      .name('去灰白')
      .onChange((value: number) => {
        dx.params.chalkCrush.value = value
      })
    dxFolder
      .add(dxParams, 'contrast', 0.7, 1.6, 0.01)
      .name('对比度')
      .onChange((value: number) => {
        dx.params.contrast.value = value
      })
    dxFolder
      .add(dxParams, 'hueShift', -0.2, 0.2, 0.005)
      .name('色相')
      .onChange((value: number) => {
        dx.params.hueShift.value = value
      })
  }

  if (modelGroup) {
    addModelMaterialFolder(gui, modelGroup)
  }

  debugGui = gui
  gui.show(showDebugUi.value)
}

/** Live PBR edits for materials brought in by the intervention pass. */
function addModelMaterialFolder(gui: GUI, root: THREE.Object3D) {
  // DX tiles have their own grade panel; keep this list for everything else.
  const materials = collectModelMaterials(root).filter(
    (material) => !/^M_MS_DX_/.test(material.name || '')
  )
  if (materials.length === 0) return

  const folder = gui.addFolder(`模型材质（${materials.length}）`)

  for (let i = 0; i < materials.length; i++) {
    const material = materials[i]
    const fields = readEditableMaterial(material)
    const label = fields.name === '(unnamed)' ? `材质 ${i + 1}` : fields.name
    const matFolder = folder.addFolder(label)

    matFolder
      .addColor(fields, 'color')
      .name('颜色')
      .onChange((value: string) => writeEditableMaterial(material, { color: value }))
    matFolder
      .add(fields, 'roughness', 0, 1, 0.01)
      .name('粗糙度')
      .onChange((value: number) => writeEditableMaterial(material, { roughness: value }))
    matFolder
      .add(fields, 'metalness', 0, 1, 0.01)
      .name('金属度')
      .onChange((value: number) => writeEditableMaterial(material, { metalness: value }))
    matFolder
      .addColor(fields, 'emissive')
      .name('自发光')
      .onChange((value: string) => writeEditableMaterial(material, { emissive: value }))
    matFolder
      .add(fields, 'emissiveIntensity', 0, 5, 0.01)
      .name('自发光强度')
      .onChange((value: number) => writeEditableMaterial(material, { emissiveIntensity: value }))
    matFolder
      .add(fields, 'opacity', 0, 1, 0.01)
      .name('不透明度')
      .onChange((value: number) => {
        writeEditableMaterial(material, {
          opacity: value,
          transparent: value < 0.999 || fields.transparent
        })
      })
    matFolder
      .add(fields, 'envMapIntensity', 0, 3, 0.01)
      .name('环境反射')
      .onChange((value: number) => writeEditableMaterial(material, { envMapIntensity: value }))
  }
}

function loadWaterNormalMaps() {
  if (waterNormalMap0 && waterNormalMap1) return
  const loader = new THREE.TextureLoader()
  waterNormalMap0 = loader.load('/textures/water/Water_1_M_Normal.jpg')
  waterNormalMap1 = loader.load('/textures/water/Water_2_M_Normal.jpg')
  for (const tex of [waterNormalMap0, waterNormalMap1]) {
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.RepeatWrapping
    // The water is mostly seen at a low angle.
    tex.anisotropy = 8
  }
}

function isWaterModelUrl(url: string): boolean {
  return /SM_MS_Shui\.glb(?:$|[?#])/i.test(url)
}

function loadModel(loader: GLTFLoader, url: string, signal: AbortSignal): Promise<THREE.Group> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('加载已取消', 'AbortError'))
    if (signal.aborted || disposed) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const basePath = new URL(url, window.location.href).href.replace(/[^/]*$/, '')

    void fetch(url, { signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
        return res.arrayBuffer()
      })
      .then((buffer) => {
        if (disposed || signal.aborted) {
          onAbort()
          return
        }
        loader.parse(
          buffer,
          basePath,
          (gltf) => {
            signal.removeEventListener('abort', onAbort)
            if (disposed || signal.aborted) {
              disposeObjectResources(gltf.scene)
              reject(new DOMException('加载已取消', 'AbortError'))
              return
            }
            resolve(gltf.scene)
          },
          (error) => {
            signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
      .catch((error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
  })
}

async function loadAllModels() {
  if (!scene || disposed) return

  loadingStage.value = '读取材质配置…'
  loadingProgress.value = 0.04
  progressText.value = '正在读取材质配置…'
  await loadDefaultMaterialConfig()
  if (disposed) return

  modelGroup = new THREE.Group()
  modelGroup.name = 'LoadedModels'
  scene.add(modelGroup)

  const urls = sortModelUrlsByPriority(modelUrls)
  const failures: string[] = []
  const loader = new GLTFLoader()
  if (dracoLoader) loader.setDRACOLoader(dracoLoader)
  if (ktx2Loader) loader.setKTX2Loader(ktx2Loader)
  loader.setMeshoptDecoder(MeshoptDecoder)
  const signal = abortController!.signal

  if (urls.length === 0) {
    progressText.value = '未在 public/models 下找到可加载的 .glb/.gltf 模型。'
    loadingStage.value = '未找到模型'
    loadingProgress.value = 1
    fogAllowed = true
    applyFogForView()
    sceneLoading.value = false
    return
  }

  progressiveSlots = []
  let finishedCount = 0

  const integrateModel = (model: THREE.Group, url: string) => {
    tagImportedModel(model, url)
    if (isWaterModelUrl(url) && waterNormalMap0 && waterNormalMap1 && !reservoirWater) {
      cloudMirror ??= createCloudMirror()
      reservoirWater = createReservoirWater({
        source: model,
        rippleMaps: [waterNormalMap0, waterNormalMap1],
        skyCover: cloudMirror.sample,
        renderOrder: WATER_RENDER_ORDER,
        reversedDepth: renderer?.reversedDepthBuffer === true,
        stencilBuffer: SCENE_PASS_STENCIL,
        rushStrips: { [SPILLWAY_WATER_NAME]: SPILLWAY_WATER_RUSH }
      })
      snapshotModelMaterials(model, url, modelNameFromUrl(url))
      bindCloudMirrorToWater()
    } else {
      setModelShadowFlags(model, url)
      interveneImportedModel(model, url)
      // Roads keep their wheel tracks clear when snow lies (before the first draw).
      if (/SM_DaoLu|SM_MS_DaBa/i.test(url)) attachRoadSnowTracks(model)
      if (/SM_MS_DaBa/i.test(url)) damModel = model
      if (/SM_MS_BT/i.test(url)) towerModel = model
      if (/SM_DaoLu/i.test(url)) {
        roadModel = model
        applyRoadTextureAnisotropy(model)
        roadHighlight?.dispose()
        roadHighlight = attachRoadHighlight(model)
        roadHighlight.setCoreColor(ROAD_CORE_COLOR)
        roadHighlight.setRimColor(ROAD_RIM_COLOR)
        roadHighlight.setIntensity(ROAD_INTENSITY)
        roadHighlight.setSpeed(ROAD_SPEED)
        roadHighlight.setEnabled(roadHighlightOn)
        applySunIntensity()
      }
      if (/SM_MS_BT/i.test(url)) {
        towerReveal?.dispose()
        towerReveal = attachTowerLayerReveal(model)
        installIntakeTowerApi()
        syncTowerUi()
      }
      if (/SM_MS_DaBa/i.test(url)) {
        applyDamRoadMarkingAnisotropy(model)
        model.traverse((obj) => {
          const mesh = obj as THREE.Mesh
          if (!(mesh as THREE.Mesh & { isMesh?: boolean }).isMesh) return
          if (!isDaBaRoadMesh(mesh) && !isRoadAsphaltMaterial(mesh)) return
          applyPolygonOffset(mesh.material, -2, -2)
        })
      }
    }
    modelGroup!.add(model)
    ensureSpillway()
    // Both need their final place in the scene, and either can load first.
    if (/SM_MS_DaBa/i.test(url)) {
      model.updateWorldMatrix(true, true)
      damBox = new THREE.Box3().setFromObject(model)
      bindDamToWater()
    } else if (isWaterModelUrl(url)) {
      bindDamToWater()
    }
  }

  /** Proxy terrain to replace with its full model (mesh + maps) once that loads. */
  const fullModelSwaps: Array<{ url: string; proxy: THREE.Object3D }> = []

  // First paint: heavy tiles use low-res textured previews; everything else loads full.
  loadingStage.value = '快速装载场景…'
  progressText.value = '正在并行装载模型（低清材质先出）…'
  await mapPool(urls, 4, async (url) => {
    if (disposed || signal.aborted) return
    const preview = proxyUrlForModel(url)
    // WXYX 大地形：proxy 先出图，稍后整体换成 89MB 高清模型（同一网格，84MB 高清贴图）。
    const fullSwap = swapToFullModel(url)
    const fetchUrl = preview ?? url
    const fileName = modelNameFromUrl(url)
    try {
      const model = await loadModel(loader, fetchUrl, signal)
      if (disposed || signal.aborted) {
        disposeObjectResources(model)
        return
      }
      integrateModel(model, url)
      void fadeInObject(model)
      if (preview && fullSwap) {
        fullModelSwaps.push({ url, proxy: model })
      } else if (preview) {
        progressiveSlots.push({
          url,
          object: model,
          needsUpgrade: true,
          hiRes: null,
          upgrading: false
        })
      }
    } catch (err) {
      if (signal.aborted || disposed) return
      console.error(`模型加载失败: ${fetchUrl}`, err)
      failures.push(url)
    } finally {
      finishedCount += 1
      loadingProgress.value = 0.08 + (finishedCount / urls.length) * 0.72
      loadingStage.value = `装载地形 ${finishedCount}/${urls.length}`
      progressText.value = `已装载 ${finishedCount}/${urls.length}：${fileName}${preview ? '（低清）' : ''}`
    }
  })

  failedModels.value = failures

  if (!disposed && !signal.aborted) {
    // 正射 colorNode 当前会把 WXYX 渲成半透明幽灵，先关闭贴地，保证大地形可见。
    // 模块仍按 crsConfig（X=东，Z=-北）实现，修好着色后再打开。
    orthoDrape?.dispose()
    orthoDrape = null
    // Before the trees are placed: only the ground is in the scene.
    await prepareTerrainCollision()
    await prepareReservoirFlood()
    buildNightLamps()
    loadingStage.value = '布置植被…'
    loadingProgress.value = 0.84
    progressText.value = '正在按点位布置植被…'
    await setupTreeScatter()
    setupModelPicking()
    if (loadedSceneConfig) applySceneConfig(loadedSceneConfig)
    setupDebugPanel()

    loadingStage.value = '穿过云层…'
    loadingProgress.value = 0.92
    progressText.value = '低清场景已就绪，正在穿过云层…'
    sceneLoading.value = false
    await new Promise((r) => setTimeout(r, 420))
    if (disposed) return
    await flyThroughCloudsToPreset()
    if (disposed) return

    loadingProgress.value = 1
    loadingStage.value = '就绪'

    const treeCount = treeScatter?.count ?? 0
    const notes: string[] = []
    if (materialConfigFileUrl) notes.push(`材质配置 ${materialConfigFileRules.length} 条`)
    if (loadedSceneConfigUrl) notes.push('场景配置')
    const configNote = notes.length ? `，已应用${notes.join(' / ')}` : ''
    const upgradeCount = progressiveSlots.length
    if (failures.length > 0) {
      progressText.value = `加载完成：成功 ${urls.length - failures.length}/${urls.length}，失败 ${failures.length} 个，已布置 ${treeCount} 棵树${configNote}。`
    } else if (upgradeCount > 0) {
      progressText.value = `场景已就绪（低清材质），靠近后自动切换高清…${configNote}`
    } else {
      progressText.value = `加载完成：共 ${urls.length} 个模型，已布置 ${treeCount} 棵树${configNote}。`
    }

    // Full-detail terrain: load in the background, give it the same material
    // rules, then drop the proxy. Each part takes over from the proxy's part in
    // one frame, so there is no gap.
    for (const swap of fullModelSwaps) {
      void (async () => {
        try {
          const full = await loadModel(loader, swap.url, signal)
          // Its maps reach the GPU over many frames; the proxy stays up meanwhile.
          if (!disposed && !signal.aborted) await hdTextureUploader?.upload(collectModelTextures(full))
          if (disposed || signal.aborted) {
            disposeObjectResources(full)
            return
          }
          integrateModel(full, swap.url)
          // A part per frame: the first draw of each uploads its geometry and
          // sets up its material, too much for all of them in one frame.
          const parts = pairModelParts(full, swap.proxy)?.filter((part) => part.fresh.visible)
          if (parts) {
            for (const part of parts) part.fresh.visible = false
            for (const part of parts) {
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
              if (disposed || signal.aborted) return
              part.fresh.visible = true
              for (const mesh of part.stale) mesh.visible = false
            }
          }
          swap.proxy.removeFromParent()
          disposeObjectResources(swap.proxy)
          console.info(`高清地形网格已替换：${modelNameFromUrl(swap.url)}`)
        } catch (err) {
          if (signal.aborted || disposed) return
          console.error(`高清地形加载失败，继续使用代理模型: ${swap.url}`, err)
        }
      })()
    }

    // Prefetch hi-res in the background; promoteHiResIfNeeded() swaps when zoomed in.
    if (progressiveSlots.length > 0) {
      void mapPool(progressiveSlots, 2, async (slot) => {
        if (disposed || signal.aborted) return
        try {
          const full = await loadModel(loader, slot.url, signal)
          if (disposed || signal.aborted) {
            disposeObjectResources(full)
            return
          }
          slot.hiRes = full
          promoteHiResIfNeeded()
        } catch (err) {
          if (signal.aborted || disposed) return
          console.error(`高清预取失败: ${slot.url}`, err)
          slot.needsUpgrade = false
        }
      })
    }
  } else {
    sceneLoading.value = false
  }
}

async function initScene() {
  if (!containerRef.value) return

  if (!isWebGPUSupported()) {
    errorMessage.value =
      '当前浏览器不支持 WebGPU，无法渲染 3D 场景。请使用支持 WebGPU 的新版浏览器（如 Chrome/Edge）并开启相关支持后重试。'
    loading.value = false
    return
  }

  try {
    // Reversed depth (32-bit float, about 1-2 mm at 10-20 km) instead of a
    // logarithmic buffer: log depth writes fragment depth in every material,
    // which switches off early depth rejection, so hidden terrain and leaf
    // layers were fully shaded. Dev-only overrides: ?aa=msaa, ?depth=log|linear.
    const devQuery = import.meta.env.DEV ? new URLSearchParams(window.location.search) : null
    const depthMode = devQuery?.get('depth') ?? 'reversed'
    fogByNodeSwap = devQuery?.get('fogSwitch') === 'node'
    useMsaa = devQuery?.get('aa') === 'msaa'
    renderer = new THREE.WebGPURenderer({
      antialias: useMsaa,
      // GPU time per pass, for profiling: read with renderer.resolveTimestampsAsync().
      trackTimestamp: devQuery?.get('gpuTime') === '1',
      logarithmicDepthBuffer: depthMode === 'log',
      reversedDepthBuffer: depthMode === 'reversed'
    })
    await renderer.init() // WebGPU 必须先异步初始化后才能渲染
    // The component can be taken down while the renderer starts up; `renderer` is gone then.
    if (disposed) return
    // Dev-only ?hdUpload=direct: upload on first draw as before, to compare the stall.
    if (devQuery?.get('hdUpload') !== 'direct') hdTextureUploader = createPacedTextureUploader(renderer)

    standardPipeline = renderer.drawingPipeline
    allowMeshletsWithLogarithmicDepth()
    ensureMeshletPipeline()
    applyDrawingPipelineForTreeMode(treeOptions.renderMode)

    dracoLoader = new DRACOLoader()
    dracoLoader.setDecoderPath('/draco/')

    ktx2Loader = new KTX2Loader()
    ktx2Loader.setTranscoderPath('/basis/').detectSupport(renderer)
    setDamKtx2Loader(ktx2Loader)

    const { clientWidth, clientHeight } = containerRef.value
    // `?dpr=` (dev) fixes the pixel ratio; otherwise it follows the frame rate.
    const fixedPixelRatio = Number(devQuery?.get('dpr') ?? 0)
    adaptiveResolution =
      fixedPixelRatio > 0 ? null : createAdaptiveResolution(Math.min(window.devicePixelRatio, 2))
    renderer.setPixelRatio(adaptiveResolution?.ratio ?? fixedPixelRatio)
    renderer.setSize(clientWidth, clientHeight, false)
    renderer.setClearColor(0x111318, 1)
    renderer.toneMapping = ACESFilmicToneMapping
    renderer.toneMappingExposure = SCENE_EXPOSURE
    renderer.shadowMap.enabled = false
    containerRef.value.appendChild(renderer.domElement)

    scene = new THREE.Scene()

    camera = new THREE.PerspectiveCamera(50, clientWidth / clientHeight || 1, 10, 100000)
    controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08

    setupAtmosphere()

    // Stencil buffer on the scene pass: the FE section cut closes the solid with
    // a stencil-capped cut plane. With reversed depth three picks the
    // depth32float-stencil8 format, keeping the 32-bit depth precision.
    scenePass = pass(scene, camera, { stencilBuffer: SCENE_PASS_STENCIL })
    // Road highlight writes `roadGlow`. Bloom that target only, so the sunlit
    // terrain and the dam do not grow a halo. The sun still uses lens flare.
    // `diffuseColor` is the surface colour, for the lamp light added after dark.
    const roadMrt = mrt({
      output,
      roadGlow: vec4(0, 0, 0, 1),
      diffuseColor
    })
    roadMrt.setBlendMode('roadGlow', new THREE.BlendMode(THREE.AdditiveBlending))
    // Without a blend mode a see-through object would replace what is under it.
    roadMrt.setBlendMode('diffuseColor', new THREE.BlendMode(THREE.NormalBlending))
    scenePass.setMRT(roadMrt)
    roadBloom = bloom(scenePass.getTextureNode('roadGlow'), 0.1, 0.22, 0.04)
    roadBloom.smoothWidth.value = 0.08
    // Warm white core falling off to soft amber, not lava red.
    const roadBloomTints: Array<[number, number, number]> = [
      [1, 0.96, 0.82],
      [1, 0.86, 0.6],
      [1, 0.74, 0.45],
      [0.9, 0.6, 0.35],
      [0.6, 0.4, 0.25]
    ]
    roadBloomTints.forEach((rgb, index) => {
      roadBloom?.bloomTintColors[index]?.set(rgb[0], rgb[1], rgb[2])
    })
    // Aerial perspective: transmittance + in-scattering from the same atmosphere
    // LUTs as the sky, so distant ridges fade into a matching blue haze (UE's
    // SkyAtmosphere aerial perspective). Sky pixels keep the background and the
    // volumetric clouds that were already drawn there.
    nightLights = createNightLights()
    scene.add(nightLights.object)
    weather = createWeather({ reversedDepth: renderer.reversedDepthBuffer === true })
    weather.kind = weatherKind.value
    weather.settle()
    scene.add(weather.object)
    aerialNode = aerialPerspective(
      weather.applySurface(
        nightLights.apply(
          scenePass.getTextureNode('output'),
          scenePass.getTextureNode('depth'),
          scenePass.getTextureNode('diffuseColor')
        ),
        scenePass.getTextureNode('depth'),
        scenePass.getTextureNode('diffuseColor'),
        nightLights
      ) as never,
      scenePass.getTextureNode('depth') as never
    )
    aerialNode.skyNode = null
    aerialNode.correctGeometricError = false
    // Wide, low bloom for an HDR camera feel. Threshold is in scene luminance
    // (before the exposure of 5), so only clouds, glints and bright concrete feed it.
    // The clouds are ray-marched at half resolution in a pass of their own and
    // blended in here. That needs a depth texture that can be sampled as plain
    // perspective depth; otherwise they stay in the scene pass (layer 2).
    const cloudScale = Number(devQuery?.get('cloud') ?? 0.5)
    if (!useMsaa && renderer.logarithmicDepthBuffer !== true && cloudScale > 0 && cloudScale < 1) {
      cloudScreen = createCloudScreenPass({
        scenePass,
        camera,
        scale: cloudScale,
        reversedDepth: renderer.reversedDepthBuffer === true,
        temporal: devQuery?.get('cloudTaa') !== '0'
      })
      hazedNode = cloudScreen.apply(aerialNode)
      if (volumeCloud) {
        camera.layers.disable(VOLUME_CLOUD_LAYER)
        cloudScreen.setClouds(volumeCloud)
      }
    } else {
      hazedNode = aerialNode
    }
    // Mist goes over everything, the sky and the clouds included.
    hazedNode = weather.applyMist(hazedNode, scenePass.getTextureNode('depth'))
    sceneBloom = bloom(hazedNode as never, SCENE_BLOOM_STRENGTH, 0.65, SCENE_BLOOM_THRESHOLD)
    sceneBloom.smoothWidth.value = 0.15
    // Ghosts, halo, bloom and spikes around the sun and other bright spots.
    lensFlareNode = lensFlare(hazedNode as never)
    applyLensFlareStrength(lensFlareStrength)
    colorGrade = createColorGrade()
    renderPipeline = new THREE.RenderPipeline(renderer)
    rebuildPipelineOutput()
    if (import.meta.env.DEV) {
      // Dev-only handle for A/B checks of the look from the console.
      ;(window as unknown as Record<string, unknown>).__look = {
        get renderer() { return renderer },
        get aerial() { return aerialNode },
        get bloom() { return sceneBloom },
        get grade() { return colorGrade },
        get light() { return atmosphereLight },
        get fog() { return heightFog },
        get dx() { return dxTerrainGrade },
        get treeShade() { return treeShadeMask },
        get trees() { return treeScatter },
        get cloud() { return volumeCloud },
        get water() { return reservoirWater },
        get collision() { return terrainCollision },
        get night() { return nightLights },
        setNight: (value: boolean) => setNightMode(value),
        setSpill: (value: boolean, immediate = false) => setSpillwayOpen(value, immediate),
        get spillway() { return spillway },
        get gauge() { return waterGauge },
        get downstream() { return downstreamFlood },
        get storage() { return floodStorageTable((reservoirPool?.maxRise ?? 0) + 8) },
        get weather() { return weather },
        get hdUpload() {
          return {
            pending: hdTextureUploader?.pending ?? 0,
            slotsLeft: progressiveSlots.filter((slot) => slot.needsUpgrade || slot.upgrading).length
          }
        },
        setWeather: (kind: WeatherKind, immediate = false) => setWeather(kind, immediate),
        THREE,
        TSL,
        LEAF_SHEEN,
        applySunIntensity,
        get scene() { return scene },
        get dam() { return damModel },
        get damFe() { return damFeLayer },
        get pipeline() { return renderPipeline },
        get scenePass() { return scenePass },
        get camera() { return camera },
        get controls() { return controls },
        setAerial(on: boolean) {
          aerialNode = on ? aerialNode ?? null : null
          rebuildPipelineOutput()
        },
        setTime: (h: number) => setAtmosphereTime(h),
        setDay: (day: number) => setAtmosphereDay(day),
        setMoonPhase: (phase: number | null) => setMoonPhase(phase),
        get time() {
          const context = atmosphereContext
          let sunElevationDeg: number | null = null
          let sunAzimuthDeg: number | null = null
          if (context) {
            const sun = (context.sunDirectionECEF.value as THREE.Vector3).clone()
            sun.transformDirection(
              worldFromECEF.copy(context.matrixWorldToECEF.value as THREE.Matrix4).invert()
            )
            sunElevationDeg = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(sun.y, -1, 1)))
            sunAzimuthDeg = THREE.MathUtils.radToDeg(Math.atan2(sun.z, sun.x))
          }
          return {
            hour: atmosphereTimeOfDay,
            dayOfYear: atmosphereDayOfYear,
            year: ATMOSPHERE_YEAR,
            date: atmosphereDate.toISOString(),
            sunElevationDeg,
            sunAzimuthDeg,
            lightIntensity: atmosphereLight?.intensity ?? null,
            exposure: renderer?.toneMappingExposure ?? null
          }
        },
        ui: sceneUi,
        uiView,
        get moon() {
          return {
            phase: currentMoonPhase(),
            followsDate: moonPhaseFollowsDate,
            shine: moonShine(currentMoonPhase()),
            direction: (weatherState.moonDirection.value as THREE.Vector3).clone()
          }
        },
        setSeason: (id: string) => setTreeSeason(id, 0),
        rebuild: () => rebuildPipelineOutput()
      }
    }

    // Scene config may override intro / lighting before the first frame.
    loadingStage.value = '读取场景配置…'
    progressText.value = '正在读取场景配置…'
    await loadDefaultSceneConfig()
    if (disposed) return
    if (loadedSceneConfig) applySceneConfig(loadedSceneConfig)

    // Sky first: park above the cloud deck so the later dive has somewhere to fall from.
    // Keep fog off until the pierce-in finishes — otherwise the dive is a grey soup.
    applyCameraView(INTRO_VIEW)
    fogAllowed = false
    clearSceneFog()

    resizeHandler = onResize
    window.addEventListener('resize', resizeHandler)

    const animate = () => {
      animationId = requestAnimationFrame(animate)
      try {
        controls?.update()
        updateAtmosphereLightShadow()
        if (renderer && scene && camera) {
          const now = performance.now()
          if (frameLastTime === 0) frameLastTime = now
          const dt = Math.min((now - frameLastTime) / 1000, 0.1)
          const nextPixelRatio = adaptiveResolution?.sample(now - frameLastTime, now) ?? null
          if (nextPixelRatio !== null) renderer.setPixelRatio(nextPixelRatio)
          frameLastTime = now
          // Keep flight ticking even if a later render pass throws.
          updateCameraFlight(dt)
          keepCameraAboveGround()
          nightLights?.update(camera)
          promoteHiResIfNeeded()
          hdTextureUploader?.update()
          if (reservoirWater) reservoirWater.update(dt)
          updateRouting(dt)
          updateWaterRise(dt)
          updateDamFeTimeSeries(dt)
          updateDownstreamFlood(dt)
          waterGauge?.update(camera, renderer.domElement.clientHeight)
          if (volumeCloud) volumeCloud.update(dt, camera.position.y)
          if (cloudScreen) cloudScreen.update()
          if (backlightVeil) backlightVeil.update(camera, dt)
          if (treeScatter) treeScatter.update(camera, now / 1000)
          if (weather) {
            weather.update(
              dt,
              camera,
              Number(heightFog?.params.daylight.value ?? 1),
              renderer.domElement.clientHeight
            )
            applyWeatherToScene()
          }
          if (spillway) {
            const daylight = Number(heightFog?.params.daylight.value ?? 1)
            spillwayLight
              .copy(SPILLWAY_NIGHT_LIGHT)
              .lerp(SPILLWAY_DAY_LIGHT, daylight)
              .multiplyScalar(THREE.MathUtils.lerp(SPILLWAY_OVERCAST_LIGHT, 1, weatherSun))
            spillway.setLight(spillwayLight)
            spillway.setGlow(
              spillwayLight
                .copy(SPILLWAY_NIGHT_GLOW)
                .multiplyScalar(
                  Number(weatherState.night.value) * (1 - 0.55 * Number(weatherState.skyMist.value))
                )
            )
            updateSpillwayHydraulics(dt)
            spillway.update(dt, camera, renderer.domElement.clientHeight)
          }
          if (dxTerrainGrade) {
            // Tree shadows on the ground fade with the sun under cloud.
            dxTerrainGrade.treeShade.strength.value =
              treeShadeMask && treeScatter?.group.visible
                ? TREE_SHADE_STRENGTH * (0.2 + 0.8 * weatherSun)
                : 0
          }
          if (camera && controls && renderer.domElement) {
            roadHighlight?.update(now / 1000, {
              distance: camera.position.distanceTo(controls.target),
              fovDeg: camera.fov,
              heightPx: renderer.domElement.clientHeight
            })
          }
          towerReveal?.update(dt)
          if (towerReveal) syncTowerUi()
          updateTreeSeason(now / 1000)
          if (cloudMirror) cloudMirror.update(renderer, camera, waterHeight)
          orthoDrape?.update(camera)
          if (renderPipeline) renderPipeline.render()
          else renderer.render(scene, camera)
          updateStats(now)
        }
      } catch (err) {
        console.error('渲染循环异常', err)
      }
    }
    animate()

    // Sky is drawing; keep the soft scene loader until the pierce-in finishes.
    loading.value = false
    sceneLoading.value = true
    loadingStage.value = '铺陈云层…'
    loadingProgress.value = 0.02
    progressText.value = '环境已就绪，正在布置云层…'
    loadWaterNormalMaps()
    abortController = new AbortController()

    await setupVolumeCloudLayer()
    if (disposed) return
    setupBacklightVeil()
    if (loadedSceneConfig) applySceneConfig(loadedSceneConfig)
    loadingStage.value = '预热大坝贴图…'
    progressText.value = '正在预加载大坝 KTX2 贴图…'
    await preloadDamTextures()
    if (disposed) return
    loadingStage.value = '装载模型…'
    progressText.value = '正在加载模型…'
    await loadAllModels()
  } catch (err) {
    console.error(err)
    errorMessage.value =
      'WebGPU 初始化或模型加载流程启动失败。请确认浏览器已启用 WebGPU 且显卡驱动正常，然后刷新页面重试。'
    loading.value = false
    sceneLoading.value = false
  }
}

onMounted(() => {
  window.addEventListener('keydown', onDebugUiKey)
  installIntakeTowerApi()
  void initScene()
})

onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('keydown', onDebugUiKey)
  fogAllowed = false
  abortController?.abort()
  if (cameraFlight) {
    cameraFlight.resolve()
    cameraFlight = null
  }
  if (animationId) cancelAnimationFrame(animationId)
  if (resizeHandler) window.removeEventListener('resize', resizeHandler)

  controls?.dispose()

  if (ground) {
    scene?.remove(ground)
    disposeObjectResources(ground)
  }

  if (spillway) {
    spillway.dispose()
    spillway = null
    spillwayOpen.value = false
    spillwayOpeningPct.value = 0
  }
  waterGauge?.dispose()
  waterGauge = null
  floodRouting = null
  storageCurve = null
  routingRunning.value = false
  downstreamFlood?.dispose()
  downstreamFlood = null
  downstreamShown.value = false
  damFeLoadToken += 1
  damFeAbort?.abort()
  damFeAbort = null
  cancelDamFeTimeSeriesLoad()
  releaseDamFeTimeSeriesWater()
  damFeTimeSeries = null
  damFeTimeSeriesMeta = null
  if (damFeLayer) {
    scene?.remove(damFeLayer.group)
    damFeLayer.dispose()
    damFeLayer = null
  }
  if (reservoirWater) {
    reservoirWater.dispose()
    reservoirWater = null
    damBox = null
    reservoirPool = null
    terrainCollision = null
    nightLights?.dispose()
    nightLights = null
    weather?.dispose()
    weather = null
    weatherBase = {}
    weatherTouched = false
    weatherSun = 1
    nightSky = null
    nightFill = null
    moonLight = null
    roadModel = null
    damModel = null
    towerModel = null
    waterRiseGoal = null
  }
  if (cloudMirror) {
    cloudMirror.dispose()
    cloudMirror = null
  }
  if (volumeCloud) {
    scene?.remove(volumeCloud.mesh)
    volumeCloud.dispose()
    volumeCloud = null
  }
  if (cloudScreen) {
    cloudScreen.dispose()
    cloudScreen = null
  }
  if (backlightVeil) {
    scene?.remove(backlightVeil.object)
    backlightVeil.dispose()
    backlightVeil = null
  }
  frameLastTime = 0
  disposeTreeScatter()
  roadHighlight?.dispose()
  roadHighlight = null
  towerReveal?.dispose()
  towerReveal = null
  towerLayerCount.value = 0
  delete window.intakeTower
  cachedTreePlacements = null
  meshletPipeline = null
  standardPipeline = null
  for (const slot of progressiveSlots) {
    if (slot.hiRes) disposeObjectResources(slot.hiRes)
  }
  progressiveSlots = []
  hdTextureUploader?.dispose()
  hdTextureUploader = null
  materialIntervention = null
  clearTreeShade()
  dxTerrainGrade = null
  materialConfigFileRules = []
  materialConfigFileUrl = null
  loadedSceneConfig = null
  loadedSceneConfigUrl = null
  teardownModelPicking()
  if (debugGui) {
    debugGui.destroy()
    debugGui = null
  }
  lensFlareNode?.dispose()
  lensFlareNode = null
  roadBloom?.dispose()
  roadBloom = null
  scenePass?.dispose()
  renderPipeline?.dispose()
  scenePass = null
  renderPipeline = null
  colorGrade = null
  heightFog = null
  aerialNode = null
  hazedNode = null
  sceneBloom = null
  if (orthoDrape) {
    orthoDrape.dispose()
    orthoDrape = null
  }
  if (modelGroup) {
    disposeObjectResources(modelGroup)
    scene?.remove(modelGroup)
  }
  waterNormalMap0?.dispose()
  waterNormalMap1?.dispose()
  waterNormalMap0 = null
  waterNormalMap1 = null

  if (atmosphereLight) {
    scene?.remove(atmosphereLight)
    atmosphereLight.target.parent?.remove(atmosphereLight.target)
    atmosphereLight.dispose()
    atmosphereLight = null
  }

  if (atmosphereEnvironment) {
    atmosphereEnvironment.dispose()
    atmosphereEnvironment = null
  }
  atmosphereBackground?.dispose?.()
  atmosphereBackground = null
  sunGlare = null
  atmosphereContext?.dispose()
  atmosphereContext = null

  if (scene) {
    ;(scene as THREE.Scene & { backgroundNode?: unknown }).backgroundNode = null
    ;(scene as THREE.Scene & { environmentNode?: unknown }).environmentNode = null
    scene.environment = null
    scene.fog = null
    disposeObjectResources(scene)
  }

  dracoLoader?.dispose()
  setDamKtx2Loader(null)
  ktx2Loader?.dispose()

  if (renderer) {
    renderer.dispose()
    if (renderer.domElement.parentElement) {
      renderer.domElement.parentElement.removeChild(renderer.domElement)
    }
  }

  renderer = null
  scene = null
  camera = null
  controls = null
  modelGroup = null
  ground = null
  atmosphereContext = null
  atmosphereLight = null
  atmosphereBackground = null
  atmosphereEnvironment = null
  resizeHandler = null
  abortController = null
  dracoLoader = null
  ktx2Loader = null
  statsLastTime = 0
  statsAccumMs = 0
  statsFrames = 0
  statsLastPublish = 0
})
</script>

<template>
  <div ref="containerRef" class="scene-root">
    <div v-if="loading && !errorMessage" class="boot-overlay">
      <div class="boot-mark"></div>
      <p>正在初始化 WebGPU…</p>
    </div>

    <Transition name="mist">
      <div v-if="sceneLoading && !errorMessage && !loading" class="scene-loader" aria-live="polite">
        <div class="scene-loader__veil"></div>
        <div class="scene-loader__grain"></div>
        <div class="scene-loader__content">
          <p class="scene-loader__eyebrow">米市水库</p>
          <h1 class="scene-loader__title">三维场景模拟</h1>
          <p class="scene-loader__stage">{{ loadingStage }}</p>
          <div class="scene-loader__track" aria-hidden="true">
            <div class="scene-loader__fill" :style="{ width: `${Math.round(loadingProgress * 100)}%` }"></div>
          </div>
          <p class="scene-loader__percent">{{ Math.round(loadingProgress * 100) }}%</p>
        </div>
      </div>
    </Transition>

    <div v-if="errorMessage" class="overlay error">{{ errorMessage }}</div>
    <SceneHud v-if="!loading && !errorMessage" :ui="sceneUi" />
    <div v-if="showDebugUi && !loading && !errorMessage && !sceneLoading && !introFlying" class="status-panel">
      <div class="status-text">{{ progressText }}</div>
      <div v-if="failedModels.length" class="status-error">
        <div>以下模型加载失败（已跳过，其余模型继续加载）：</div>
        <ul>
          <li v-for="url in failedModels" :key="url">{{ url }}</li>
        </ul>
      </div>
    </div>
    <div v-if="showDebugUi && !loading && !errorMessage && !sceneLoading && !introFlying" class="stats-panel">
      <div class="stats-row"><span>帧率</span><span>{{ statsFps }} FPS</span></div>
      <div class="stats-row"><span>帧时间</span><span>{{ statsFrameMs }} ms</span></div>
      <div class="stats-row"><span>三角面</span><span>{{ statsTriangles }}</span></div>
      <div class="stats-row"><span>绘制次数</span><span>{{ statsDrawCalls }}</span></div>
      <div class="stats-row"><span>几何体数量</span><span>{{ statsGeometries }}</span></div>
      <div class="stats-row"><span>贴图数量</span><span>{{ statsTextures }}</span></div>
      <div class="stats-row"><span>显存占用（估算）</span><span>{{ statsVram }}</span></div>
      <div class="stats-row"><span>植被</span><span>{{ statsTrees }}</span></div>
    </div>
    <div v-if="showDebugUi && !loading && !errorMessage && !sceneLoading && !introFlying && pickedModelName" class="pick-panel">
      <div class="pick-title">已拾取</div>
      <div class="pick-row"><span>模型</span><span>{{ pickedModelName }}</span></div>
      <div class="pick-row"><span>网格</span><span>{{ pickedMeshName }}</span></div>
      <div class="pick-row"><span>材质</span><span>{{ pickedMaterialName }}</span></div>
    </div>
  </div>
</template>

<style scoped>
@import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Noto+Sans+SC:wght@300;400;500&display=swap');

.scene-root {
  position: relative;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  --mist: #d7e6ef;
  --ink: #102029;
  --lake: #2f6f7e;
  --foam: #f3f7f4;
}

.scene-root :deep(canvas) {
  display: block;
  width: 100%;
  height: 100%;
}

.boot-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: grid;
  place-content: center;
  gap: 18px;
  background:
    radial-gradient(ellipse 80% 60% at 50% 40%, #1c3a45 0%, #0b151a 70%);
  color: var(--foam);
  font-family: 'Noto Sans SC', sans-serif;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  font-size: 12px;
}

.boot-mark {
  width: 42px;
  height: 42px;
  margin: 0 auto;
  border: 1px solid rgba(243, 247, 244, 0.35);
  border-radius: 50%;
  border-top-color: #7eb6c4;
  animation: spin 0.9s linear infinite;
}

.scene-loader {
  position: absolute;
  inset: 0;
  z-index: 25;
  display: grid;
  place-items: end stretch;
  pointer-events: none;
}

.scene-loader__veil {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(180deg, rgba(8, 18, 24, 0.15) 0%, rgba(8, 18, 24, 0.08) 35%, rgba(8, 18, 24, 0.55) 100%),
    radial-gradient(ellipse 90% 50% at 50% 100%, rgba(47, 111, 126, 0.35), transparent 70%);
}

.scene-loader__grain {
  position: absolute;
  inset: 0;
  opacity: 0.12;
  background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.55'/%3E%3C/svg%3E");
  mix-blend-mode: soft-light;
}

.scene-loader__content {
  position: relative;
  z-index: 1;
  width: min(420px, calc(100vw - 48px));
  margin: 0 auto 48px;
  padding: 28px 28px 24px;
  border: 1px solid rgba(243, 247, 244, 0.18);
  background: rgba(10, 22, 28, 0.42);
  backdrop-filter: blur(14px);
  color: var(--foam);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.28);
}

.scene-loader__eyebrow {
  margin: 0 0 8px;
  font-family: 'Noto Sans SC', sans-serif;
  font-size: 11px;
  font-weight: 400;
  letter-spacing: 0.42em;
  text-indent: 0.42em;
  text-transform: uppercase;
  color: rgba(243, 247, 244, 0.62);
}

.scene-loader__title {
  margin: 0 0 18px;
  font-family: 'Cormorant Garamond', 'Noto Sans SC', serif;
  font-size: clamp(34px, 5vw, 46px);
  font-weight: 500;
  letter-spacing: 0.12em;
  line-height: 1;
}

.scene-loader__stage {
  margin: 0 0 16px;
  min-height: 1.4em;
  font-family: 'Noto Sans SC', sans-serif;
  font-size: 13px;
  font-weight: 300;
  letter-spacing: 0.08em;
  color: rgba(243, 247, 244, 0.82);
}

.scene-loader__track {
  position: relative;
  height: 2px;
  background: rgba(243, 247, 244, 0.16);
  overflow: hidden;
}

.scene-loader__fill {
  position: relative;
  height: 100%;
  width: 0;
  background: linear-gradient(90deg, #5f97a5, #d7ebe6 70%, #f5faf8);
  transition: width 0.35s ease;
  box-shadow: 0 0 16px rgba(126, 182, 196, 0.55);
}

.scene-loader__fill::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.55), transparent);
  transform: translateX(-120%);
  animation: shimmer 1.6s ease-in-out infinite;
}

.scene-loader__percent {
  margin: 10px 0 0;
  font-family: 'Noto Sans SC', sans-serif;
  font-size: 11px;
  letter-spacing: 0.28em;
  color: rgba(243, 247, 244, 0.55);
}

.mist-enter-active,
.mist-leave-active {
  transition: opacity 1.1s ease, transform 1.1s ease;
}

.mist-enter-from,
.mist-leave-to {
  opacity: 0;
  transform: translateY(18px);
}

.mist-leave-active .scene-loader__veil {
  transition: opacity 1.1s ease;
  opacity: 0;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes shimmer {
  to {
    transform: translateX(120%);
  }
}

.overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  text-align: center;
  background: rgba(17, 19, 24, 0.9);
  color: #f5f7fa;
  font-size: 16px;
  line-height: 1.6;
  z-index: 10;
}

.overlay.error {
  color: #ffd7d7;
  z-index: 40;
}

.status-panel {
  position: absolute;
  left: 16px;
  bottom: 212px;
  max-width: min(420px, calc(100vw - 32px));
  padding: 12px 14px;
  border-radius: 8px;
  background: rgba(17, 19, 24, 0.72);
  color: #f5f7fa;
  font-size: 14px;
  line-height: 1.5;
  pointer-events: none;
  z-index: 5;
}

.status-text {
  word-break: break-all;
}

.status-error {
  margin-top: 8px;
  color: #ffd7d7;
}

.status-error ul {
  margin: 6px 0 0;
  padding-left: 20px;
}

.status-error li {
  word-break: break-all;
}

.stats-panel {
  position: absolute;
  left: 16px;
  bottom: 16px;
  min-width: 220px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(17, 19, 24, 0.72);
  color: #f5f7fa;
  font-size: 13px;
  line-height: 1.5;
  pointer-events: none;
  z-index: 5;
  font-variant-numeric: tabular-nums;
}

.stats-row {
  display: flex;
  justify-content: space-between;
  gap: 16px;
}

.stats-row span:last-child {
  text-align: right;
}

.pick-panel {
  position: absolute;
  left: 440px;
  bottom: 16px;
  min-width: 220px;
  max-width: min(360px, calc(100vw - 32px));
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(17, 19, 24, 0.78);
  color: #f5f7fa;
  font-size: 13px;
  line-height: 1.5;
  pointer-events: none;
  z-index: 5;
}

.pick-title {
  margin-bottom: 6px;
  font-weight: 600;
  color: #9ed0ff;
}

.pick-row {
  display: flex;
  justify-content: space-between;
  gap: 16px;
}

.pick-row span:last-child {
  text-align: right;
  word-break: break-all;
}
</style>
