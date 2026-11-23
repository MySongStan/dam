<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import * as THREE from 'three/webgpu'
import { ACESFilmicToneMapping } from 'three/webgpu'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { GUI } from 'three/addons/libs/lil-gui.module.min.js'
import { getSunDirectionECEF } from '@takram/three-atmosphere'
import { AtmosphereContext, AtmosphereLight, AtmosphereLightNode, skyBackground, skyEnvironment } from '@takram/three-atmosphere/webgpu'
import { Ellipsoid, Geodetic, radians } from '@takram/three-geospatial'
import { lensFlare, type LensFlareNode } from '@takram/three-geospatial/webgpu'
import { cameraPosition, context, pass } from 'three/tsl'
import { createReservoirWater, type ReservoirWaterHandle } from '../lib/ReservoirWater'
import { SunGlareNode } from '../lib/SunGlareNode'
import { createBacklightVeil, type BacklightVeilHandle } from '../lib/BacklightVeil'
import { createCloudMirror, type CloudMirrorHandle } from '../lib/CloudMirror'
import { VOLUME_CLOUD_LAYER, createVolumeCloudLayer, loadVolumeCloudTextures, type VolumeCloudLayerHandle } from '../lib/VolumeCloudLayer'
import { createTreeScatter, type TreeScatterHandle } from '../lib/TreeScatterLayer'
import { createColorGrade, type ColorGrade } from '../lib/ColorGrade'
import modelUrls from 'virtual:model-manifest'

const containerRef = ref<HTMLDivElement | null>(null)
const errorMessage = ref('')
const loading = ref(true)
const progressText = ref('正在准备加载模型…')
const failedModels = ref<string[]>([])

const statsFps = ref('0')
const statsFrameMs = ref('0.0')
const statsTriangles = ref('0')
const statsDrawCalls = ref('0')
const statsGeometries = ref('0')
const statsTextures = ref('0')
const statsVram = ref('0.00 MB')

const ATMOSPHERE_LONGITUDE = 102.2
const ATMOSPHERE_LATITUDE = 28.5
const ATMOSPHERE_ALTITUDE = 2000
const ATMOSPHERE_DATE = new Date(2026, 10, 13, 12, 0, 0)
const ATMOSPHERE_YEAR = ATMOSPHERE_DATE.getFullYear()
// The atmosphere works in physical units where sunlit ground is only about
// 0.05-0.1, so daylight needs an exposure well above 1 to look like daylight.
const SCENE_EXPOSURE = 5
// Fog colour and emissive materials are fixed colours rather than lit surfaces.
// They were tuned at exposure 0.6; this keeps their on-screen look.
const UNLIT_COLOR_SCALE = 0.6 / SCENE_EXPOSURE
// Direct sunlight fades out between the horizon and one degree below it.
const SUN_CUTOFF_SIN_ELEVATION = -Math.sin(THREE.MathUtils.degToRad(1))
// The water is drawn after the solid scene, whose depth it reads, and before
// the clouds (render order 10), which can be between it and the camera.
const WATER_RENDER_ORDER = 5
// The backlight veil goes on top of everything.
const BACKLIGHT_RENDER_ORDER = 1001

let renderer: THREE.WebGPURenderer | null = null
let scene: THREE.Scene | null = null
let camera: THREE.PerspectiveCamera | null = null
let controls: OrbitControls | null = null
let modelGroup: THREE.Group | null = null
let ground: THREE.Mesh | null = null
let atmosphereContext: AtmosphereContext | null = null
let atmosphereLight: AtmosphereLight | null = null
let atmosphereBackground: ReturnType<typeof skyBackground> | null = null
let sunGlare: SunGlareNode | null = null
let atmosphereEnvironment: ReturnType<typeof skyEnvironment> | null = null
let atmosphereDate = new Date(ATMOSPHERE_DATE)
let atmosphereTimeOfDay = 12
let atmosphereDayOfYear = dayOfYear(ATMOSPHERE_DATE)
let sunIntensity = 0.9
const worldUpECEF = new THREE.Vector3()
const scaledEmissiveMaterials = new WeakSet<THREE.Material>()
let animationId = 0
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
let treeScatter: TreeScatterHandle | null = null
let treeZoneRoot: THREE.Object3D | null = null
let volumeCloud: VolumeCloudLayerHandle | null = null
let backlightVeil: BacklightVeilHandle | null = null
let cloudMirror: CloudMirrorHandle | null = null
/** World-space height of the water that mirrors the clouds. */
let waterHeight = 0
let frameLastTime = 0
let debugGui: GUI | null = null
let renderPipeline: THREE.RenderPipeline | null = null
let scenePass: ReturnType<typeof pass> | null = null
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

function applyLensFlareStrength(strength: number) {
  if (!lensFlareNode) return
  const feature = LENS_FLARE_FEATURE * strength
  lensFlareNode.bloomIntensity.value = LENS_FLARE_BLOOM * strength
  lensFlareNode.ghostNode.intensity.value = feature
  lensFlareNode.haloNode.intensity.value = feature
  lensFlareNode.glareNode.intensity.value = feature
}

function rebuildPipelineOutput() {
  if (!renderPipeline || !scenePass || !colorGrade) return
  const color = lensFlareEnabled && lensFlareNode ? lensFlareNode : scenePass
  renderPipeline.outputNode = colorGrade.apply(color)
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

  const avgMs = statsAccumMs / Math.max(statsFrames, 1)
  const fps = 1000 / avgMs
  statsFps.value = fps.toFixed(0)
  statsFrameMs.value = avgMs.toFixed(1)

  const info = renderer.info as unknown as {
    render?: { triangles?: number; calls?: number }
    memory?: {
      geometries?: number
      textures?: number
      texturesSize?: number
      attributesSize?: number
    }
  }
  statsTriangles.value = String(info.render?.triangles ?? 0)
  statsDrawCalls.value = String(info.render?.calls ?? 0)
  statsGeometries.value = String(info.memory?.geometries ?? 0)
  statsTextures.value = String(info.memory?.textures ?? 0)
  const vramBytes = (info.memory?.texturesSize ?? 0) + (info.memory?.attributesSize ?? 0)
  statsVram.value = formatMemory(vramBytes)

  statsAccumMs = 0
  statsFrames = 0
  statsLastPublish = now
}

function setModelShadowFlags(root: THREE.Object3D, url: string) {
  const isBackgroundTerrain = /SM_MS_WXYX/i.test(url)
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if ((mesh as any).isMesh) {
      // The 25 km background terrain would cast an enormous, blocky shadow
      // over the whole valley. Keep it receiving, but not casting.
      mesh.castShadow = !isBackgroundTerrain
      mesh.receiveShadow = true
    }
  })
}

function scaleModelEmissive(root: THREE.Object3D) {
  root.traverse((obj) => {
    const material = (obj as THREE.Mesh).material
    const materials = Array.isArray(material) ? material : material ? [material] : []
    for (const item of materials) {
      const standard = item as THREE.MeshStandardMaterial
      if (!standard.emissive || scaledEmissiveMaterials.has(standard)) continue
      scaledEmissiveMaterials.add(standard)
      standard.emissiveIntensity *= UNLIT_COLOR_SCALE
    }
  })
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
  camera.near = Math.max(distance / 1000, 0.1)
  camera.far = Math.max(distance * 20, camera.near + maxDim * 10)
  camera.updateProjectionMatrix()

  controls.target.copy(center)
  controls.maxDistance = camera.far * 0.8
  controls.update()

  if (scene) {
    // 按场景尺度设置雾效，避免俯瞰时吞白整块地形
    const fogNear = Math.max(distance * 0.8, maxDim * 0.5)
    const fogFar = Math.max(distance * 6, camera.far * 0.85)
    if (scene.fog instanceof THREE.Fog) {
      scene.fog.near = fogNear
      scene.fog.far = fogFar
    } else {
      scene.fog = new THREE.Fog(0xd8e2ea, fogNear, fogFar)
      scene.fog.color.multiplyScalar(UNLIT_COLOR_SCALE)
    }
  }
}

function updateAtmosphereSun() {
  if (!atmosphereContext) return
  getSunDirectionECEF(
    atmosphereDate,
    atmosphereContext.sunDirectionECEF.value as THREE.Vector3
  )
  applySunIntensity()
}

// AtmosphereLight keeps lighting the terrain at close to daytime strength
// after the sun has set, so the direct light is switched off below the horizon.
function applySunIntensity() {
  if (!atmosphereContext || !atmosphereLight) return
  const sinElevation = worldUpECEF
    .set(0, 1, 0)
    .transformDirection(atmosphereContext.matrixWorldToECEF.value as THREE.Matrix4)
    .dot(atmosphereContext.sunDirectionECEF.value as THREE.Vector3)
  atmosphereLight.intensity =
    sunIntensity * THREE.MathUtils.smoothstep(sinElevation, SUN_CUTOFF_SIN_ELEVATION, 0)
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365
}

/** Day of year in local calendar days, 1 = January 1. */
function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getFullYear(), 0, 1)
  const current = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  return Math.round((current - start) / 86400000) + 1
}

function applyAtmosphereDate() {
  const year = ATMOSPHERE_YEAR
  const day = THREE.MathUtils.clamp(Math.round(atmosphereDayOfYear), 1, daysInYear(year))
  atmosphereDayOfYear = day
  const wholeHours = Math.floor(atmosphereTimeOfDay)
  const minutes = Math.round((atmosphereTimeOfDay - wholeHours) * 60)
  atmosphereDate = new Date(year, 0, day, wholeHours, minutes, 0, 0)
  updateAtmosphereSun()
}

function setAtmosphereTime(hours: number) {
  atmosphereTimeOfDay = THREE.MathUtils.clamp(hours, 0, 24)
  applyAtmosphereDate()
}

function setAtmosphereDay(day: number) {
  atmosphereDayOfYear = day
  applyAtmosphereDate()
}

function setupAtmosphere() {
  if (!scene || !renderer || !camera) return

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
  ;(scene as any).backgroundNode = atmosphereBackground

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

function configureAtmosphereLightShadow() {
  if (!atmosphereLight) return
  const shadow = atmosphereLight.shadow
  shadow.mapSize.set(4096, 4096)
  shadow.normalBias = 2
  shadow.bias = -0.00005
  shadow.radius = 2
  shadow.camera.near = 0.5
  if (controls) atmosphereLight.target.position.copy(controls.target)
}

function updateAtmosphereLightShadow() {
  if (!atmosphereLight || !camera || !controls) return

  const rawSpan = THREE.MathUtils.clamp(
    camera.position.distanceTo(controls.target) * 1.2,
    500,
    12000
  )
  const span = Math.min(16384, Math.pow(2, Math.ceil(Math.log2(rawSpan))))
  const texel = (span * 2) / 4096
  const target = controls.target

  atmosphereLight.distance = span * 2
  atmosphereLight.target.position.set(
    Math.round(target.x / texel) * texel,
    Math.round(target.y / texel) * texel,
    Math.round(target.z / texel) * texel
  )
  atmosphereLight.target.updateMatrixWorld()

  const shadow = atmosphereLight.shadow
  shadow.camera.left = -span
  shadow.camera.right = span
  shadow.camera.top = span
  shadow.camera.bottom = -span
  shadow.camera.near = 0.5
  shadow.camera.far = span * 4
  shadow.normalBias = Math.max(span * 0.0002, 0.5)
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

async function setupVolumeCloudLayer() {
  if (!scene || !camera || !modelGroup || !atmosphereContext || volumeCloud) return

  const box = new THREE.Box3().setFromObject(modelGroup)
  if (box.isEmpty()) return

  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const horizontal = Math.max(size.x, size.z, 1)
  const terrainHeight = Math.max(size.y, 1)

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
  camera.layers.enable(VOLUME_CLOUD_LAYER)

  if (cloudMirror && reservoirWater) {
    const waterBox = new THREE.Box3()
    for (const mesh of reservoirWater.meshes) waterBox.expandByObject(mesh)
    // The river drops a couple of hundred meters along its length; clouds
    // kilometers up look the same mirrored at any height in that range.
    waterHeight = (waterBox.min.y + waterBox.max.y) / 2
    cloudMirror.setClouds(volumeCloud)
  }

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

function setupBacklightVeil() {
  if (!scene || !atmosphereContext || backlightVeil) return
  backlightVeil = createBacklightVeil({
    atmosphere: atmosphereContext,
    sunVisibility: volumeCloud?.sunVisibility(cameraPosition),
    renderOrder: BACKLIGHT_RENDER_ORDER
  })
  scene.add(backlightVeil.object)
}

function setupTreeScatter() {
  if (!scene || !treeZoneRoot || treeScatter) return

  try {
    treeScatter = createTreeScatter({
      target: treeZoneRoot,
      waterObstacles: reservoirWater?.meshes ?? [],
      count: 3000,
      seed: 20261112
    })
    scene.add(treeScatter.group)
  } catch (err) {
    console.error('植被布置失败', err)
    treeScatter = null
  }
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
    flowSpeed: water?.flowSpeed ?? 0,
    showFlow: water?.showFlow ?? false,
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
  gui.domElement.style.left = '16px'
  gui.domElement.style.bottom = '16px'
  gui.domElement.style.zIndex = '20'
  gui.domElement.style.maxHeight = 'calc(100vh - 96px)'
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
  }

  debugGui = gui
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

function isTreeZoneModelUrl(url: string): boolean {
  return /SM_MS_ZS_A_bc\.glb(?:$|[?#])/i.test(url)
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

  modelGroup = new THREE.Group()
  modelGroup.name = 'LoadedModels'
  scene.add(modelGroup)

  const urls = modelUrls
  const failures: string[] = []
  const loader = new GLTFLoader()
  if (dracoLoader) loader.setDRACOLoader(dracoLoader)
  if (ktx2Loader) loader.setKTX2Loader(ktx2Loader)
  loader.setMeshoptDecoder(MeshoptDecoder)

  if (urls.length === 0) {
    progressText.value = '未在 public/models 下找到可加载的 .glb/.gltf 模型。'
    if (scene.fog instanceof THREE.Fog) {
      scene.fog.near = 50
      scene.fog.far = 500
    }
    return
  }

  for (let i = 0; i < urls.length; i++) {
    if (disposed || abortController?.signal.aborted) break
    const url = urls[i]
    progressText.value = `正在加载 ${i + 1}/${urls.length}：${url}`
    try {
      const model = await loadModel(loader, url, abortController!.signal)
      if (disposed || abortController?.signal.aborted) {
        disposeObjectResources(model)
        break
      }
      if (isWaterModelUrl(url) && waterNormalMap0 && waterNormalMap1 && !reservoirWater) {
        // The water sets up its own surfaces, including their shadow flags.
        // The clouds load later; until then their mirror image is empty sky.
        cloudMirror ??= createCloudMirror()
        reservoirWater = createReservoirWater({
          source: model,
          rippleMaps: [waterNormalMap0, waterNormalMap1],
          skyCover: cloudMirror.sample,
          renderOrder: WATER_RENDER_ORDER
        })
      } else {
        setModelShadowFlags(model, url)
        scaleModelEmissive(model)
      }
      if (isTreeZoneModelUrl(url)) {
        treeZoneRoot = model
      }
      modelGroup.add(model)
    } catch (err) {
      if (abortController?.signal.aborted || disposed) break
      console.error(`模型加载失败: ${url}`, err)
      failures.push(url)
    }
  }

  failedModels.value = failures

  if (!disposed && !abortController?.signal.aborted) {
    // setupGroundForModels()
    fitCameraToGroup(modelGroup)
    // Add trees only after the models are loaded, centered and the camera is fitted.
    await setupVolumeCloudLayer()
    setupBacklightVeil()
    setupTreeScatter()
    setupDebugPanel()
    const treeCount = treeScatter?.count ?? 0
    if (failures.length > 0) {
      progressText.value = `加载完成：成功 ${urls.length - failures.length}/${urls.length}，失败 ${failures.length} 个，已布置 ${treeCount} 棵树。`
    } else {
      progressText.value = `加载完成：共 ${urls.length} 个模型，已布置 ${treeCount} 棵树。`
    }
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
    renderer = new THREE.WebGPURenderer({ antialias: true })
    await renderer.init() // WebGPU 必须先异步初始化后才能渲染

    if (disposed) return

    dracoLoader = new DRACOLoader()
    dracoLoader.setDecoderPath('/draco/')

    ktx2Loader = new KTX2Loader()
    ktx2Loader.setTranscoderPath('/basis/').detectSupport(renderer)

    const { clientWidth, clientHeight } = containerRef.value
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(clientWidth, clientHeight, false)
    renderer.setClearColor(0x111318, 1)
    renderer.toneMapping = ACESFilmicToneMapping
    renderer.toneMappingExposure = SCENE_EXPOSURE
    renderer.shadowMap.enabled = false
    containerRef.value.appendChild(renderer.domElement)

    scene = new THREE.Scene()

    camera = new THREE.PerspectiveCamera(50, clientWidth / clientHeight || 1, 0.1, 100000)
    camera.position.set(10, 10, 10)

    controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.target.set(0, 0, 0)
    controls.update()

    setupAtmosphere()

    scenePass = pass(scene, camera)
    // Ghosts, halo, bloom and spikes around the sun and other bright spots.
    lensFlareNode = lensFlare(scenePass)
    applyLensFlareStrength(lensFlareStrength)
    colorGrade = createColorGrade()
    renderPipeline = new THREE.RenderPipeline(renderer)
    rebuildPipelineOutput()

    resizeHandler = onResize
    window.addEventListener('resize', resizeHandler)

    const animate = () => {
      // 仅更新控制器并渲染，不对场景物体做任何自动旋转/位移动画
      controls?.update()
      updateAtmosphereLightShadow()
      if (renderer && scene && camera) {
        const now = performance.now()
        if (frameLastTime === 0) frameLastTime = now
        const dt = Math.min((now - frameLastTime) / 1000, 0.1)
        frameLastTime = now
        if (reservoirWater) reservoirWater.update(dt)
        if (volumeCloud) volumeCloud.update(dt, camera.position.y)
        if (backlightVeil) backlightVeil.update(camera, dt)
        if (treeScatter) treeScatter.update(camera, now / 1000)
        if (cloudMirror) cloudMirror.update(renderer, camera, waterHeight)
        if (renderPipeline) renderPipeline.render()
        else renderer.render(scene, camera)
        updateStats(now)
      }
      animationId = requestAnimationFrame(animate)
    }
    animate()

    loading.value = false
    loadWaterNormalMaps()
    abortController = new AbortController()
    await loadAllModels()
  } catch (err) {
    console.error(err)
    errorMessage.value =
      'WebGPU 初始化或模型加载流程启动失败。请确认浏览器已启用 WebGPU 且显卡驱动正常，然后刷新页面重试。'
    loading.value = false
  }
}

onMounted(() => {
  void initScene()
})

onBeforeUnmount(() => {
  disposed = true
  abortController?.abort()
  if (animationId) cancelAnimationFrame(animationId)
  if (resizeHandler) window.removeEventListener('resize', resizeHandler)

  controls?.dispose()

  if (ground) {
    scene?.remove(ground)
    disposeObjectResources(ground)
  }

  if (reservoirWater) {
    reservoirWater.dispose()
    reservoirWater = null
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
  if (backlightVeil) {
    scene?.remove(backlightVeil.object)
    backlightVeil.dispose()
    backlightVeil = null
  }
  frameLastTime = 0
  if (treeScatter) {
    scene?.remove(treeScatter.group)
    treeScatter.dispose()
    treeScatter = null
  }
  treeZoneRoot = null
  if (debugGui) {
    debugGui.destroy()
    debugGui = null
  }
  lensFlareNode?.dispose()
  lensFlareNode = null
  scenePass?.dispose()
  renderPipeline?.dispose()
  scenePass = null
  renderPipeline = null
  colorGrade = null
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
    <div v-if="loading && !errorMessage" class="overlay">正在初始化 WebGPU 场景…</div>
    <div v-else-if="errorMessage" class="overlay error">{{ errorMessage }}</div>
    <div v-else class="status-panel">
      <div class="status-text">{{ progressText }}</div>
      <div v-if="failedModels.length" class="status-error">
        <div>以下模型加载失败（已跳过，其余模型继续加载）：</div>
        <ul>
          <li v-for="url in failedModels" :key="url">{{ url }}</li>
        </ul>
      </div>
    </div>
    <div v-if="!loading && !errorMessage" class="stats-panel">
      <div class="stats-row"><span>帧率</span><span>{{ statsFps }} FPS</span></div>
      <div class="stats-row"><span>帧时间</span><span>{{ statsFrameMs }} ms</span></div>
      <div class="stats-row"><span>三角面</span><span>{{ statsTriangles }}</span></div>
      <div class="stats-row"><span>绘制次数</span><span>{{ statsDrawCalls }}</span></div>
      <div class="stats-row"><span>几何体数量</span><span>{{ statsGeometries }}</span></div>
      <div class="stats-row"><span>贴图数量</span><span>{{ statsTextures }}</span></div>
      <div class="stats-row"><span>显存占用（估算）</span><span>{{ statsVram }}</span></div>
    </div>
  </div>
</template>

<style scoped>
.scene-root {
  position: relative;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
}

.scene-root :deep(canvas) {
  display: block;
  width: 100%;
  height: 100%;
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
}

.status-panel {
  position: absolute;
  left: 16px;
  top: 16px;
  max-width: min(720px, calc(100vw - 32px));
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
  right: 16px;
  top: 16px;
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
</style>
